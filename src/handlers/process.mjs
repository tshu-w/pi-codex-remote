import { realpath } from 'node:fs/promises';
import { isAbsolute, posix } from 'node:path';
import { invalid } from '../codex.mjs';
import { filesHandlers } from './files.mjs';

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
  if (p.env != null && (typeof p.env !== 'object' || Array.isArray(p.env) || Object.entries(p.env).some(([k, v]) => k !== 'PATH' || (v !== null && typeof v !== 'string')))) return { miss: 'env' };
  const c = p.command;
  if (!Array.isArray(c) || !c.every(a => typeof a === 'string')) return { miss: 'command' };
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
  catch (e) { return { err: Buffer.from(`cat: ${ask.cat}: ${e.message === 'File not found.' ? 'No such file or directory' : 'Permission denied'}\n`) }; }
}

// Handles of a connection that have not reported their exit yet.
const running = new WeakMap();

export const processHandlers = {
  /** Only the App's fixed commands, answered without running a process; any other is refused, as a failed spawn. */
  async 'process/spawn'(p, emit) {
    const ask = askOf(p);
    if (ask.miss) throw refused(ask.miss);
    const handles = running.get(emit) ?? new Set(), handle = p.processHandle;
    if (handles.has(handle)) throw invalid('processHandle is already in use.');
    handles.add(handle); running.set(emit, handles);
    let result;
    try { result = await run.call(this, ask, emit); } catch (e) { handles.delete(handle); throw e; }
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
          processHandle: handle, exitCode: result.err ? 1 : 0,
          stdout: stream ? '' : out.toString('utf8'), stderr: stream ? '' : err.toString('utf8'),
          stdoutCapReached: outCapped, stderrCapReached: errCapped,
        });
      } finally { handles.delete(handle); }
    });
    return {};
  },
};
