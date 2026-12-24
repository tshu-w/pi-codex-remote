import { spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:os';
import { basename, isAbsolute, join, posix } from 'node:path';
import { invalid } from '../codex.mjs';
import { filesHandlers } from './files.mjs';
import { processControl, SANDBOX_PROFILE, sandboxHome } from './sandbox.mjs';

// A spawn that does not start. Never -32601: the App takes that for "this connection cannot spawn" and stops asking.
const refused = miss => Object.assign(new Error('Codex Remote does not run this command.'), { code: -32000, reason: `spawn-${miss}` });
const keys = new Set(['command', 'cwd', 'env', 'processHandle', 'outputBytesCap', 'streamStdoutStderr', 'streamStdin', 'timeoutMs']);
const nullableInt = v => v == null || (Number.isSafeInteger(v) && v >= 0);
const normal = path => typeof path === 'string' && path.length <= 4096 && isAbsolute(path) && posix.normalize(path) === path;
// The programs commands find unless the App names its own: the developer tools', Homebrew's, the system's, whose git only
// asks for the developer tools when they are missing.
const PATH = '/Library/Developer/CommandLineTools/usr/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
// Codex, where the daemon's own PATH finds it now (an update may move it), started with an environment of ours alone:
// the App's reaches only the command, inside the sandbox.
async function codex() {
  for (const f of (process.env.PATH ?? '').split(':').filter(d => isAbsolute(d)).map(d => join(d, 'codex'))) {
    if (await access(f, fsConstants.X_OK).then(() => stat(f), () => undefined).then(s => s?.isFile(), () => false)) return f;
  }
}
const envName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const plain = s => !s.includes('\0');
// What a process may write and how long it may run, whatever it asks.
const maxOutput = 64 * 1024 * 1024, maxRun = 120_000, maxInput = 8 * 1024 * 1024;
// Commands at once, of all connections, each from its request until it has ended.
const maxRuns = 16;
// The longest a timer waits; a longer one would fire at once.
const maxTimer = 2 ** 31 - 1;
let runs = 0;
/** Commands starting or running, which a handover waits for. */
export const spawnRuns = () => runs;

/**
 * What a spawn request asks: `{ cat }`, the App's read of a file, which goes through fs/readFile, as the files it reads that
 * way (visualizations in Codex Remote's state, attachments) are not on disk where a process would look; `{ run }`, any
 * other command, which runs in the sandbox; or `{ miss }`, the field that does not fit, for the log, never its value.
 */
function askOf(p) {
  if (!p || typeof p !== 'object') return { miss: 'params' };
  const extra = Object.keys(p).find(k => !keys.has(k));
  if (extra !== undefined) return { miss: `key:${/^[a-zA-Z]{1,32}$/.test(extra) ? extra : 'other'}` };
  // A handle the App makes (`process:<uuid>`) fits; no other size goes into the notifications.
  if (typeof p.processHandle !== 'string' || !p.processHandle || p.processHandle.length > 256) return { miss: 'processHandle' };
  if (!nullableInt(p.outputBytesCap)) return { miss: 'outputBytesCap' };
  if (!nullableInt(p.timeoutMs)) return { miss: 'timeoutMs' };
  for (const k of ['streamStdoutStderr', 'streamStdin']) if (p[k] !== undefined && typeof p[k] !== 'boolean') return { miss: k };
  if (p.env != null && (typeof p.env !== 'object' || Array.isArray(p.env)
    || Object.entries(p.env).some(([k, v]) => !envName.test(k) || (v !== null && (typeof v !== 'string' || !plain(v)))))) return { miss: 'env' };
  const c = p.command;
  // A program named `NAME=value` would be taken for a variable by env(1), which starts it.
  if (!Array.isArray(c) || !c.length || !c.every(a => typeof a === 'string' && plain(a)) || !c[0] || c[0].includes('=')
    || c.reduce((n, a) => n + a.length, 0) > 1024 * 1024) return { miss: 'command' };
  if (!normal(p.cwd) || !plain(p.cwd) || (p.cwd !== '/' && p.cwd.endsWith('/'))) return { miss: 'cwd' };
  if (c.length === 2 && c[0] === 'cat' && normal(c[1]) && !c[1].endsWith('/') && p.cwd === '/') return { cat: c[1] };
  return { run: true };
}

/** What `cat` writes, read as fs/readFile reads it, with its checks; a failure as the tool says it. */
async function catOf(path, emit) {
  try { return { out: Buffer.from((await filesHandlers['fs/readFile'].call(this, { path }, emit)).dataBase64, 'base64') }; }
  catch (e) { return { err: Buffer.from(`cat: ${path}: ${e.reason === 'missing' ? 'No such file or directory' : 'Permission denied'}\n`) }; }
}

// A command by name alone, for the log: its program, and a git subcommand.
const word = w => /^[a-zA-Z0-9._+-]{1,32}$/.test(w ?? '') ? w : 'other';
function labelOf(command) {
  const name = word(basename(command[0]));
  if (name !== 'git') return name;
  let i = 1; while (command[i] === '-c') i += 2;
  return `git ${word(command[i])}`;
}

export { processControl };

/**
 * Runs a command in the sandbox, in a folder the file layer answers for outside Codex Remote's state, with an environment
 * of our own plus the App's. Reported as process/spawn does; when it ends, or its time does, or the connection, what it
 * started ends with it: its process group.
 */
async function startChild(p, emit, entry) {
  if (runs >= maxRuns) throw refused('busy');
  runs++;
  let released = false;
  const release = () => { if (!released) { released = true; runs--; } };
  try { await startRun.call(this, p, emit, entry, release); } catch (e) { release(); throw e; }
}

async function startRun(p, emit, entry, release) {
  const state = await realpath(this.stateDir).catch(() => this.stateDir);
  const folder = async path => !this.attachments.owns(path, emit) && !this.previews.contains(path)
    && (await filesHandlers['fs/getMetadata'].call(this, { path }, emit).catch(() => undefined))?.isDirectory === true;
  const cwd = await folder(p.cwd) ? await realpath(p.cwd).catch(() => undefined) : undefined;
  if (!cwd || !(await folder(cwd)) || cwd === state || cwd.startsWith(`${state}/`)) throw refused('cwd');
  const program = await codex();
  if (!program) throw refused('start');
  const home = await sandboxHome(this.stateDir).catch(() => undefined);
  if (!home) throw refused('start');
  const handle = p.processHandle;
  // A connection gone, or a daemon closing, while the folder was checked, takes no process.
  if (this.queueClosing || this.spawnGone.has(emit) || this.spawnProcesses.get(emit)?.get(handle) !== entry) throw refused('start');
  // The launcher runs before the sandbox does: from a folder of ours, finding programs only where the daemon's PATH names
  // a place in full.
  const launcher = { PATH: (process.env.PATH ?? '').split(':').filter(d => isAbsolute(d)).join(':'), HOME: process.env.HOME ?? '/', CODEX_HOME: home };
  if (process.env.XDG_CACHE_HOME) launcher.XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;
  // The App's PATH too, as Codex takes it: inside the sandbox, where what it finds runs.
  const env = Object.assign(Object.create(null), { PATH, HOME: process.env.HOME ?? '/' });
  for (const [k, v] of Object.entries(p.env ?? {})) v === null ? delete env[k] : (env[k] = v);
  const streamIn = p.streamStdin === true;
  let child;
  try {
    child = spawn(program, ['sandbox', '-P', SANDBOX_PROFILE, '-C', cwd, '--', '/usr/bin/env', '-i', ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...p.command], {
      cwd: home, env: launcher, detached: true, stdio: [streamIn ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
  } catch { throw refused('start'); }
  const label = labelOf(p.command);
  let exited = false, failed = false, drainTimedOut = false;
  // Only while the group is surely ours: until its leader has exited, as the callback of that exit, which Node reaps it
  // just before, may still stop what it left in the group.
  const stop = () => { if (!exited && child.pid > 1) try { processControl.kill(-child.pid, 'SIGKILL'); } catch {} };
  // Once it has exited, what it left holding its output has a moment to finish, and no more: its output then closes.
  child.once('exit', () => {
    stop(); exited = true;
    setTimeout(() => {
      if (['stdout', 'stderr'].some(name => !child[name].readableEnded && size[name] < cap)) drainTimedOut = true;
      for (const io of [child.stdin, child.stdout, child.stderr]) io?.destroy();
    }, 1000).unref();
  });
  const started = new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => { failed = true; reject(refused('start')); }); });
  Object.assign(entry, { child, stop, streamIn });
  const stream = p.streamStdoutStderr === true;
  // Output held for the exit goes in one message, where JSON may write a byte as six: little of it, which the App, which
  // streams, does not ask for.
  const cap = Math.min(p.outputBytesCap ?? maxOutput, stream ? maxOutput : 1024 * 1024);
  const timer = setTimeout(stop, Math.min(p.timeoutMs ?? maxRun, maxRun));
  child.stdin?.on('error', () => {});
  // Reported after the response, as a process reports what it does once it has started; read from the start.
  let ready = false;
  const queued = [], send = (method, params) => ready ? this.emitDirect(emit, method, params) : queued.push([method, params]);
  setImmediate(() => { ready = true; for (const [m, x] of queued.splice(0)) this.emitDirect(emit, m, x); });
  const kept = { stdout: [], stderr: [] }, size = { stdout: 0, stderr: 0 }, capped = { stdout: false, stderr: false };
  for (const name of ['stdout', 'stderr']) child[name].on('data', chunk => {
    if (capped[name]) return;
    const room = cap - size[name], part = chunk.length > room ? chunk.subarray(0, room) : chunk;
    size[name] += part.length; capped[name] = chunk.length > room;
    if (stream) { if (part.length || capped[name]) send('process/outputDelta', { processHandle: handle, stream: name, deltaBase64: part.toString('base64'), capReached: capped[name] }); }
    else kept[name].push(part);
  });
  child.once('close', (code, signal) => {
    clearTimeout(timer);
    release();
    if (failed) return;
    const exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
    console.error(`${new Date().toISOString()} process/spawn ${label} exit:${exitCode}`);
    this.spawnProcesses.get(emit)?.delete(handle);
    send('process/exited', {
      processHandle: handle, exitCode,
      stdout: stream ? '' : Buffer.concat(kept.stdout).toString('utf8'), stderr: stream ? '' : Buffer.concat(kept.stderr).toString('utf8'),
      stdoutCapReached: capped.stdout, stderrCapReached: capped.stderr, outputDrainTimedOut: drainTimedOut,
    });
  });
  try { await started; } catch (e) { clearTimeout(timer); throw e; }
}

// A process of a connection's that has not reported its exit yet; the protocol's spawnProcesses holds them.
function entryOf(emit, p) {
  const entry = typeof p?.processHandle === 'string' ? this.spawnProcesses.get(emit)?.get(p.processHandle) : undefined;
  if (!entry?.child) throw invalid('Unknown processHandle.');
  return entry;
}

export const processHandlers = {
  /** The App's commands: its read of a file through fs/readFile, any other in the sandbox. */
  async 'process/spawn'(p, emit) {
    const ask = askOf(p);
    if (ask.miss) throw refused(ask.miss);
    if (this.queueClosing || this.spawnGone.has(emit)) throw refused('start');
    const handles = this.spawnProcesses.get(emit) ?? new Map(), handle = p.processHandle;
    if (handles.has(handle)) throw invalid('processHandle is already in use.');
    const entry = {};
    handles.set(handle, entry); this.spawnProcesses.set(emit, handles);
    if (ask.run) {
      try { await startChild.call(this, p, emit, entry); } catch (e) { if (handles.get(handle) === entry) handles.delete(handle); throw e; }
      return {};
    }
    let result;
    // A read past its time ends as a process stopped then would: with nothing written.
    let limit;
    const reading = catOf.call(this, ask.cat, emit);
    const timedOut = p.timeoutMs == null ? undefined : new Promise(resolve => { limit = setTimeout(() => resolve({ killed: true }), Math.min(p.timeoutMs, maxTimer)); });
    try { result = await (timedOut ? Promise.race([reading, timedOut]) : reading); } catch (e) { handles.delete(handle); throw e; } finally { clearTimeout(limit); }
    const stream = p.streamStdoutStderr === true;
    // Output held for the exit notification fits in one message: at most 10 MiB, as fs/readFile reads outside attachments.
    const cap = Math.min(p.outputBytesCap ?? Infinity, stream ? Infinity : 10 * 1024 * 1024), take = b => b.subarray(0, Math.min(b.length, cap));
    const outAll = result.out ?? Buffer.alloc(0), errAll = result.err ?? Buffer.alloc(0), out = take(outAll), err = take(errAll);
    const outCapped = outAll.length > out.length, errCapped = errAll.length > err.length;
    // After the response, as a process reports what it does once it has started.
    setImmediate(() => {
      try {
        if (stream) for (const [name, bytes, capped] of [['stdout', out, outCapped], ['stderr', err, errCapped]]) {
          if (bytes.length || capped) this.emitDirect(emit, 'process/outputDelta', { processHandle: handle, stream: name, deltaBase64: bytes.toString('base64'), capReached: capped });
        }
        this.emitDirect(emit, 'process/exited', {
          processHandle: handle, exitCode: result.killed ? 128 + constants.signals.SIGKILL : result.err ? 1 : 0,
          stdout: stream ? '' : out.toString('utf8'), stderr: stream ? '' : err.toString('utf8'),
          stdoutCapReached: outCapped, stderrCapReached: errCapped,
        });
      } finally { handles.delete(handle); }
    });
    return {};
  },
  /** Input to a process it started. */
  async 'process/writeStdin'(p, emit) {
    const { child, streamIn } = entryOf.call(this, emit, p);
    if (!streamIn) throw invalid('stdin streaming is not enabled for this process.');
    if (child.stdin.destroyed || child.stdin.writableEnded) throw invalid('stdin is already closed.');
    // Input the process has not read yet stays within a bound, in what Node holds for it (the pipe holds a little more),
    // checked before any is decoded.
    const encoded = typeof p.deltaBase64 === 'string' ? p.deltaBase64 : '';
    if (child.stdin.writableLength + Math.floor(encoded.length * 3 / 4) > maxInput) throw invalid('stdin is full.');
    const delta = encoded ? Buffer.from(encoded, 'base64') : undefined;
    if (delta) child.stdin.write(delta);
    if (p.closeStdin === true) child.stdin.end();
    return {};
  },
  async 'process/kill'(p, emit) {
    entryOf.call(this, emit, p).stop();
    return {};
  },
};
