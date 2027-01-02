import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { hostname, homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { Agent } from 'undici';
import { protocolMethods } from './schema.mjs';

const BASE = 'https://chatgpt.com/backend-api/wham/remote/control/';
const MAX_MESSAGE = 100 * 1024 * 1024, CHUNK_SIZE = 100 * 1024, MAX_CLOSED_STREAMS = 256;
export const STREAM_IDLE_MS = 10 * 60 * 1000;
export const REFUSED_RETRY_MS = 60 * 60 * 1000;

const isRefused = s => s === 401 || s === 403;
const refusedError = (kind, status) => Object.assign(new Error(kind === 'login'
  ? `ChatGPT refused the login (HTTP ${status}). Sign in to Codex on this machine again, then run /codex-remote start.`
  : `ChatGPT refused the connection (HTTP ${status}). If you removed this device in ChatGPT, run /codex-remote pair to pair again.`), { refused: kind, status, code: `HTTP_${status}` });

export const remotePaths = (env = process.env) => ({
  state: join(env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'pi', 'codex-remote'),
  auth: join(env.CODEX_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'codex'), 'auth.json'),
});

export async function loadAuth(path) {
  // A new error, without the ENOENT code that elsewhere stands for a stopped daemon.
  const { tokens } = JSON.parse(await readFile(path, 'utf8').catch(e => { throw e.code === 'ENOENT' ? new Error(`No Codex login found at ${path}. Sign in to Codex on this machine, then run /codex-remote start.`) : e; }));
  if (!tokens?.access_token || !tokens.account_id) throw new Error('Sign in to Codex on this machine, then run /codex-remote start. Pi model credentials are not Codex Remote credentials.');
  if (JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url')).exp * 1000 <= Date.now()) throw new Error('Codex login expired. Sign in to Codex on this machine again, then run /codex-remote start.');
  return { accessToken: tokens.access_token, accountId: tokens.account_id };
}

export class Remote {
  constructor({ stateDir = remotePaths().state, authPath = remotePaths().auth, handle, fetchImpl = fetch, socketFactory = (u, o) => new WebSocket(u, o), onStatus = () => {}, disconnect = () => {}, now = Date.now, wait = delay }) {
    Object.assign(this, {
      stateDir, authPath, handle, fetchImpl, socketFactory, onStatus, disconnect, now, wait,
      pending: new Map(), pendingByStream: new Map(), unorderedPending: new WeakSet(),
      streamHeard: new Map(), clientHeard: new Map(), pendingBytes: 0, frameSizes: new WeakMap(),
      incoming: new Map(), received: new Map(), runtimeReceived: new Map(), chunks: new Map(),
      sequences: new Map(), tasks: new Set(), clients: new Map(), closedStreams: new Set(),
      stopController: new AbortController(), dispatcher: new Agent({ allowH2: false }),
      status: 'stopped', saving: Promise.resolve(), wsRefusalRefreshed: false, reconnectRequested: false,
    });
    this.sweep = setInterval(() => this.expirePending(), 30_000).unref();
  }

  async initialize() {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.file = join(this.stateDir, 'remote.json');
    try { this.state = JSON.parse(await readFile(this.file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') throw e; this.state = { installationId: randomUUID() }; }
    this.incoming = new Map(Object.entries(this.state.incoming || {}));
    this.received = new Map(Object.entries(this.state.received || {}).map(([k, v]) => [k, new Set(v)]));
    for (const [k, seq] of this.incoming) if (!this.received.has(k)) this.received.set(k, new Set(Array.from({ length: Math.min(seq + 1, 1024) }, (_, i) => seq - i)));
    this.sequences = new Map(Object.entries(this.state.sequences || {}));
    this.closedStreams = new Set(this.state.closedStreams || []);
    this.pruneClosedStreams();
    this.saveDeliveryState();
    this.cursor = this.state.cursor;
    await this.persist();
  }

  persist() {
    if (this.scheduledSave) return this.scheduledSave;
    return (this.saving = this.scheduledSave = this.saving.catch(() => {}).then(async () => {
      this.scheduledSave = undefined;
      this.saveDeliveryState();
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(this.state)}\n`, { mode: 0o600 });
      await rename(tmp, this.file);
    }));
  }

  async post(endpoint, token, body, headers = {}, refusalKind = 'connection') {
    const res = await this.fetchImpl(`${BASE}${endpoint}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(30000), this.stopController.signal]), dispatcher: this.dispatcher,
    });
    if (!res.ok) throw isRefused(res.status) ? refusedError(refusalKind, res.status) : new Error(`Codex Remote relay ${endpoint}: HTTP ${res.status}`);
    return res.json();
  }

  invalidateEnrollment(expected) {
    if (this.state.enrollment && (!expected || this.state.enrollment === expected)) this.state.enrollment.expires_at = new Date(0).toISOString();
  }

  enroll({ reEnroll = false } = {}) {
    if (reEnroll && this.reEnrolling) return this.reEnrolling;
    if (!reEnroll && this.enrolling) return this.enrolling;
    const base = reEnroll ? (this.enrolling?.catch(() => {}) ?? Promise.resolve()) : Promise.resolve();
    const task = base.then(() => this.enrollOnce({ reEnroll })).finally(() => {
      if (this.reEnrolling === task) this.reEnrolling = undefined;
      if (this.enrolling === task) this.enrolling = undefined;
    });
    if (reEnroll) this.reEnrolling = task;
    return (this.enrolling = task);
  }

  async enrollOnce({ reEnroll = false } = {}) {
    const auth = await loadAuth(this.authPath), prev = this.state.enrollment, cur = reEnroll ? undefined : prev;
    if (cur && cur.accountId !== auth.accountId) throw new Error('Official login belongs to a different account.');
    if (cur && Date.parse(cur.expires_at) > this.now() + 5 * 60000) return cur;
    const headers = { 'chatgpt-account-id': auth.accountId, 'x-codex-installation-id': this.state.installationId, 'user-agent': `codex_cli_rs/${protocolMethods.version} (Mac OS; arm64)` };
    const enrollment = cur
      ? await this.post('server/refresh', auth.accessToken, { server_id: cur.server_id, installation_id: this.state.installationId }, headers, 'connection')
      : await this.post('server/enroll', auth.accessToken, { name: `${hostname()} · Pi`, os: process.platform, arch: process.arch, app_server_version: protocolMethods.version, installation_id: this.state.installationId }, headers, 'login');
    if (cur && (enrollment.server_id !== cur.server_id || enrollment.environment_id !== cur.environment_id)) throw new Error('Codex Remote refresh returned a different device');
    if (!enrollment.server_id || !enrollment.remote_control_token || !Number.isFinite(Date.parse(enrollment.expires_at))) throw new Error('Invalid Codex Remote enrollment response');
    const switched = reEnroll || (Boolean(prev) && prev.server_id !== enrollment.server_id);
    if (switched) this.wsRefusalRefreshed = false;
    this.state.enrollment = { ...enrollment, accountId: auth.accountId };
    await this.persist();
    if (switched) this.reconnect({ force: true });
    else if (this.wakeController) this.reconnect();
    return this.state.enrollment;
  }

  async pair() {
    let reEnrolled = false;
    const ensure = async allowRe => {
      try { return await this.enroll(); }
      catch (e) { if (!allowRe || !e.refused) throw e; reEnrolled = true; return this.enroll({ reEnroll: true }); }
    };
    let enrollment = await ensure(Boolean(this.state.enrollment)), result;
    for (let attempt = 0; ; attempt++) {
      try { result = await this.post('server/pair', enrollment.remote_control_token, { manual_code: true }); break; }
      catch (e) {
        if (attempt || !e.refused || reEnrolled) throw e;
        this.invalidateEnrollment(enrollment);
        enrollment = await ensure(true);
      }
    }
    if (result.server_id !== enrollment.server_id || result.environment_id !== enrollment.environment_id) throw new Error('Pairing returned a different device');
    const url = new URL('https://chatgpt.com/codex/pair');
    url.searchParams.set('pairing_code', result.pairing_code);
    return { url: url.toString(), pairingCode: result.pairing_code, manualCode: result.manual_pairing_code, expiresAt: result.expires_at };
  }

  async pairingStatus(pairingCode) {
    return { claimed: (await this.post('server/pair/status', (await this.enroll()).remote_control_token, { pairing_code: pairingCode })).claimed === true };
  }

  setStatus(status, error, category) {
    this.status = status; this.error = error?.message;
    this.onStatus({ status, category, code: error?.cause?.code ?? error?.code });
  }

  reconnect({ force = false } = {}) {
    if (this.stopController.signal.aborted) return;
    const stale = this.socket && this.socketEnrollment !== this.state.enrollment;
    if (this.status === 'connected' && (!force || !stale)) return;
    this.reconnectRequested = true; this.wsRefusalRefreshed = false;
    if (force && stale) this.socket.readyState === WebSocket.OPEN ? this.socket.close() : this.socket.terminate();
    if (this.wakeController) { this.status = 'connecting'; this.error = undefined; this.wakeController.abort(); }
  }

  async run() {
    let retry = 1000;
    while (!this.stopController.signal.aborted) {
      let category = 'enrollment', waitMs = retry, used;
      try {
        this.setStatus('connecting');
        used = await this.enroll();
        category = 'websocket';
        await this.connect(used);
        retry = waitMs = 1000; this.wsRefusalRefreshed = false;
      } catch (e) {
        if (this.stopController.signal.aborted) break;
        this.setStatus('disconnected', e, category);
        if (e.refused) {
          if (category === 'websocket' && !this.wsRefusalRefreshed) { this.invalidateEnrollment(used); this.wsRefusalRefreshed = true; }
          else waitMs = REFUSED_RETRY_MS;
        }
      }
      if (this.reconnectRequested) { this.reconnectRequested = false; retry = 1000; this.wsRefusalRefreshed = false; continue; }
      const wake = (this.wakeController = new AbortController());
      try { await this.wait(waitMs, undefined, { signal: AbortSignal.any([this.stopController.signal, wake.signal]) }); }
      catch { if (this.stopController.signal.aborted) break; this.reconnectRequested = false; retry = 1000; this.wsRefusalRefreshed = false; continue; }
      finally { if (this.wakeController === wake) this.wakeController = undefined; }
      if (waitMs !== REFUSED_RETRY_MS) retry = Math.min(retry * 2, 30000);
    }
    this.setStatus('stopped');
  }

  async connect(enrollment) {
    const headers = {
      authorization: `Bearer ${enrollment.remote_control_token}`, 'x-codex-server-id': enrollment.server_id,
      'x-codex-installation-id': this.state.installationId, 'x-codex-name': Buffer.from(`${hostname()} · Pi`).toString('base64'),
      'x-codex-protocol-version': '3', ...(this.cursor ? { 'x-codex-subscribe-cursor': this.cursor } : {}),
    };
    const socket = (this.socket = this.socketFactory(BASE.replace('https:', 'wss:') + 'server', { headers, maxPayload: MAX_MESSAGE }));
    this.socketEnrollment = enrollment;
    await new Promise((res, rej) => {
      let open = false, heartbeat, closeCat = 'websocket';
      const beatTimeout = () => { closeCat = 'heartbeat-timeout'; socket.terminate(); };
      let deadline = setTimeout(() => { closeCat = 'connect-timeout'; socket.terminate(); rej(new Error('Codex Remote connection timed out')); }, 30000);
      socket.on('open', () => {
        open = true; clearTimeout(deadline);
        if (this.state.enrollment && this.state.enrollment !== enrollment) return socket.close();
        this.reconnectRequested = false; this.setStatus('connected');
        for (const frames of this.pending.values()) for (const f of frames) this.sendFrame(f);
        heartbeat = setInterval(() => socket.ping(), 20000);
        deadline = setTimeout(beatTimeout, 60000);
      });
      socket.on('pong', () => { clearTimeout(deadline); deadline = setTimeout(beatTimeout, 60000); });
      socket.on('message', bytes => {
        const task = Promise.resolve().then(() => this.receive(JSON.parse(bytes.toString()))).catch(e => { this.setStatus('disconnected', e, 'receive'); socket.close(); });
        this.tasks.add(task); task.finally(() => this.tasks.delete(task));
      });
      socket.on('unexpected-response', (_req, r) => { clearTimeout(deadline); rej(isRefused(r.statusCode) ? refusedError('connection', r.statusCode) : new Error(`Unexpected server response: ${r.statusCode}`)); r.resume?.(); socket.terminate(); });
      socket.on('error', rej);
      socket.on('close', closeCode => {
        clearInterval(heartbeat); clearTimeout(deadline);
        if (this.socket === socket) this.socket = this.socketEnrollment = undefined;
        this.onStatus({ status: 'socket closed', category: this.closing ? 'shutdown' : closeCat, closeCode });
        open ? res() : rej(new Error('Codex Remote closed before connecting'));
      });
    });
  }

  sendFrame(f) { if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(f)); }
  frameSize(f) { return this.frameSizes.get(f) ?? this.frameSizes.set(f, Buffer.byteLength(JSON.stringify(f))).get(f); }

  putPending(id, frames) {
    for (const f of this.pending.get(id) ?? []) this.pendingBytes -= this.frameSize(f);
    const key = id.slice(0, id.lastIndexOf('\0'));
    if (!frames?.length) {
      this.pending.delete(id);
      const ids = this.pendingByStream.get(key);
      ids?.delete(id);
      if (ids?.size === 0) this.pendingByStream.delete(key);
      return;
    }
    this.pending.set(id, frames);
    for (const f of frames) this.pendingBytes += this.frameSize(f);
    if (!this.pendingByStream.has(key)) {
      this.pendingByStream.set(key, new Set());
      if (!this.streamHeard.has(key)) this.streamHeard.set(key, this.now());
    }
    this.pendingByStream.get(key).add(id);
  }

  deleteStreamPending(key) { for (const id of [...this.pendingByStream.get(key) ?? []]) this.putPending(id, null); }

  expirePending() {
    const now = this.now();
    for (const key of [...this.pendingByStream.keys()]) {
      const used = this.clients.has(key) || this.incoming.has(key);
      const heard = Math.max(this.streamHeard.get(key) ?? 0, used ? this.clientHeard.get(key.slice(0, key.indexOf('\0'))) ?? 0 : 0);
      if (now - heard >= STREAM_IDLE_MS) this.deleteStreamPending(key);
    }
    for (const m of [this.streamHeard, this.clientHeard]) for (const [k, t] of m) if (now - t >= STREAM_IDLE_MS) m.delete(k);
  }

  emit(clientId, streamId, message) { return this.emitEvent(clientId, streamId, { type: 'server_message', message }); }

  emitEvent(clientId, streamId, event) {
    const key = `${clientId}\0${streamId}`, seq = (this.sequences.get(key) || 0) + 1;
    const bytes = Buffer.from(JSON.stringify(event.message ?? event));
    if (bytes.length > MAX_MESSAGE) throw new Error('Codex Remote result exceeds 100 MiB');
    const base = { client_id: clientId, stream_id: streamId, seq_id: seq }, count = Math.ceil(bytes.length / CHUNK_SIZE);
    const frames = bytes.length <= CHUNK_SIZE ? [{ ...base, ...event }] : Array.from({ length: count }, (_, i) => ({
      ...base, type: 'server_message_chunk', segment_id: i, segment_count: count, message_size_bytes: bytes.length,
      message_chunk_base64: bytes.subarray(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).toString('base64'),
    }));
    if (this.pendingBytes + frames.reduce((t, f) => t + this.frameSize(f), 0) > MAX_MESSAGE) throw new Error('Codex Remote acknowledgement backlog exceeds 100 MiB; reconnect the phone');
    this.sequences.set(key, seq);
    this.putPending(`${key}\0${seq}`, frames);
    return this.persist().then(() => { for (const f of frames) this.sendFrame(f); }).catch(e => { this.setStatus('disconnected', e, 'delivery'); this.socket?.close(); });
  }

  assembleChunk(key, seq, { segment_count: count, segment_id: segId, message_size_bytes: size, message_chunk_base64: chunk }) {
    if (!Number.isInteger(count) || count < 1 || count > 1024 || !Number.isInteger(segId) || segId < 0 || segId >= count || !Number.isSafeInteger(size) || size < 1 || size > MAX_MESSAGE || typeof chunk !== 'string') throw new Error('Invalid Codex Remote chunk');
    const id = `${key}\0${seq}`;
    if (!this.chunks.has(id) && this.chunks.size >= 16) throw new Error('Too many incomplete Codex Remote messages');
    const a = this.chunks.get(id) || { parts: Array(count).fill(undefined), size, bytes: 0, receivedCount: 0 };
    if (a.parts.length !== count || a.size !== size) throw new Error('Codex Remote chunk metadata changed');
    const part = Buffer.from(chunk, 'base64');
    let used = 0;
    for (const item of this.chunks.values()) used += item.bytes;
    if (used + part.length - (a.parts[segId]?.length || 0) > MAX_MESSAGE) throw new Error('Codex Remote chunk backlog exceeds 100 MiB');
    if (a.parts[segId] && !a.parts[segId].equals(part)) throw new Error('Codex Remote chunk content changed');
    if (a.parts[segId] === undefined) { a.bytes += part.length; a.receivedCount++; }
    a.parts[segId] = part;
    this.chunks.set(id, a);
    if (a.receivedCount !== count) return;
    this.chunks.delete(id);
    const bytes = Buffer.concat(a.parts);
    if (bytes.length !== size) throw new Error('Codex Remote chunk size mismatch');
    return JSON.parse(bytes.toString());
  }

  async receive(env) {
    if (this.closing) return;
    const { client_id: clientId, stream_id: streamId, seq_id: seq } = env;
    if (typeof clientId !== 'string' || !clientId || clientId.includes('\0')) throw new Error('Invalid Codex Remote client');
    const key = `${clientId}\0${streamId}`;
    if (!streamId) this.clientHeard.set(clientId, this.now());
    else if (this.clients.has(key) || this.incoming.has(key) || this.pendingByStream.has(key)) this.streamHeard.set(key, this.now());
    if (env.type === 'ping') return this.emitEvent(clientId, streamId || randomUUID(), { type: 'pong', status: this.clients.has(key) ? 'active' : 'unknown' });
    if (env.type === 'client_closed' && !streamId) {
      const keys = new Set([...this.clients.keys(), ...this.incoming.keys(), ...this.sequences.keys(), ...this.chunks.keys()].map(k => k.split('\0').slice(0, 2).join('\0')));
      for (const k of keys) if (k.startsWith(`${clientId}\0`)) this.closeClient(k);
      for (const k of [...this.pendingByStream.keys()]) if (k.startsWith(`${clientId}\0`)) this.deleteStreamPending(k);
      this.clientHeard.delete(clientId); this.saveDeliveryState();
      return this.persist();
    }
    if (typeof streamId !== 'string' || !streamId || streamId.includes('\0')) throw new Error('Codex Remote message has no valid stream ID');
    if (['ack', 'client_message', 'client_message_chunk'].includes(env.type) && (!Number.isSafeInteger(seq) || seq < 0)) throw new Error('Invalid Codex Remote sequence ID');
    if (env.type === 'ack') {
      if (env.segment_id !== undefined && (!Number.isInteger(env.segment_id) || env.segment_id < 0)) throw new Error('Invalid Codex Remote acknowledgement');
      if (seq > (this.sequences.get(key) ?? 0)) return;
      const ids = this.pendingByStream.get(key);
      for (const id of ids ?? []) {
        const frames = this.pending.get(id);
        if (frames[0].seq_id > seq) { if (this.unorderedPending.has(ids)) continue; break; }
        this.putPending(id, env.segment_id === undefined || frames[0].seq_id < seq ? null : frames.filter(f => f.segment_id !== env.segment_id));
      }
      return;
    }
    if (this.closedStreams.has(key)) return;
    if (env.type === 'client_closed') { this.closeClient(key); this.deleteStreamPending(key); this.saveDeliveryState(); return this.persist(); }
    if (env.type === 'client_message_chunk') {
      const msg = this.assembleChunk(key, seq, env);
      if (msg === undefined) return;
      env = { ...env, type: 'client_message', message: msg };
    }
    if (env.type !== 'client_message') throw new Error(`Unsupported Codex Remote envelope: ${env.type}`);
    if (!env.message || typeof env.message !== 'object' || Array.isArray(env.message)) throw new Error('Invalid Codex Remote message');
    const duplicate = this.received.get(key)?.has(seq) || seq <= (this.incoming.get(key) ?? -1) - 1024;
    let client = this.clients.get(key);
    if (!client) {
      client = { closed: false };
      client.emit = msg => {
        if (client.closed) return;
        try { return this.emit(clientId, streamId, msg); }
        catch (e) { this.runtimeReceived.get(key)?.clear(); this.setStatus('disconnected', e, 'send'); this.socket?.close(); }
      };
      this.clients.set(key, client);
    }
    if (duplicate) {
      if (!this.runtimeReceived.get(key)?.has(seq) && env.message.id != null) {
        await client.emit({ id: env.message.id, error: { code: -32000, message: 'Codex Remote restarted before answering this request. It may have run; reopen the thread before retrying.' } });
      }
      return;
    }
    const prevHighest = this.incoming.get(key), highest = Math.max(seq, prevHighest ?? -1);
    this.incoming.set(key, highest);
    for (const map of [this.received, this.runtimeReceived]) {
      const set = map.get(key) ?? map.set(key, new Set()).get(key);
      set.add(seq);
      if (highest > (prevHighest ?? -1)) {
        if (prevHighest !== undefined && highest === prevHighest + 1) set.delete(highest - 1024);
        else if (highest >= 1024) for (const v of set) if (v <= highest - 1024) set.delete(v);
      }
    }
    if (env.cursor) this.state.cursor = this.cursor = env.cursor;
    await this.persist();
    if (!client.closed) { await this.handle(env.message, client.emit); await this.saving; }
  }

  saveDeliveryState() {
    if (this.closing) return;
    this.state.incoming = Object.fromEntries(this.incoming);
    this.state.received = Object.fromEntries([...this.received].map(([k, v]) => [k, [...v]]));
    this.state.sequences = Object.fromEntries(this.sequences);
    this.state.closedStreams = [...this.closedStreams];
  }

  pruneClosedStreams() {
    for (const key of this.closedStreams) {
      if (this.closedStreams.size <= MAX_CLOSED_STREAMS) break;
      this.closedStreams.delete(key);
      const ids = this.pendingByStream.get(key);
      if (ids) this.unorderedPending.add(ids);
      this.sequences.delete(key);
    }
  }

  closeClient(key) {
    this.closedStreams.delete(key); this.closedStreams.add(key); this.pruneClosedStreams();
    const client = this.clients.get(key);
    if (client) { client.closed = true; this.disconnect(client.emit); this.clients.delete(key); }
    this.incoming.delete(key); this.received.delete(key); this.runtimeReceived.delete(key); this.streamHeard.delete(key);
    for (const id of this.chunks.keys()) if (id.startsWith(`${key}\0`)) this.chunks.delete(id);
  }

  async close() {
    clearInterval(this.sweep);
    this.saveDeliveryState();
    this.closing = true;
    for (const key of this.clients.keys()) this.closeClient(key);
    this.stopController.abort();
    this.socket?.close();
    if (this.socket) { const s = this.socket; setTimeout(() => s.terminate(), 1000).unref(); }
    await Promise.allSettled(this.tasks);
    await this.saving;
    await this.dispatcher.destroy();
  }
}
