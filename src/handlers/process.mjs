import { execFile, spawn } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { constants } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { invalid } from '../codex.mjs';
import { filesHandlers } from './files.mjs';
import { FORCED, filterOverrides, GIT_PROBE, gitEnv, gitOf, gitProfile, locateGit, repositoryFolders, repositoryTop } from './git.mjs';

// Any other command: the App takes -32601 for "this connection cannot spawn" and then reads nothing more by `cat`.
const refused = miss => Object.assign(new Error('Codex Remote does not run this command.'), { code: -32000, reason: `spawn-${miss}` });
const keys = new Set(['command', 'cwd', 'env', 'processHandle', 'outputBytesCap', 'streamStdoutStderr', 'streamStdin', 'timeoutMs']);
const nullableInt = v => v == null || (Number.isSafeInteger(v) && v >= 0);
const normal = path => typeof path === 'string' && path.length <= 4096 && isAbsolute(path) && posix.normalize(path) === path;
const HOME = 'printf "%s" "$HOME"';

/**
 * What a spawn request asks, when it is one of the App's fixed commands: `cat <file>` from `/` (a visualization),
 * `pwd -P` in a folder, or `/bin/sh -c 'printf "%s" "$HOME"'` from `/` (its roots). Otherwise `{ miss }`: the field that
 * does not fit, for the log, never its value.
 */
function askOf(p) {
  if (!p || typeof p !== 'object') return { miss: 'params' };
  const extra = Object.keys(p).find(k => !keys.has(k));
  if (extra !== undefined) return { miss: `key:${/^[a-zA-Z]{1,32}$/.test(extra) ? extra : 'other'}` };
  // A handle the App makes (`process:<uuid>`) fits; no other size goes into the notifications.
  if (typeof p.processHandle !== 'string' || !p.processHandle || p.processHandle.length > 256) return { miss: 'processHandle' };
  if (!nullableInt(p.outputBytesCap)) return { miss: 'outputBytesCap' };
  if (!nullableInt(p.timeoutMs)) return { miss: 'timeoutMs' };
  // The App streams both, and asks for stdin to be streamed too; none of these commands reads it.
  for (const k of ['streamStdoutStderr', 'streamStdin']) if (p[k] !== undefined && typeof p[k] !== 'boolean') return { miss: k };
  if (p.env != null && (typeof p.env !== 'object' || Array.isArray(p.env))) return { miss: 'env' };
  const pathOnly = p.env == null || Object.entries(p.env).every(([k, v]) => k === 'PATH' && (v === null || typeof v === 'string'));
  const c = p.command;
  if (!Array.isArray(c) || !c.every(a => typeof a === 'string')) return { miss: 'command' };
  if (c[0] === 'git') {
    const git = gitOf(c);
    if (git.miss) return git;
    const env = gitEnv(p.env);
    if (!env) return { miss: 'env' };
    if (!normal(p.cwd) || (p.cwd !== '/' && p.cwd.endsWith('/'))) return { miss: 'cwd' };
    return { git, cwd: p.cwd, env };
  }
  if (!pathOnly) return { miss: 'env' };
  if (c.length === 3 && c[0] === '/bin/sh' && c[1] === '-c' && c[2] === GIT_PROBE) return p.cwd === '/' ? { probe: true } : { miss: 'cwd' };
  const name = ['cat', 'pwd', '/bin/sh'].includes(c[0]) ? c[0].replace('/bin/', '') : 'other';
  if (name === 'cat') {
    if (c.length !== 2 || !normal(c[1]) || c[1].endsWith('/')) return { miss: 'command:cat' };
    if (p.cwd !== '/') return { miss: 'cwd' };
    // The App's `cat` passes no time limit; a read here does not run long enough for one to apply.
    if (p.timeoutMs != null) return { miss: 'timeoutMs' };
    return { cat: c[1] };
  }
  if (name === 'pwd') {
    if (c.length !== 2 || c[1] !== '-P') return { miss: 'command:pwd' };
    if (!normal(p.cwd) || (p.cwd !== '/' && p.cwd.endsWith('/'))) return { miss: 'cwd' };
    return { pwd: p.cwd };
  }
  if (name === 'sh') {
    if (c.length !== 3 || c[1] !== '-c' || c[2] !== HOME) return { miss: 'command:sh' };
    if (p.cwd !== '/') return { miss: 'cwd' };
    return { home: true };
  }
  return { miss: 'command:other' };
}

