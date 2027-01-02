import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';

async function sessionPath(file) {
  try { return { path: await realpath(file), exists: true }; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const parent = await realpath(dirname(resolve(file))).catch(e => { if (e.code === 'ENOENT') return dirname(resolve(file)); throw e; });
  return { path: resolve(parent, basename(file)), exists: false };
}

const refreshCmds = new Set(['fork', 'clone', 'switch_session', 'new_session', 'set_model', 'set_thinking_level', 'set_session_name']);
const countedRoles = new Set(['user', 'assistant', 'toolResult', 'custom', 'system']);
const compactionAware = new Set(['prompt', 'compact']);
const stateFlags = { agent_start: ['isStreaming', true], agent_settled: ['isStreaming', false], compaction_start: ['isCompacting', true], compaction_end: ['isCompacting', false] };
const missingError = file => new Error(`Pi session history is no longer on disk: ${file}. Refresh the history list; restore the file locally before retrying if needed.`);

export class RpcSession {
  constructor(child, { cwd, ephemeral = false, requestTimeoutMs, compactionTimeoutMs = 15 * 60_000, shutdownTimeoutMs, onState, onClose }) {
    Object.assign(this, {
      child, cwd, ephemeral, state: {}, compacting: false, initializing: true, pending: new Map(), listeners: new Set(),
      nextId: 0, eventSeq: 0, eventSeqAt: new WeakMap(), messageEnds: 0, messageEndsAt: new WeakMap(), requestTimeoutMs, compactionTimeoutMs, shutdownTimeoutMs, onState, stderr: '',
    });
    let fragments = [];
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      let start = 0, idx;
      while ((idx = chunk.indexOf('\n', start)) !== -1) {
        fragments.push(chunk.slice(start, idx));
        const line = fragments.join('').replace(/\r$/, '');
        fragments = []; start = idx + 1;
        if (!line) continue;
        try { this.receive(JSON.parse(line)); }
        catch (e) { this.fail(new Error(`Invalid output from Pi: ${e.message}`)); child.kill('SIGTERM'); }
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4000); });
    child.stdin.on('error', e => this.fail(e));
    child.on('error', e => this.fail(e));
    this.exited = new Promise(done => child.once('close', (code, signal) => {
      this.fail(new Error(`Pi exited (${signal || code})${this.stderr ? `: ${this.stderr.trim()}` : '.'}`));
      onClose(this);
      for (const l of this.listeners) l({ type: 'process_exit', code, signal, error: this.failure.message });
      this.listeners.clear();
      done();
    }));
  }

  get id() { return this.state.sessionId; }
  get sessionFile() { return this.state.sessionFile; }
  onEvent(l) { this.listeners.add(l); return () => this.listeners.delete(l); }

  receive(r) {
    if (r.type === 'extension_ui_request') {
      if (r.method === 'setStatus' && r.statusKey === 'codex-remote-model-scope') { this.modelScope = JSON.parse(r.statusText); return; }
      if (r.method === 'setStatus' && r.statusKey === 'codex-remote-thinking') { this.thinkingSettings = JSON.parse(r.statusText); return; }
      if ((this.initializing || !this.listeners.size) && ['select', 'confirm', 'input', 'editor'].includes(r.method)) {
        this.startupDialog = r;
        const title = String(r.title ?? r.method).replace(/\s+/g, ' ').trim();
        this.startupError = new Error(`Pi is waiting for input in ${JSON.stringify(this.cwd)}: ${JSON.stringify(title.length > 240 ? `${title.slice(0, 240)}…` : title)}. Open Pi in that workspace on the machine running Pi, answer and save your choice, then retry.`);
        this.send({ type: 'extension_ui_response', id: r.id, cancelled: true }).then(() => this.fail(this.startupError), e => this.fail(e));
        return;
      }
    }
    if (r.type === 'response') {
      const p = this.pending.get(r.id);
      if (!p) return;
      this.pending.delete(r.id); clearTimeout(p.timer);
      if (r.success) {
        if (p.type === 'get_state') this.state = r.data;
        if (r.data && typeof r.data === 'object') {
          this.messageEndsAt.set(r.data, this.messageEnds);
          this.eventSeqAt.set(r.data, this.eventSeq);
        }
        p.resolve(r.data);
      } else {
        p.reject(new Error(r.error || `Pi could not run ${r.command}`));
        for (const l of this.listeners) l({ type: 'request_failed', command: r.command });
      }
      return;
    }
    this.eventSeq++;
    if (r.type === 'message_end' && countedRoles.has(r.message?.role)) this.messageEnds++;
    if (stateFlags[r.type]) this.state[stateFlags[r.type][0]] = stateFlags[r.type][1];
    else if (r.type === 'session_info_changed') this.state.sessionName = r.name;
    else if (r.type === 'thinking_level_changed') this.state.thinkingLevel = r.level;
    if (r.type === 'compaction_start' || r.type === 'compaction_end') {
      const compacting = this.compacting = r.type === 'compaction_start';
      for (const p of this.pending.values()) {
        if (!compactionAware.has(p.type) || p.compacting === compacting) continue;
        p.compacting = compacting;
        this.arm(p, compacting ? Math.max(p.timeoutMs, this.compactionTimeoutMs) : p.timeoutMs);
      }
    }
    for (const l of this.listeners) l(r);
  }

  fail(error) {
    this.failure ||= error;
    for (const r of this.pending.values()) { clearTimeout(r.timer); r.reject(this.failure); }
    this.pending.clear();
    void this.close();
  }

  send(record) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing) return Promise.reject(new Error('Pi for this session is shutting down. Try again once it has stopped.'));
    return new Promise((res, rej) => this.child.stdin.write(`${JSON.stringify(record)}\n`, e => e ? (this.fail(e), rej(e)) : res()));
  }

  async request(type, params = {}, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (this.failure) throw this.failure;
    if (this.closing) throw new Error('Pi for this session is shutting down. Try again once it has stopped.');
    const id = params.id ?? `remote-${++this.nextId}`;
    const data = await new Promise((res, rej) => {
      const p = { type, resolve: res, reject: rej, timeoutMs, compacting: compactionAware.has(type) && this.compacting };
      this.pending.set(id, p);
      this.arm(p, p.compacting ? Math.max(timeoutMs, this.compactionTimeoutMs) : timeoutMs);
      this.send({ ...params, id, type }).catch(e => this.fail(e));
    });
    if (type === 'get_state') await this.onState(this);
    else if (refreshCmds.has(type) && !data?.cancelled) await this.refresh();
    return data;
  }

  arm(p, ms) {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => { this.fail(new Error('Pi did not respond in time. The action may have run; check the thread before retrying.')); void this.close(); }, ms);
  }

  refresh() { return this.request('get_state'); }
  close() { return (this.closing ||= Promise.resolve().then(() => this.stop())); }

  async stop() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return this.exited;
    this.fail(new Error('Pi for this session stopped.'));
    this.child.stdin.end();
    const term = setTimeout(() => this.child.kill('SIGTERM'), this.shutdownTimeoutMs);
    const kill = setTimeout(() => this.child.kill('SIGKILL'), this.shutdownTimeoutMs + 1000);
    try { await this.exited; } finally { clearTimeout(term); clearTimeout(kill); }
  }
}

