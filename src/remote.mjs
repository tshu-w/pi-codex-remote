import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { Agent } from 'undici';
import { protocolMethods } from './schema.mjs';

const BASE = 'https://chatgpt.com/backend-api/wham/remote/control/';
const MAX_MESSAGE = 100 * 1024 * 1024;
const CHUNK_SIZE = 100 * 1024;
const MAX_CLOSED_STREAMS = 256;
// As Codex closes a remote client after 10 minutes without a message from it, a stream that long silent
// drops its unacknowledged frames; it stays open, so it may still send and be answered.
export const STREAM_IDLE_MS = 10 * 60 * 1000;
export const REFUSED_RETRY_MS = 60 * 60 * 1000;
const STREAM_SWEEP_MS = 30 * 1000;

const isRefusedStatus = status => status === 401 || status === 403;

function refusedError(kind, status) {
  const message = kind === 'login'
    ? `ChatGPT refused the login (HTTP ${status}). Sign in to Codex on this machine again, then run /codex-remote start.`
    : `ChatGPT refused the connection (HTTP ${status}). If you removed this device in ChatGPT, run /codex-remote pair to pair again.`;
  return Object.assign(new Error(message), { refused: kind, status, code: `HTTP_${status}` });
}

export function remotePaths(env = process.env) {
  const config = env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const state = join(env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'pi', 'codex-remote');
  return { state, auth: join(env.CODEX_HOME || join(config, 'codex'), 'auth.json') };
}

export async function loadAuth(path) {
  const { tokens } = JSON.parse(await readFile(path, 'utf8'));
  if (!tokens?.access_token || !tokens.account_id) throw new Error('Sign in through official ChatGPT/Codex before enabling Codex Remote. Pi model credentials are not Codex Remote credentials.');
  const claims = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url'));
  if (claims.exp * 1000 <= Date.now()) throw new Error('Official Codex login expired. Refresh it through ChatGPT/Codex.');
  return { accessToken: tokens.access_token, accountId: tokens.account_id };
}