/** What the command writes, read as fs/readFile and fs/getMetadata read with their checks; a failure as the tool says it. */
async function run(ask, emit) {
  if (ask.home) return { out: Buffer.from(process.env.HOME ?? '') };
  if (ask.pwd) {
    // A folder fs/getMetadata answers for, at its real place, which it answers for too.
    // Not an entry of the attachment cache or the previews, which have no place on disk to tell.
    const folder = async path => !this.attachments.owns(path, emit) && !this.previews.contains(path)
      && (await filesHandlers['fs/getMetadata'].call(this, { path }, emit).catch(() => undefined))?.isDirectory === true;
    const real = await folder(ask.pwd) ? await realpath(ask.pwd).catch(() => undefined) : undefined;
    if (!real || !(await folder(real))) return { err: Buffer.from(`pwd: ${ask.pwd}: No such file or directory\n`) };
    return { out: Buffer.from(`${real}\n`) };
  }
  try { return { out: Buffer.from((await filesHandlers['fs/readFile'].call(this, { path: ask.cat }, emit)).dataBase64, 'base64') }; }
  catch (e) { return { err: Buffer.from(`cat: ${ask.cat}: ${e.reason === 'missing' ? 'No such file or directory' : 'Permission denied'}\n`) }; }
}

// A process's output: at most this much per stream, and no longer than this, whatever the App asks.
const maxOutput = 64 * 1024 * 1024, maxRun = 120_000;

/**
 * Runs read-only git, or the App's probe for it, as a real process, and reports it as process/spawn does. The folder is
 * one the file layer answers for, at its real place; a failure to start fails the spawn.
 */
async function startChild(ask, p, emit, handles, handle) {
  const located = locateGit();
  if (!located) throw refused('start');
  // Not Codex Remote's own state, which holds no repository of the user's, and which git does not read.
  const state = await realpath(this.stateDir).catch(() => this.stateDir);
  let profile = gitProfile(located, state), args, cwd, env, label;
  const jail = (...a) => ['-p', profile, located.git, ...a];
  // The App's probe finds git and asks its version: this git's, in its sandbox.
  if (ask.probe) { args = ['--version']; cwd = '/'; env = gitEnv({}); label = 'git probe'; }
  else {
    const folder = async path => !this.attachments.owns(path, emit) && !this.previews.contains(path)
      && (await filesHandlers['fs/getMetadata'].call(this, { path }, emit).catch(() => undefined))?.isDirectory === true;
    const real = await folder(ask.cwd) ? await realpath(ask.cwd).catch(() => undefined) : undefined;
    if (!real || !(await folder(real))) throw refused('cwd');
    if (real === state || real.startsWith(`${state}/`)) throw refused('cwd');
    // The repository git finds from there, the nearest folder up that holds `.git`: it and its git folders are all of the
    // user's that git reads, each a folder the file layer answers for, outside the state directory. Where there is none,
    // or it is not one of those, no git runs.
    const outside = f => f !== state && !f.startsWith(`${state}/`);
    const top = repositoryTop(real), found = top && await repositoryFolders(top, async f => outside(f) && (f === real || await folder(f)));
    // Without one, every request is answered as git answers it outside a repository; git does not look on its own.
    if (!found) return { synthetic: true };
    const folders = found;
    // Git is given this repository, checked above, rather than looking for one again.
    const gitDir = folders.length === 1 ? join(top, '.git') : folders[1];
    const bound = { ...ask.env, GIT_DIR: gitDir, GIT_COMMON_DIR: folders.length === 1 ? gitDir : folders[2], GIT_WORK_TREE: top };
    profile = gitProfile(located, state, folders);
    // The filter drivers its config names get no program, so that git reads files as they are; in the sandbox one would
    // not start, and git would fail. A read that fails, other than finding none, starts nothing.
    const listing = await new Promise(resolve => execFile('/usr/bin/sandbox-exec', jail(...FORCED, 'config', '--null', '--name-only', '--get-regexp', '^filter[.]'), { cwd: real, env: bound, timeout: 10_000, maxBuffer: 1024 * 1024 }, (e, out) => resolve(!e ? String(out) : e.code === 1 && !String(out ?? '') ? '' : undefined)));
    const filters = listing === undefined ? undefined : filterOverrides(listing);
    if (!filters) throw refused('filter');
    args = [...filters, ...ask.git.args]; cwd = real; env = bound; label = `git ${ask.git.sub}`;
  }
  // In its own process group, so that a stop ends it whole while it runs; never once it has closed.
  const child = spawn('/usr/bin/sandbox-exec', jail(...args), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let closed = false;
  child.once('close', () => { closed = true; });
  const stop = () => { if (!closed && child.pid > 1) try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
  // A process that did not start fails the spawn and reports nothing.
  let failed = false;
  const started = new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => { failed = true; reject(refused('start')); }); });
  Object.assign(handles.get(handle), { child, stop });
  const stream = p.streamStdoutStderr === true;
  const cap = Math.min(p.outputBytesCap ?? maxOutput, stream ? maxOutput : 10 * 1024 * 1024);
  const timer = setTimeout(stop, Math.min(p.timeoutMs ?? maxRun, maxRun));
  child.stdin.on('error', () => {});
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
  child.on('close', (code, signal) => {
    clearTimeout(timer);
    if (failed) return;
    const exitCode = code ?? 128 + (constants.signals[signal] ?? 0);
    console.error(`${new Date().toISOString()} process/spawn ${label} exit:${exitCode}`);
    handles.delete(handle);
    send('process/exited', {
      processHandle: handle, exitCode,
      stdout: stream ? '' : Buffer.concat(kept.stdout).toString('utf8'), stderr: stream ? '' : Buffer.concat(kept.stderr).toString('utf8'),
      stdoutCapReached: capped.stdout, stderrCapReached: capped.stderr,
    });
  });
  await started;
}

