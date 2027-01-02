import childProcess from 'node:child_process';
import { link, lstat, readFile, readdir, realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { liveSessionsDir } from './live-sessions.mjs';

const exec = (f, a, o) => new Promise((res, rej) => childProcess.execFile(f, a, o, (e, out) => e ? rej(e) : res(out)));
const trashScript = `use framework "Foundation"
on run argv
  set {ok, dest, err} to current application's NSFileManager's defaultManager()'s trashItemAtURL:(current application's NSURL's fileURLWithPath:(item 1 of argv)) resultingItemURL:(reference) |error|:(reference)
  if not (ok as boolean) then error (err's localizedDescription() as text)
  return dest's |path|() as text
end run`;
const canonicalPath = path => realpath(path).catch(async e => { if (e.code !== 'ENOENT') throw e; return join(await realpath(dirname(resolve(path))), basename(path)); });

export async function trashSession(path) {
  if (process.platform !== 'darwin') throw new Error('Session archive requires macOS Trash.');
  const source = resolve(path);
  if (extname(source) !== '.jsonl' || !(await lstat(source)).isFile()) throw new Error('Archive requires a regular JSONL session file; directories and symlinks are not allowed.');
  return (await exec('/usr/bin/osascript', ['-l', 'AppleScript', '-e', trashScript, source])).slice(0, -1);
}

export async function restoreSession(trashPath, originalPath) {
  const source = resolve(trashPath), dest = resolve(originalPath);
  const meta = await lstat(source).catch(e => { throw e.code === 'ENOENT' ? new Error('Trash item is missing; Trash may have been emptied. Recover the session from a backup.', { cause: e }) : e; });
  if (!meta.isFile() || extname(dest) !== '.jsonl') throw new Error('Restore requires a regular file and a JSONL destination; directories and symlinks are not allowed.');
  if (meta.dev !== (await stat(dirname(dest))).dev) throw new Error('Cannot restore across volumes safely. Restore the Trash item manually to its original volume.');
  await link(source, dest).catch(e => {
    if (e.code === 'EEXIST') throw new Error('Original session path already exists. Move or rename that file before restoring.', { cause: e });
    if (e.code === 'EXDEV') throw new Error('Cannot restore across volumes safely. Restore the Trash item manually to its original volume.', { cause: e });
    throw e;
  });
  await unlink(source).catch(e => { throw new Error('Session was restored, but its Trash link could not be removed. Both paths may remain; check them before retrying.', { cause: e }); });
}

export async function assertSessionNotOpen(path, options) {
  const [pid] = await sessionPids(path, options);
  if (pid) throw Object.assign(new Error(`Session is open in Pi (PID ${pid}). Quit it there, then retry.`), { pid });
}

export async function sessionPids(path, { ignorePids = [] } = {}) {
  const target = await canonicalPath(path), ignored = new Set(ignorePids), uid = process.getuid();
  const commands = await exec('/bin/ps', ['-axo', 'pid=,uid=,lstart=,comm='], { maxBuffer: 4 * 1024 * 1024, timeout: 5000, env: { ...process.env, LC_ALL: 'C' } })
    .catch(() => { throw new Error('Cannot check whether Pi has this session open. Try again shortly.'); });
  const processes = new Map();
  for (const line of commands.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+((?:\S+\s+){4}\d{4})\s+(.+)$/);
    if (m && Number(m[2]) === uid && !ignored.has(Number(m[1]))) processes.set(Number(m[1]), m[3].trim().replace(/\s+/g, ' '));
  }
  const dir = liveSessionsDir();
  const files = await readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw new Error(`Cannot read the records of open Pi sessions in ${dir}. Fix the folder's permissions, then retry.`); });
  const pids = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    let r;
    try { r = JSON.parse(await readFile(join(dir, f), 'utf8')); }
    catch (e) { if (e.code === 'ENOENT') continue; throw new Error(`Invalid record of an open Pi session: ${join(dir, f)}. Remove it, then retry.`); }
    if (!Number.isSafeInteger(r?.pid) || r.pid <= 0 || (r.sessionFile !== null && (typeof r.sessionFile !== 'string' || !isAbsolute(r.sessionFile)))) throw new Error(`Invalid record of an open Pi session: ${join(dir, f)}. Remove it, then retry.`);
    const started = processes.get(r.pid);
    if (started !== undefined && started === r.processStart && r.sessionFile !== null && await canonicalPath(r.sessionFile) === target) pids.push(r.pid);
  }
  return pids;
}