export class Sessions {
  constructor({ command = 'pi', args = [], hosted, requestTimeoutMs = 120000, compactionTimeoutMs, shutdownTimeoutMs = 5000 } = {}) {
    Object.assign(this, { command, args, hosted, requestTimeoutMs, compactionTimeoutMs, shutdownTimeoutMs, paths: new Map(), aliases: new Map(), persistedPaths: new Map(), opening: new Map(), sessions: new Set() });
  }

  async open(options = {}) {
    if (this.closed) throw new Error('Codex Remote sessions are closed');
    const path = options.sessionFile && await sessionPath(options.sessionFile);
    const reqPath = options.sessionFile && resolve(options.sessionFile);
    const key = path?.exists ? path.path : this.aliases.get(reqPath) ?? path?.path;
    if (key && this.paths.has(key)) {
      const cached = this.paths.get(key), exists = path.exists || (key !== path.path && (await sessionPath(key)).exists);
      if (cached.failure || cached.closing) throw new Error('Pi for this session is shutting down. Refresh the list and retry once it has stopped.');
      this.aliases.set(reqPath, key);
      if (!cached.ephemeral && exists) this.persistedPaths.set(key, cached);
      if (this.persistedPaths.get(key) === cached && !exists) {
        if (cached.state.isStreaming || cached.state.isCompacting) throw new Error("This session's file was removed while Pi was still running it. Wait until it is idle, then refresh the list; restore the file to keep using it.");
        await this.closeMissing(cached, key);
      }
      return cached;
    }
    if (key && this.opening.has(key)) { const rpc = await this.opening.get(key); this.aliases.set(reqPath, key); return rpc; }
    if (key && !path.exists) throw missingError(key);
    const opening = this.start({ ...options, sessionFile: key });
    if (key) this.opening.set(key, opening);
    try { const rpc = await opening; if (key) this.aliases.set(reqPath, key); return rpc; }
    finally { if (key) this.opening.delete(key); }
  }

