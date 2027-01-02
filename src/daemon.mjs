import { createServer, createConnection } from 'node:net';
import { accessSync, constants, existsSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { open, readFile, readdir, mkdir, unlink, chmod, rename, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, posix, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Remote, remotePaths } from './remote.mjs';
import { Sessions } from './sessions.mjs';
import { templateOf } from './error-templates.mjs';
import { Protocol } from './protocol.mjs';
import { spawnRuns } from './handlers/process.mjs';

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ignoreMissing = e => { if (e.code !== 'ENOENT') throw e; };
const executableFile = p => { try { accessSync(p, constants.X_OK); return statSync(p).isFile(); } catch { return false; } };

export const paths = () => {
  const { state } = remotePaths();
  return { state, socket: join(state, 'control.sock'), enabled: join(state, 'enabled'), log: join(state, 'daemon.log') };
};

export async function setEnabled(enabled, p = paths()) {
  if (!enabled) return unlink(p.enabled).catch(ignoreMissing);
  await mkdir(p.state, { recursive: true, mode: 0o700 });
  await writeFile(p.enabled, '', { mode: 0o600 });
}

export async function acquireLock(dir, pid = process.pid) {
  const own = join(dir, `daemon.${pid}.lock`);
  const alive = p => { try { process.kill(p, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  for (let i = 0; i < 20; i++) {
    await writeFile(own, '', { flag: 'wx', mode: 0o600 });
    let held = false;
    for (const name of await readdir(dir)) {
      const other = name === 'daemon.lock' ? Number(await readFile(join(dir, name), 'utf8').catch(() => '')) : Number(/^daemon\.(\d+)\.lock$/.exec(name)?.[1]);
      if (!other || other === pid) continue;
      if (alive(other)) held = true;
      else await unlink(join(dir, name)).catch(ignoreMissing);
    }
    if (!held) return () => { try { unlinkSync(own); } catch (e) { ignoreMissing(e); } };
    await unlink(own);
    await delay(5 + Math.random() * 20);
  }
  throw new Error('Codex Remote daemon is already running');
}

export async function codeVersion(dir = root) {
  return existsSync(join(dir, '.git'))
    ? (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir, timeout: 10_000 })).stdout.trim()
    : JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version;
}

/** A response's log line; a refusal the App expects, as of optional visualization setup, is no error. */
/**
 * The kind of place a file request names, for the log: which part of the state directory, how deep in the visualization
 * folders, the App's workspaces, or elsewhere; never the path itself.
 */
export function pathKind(path, { stateDir, home }) {
  if (typeof path !== 'string') return;
  if (!path.startsWith('/')) return 'relative';
  // A path in another shape than its normal one, a single trailing slash aside, is not placed by its segments.
  if (posix.normalize(path) !== path) return 'unnormalized';
  const slash = path.length > 1 && path.endsWith('/') ? '/' : '', parts = path.split('/').filter(Boolean);
  const under = root => { const r = root.split('/').filter(Boolean); return r.every((x, i) => parts[i] === x) ? parts.slice(r.length) : undefined; };
  const inState = under(stateDir), inWorkspaces = under(`${home}/.codex-workspaces`);
  if (inState) {
    if (!inState.length) return `state${slash}`;
    if (inState[0] === 'visualizations') return `vis/${inState.length}${slash}`;
    return `state/${/^[a-z][a-z0-9._-]{0,39}$/.test(inState[0]) ? inState[0] : 'other'}`;
  }
  if (inWorkspaces) return `workspaces/${inWorkspaces.length}${slash}`;
  if (under(`${home}/.codex`)) return 'dot-codex';
  return 'other';
}

// A method for the log: as the App names one, or `other`, so that a request cannot write a line of its own.
export const logMethod = m => (typeof m === 'string' && /^[A-Za-z0-9_./-]{1,80}$/.test(m) ? m : 'other');

// Should the sources not read, the line keeps the code alone.
const errorTemplate = message => { try { return templateOf(message); } catch { return undefined; } };

export function responseLine(req, err, res, places) {
  const tid = req.params?.threadId ?? res?.thread?.id;
  // Of an error's message, whatever its code, only the fixed text of the Codex Remote or Pi error it is, up to the first
  // value it names (a path, ID, or what a request or conversation holds), and nothing of one that is none. One with a
  // reason of Codex Remote's keeps none: the reason says it, and a file request's kind of path stands in for the path.
  const code = err?.code ?? -32000, template = err && !err.reason ? errorTemplate(String(err.message)) : undefined;
  // On one line.
  const outcome = !err ? 'ok' : err.expected ? 'refused' : `error:${code}${template ? ` ${template.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')}` : ''}`;
  const file = req.method === 'fs/copy' ? req.params?.sourcePath : String(req.method).startsWith('fs/') ? req.params?.path
    : req.method === 'process/spawn' && req.params?.command?.[0] === 'cat' ? req.params.command[1] : undefined;
  const kind = places && file !== undefined ? pathKind(file, places) : undefined;
  // A git spawn, by its subcommand alone, when it is a plain word.
  const c = req.method === 'process/spawn' && Array.isArray(req.params?.command) && req.params.command[0] === 'git' ? req.params.command : undefined;
  let at = 1; while (c?.[at] === '-c') at += 2;
  const git = c ? ` git:${/^[a-z][a-z-]{0,23}$/.test(c[at] ?? '') ? c[at] : 'other'}` : '';
  return `${new Date().toISOString()} ${logMethod(req.method)} ${outcome}${typeof tid === 'string' && /^[0-9a-f-]{36}$/i.test(tid) ? ` thread:${tid}` : ''}${err?.reason ? ` reason:${err.reason}` : ''}${kind ? ` path:${kind}` : ''}${git}`;
}

export function createRetirement({ initial, current = codeVersion, runtimeExists = () => existsSync(process.execPath), idle, loads, handover, log = () => {}, intervalMs = 1000 }) {
  // `missing`: the target stands for a runtime that went away, not for a Pi's request; such a target goes when the
  // runtime is back, and its failed check rejects no code.
  const rejected = new Set();
  // `generation` counts every change of target, so a check that awaited across one discards what it read.
  let target, missing = false, checking = false, generation = 0;
  const set = (v, isMissing) => { target = v; missing = isMissing; generation++; };
  const stale = v => v === initial || rejected.has(v);
  const check = async () => {
    if (checking || !idle()) return;
    checking = true;
    try {
      if (target === undefined) {
        if (runtimeExists()) return;
        const v = await current();
        if (target !== undefined) return;
        set(v, true);
      } else {
        if (missing && runtimeExists()) { set(undefined, false); return; }
        // Code that lands while the daemon waits becomes the update, unless a Pi asked for it and it is the running or a
        // rejected version.
        const was = generation, v = await current();
        if (generation !== was) return;
        if (v !== target) set(!missing && stale(v) ? undefined : v, missing);
        if (target === undefined) return;
      }
      if (!idle()) return;
      const checked = target, was = generation, ok = await loads();
      if (await current() !== checked || generation !== was) return;
      if (missing && runtimeExists()) set(undefined, false);
      // A check that could not start Node says nothing of the code: it stays pending.
      else if (ok === undefined) return;
      else if (!ok) {
        if (!missing) { if (!rejected.has(target)) log('updated code does not load; keeping the running daemon'); rejected.add(target); }
        set(undefined, false);
      } else if (idle()) { clearInterval(timer); handover(); }
    } finally { checking = false; }
  };
  const timer = setInterval(() => void check().catch(e => log(`update check failed: ${e.message}`)), intervalMs).unref();
  const request = async version => {
    // A Pi's request for other code than the pending update replaces it, and makes a runtime-only target its own; one
    // for the pending update reaffirms it against reads made before.
    if (stale(version) || await current() !== version || stale(version)) return false;
    if (version === target && !missing) { generation++; return false; }
    set(version, false);
    log('code updated; handing over to a new daemon once idle');
    return true;
  };
  /** Whether the daemon waits to hand over to this code. */
  request.pending = version => version === target && !missing;
  return request;
}

export function nodeCommand(executable = process.execPath, path = process.env.PATH ?? '') {
  const missing = !existsSync(executable);
  for (const dir of path.split(delimiter)) {
    const c = resolve(dir, 'node');
    try { if (executableFile(c) && (missing || realpathSync(c) === realpathSync(executable))) return c; } catch {}
  }
  return executable;
}

export const hasPiAgents = (path = process.env.PATH ?? '') => path.split(delimiter).some(d => executableFile(resolve(d, 'pi-agents')));

/** Whether the code on disk loads; undefined when Node could not start or finish to tell. */
const loads = () => new Promise(res => {
  const child = spawn(nodeCommand(), [fileURLToPath(import.meta.url), '--check'], { stdio: 'ignore' });
  child.on('error', () => res(undefined));
  // A probe the system stopped tells nothing either.
  child.on('exit', (code, signal) => res(signal ? undefined : code === 0));
});

export function readLine(socket, onLine, limit = Infinity) {
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', text => {
    if ((buf += text).length > limit) return socket.destroy();
    const end = buf.indexOf('\n');
    if (end >= 0) { socket.removeAllListeners('data'); onLine(buf.slice(0, end)); }
  });
}

export function control(action, p = paths(), params = {}) {
  return new Promise((res, rej) => {
    const socket = createConnection(p.socket);
    const timer = setTimeout(() => { socket.destroy(); rej(new Error(`Codex Remote did not respond in time. See ${p.log}`)); }, action === 'pair' ? 180000 : 35000);
    let answered = false;
    socket.on('connect', () => socket.write(`${JSON.stringify({ ...params, action })}\n`));
    readLine(socket, line => {
      answered = true;
      try { const r = JSON.parse(line); r.error ? rej(new Error(r.error)) : res(r.result); } catch (e) { rej(e); }
      socket.end();
    });
    socket.on('error', rej);
    socket.on('close', () => { clearTimeout(timer); if (!answered) rej(new Error(`Codex Remote closed without responding. See ${p.log}`)); });
  });
}

export async function start({ auto = false, shouldStart = () => true } = {}) {
  const p = paths();
  const tryStatus = (params = {}) => control('status', p, params).catch(e => { if (!['ENOENT', 'ECONNREFUSED'].includes(e.code)) throw e; });
  const existing = await tryStatus(auto ? {} : { reconnect: true });
  if (existing) return existing;
  await mkdir(p.state, { recursive: true, mode: 0o700 });
  if ((await stat(p.log).catch(() => undefined))?.size > 10 * 1024 * 1024) await rename(p.log, `${p.log}.1`).catch(ignoreMissing);
  const log = await open(p.log, 'a', 0o600);
  let spawnError;
  try {
    if ((auto && !existsSync(p.enabled)) || !shouldStart()) return;
    const child = spawn(nodeCommand(), [fileURLToPath(import.meta.url), '--daemon', ...(auto ? ['--auto-start'] : [])], {
      cwd: process.env.HOME, env: process.env, detached: true, stdio: ['ignore', log.fd, log.fd],
    });
    child.on('error', e => { spawnError = e; });
    child.unref();
  } finally { await log.close(); }
  for (let i = 0; i < 350; i++) {
    if (spawnError) throw spawnError;
    await delay(100);
    if ((auto && !existsSync(p.enabled)) || !shouldStart()) return;
    const status = await tryStatus();
    if (status) return status;
  }
  throw Object.assign(new Error(`Codex Remote did not start. See ${p.log}`), { code: 'START_TIMEOUT' });
}

export async function serve({ auto = false } = {}) {
  const p = paths();
  await mkdir(p.state, { recursive: true, mode: 0o700 });
  await chmod(p.state, 0o700);
  const releaseLock = await acquireLock(p.state);
  const code = await codeVersion(), hosted = hasPiAgents();
  const log = msg => console.error(`${new Date().toISOString()} daemon pid:${process.pid} version:${code} ${msg}`);
  log(`sessions ${hosted ? 'pi-agents hosts' : 'pi'}`);
  const sessions = new Sessions({ hosted: hosted ? { command: 'pi-agents' } : undefined });
  const protocol = new Protocol({ sessions, cwd: process.env.HOME, stateDir: p.state, code: { running: code, current: () => codeVersion(), update: async v => retire.pending?.(v) === true || await retire(v) }, onResponse: (req, err, res) => console.error(responseLine(req, err, res, { stateDir: p.state, home: process.env.HOME })) });
  let requests = 0, server, running, stopping, handingOver = false, stopRequested = false, onSignal, retire = async () => false;
  const pairings = new Map();
  const remote = new Remote({
    stateDir: p.state,
    handle: async (msg, emit) => { if (msg.id !== undefined) console.error(`${new Date().toISOString()} ${logMethod(msg.method)}`); requests++; try { return await protocol.handle(msg, emit); } finally { requests--; } },
    disconnect: emit => protocol.disconnect(emit),
    onStatus: ({ status, category, code: c, closeCode }) => log(`remote ${status}${category ? ` category:${category}` : ''}${c ? ` code:${c}` : ''}${Number.isInteger(closeCode) ? ` ws:${closeCode}` : ''}`),
  });
  const stop = () => (stopping ||= (async () => {
    await protocol.close(); await sessions.close(); await remote.close(); await running;
    if (server) await new Promise(r => server.close(r));
  })());
  const runStop = () => void stop().catch(e => { console.error(e.message); process.exitCode = 1; });
  const actions = {
    status: params => { if (params.reconnect) remote.reconnect(); return { pid: process.pid, status: remote.status, error: remote.error, log: p.log, version: code, pendingMessages: remote.pending.size, pendingBytes: remote.pendingBytes }; },
    retire: async params => ({ retiring: await retire(params.version) }),
    settingsChanged: async params => { await protocol.refreshThreadSettings(params.sessionId); return {}; },
    pairStatus: async params => { const r = await remote.pairingStatus(params.pairingCode); if (r.claimed) pairings.delete(params.pairingCode); return r; },
    pair: async () => { requests++; try { const r = await remote.pair(); pairings.set(r.pairingCode, Date.parse(r.expiresAt)); return r; } finally { requests--; } },
    stop: () => { stopRequested = true; return { stopping: true }; },
  };
  try {
    await remote.initialize(); await protocol.ready;
    if (auto && !existsSync(p.enabled)) { await stop(); return; }
    running = remote.run();
    await unlink(p.socket).catch(ignoreMissing);
    server = createServer(socket => {
      socket.on('error', () => {});
      readLine(socket, line => {
        void (async () => {
          const { action, ...params } = JSON.parse(line);
          if (typeof action !== 'string' || !Object.hasOwn(actions, action)) throw new Error(`Unknown Codex Remote command: ${action}`);
          const result = await actions[action](params);
          socket.end(`${JSON.stringify({ result })}\n`);
          if (action === 'stop') socket.once('close', runStop);
        })().catch(e => socket.end(`${JSON.stringify({ error: e.message })}\n`));
      }, 4096);
    });
    await new Promise((res, rej) => { server.once('error', rej); server.listen(p.socket, res); });
    await chmod(p.socket, 0o600);
    if (auto && !existsSync(p.enabled)) { await stop(); return; }
    retire = createRetirement({
      initial: code, idle: () => !stopping && !requests && !protocol.active.size && !protocol.steerSplits.size && !spawnRuns() && [...pairings.values()].every(exp => exp <= Date.now()),
      loads, handover: () => { handingOver = true; log('handover started'); runStop(); }, log,
    });
    onSignal = () => { stopRequested = true; runStop(); };
    process.once('SIGTERM', onSignal); process.once('SIGINT', onSignal);
    await new Promise(r => server.once('close', r));
    await stopping;
  } finally {
    await protocol.close(); await sessions.close(); await remote.close();
    await unlink(p.socket).catch(ignoreMissing);
    releaseLock();
  }
  try {
    if (handingOver) {
      try {
        const successor = !stopRequested && existsSync(p.enabled) && await start({ auto: true, shouldStart: () => !stopRequested });
        log(successor ? `handover completed successor:${successor.pid}` : 'handover cancelled');
      } catch { log('handover failed'); process.exitCode = 1; }
    }
  } finally { if (onSignal) { process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal); } }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && !process.argv.includes('--check')) {
  process.title = 'pi-codex-remote';
  serve({ auto: process.argv.includes('--auto-start') }).catch(e => { console.error(`${new Date().toISOString()} ${e.message}`); process.exitCode = 1; });
}
