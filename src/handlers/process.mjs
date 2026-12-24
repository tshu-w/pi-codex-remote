import { isAbsolute, posix } from 'node:path';
import { invalid } from '../codex.mjs';
import { filesHandlers } from './files.mjs';

const notFound = () => Object.assign(new Error('Method not found: process/spawn'), { code: -32601 });
const keys = new Set(['command', 'cwd', 'env', 'processHandle', 'outputBytesCap', 'streamStdoutStderr', 'timeoutMs']);
const nullableInt = v => v == null || (Number.isSafeInteger(v) && v >= 0);

/** The file a spawn request reads, when it is exactly `cat <file>` from `/`, as the App reads a visualization. */
function catOf(p) {
  if (!p || typeof p !== 'object' || Object.keys(p).some(k => !keys.has(k))) return;
  const c = p.command;
  if (!Array.isArray(c) || c.length !== 2 || c[0] !== 'cat' || typeof c[1] !== 'string') return;
  const path = c[1];
  // As long as a path the file layer takes at most, so that a refusal names it in a line of bounded size.
  if (path.length > 4096 || !isAbsolute(path) || posix.normalize(path) !== path || path.endsWith('/')) return;
  // A handle the App makes (`process:<uuid>`) fits; no other size goes into the notifications.
  if (p.cwd !== '/' || typeof p.processHandle !== 'string' || !p.processHandle || p.processHandle.length > 256) return;
  // A read here does not run long enough for a time limit to apply, so none is taken.
  if (!nullableInt(p.outputBytesCap) || p.timeoutMs != null || (p.streamStdoutStderr !== undefined && typeof p.streamStdoutStderr !== 'boolean')) return;
  if (p.env != null && (typeof p.env !== 'object' || Array.isArray(p.env) || Object.entries(p.env).some(([k, v]) => k !== 'PATH' || (v !== null && typeof v !== 'string')))) return;
  return path;
}

// Handles of a connection that have not reported their exit yet.
const running = new WeakMap();

export const processHandlers = {
  /**
   * Only `cat <file>`: the file is read as fs/readFile reads it, with its checks and limit, and reported as the process
   * would report it. No process runs; any other command is unknown here, as before.
   */
  async 'process/spawn'(p, emit) {
    const path = catOf(p);
    if (!path) throw notFound();
    const handles = running.get(emit) ?? new Set(), handle = p.processHandle;
    if (handles.has(handle)) throw invalid('processHandle is already in use.');
    handles.add(handle); running.set(emit, handles);
    let data, failure;
    try {
      try { data = Buffer.from((await filesHandlers['fs/readFile'].call(this, { path }, emit)).dataBase64, 'base64'); }
      catch (e) { failure = Buffer.from(`cat: ${path}: ${e.message === 'File not found.' ? 'No such file or directory' : 'Permission denied'}\n`); }
    } catch (e) { handles.delete(handle); throw e; }
    const stream = p.streamStdoutStderr === true;
    // Output held for the exit notification fits in one message: at most 10 MiB, as fs/readFile reads outside attachments.
    const cap = Math.min(p.outputBytesCap ?? Infinity, stream ? Infinity : 10 * 1024 * 1024), take = b => b.subarray(0, Math.min(b.length, cap));
    const out = take(data ?? Buffer.alloc(0)), err = take(failure ?? Buffer.alloc(0));
    const outCapped = !!data && data.length > out.length, errCapped = !!failure && failure.length > err.length;
    // After the response, as a process reports what it does once it has started.
    setImmediate(() => {
      try {
        if (stream) for (const [name, bytes, capped] of [['stdout', out, outCapped], ['stderr', err, errCapped]]) {
          if (bytes.length || capped) this.emitDirect(emit, 'process/outputDelta', { processHandle: handle, stream: name, deltaBase64: bytes.toString('base64'), capReached: capped });
        }
        this.emitDirect(emit, 'process/exited', {
          processHandle: handle, exitCode: failure ? 1 : 0,
          stdout: stream ? '' : out.toString('utf8'), stderr: stream ? '' : err.toString('utf8'),
          stdoutCapReached: outCapped, stderrCapReached: errCapped,
        });
      } finally { handles.delete(handle); }
    });
    return {};
  },
};