  async closeMissing(rpc, file) { const e = missingError(file); rpc.fail(e); await rpc.close(); throw e; }

  /**
   * `sessionDir` keeps the session out of Pi's own, removed when it closes if `ephemeral`; `appendSystemPrompt` adds to
   * Pi's system prompt; `plain` runs Pi itself, not in a pi-agents host.
   */
  async start({ cwd = process.cwd(), sessionFile, forkFrom, model, effort, ephemeral = false, sessionDir, appendSystemPrompt, plain = false } = {}) {
    const host = this.hosted && !ephemeral && !plain;
    const args = [...(host ? this.hosted.args ?? [] : this.args), '--mode', 'rpc',
      ...(ephemeral && !sessionDir ? ['--no-session'] : []), ...(sessionDir ? ['--session-dir', sessionDir] : []),
      ...(sessionFile ? ['--session', sessionFile] : []), ...(forkFrom ? ['--fork', forkFrom] : []),
      ...(appendSystemPrompt ? ['--append-system-prompt', appendSystemPrompt] : []),
      ...(model ? ['--model', typeof model === 'string' ? model : `${model.provider}/${model.modelId ?? model.id}`] : []), ...(effort ? ['--thinking', effort] : [])];
    const child = spawn(host ? this.hosted.command : this.command, args, {
      cwd: resolve(cwd), env: host ? process.env : { ...process.env, PI_OFFLINE: '1', PI_CODEX_REMOTE_RPC: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const drop = (m, rpc) => { for (const [k, v] of m) if (v === rpc) m.delete(k); };
    const session = new RpcSession(child, {
      cwd: resolve(cwd), ephemeral, requestTimeoutMs: this.requestTimeoutMs, compactionTimeoutMs: this.compactionTimeoutMs, shutdownTimeoutMs: this.shutdownTimeoutMs,
      onState: async rpc => {
        drop(this.paths, rpc);
        if (!rpc.sessionFile) return;
        const { path: file, exists } = await sessionPath(rpc.sessionFile);
        if (this.persistedPaths.get(file) === rpc && !exists && !rpc.state.isStreaming && !rpc.state.isCompacting) await this.closeMissing(rpc, file);
        const existing = this.paths.get(file);
        if (existing && existing !== rpc) throw new Error(`Pi Session is already open: ${rpc.id}`);
        this.paths.set(file, rpc);
        if (!ephemeral && exists) this.persistedPaths.set(file, rpc);
      },
      onClose: rpc => {
        if (ephemeral && sessionDir) try { rmSync(sessionDir, { recursive: true, force: true }); } catch (e) { console.error(`${new Date().toISOString()} could not remove a Side Chat session folder: ${e.code ?? 'error'}`); }
        this.sessions.delete(rpc); drop(this.paths, rpc); drop(this.persistedPaths, rpc);
        for (const [alias, file] of this.aliases) if (!this.paths.has(file)) this.aliases.delete(alias);
      },
    });
    session.hosted = host;
    this.sessions.add(session);
    try {
      await session.refresh();
      if (session.startupError) throw session.startupError;
      session.initializing = false;
      if (this.closed) throw new Error('Codex Remote sessions are closed');
      return session;
    } catch (e) { await session.close(); throw e; }
  }

  /** Closes every session; `detached` tells their ends from failures. */
  async close() { this.closed = true; await Promise.allSettled([...this.sessions].map(s => { s.detached = true; return s.close(); })); }
}
