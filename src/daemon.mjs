import { createServer, createConnection } from 'node:net';
import { accessSync, constants, existsSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { promisify } from 'node:util';
import { execFile, spawn } from 'node:child_process';
import { open, readFile, readdir, mkdir, unlink, chmod, rename, stat, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Remote, remotePaths } from './remote.mjs';
import { Sessions } from './sessions.mjs';
import { Protocol } from './protocol.mjs';

const execFileAsync = promisify(execFile);

const MAX_LOG = 10 * 1024 * 1024;

export function paths() {
  const { state } = remotePaths();
  return { state, socket: join(state, 'control.sock'), enabled: join(state, 'enabled'), log: join(state, 'daemon.log') };
}

const ignoreMissing = error => { if (error.code !== 'ENOENT') throw error; };

// `pair` and `start` enable the daemon and `stop` disables it; Pi sessions start an enabled daemon that is down.
export async function setEnabled(enabled, statePaths = paths()) {
  if (!enabled) return unlink(statePaths.enabled).catch(ignoreMissing);
  await mkdir(statePaths.state, { recursive: true, mode: 0o700 });
  await writeFile(statePaths.enabled, '', { mode: 0o600 });
}

// Each contender writes its own pid file; one that sees another live daemon's file backs off, so a stale
// lock is taken over by one of several daemons starting at once. `daemon.lock` is the earlier format.
export async function acquireLock(dir, pid = process.pid) {
  const own = join(dir, `daemon.${pid}.lock`);
  const alive = other => { try { process.kill(other, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
  for (let attempt = 0; attempt < 20; attempt++) {
    await writeFile(own, '', { flag: 'wx', mode: 0o600 });
    let held = false;
    for (const name of await readdir(dir)) {
      const other = name === 'daemon.lock' ? Number(await readFile(join(dir, name), 'utf8').catch(() => '')) : Number(/^daemon\.(\d+)\.lock$/.exec(name)?.[1]);
      if (!other || other === pid) continue;
      if (alive(other)) held = true;
      else await unlink(join(dir, name)).catch(ignoreMissing);
    }
    if (!held) return () => { try { unlinkSync(own); } catch (error) { ignoreMissing(error); } };
    await unlink(own);
    await delay(5 + Math.random() * 20);
  }
  throw new Error('Codex Remote daemon is already running');
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// The checked-out commit of a git install, else the package version: edits in progress do not change it.
export async function codeVersion(dir = root) {
  if (existsSync(join(dir, '.git'))) return (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
  return JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).version;
}

// A code update or removed Node hands over only when idle and the replacement loads.
export function createRetirement({ initial, current = codeVersion, runtimeExists = () => existsSync(process.execPath), idle, loads, handover, log = () => {}, intervalMs = 1000 }) {
  let rejected;
  let target;
  let checking = false;
  const check = async () => {
    if (checking || !idle()) return;
    checking = true;
    try {
      if (target === undefined) {
        if (runtimeExists()) return;
        const version = await current();
        if (target !== undefined) return;
        target = version;
      } else if (await current() !== target) {
        target = undefined;
        return;
      }
      if (!idle()) return;
      const loadable = await loads();
      if (await current() !== target) {
        target = undefined;
        return;
      }
      if (!loadable) {
        if (rejected !== target) log('updated code does not load; keeping the running daemon');
        rejected = target;
        target = undefined;
      } else if (idle()) {
        clearInterval(timer);
        handover();
      }
    } finally { checking = false; }
  };
  const timer = setInterval(() => { void check().catch(error => log(`update check failed: ${error.message}`)); }, intervalMs);
  timer.unref();
  return async version => {
    if (target !== undefined || version === initial || version === rejected) return false;
    if (await current() !== version || target !== undefined) return false;
    target = version;
    log('code updated; handing over to a new daemon once idle');
    return true;
  };
}

// Directories pass the X_OK check too, so only a regular file counts.
const executableFile = path => {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
};

export function nodeCommand(executable = process.execPath, path = process.env.PATH ?? '') {
  const missing = !existsSync(executable);
  for (const dir of path.split(delimiter)) {
    const candidate = resolve(dir, 'node');
    try {
      if (executableFile(candidate) && (missing || realpathSync(candidate) === realpathSync(executable))) return candidate;
    } catch {}
  }
  return executable;
}

// With `pi-agents` on PATH, saved sessions join their hosts instead of running a private Pi.
export const hasPiAgents = (path = process.env.PATH ?? '') => path.split(delimiter).some(dir => executableFile(resolve(dir, 'pi-agents')));

const loads = () => new Promise(resolve => {
  const child = spawn(nodeCommand(), [fileURLToPath(import.meta.url), '--check'], { stdio: 'ignore' });
  child.on('error', () => resolve(false));
  child.on('exit', code => resolve(code === 0));
});

// The first line on a control socket; UTF-8 is decoded across chunks, which may split a character.
export function readLine(socket, onLine, limit = Infinity) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', text => {
    buffer += text;
    if (buffer.length > limit) { socket.destroy(); return; }
    const end = buffer.indexOf('\n');
    if (end < 0) return;
    socket.removeAllListeners('data');
    onLine(buffer.slice(0, end));
  });
}

export function control(action, statePaths = paths(), params = {}) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(statePaths.socket);
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Codex Remote control request timed out')); }, 35000);
    let answered = false;
    socket.on('connect', () => socket.write(`${JSON.stringify({ ...params, action })}\n`));
    readLine(socket, line => {
      answered = true;
      try {
        const result = JSON.parse(line);
        result.error ? reject(new Error(result.error)) : resolve(result.result);
      } catch (error) { reject(error); }
      socket.end();
    });
    socket.on('error', reject);
    socket.on('close', () => { clearTimeout(timer); if (!answered) reject(new Error('Codex Remote control closed without a response')); });
  });
}