async function store(path, value) {
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

export class Remote {
  constructor({ stateDir = remotePaths().state, authPath = remotePaths().auth, handle, fetchImpl = fetch, socketFactory = (url, options) => new WebSocket(url, options), onStatus = () => {}, disconnect = () => {}, now = Date.now, wait = delay }) {
    Object.assign(this, { stateDir, authPath, handle, fetchImpl, socketFactory, onStatus, disconnect, now, wait });
    this.pending = new Map();
    this.pendingByStream = new Map();
    this.unorderedPending = new WeakSet();
    this.streamHeard = new Map();
    this.clientHeard = new Map();
    this.sweep = setInterval(() => this.expirePending(), STREAM_SWEEP_MS).unref();
    this.pendingBytes = 0;
    this.frameSizes = new WeakMap();
    this.incoming = new Map();
    this.received = new Map();
    this.runtimeReceived = new Map();
    this.chunks = new Map();
    this.sequences = new Map();
    this.tasks = new Set();
    this.clients = new Map();
    this.closedStreams = new Set();
    this.stopController = new AbortController();
    this.dispatcher = new Agent({ allowH2: false });
    this.status = 'stopped';
    this.saving = Promise.resolve();
    this.wsRefusalRefreshed = false;
    this.reconnectRequested = false;
  }

  async initialize() {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.file = join(this.stateDir, 'remote.json');
    try { this.state = JSON.parse(await readFile(this.file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; this.state = { installationId: randomUUID() }; }
    this.incoming = new Map(Object.entries(this.state.incoming || {}));
    this.received = new Map(Object.entries(this.state.received || {}).map(([key, values]) => [key, new Set(values)]));
    for (const [key, seq] of this.incoming) if (!this.received.has(key)) this.received.set(key, new Set(Array.from({ length: Math.min(seq + 1, 1024) }, (_, index) => seq - index)));
    this.sequences = new Map(Object.entries(this.state.sequences || {}));
    this.closedStreams = new Set(this.state.closedStreams || []);
    this.pruneClosedStreams();
    this.saveDeliveryState();
    this.cursor = this.state.cursor;
    await this.persist();
  }

  persist() {
    if (this.scheduledSave) return this.scheduledSave;
    this.saving = this.scheduledSave = this.saving.catch(() => {}).then(() => {
      this.scheduledSave = undefined;
      this.saveDeliveryState();
      return store(this.file, this.state);
    });
    return this.saving;
  }

  async post(endpoint, token, body, headers = {}, refusalKind = 'connection') {
    const response = await this.fetchImpl(`${BASE}${endpoint}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(30000), this.stopController.signal]),
      dispatcher: this.dispatcher,
    });
    if (!response.ok) {
      if (isRefusedStatus(response.status)) throw refusedError(refusalKind, response.status);
      throw new Error(`Codex Remote relay ${endpoint}: HTTP ${response.status}`);
    }
    return response.json();
  }

  invalidateEnrollment(expected) {
    if (this.state.enrollment && (!expected || this.state.enrollment === expected)) {
      this.state.enrollment.expires_at = new Date(0).toISOString();
    }
  }

  enroll({ reEnroll = false } = {}) {
    if (reEnroll) {
      if (this.reEnrolling) return this.reEnrolling;
      const previous = this.enrolling;
      const task = (previous ? previous.catch(() => {}) : Promise.resolve())
        .then(() => this.enrollOnce({ reEnroll: true }))
        .finally(() => {
          if (this.reEnrolling === task) this.reEnrolling = undefined;
          if (this.enrolling === task) this.enrolling = undefined;
        });
      this.reEnrolling = this.enrolling = task;
      return task;
    }
    if (!this.enrolling) {
      const task = this.enrollOnce().finally(() => {
        if (this.enrolling === task) this.enrolling = undefined;
      });
      this.enrolling = task;
    }
    return this.enrolling;
  }

  async enrollOnce({ reEnroll = false } = {}) {
    const auth = await loadAuth(this.authPath);
    const previous = this.state.enrollment;
    const current = reEnroll ? undefined : previous;
    if (current && current.accountId !== auth.accountId) throw new Error('Official login belongs to a different account.');
    if (current?.accountId === auth.accountId && Date.parse(current.expires_at) > this.now() + 5 * 60000) return current;
    const headers = { 'chatgpt-account-id': auth.accountId, 'x-codex-installation-id': this.state.installationId, 'user-agent': `codex_cli_rs/${protocolMethods.version} (Mac OS; arm64)` };
    let enrollment;
    if (current?.accountId === auth.accountId) {
      enrollment = await this.post('server/refresh', auth.accessToken, { server_id: current.server_id, installation_id: this.state.installationId }, headers, 'connection');
      if (enrollment.server_id !== current.server_id || enrollment.environment_id !== current.environment_id) throw new Error('Codex Remote refresh returned a different device');
    } else {
      enrollment = await this.post('server/enroll', auth.accessToken, { name: `${hostname()} · Pi`, os: process.platform, arch: process.arch, app_server_version: protocolMethods.version, installation_id: this.state.installationId }, headers, 'login');
    }
    if (!enrollment.server_id || !enrollment.remote_control_token || !Number.isFinite(Date.parse(enrollment.expires_at))) throw new Error('Invalid Codex Remote enrollment response');
    const switched = reEnroll || (Boolean(previous) && previous.server_id !== enrollment.server_id);
    if (switched) this.wsRefusalRefreshed = false;
    this.state.enrollment = { ...enrollment, accountId: auth.accountId };
    await this.persist();
    if (switched) this.reconnect({ force: true });
    else if (this.wakeController) this.reconnect();
    return this.state.enrollment;
  }

  async pair() {
    let enrollment;
    let reEnrolled = false;
    const hadEnrollment = Boolean(this.state.enrollment);
    try {
      enrollment = await this.enroll();
    } catch (error) {
      if (!hadEnrollment || !error.refused) throw error;
      enrollment = await this.enroll({ reEnroll: true });
      reEnrolled = true;
    }
    let result;
    try {
      result = await this.post('server/pair', enrollment.remote_control_token, { manual_code: true });
    } catch (error) {
      if (!error.refused || reEnrolled) throw error;
      this.invalidateEnrollment(enrollment);
      try {
        enrollment = await this.enroll();
      } catch (refreshError) {
        if (!refreshError.refused) throw refreshError;
        enrollment = await this.enroll({ reEnroll: true });
        reEnrolled = true;
      }
      result = await this.post('server/pair', enrollment.remote_control_token, { manual_code: true });
    }
    if (result.server_id !== enrollment.server_id || result.environment_id !== enrollment.environment_id) throw new Error('Pairing returned a different device');
    const url = new URL('https://chatgpt.com/codex/pair');
    url.searchParams.set('pairing_code', result.pairing_code);
    return { url: url.toString(), pairingCode: result.pairing_code, manualCode: result.manual_pairing_code, expiresAt: result.expires_at };
  }

  async pairingStatus(pairingCode) {
    const enrollment = await this.enroll();
    const { claimed } = await this.post('server/pair/status', enrollment.remote_control_token, { pairing_code: pairingCode });
    return { claimed: claimed === true };
  }

  setStatus(status, error, category) {
    this.status = status;
    this.error = error?.message;
    this.onStatus({ status, category, code: error?.cause?.code ?? error?.code });
  }

  reconnect({ force = false } = {}) {
    if (this.stopController.signal.aborted) return;
    if (!force && this.status === 'connected') return;
    const staleSocket = this.socket && this.socketEnrollment !== this.state.enrollment;
    if (force && this.status === 'connected' && !staleSocket) return;
    this.reconnectRequested = true;
    this.wsRefusalRefreshed = false;
    if (force && staleSocket) {
      const socket = this.socket;
      if (socket.readyState === WebSocket.OPEN) socket.close();
      else socket.terminate();
    }
    if (this.wakeController) {
      this.status = 'connecting';
      this.error = undefined;
      this.wakeController.abort();
    }
  }

  async run() {
    let retry = 1000;
    while (!this.stopController.signal.aborted) {
      let category = 'enrollment';
      let waitMs = retry;
      let usedEnrollment;
      try {
        this.setStatus('connecting');
        usedEnrollment = await this.enroll();
        category = 'websocket';
        await this.connect(usedEnrollment);
        retry = 1000;
        this.wsRefusalRefreshed = false;
        waitMs = retry;
      } catch (error) {
        if (this.stopController.signal.aborted) break;
        this.setStatus('disconnected', error, category);
        if (error.refused) {
          if (category === 'websocket' && !this.wsRefusalRefreshed) {
            this.invalidateEnrollment(usedEnrollment);
            this.wsRefusalRefreshed = true;
          } else {
            waitMs = REFUSED_RETRY_MS;
          }
        }
      }
      if (this.reconnectRequested) {
        this.reconnectRequested = false;
        retry = 1000;
        this.wsRefusalRefreshed = false;
        continue;
      }
      const wake = this.wakeController = new AbortController();
      try {
        await this.wait(waitMs, undefined, { signal: AbortSignal.any([this.stopController.signal, wake.signal]) });
      } catch {
        if (this.stopController.signal.aborted) break;
        this.reconnectRequested = false;
        retry = 1000;
        this.wsRefusalRefreshed = false;
        continue;
      } finally {
        if (this.wakeController === wake) this.wakeController = undefined;
      }
      if (waitMs !== REFUSED_RETRY_MS) retry = Math.min(retry * 2, 30000);
    }
    this.setStatus('stopped');
  }

  async connect(enrollment) {
    const headers = {
      authorization: `Bearer ${enrollment.remote_control_token}`, 'x-codex-server-id': enrollment.server_id,
      'x-codex-installation-id': this.state.installationId, 'x-codex-name': Buffer.from(`${hostname()} · Pi`).toString('base64'),
      'x-codex-protocol-version': '3',
    };
    if (this.cursor) headers['x-codex-subscribe-cursor'] = this.cursor;
    const socket = this.socketFactory(BASE.replace('https:', 'wss:') + 'server', { headers, maxPayload: MAX_MESSAGE });
    this.socket = socket;
    this.socketEnrollment = enrollment;
    await new Promise((resolve, reject) => {
      let open = false;
      let heartbeat;
      let closeCategory = 'websocket';
      const heartbeatTimeout = () => { closeCategory = 'heartbeat-timeout'; socket.terminate(); };
      let deadline = setTimeout(() => {
        closeCategory = 'connect-timeout';
        socket.terminate();
        reject(new Error('Codex Remote connection timed out'));
      }, 30000);
      socket.on('open', () => {
        open = true;
        clearTimeout(deadline);
        if (this.state.enrollment && this.state.enrollment !== enrollment) {
          socket.close();
          return;
        }
        this.reconnectRequested = false;
        this.setStatus('connected');
        for (const frames of this.pending.values()) for (const frame of frames) this.sendFrame(frame);
        heartbeat = setInterval(() => socket.ping(), 20000);
        deadline = setTimeout(heartbeatTimeout, 60000);
      });
      socket.on('pong', () => { clearTimeout(deadline); deadline = setTimeout(heartbeatTimeout, 60000); });
      socket.on('message', bytes => {
        const task = Promise.resolve().then(() => this.receive(JSON.parse(bytes.toString()))).catch(error => { this.setStatus('disconnected', error, 'receive'); socket.close(); });
        this.tasks.add(task);
        task.finally(() => this.tasks.delete(task));
      });
      socket.on('unexpected-response', (_request, response) => {
        clearTimeout(deadline);
        const status = response.statusCode;
        reject(isRefusedStatus(status) ? refusedError('connection', status) : new Error(`Unexpected server response: ${status}`));
        response.resume?.();
        socket.terminate();
      });
      socket.on('error', reject);
      socket.on('close', closeCode => {
        clearInterval(heartbeat); clearTimeout(deadline);
        if (this.socket === socket) {
          this.socket = undefined;
          this.socketEnrollment = undefined;
        }
        this.onStatus({ status: 'socket closed', category: this.closing ? 'shutdown' : closeCategory, closeCode });
        open ? resolve() : reject(new Error('Codex Remote closed before connecting'));
      });
    });
  }

  sendFrame(frame) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  setPending(id, frames) {
    for (const frame of this.pending.get(id) ?? []) this.pendingBytes -= this.frameSize(frame);
    this.pending.set(id, frames);
    for (const frame of frames) this.pendingBytes += this.frameSize(frame);
    const key = id.slice(0, id.lastIndexOf('\0'));
    if (!this.pendingByStream.has(key)) {
      this.pendingByStream.set(key, new Set());
      if (!this.streamHeard.has(key)) this.streamHeard.set(key, this.now());
    }
    this.pendingByStream.get(key).add(id);
  }

  deletePending(id) {
    for (const frame of this.pending.get(id) ?? []) this.pendingBytes -= this.frameSize(frame);
    this.pending.delete(id);
    const key = id.slice(0, id.lastIndexOf('\0'));
    const ids = this.pendingByStream.get(key);
    ids?.delete(id);
    if (ids?.size === 0) this.pendingByStream.delete(key);
  }

  deleteStreamPending(key) {
    for (const id of [...this.pendingByStream.get(key) ?? []]) this.deletePending(id);
  }

  lastHeard(key) {
    const clientId = key.slice(0, key.indexOf('\0'));
    const used = this.clients.has(key) || this.incoming.has(key);
    return Math.max(this.streamHeard.get(key) ?? 0, used ? this.clientHeard.get(clientId) ?? 0 : 0);
  }

  expirePending() {
    const now = this.now();
    for (const key of [...this.pendingByStream.keys()]) {
      if (now - this.lastHeard(key) < STREAM_IDLE_MS) continue;
      this.deleteStreamPending(key);
    }
    for (const heard of [this.streamHeard, this.clientHeard]) {
      for (const [key, time] of heard) if (now - time >= STREAM_IDLE_MS) heard.delete(key);
    }
  }

  frameSize(frame) {
    let size = this.frameSizes.get(frame);
    if (size === undefined) {
      size = Buffer.byteLength(JSON.stringify(frame));
      this.frameSizes.set(frame, size);
    }
    return size;
  }

  emit(clientId, streamId, message) {
    return this.emitEvent(clientId, streamId, { type: 'server_message', message });
  }

  emitEvent(clientId, streamId, event) {
    const key = `${clientId}\0${streamId}`;
    const seq = (this.sequences.get(key) || 0) + 1;
    const bytes = Buffer.from(JSON.stringify(event.message ?? event));
    if (bytes.length > MAX_MESSAGE) throw new Error('Codex Remote result exceeds 100 MiB');
    const base = { client_id: clientId, stream_id: streamId, seq_id: seq };
    const frames = [];
    if (bytes.length <= CHUNK_SIZE) frames.push({ ...base, ...event });
    else for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) frames.push({ ...base, type: 'server_message_chunk', segment_id: frames.length, segment_count: Math.ceil(bytes.length / CHUNK_SIZE), message_size_bytes: bytes.length, message_chunk_base64: bytes.subarray(offset, offset + CHUNK_SIZE).toString('base64') });
    if (this.pendingBytes + frames.reduce((total, frame) => total + this.frameSize(frame), 0) > MAX_MESSAGE) throw new Error('Codex Remote acknowledgement backlog exceeds 100 MiB; reconnect the phone');
    this.sequences.set(key, seq);
    this.setPending(`${key}\0${seq}`, frames);
    return this.persist().then(() => {
      for (const frame of frames) this.sendFrame(frame);
    }).catch(error => { this.setStatus('disconnected', error, 'delivery'); this.socket?.close(); });
  }

  async receive(envelope) {
    if (this.closing) return;
    const { client_id: clientId, stream_id: streamId, seq_id: seq } = envelope;
    if (typeof clientId !== 'string' || !clientId || clientId.includes('\0')) throw new Error('Invalid Codex Remote client');
    const heard = `${clientId}\0${streamId}`;
    if (!streamId) this.clientHeard.set(clientId, this.now());
    else if (this.clients.has(heard) || this.incoming.has(heard) || this.pendingByStream.has(heard)) this.streamHeard.set(heard, this.now());
    if (envelope.type === 'ping') {
      const status = this.clients.has(`${clientId}\0${streamId}`) ? 'active' : 'unknown';
      await this.emitEvent(clientId, streamId || randomUUID(), { type: 'pong', status });
      return;
    }
    if (envelope.type === 'client_closed' && !streamId) {
      const keys = new Set([...this.clients.keys(), ...this.incoming.keys(), ...this.sequences.keys(), ...this.chunks.keys()].map(key => key.split('\0').slice(0, 2).join('\0')));
      for (const key of keys) if (key.startsWith(`${clientId}\0`)) this.closeClient(key);
      for (const key of [...this.pendingByStream.keys()]) if (key.startsWith(`${clientId}\0`)) this.deleteStreamPending(key);
      this.clientHeard.delete(clientId);
      this.saveDeliveryState();
      await this.persist();
      return;
    }
    if (typeof streamId !== 'string' || !streamId || streamId.includes('\0')) throw new Error('Codex Remote message has no valid stream ID');
    const key = `${clientId}\0${streamId}`;
    if (['ack', 'client_message', 'client_message_chunk'].includes(envelope.type) && (!Number.isSafeInteger(seq) || seq < 0)) throw new Error('Invalid Codex Remote sequence ID');
    if (envelope.type === 'ack') {
      if (envelope.segment_id !== undefined && (!Number.isInteger(envelope.segment_id) || envelope.segment_id < 0)) throw new Error('Invalid Codex Remote acknowledgement');
      if (seq > (this.sequences.get(key) ?? 0)) return;
      const ids = this.pendingByStream.get(key);
      for (const id of ids ?? []) {
        const frames = this.pending.get(id);
        if (frames[0].seq_id > seq) {
          if (this.unorderedPending.has(ids)) continue;
          break;
        }
        if (envelope.segment_id === undefined || frames[0].seq_id < seq) this.deletePending(id);
        else {
          const rest = frames.filter(frame => frame.segment_id !== envelope.segment_id);
          rest.length ? this.setPending(id, rest) : this.deletePending(id);
        }
      }
      return;
    }
    if (this.closedStreams.has(key)) return;
    if (envelope.type === 'client_closed') {
      this.closeClient(key);
      this.deleteStreamPending(key);
      this.saveDeliveryState();
      await this.persist();
      return;
    }
    if (envelope.type === 'client_message_chunk') {
      if (!Number.isInteger(envelope.segment_count) || envelope.segment_count < 1 || envelope.segment_count > 1024 || !Number.isInteger(envelope.segment_id) || envelope.segment_id < 0 || envelope.segment_id >= envelope.segment_count || !Number.isSafeInteger(envelope.message_size_bytes) || envelope.message_size_bytes < 1 || envelope.message_size_bytes > MAX_MESSAGE || typeof envelope.message_chunk_base64 !== 'string') throw new Error('Invalid Codex Remote chunk');
      const id = `${key}\0${seq}`;
      if (!this.chunks.has(id) && this.chunks.size >= 16) throw new Error('Too many incomplete Codex Remote messages');
      const assembly = this.chunks.get(id) || { parts: Array(envelope.segment_count).fill(undefined), size: envelope.message_size_bytes, bytes: 0, receivedCount: 0 };
      if (assembly.parts.length !== envelope.segment_count || assembly.size !== envelope.message_size_bytes) throw new Error('Codex Remote chunk metadata changed');
      const part = Buffer.from(envelope.message_chunk_base64, 'base64');
      let used = 0;
      for (const item of this.chunks.values()) used += item.bytes;
      if (used + part.length - (assembly.parts[envelope.segment_id]?.length || 0) > MAX_MESSAGE) throw new Error('Codex Remote chunk backlog exceeds 100 MiB');
      const previous = assembly.parts[envelope.segment_id];
      if (previous && !previous.equals(part)) throw new Error('Codex Remote chunk content changed');
      if (previous === undefined) {
        assembly.bytes += part.length;
        assembly.receivedCount++;
      }
      assembly.parts[envelope.segment_id] = part;
      this.chunks.set(id, assembly);
      if (assembly.receivedCount !== assembly.parts.length) return;
      this.chunks.delete(id);
      const bytes = Buffer.concat(assembly.parts);
      if (bytes.length !== assembly.size) throw new Error('Codex Remote chunk size mismatch');
      envelope = { ...envelope, type: 'client_message', message: JSON.parse(bytes.toString()) };
    }
    if (envelope.type !== 'client_message') throw new Error(`Unsupported Codex Remote envelope: ${envelope.type}`);
    if (!envelope.message || typeof envelope.message !== 'object' || Array.isArray(envelope.message)) throw new Error('Invalid Codex Remote message');
    const duplicate = this.received.get(key)?.has(seq) || seq <= (this.incoming.get(key) ?? -1) - 1024;
    const existing = this.clients.get(key);
    let client = existing;
    if (!client) {
      client = { closed: false };
      client.emit = message => {
        if (client.closed) return;
        try { return this.emit(clientId, streamId, message); }
        catch (error) {
          this.runtimeReceived.get(key)?.clear();
          this.setStatus('disconnected', error, 'send');
          this.socket?.close();
        }
      };
      this.clients.set(key, client);
    }
    if (duplicate) {
      if (!this.runtimeReceived.get(key)?.has(seq) && envelope.message.id != null) {
        await client.emit({ id: envelope.message.id, error: { code: -32000, message: 'Codex Remote restarted before answering this request. It may have run; reload the thread before retrying.' } });
      }
      return;
    }
    const highest = Math.max(seq, this.incoming.get(key) ?? -1);
    this.incoming.set(key, highest);
    let received = this.received.get(key);
    if (!received) this.received.set(key, received = new Set());
    received.add(seq);
    let runtimeReceived = this.runtimeReceived.get(key);
    if (!runtimeReceived) this.runtimeReceived.set(key, runtimeReceived = new Set());
    runtimeReceived.add(seq);
    for (const values of [received, runtimeReceived]) for (const value of values) if (value <= highest - 1024) values.delete(value);
    this.saveDeliveryState();
    if (envelope.cursor) this.state.cursor = this.cursor = envelope.cursor;
    await this.persist();
    if (client.closed) return;
    await this.handle(envelope.message, client.emit);
    await this.saving;
  }

  saveDeliveryState() {
    if (this.closing) return;
    this.state.incoming = Object.fromEntries(this.incoming);
    this.state.received = Object.fromEntries([...this.received].map(([key, values]) => [key, [...values]]));
    this.state.sequences = Object.fromEntries(this.sequences);
    this.state.closedStreams = [...this.closedStreams];
  }

  pruneClosedStreams() {
    for (const key of this.closedStreams) {
      if (this.closedStreams.size <= MAX_CLOSED_STREAMS) break;
      this.closedStreams.delete(key);
      // Pongs sent after closure can outlive the sequence counter.
      const ids = this.pendingByStream.get(key);
      if (ids) this.unorderedPending.add(ids);
      this.sequences.delete(key);
    }
  }

  closeClient(key) {
    this.closedStreams.delete(key);
    this.closedStreams.add(key);
    this.pruneClosedStreams();
    const client = this.clients.get(key);
    if (client) { client.closed = true; this.disconnect(client.emit); this.clients.delete(key); }
    this.incoming.delete(key);
    this.received.delete(key);
    this.runtimeReceived.delete(key);
    this.streamHeard.delete(key);
    for (const id of this.chunks.keys()) if (id.startsWith(`${key}\0`)) this.chunks.delete(id);
  }

  async close() {
    clearInterval(this.sweep);
    this.saveDeliveryState();
    this.closing = true;
    for (const key of this.clients.keys()) this.closeClient(key);
    this.stopController.abort();
    this.socket?.close();
    const socket = this.socket;
    if (socket) setTimeout(() => socket.terminate(), 1000).unref();
    await Promise.allSettled(this.tasks);
    await this.saving;
    await this.dispatcher.destroy();
  }
}