// Handles of a connection that have not reported their exit yet.
const running = new WeakMap();
const childOf = (emit, p) => typeof p?.processHandle === 'string' ? running.get(emit)?.get(p.processHandle)?.child : undefined;

export const processHandlers = {
  /** Only the App's fixed commands, answered without running a process; any other is refused, as a failed spawn. */
  async 'process/spawn'(p, emit) {
    const ask = askOf(p);
    if (ask.miss) throw refused(ask.miss);
    const handles = running.get(emit) ?? new Map(), handle = p.processHandle;
    if (handles.has(handle)) throw invalid('processHandle is already in use.');
    handles.set(handle, {}); running.set(emit, handles);
    let result;
    if (ask.git || ask.probe) {
      let started;
      try { started = await startChild.call(this, ask, p, emit, handles, handle); } catch (e) { handles.delete(handle); throw e; }
      if (!started?.synthetic) return {};
      result = { err: Buffer.from('fatal: not a git repository (or any of the parent directories): .git\n'), exitCode: 128 };
    } else {
      try { result = await run.call(this, ask, emit); } catch (e) { handles.delete(handle); throw e; }
    }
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
          processHandle: handle, exitCode: result.exitCode ?? (result.err ? 1 : 0),
          stdout: stream ? '' : out.toString('utf8'), stderr: stream ? '' : err.toString('utf8'),
          stdoutCapReached: outCapped, stderrCapReached: errCapped,
        });
      } finally { handles.delete(handle); }
    });
    return {};
  },
  /** Input to a git process it started; for others there is none. */
  async 'process/writeStdin'(p, emit) {
    const child = childOf(emit, p);
    if (!child) throw invalid('Unknown processHandle.');
    if (typeof p.deltaBase64 === 'string' && p.deltaBase64) child.stdin.write(Buffer.from(p.deltaBase64, 'base64'));
    if (p.closeStdin === true) child.stdin.end();
    return {};
  },
  async 'process/kill'(p, emit) {
    const child = childOf(emit, p);
    if (!child) throw invalid('Unknown processHandle.');
    running.get(emit).get(p.processHandle).stop();
    return {};
  },
};