export async function start({ auto = false } = {}) {
  const p = paths();
  try { return await control('status', p); }
  catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error; }
  await mkdir(p.state, { recursive: true, mode: 0o700 });
  if ((await stat(p.log).catch(() => undefined))?.size > MAX_LOG) await rename(p.log, `${p.log}.1`).catch(error => { if (error.code !== 'ENOENT') throw error; });
  const log = await open(p.log, 'a', 0o600);
  if (auto && !existsSync(p.enabled)) {
    await log.close();
    return;
  }
  const child = spawn(nodeCommand(), [fileURLToPath(import.meta.url), '--daemon', ...(auto ? ['--auto-start'] : [])], {
    cwd: process.env.HOME, env: process.env, detached: true, stdio: ['ignore', log.fd, log.fd],
  });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  child.unref();
  await log.close();
  for (let i = 0; i < 350; i++) {
    if (spawnError) throw spawnError;
    await new Promise(resolve => setTimeout(resolve, 100));
    if (auto && !existsSync(p.enabled)) return;
    try { return await control('status', p); }
    catch (error) { if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error; }
  }
  throw new Error(`Codex Remote daemon did not start. See ${p.log}`);
}

async function serve({ auto = false } = {}) {
  const p = paths();
  await mkdir(p.state, { recursive: true, mode: 0o700 });
  await chmod(p.state, 0o700);
  const releaseLock = await acquireLock(p.state);
  const code = await codeVersion();
  const hosted = hasPiAgents();
  console.error(`${new Date().toISOString()} sessions ${hosted ? 'pi-agents hosts' : 'pi'}`);
  const sessions = new Sessions({ hosted: hosted ? { command: 'pi-agents' } : undefined });
  const protocol = new Protocol({ sessions, cwd: process.env.HOME, stateDir: p.state, onResponse: (request, error, result) => {
    const validation = [-32601, -32602].includes(error?.code) ? ` ${error.message}` : '';
    const threadId = request.params?.threadId ?? result?.thread?.id;
    const threadContext = typeof threadId === 'string' && /^[0-9a-f-]{36}$/i.test(threadId) ? ` thread:${threadId}` : '';
    console.error(`${new Date().toISOString()} ${request.method} ${error ? `error:${error.code ?? -32000}${validation}` : 'ok'}${threadContext}`);
  } });
  let requests = 0;
  // Pairing codes not yet used, until they expire; the daemon is not replaced while one is valid.
  const pairings = new Map();
  const remote = new Remote({ stateDir: p.state, handle: async (message, emit) => {
    if (message.id !== undefined) console.error(`${new Date().toISOString()} ${message.method}`);
    requests++;
    try { return await protocol.handle(message, emit); }
    finally { requests--; }
  }, disconnect: emit => protocol.disconnect(emit),
  onStatus: ({ status, error }) => console.error(`${new Date().toISOString()} remote ${status}${error ? ' error' : ''}`),
  });
  let server;
  let running;
  let stopping;
  let handingOver = false;
  let stopRequested = false;
  let retire = async () => false;
  const stop = () => stopping ||= (async () => {
    await protocol.close();
    await sessions.close();
    await remote.close();
    await running;
    if (server) await new Promise(resolve => server.close(resolve));
  })();
  try {
    await remote.initialize();
    await protocol.ready;
    await remote.enroll();
    try { await unlink(p.socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    server = createServer(socket => {
      socket.on('error', () => {});
      readLine(socket, line => {
        void (async () => {
          const { action, ...params } = JSON.parse(line);
          let result;
          if (action === 'status') result = { pid: process.pid, status: remote.status, error: remote.error, log: p.log, version: code, pendingMessages: remote.pending.size, pendingBytes: remote.pendingBytes };
          else if (action === 'retire') result = { retiring: await retire(params.version) };
          else if (action === 'settingsChanged') {
            await protocol.refreshThreadSettings(params.sessionId);
            result = {};
          }
          else if (action === 'pairStatus') {
            result = await remote.pairingStatus(params.pairingCode);
            if (result.claimed) pairings.delete(params.pairingCode);
          }
          else if (action === 'pair') {
            requests++;
            try { result = await remote.pair(); }
            finally { requests--; }
            pairings.set(result.pairingCode, Date.parse(result.expiresAt));
          }
          else if (action === 'stop') {
            stopRequested = true;
            result = { stopping: true };
          }
          else throw new Error(`Unknown Codex Remote command: ${action}`);
          socket.end(`${JSON.stringify({ result })}\n`);
          if (action === 'stop') socket.once('close', () => { void stop().catch(error => { console.error(error.message); process.exitCode = 1; }); });
        })().catch(error => socket.end(`${JSON.stringify({ error: error.message })}\n`));
      }, 4096);
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(p.socket, resolve); });
    await chmod(p.socket, 0o600);
    if (auto && !existsSync(p.enabled)) {
      await stop();
      return;
    }
    running = remote.run();
    retire = createRetirement({
      initial: code,
      idle: () => !stopping && !requests && !protocol.active.size && [...pairings.values()].every(expiry => expiry <= Date.now()),
      loads,
      handover: () => {
        handingOver = true;
        void stop().catch(error => { console.error(error.message); process.exitCode = 1; });
      },
      log: message => console.error(`${new Date().toISOString()} ${message}`),
    });
    const onSignal = () => { void stop().catch(error => { console.error(error.message); process.exitCode = 1; }); };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
    await new Promise(resolve => server.once('close', resolve));
    await stopping;
  } finally {
    await protocol.close();
    await sessions.close();
    await remote.close();
    await unlink(p.socket).catch(ignoreMissing);
    releaseLock();
  }
  // A stop during the handover, by request or by `/codex-remote stop` clearing the flag, ends it.
  if (handingOver && !stopRequested && existsSync(p.enabled)) await start({ auto: true }).catch(error => { console.error(`${new Date().toISOString()} ${error.message}`); process.exitCode = 1; });
}

// `--check` only loads the modules, to tell whether updated code can start.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && !process.argv.includes('--check')) {
  serve({ auto: process.argv.includes('--auto-start') }).catch(error => { console.error(`${new Date().toISOString()} ${error.message}`); process.exitCode = 1; });
}
