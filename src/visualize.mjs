import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
// By namespace: a running Pi may hold an older files.mjs, against which named imports would fail to link (see index.ts).
import * as files from './handlers/files.mjs';

const { dateOf, htmlName, uuidV7, visualization } = files;

export const VISUALIZE_TOOL = 'visualize';
export const VISUALIZE_DESCRIPTION = "Save an HTML fragment, given as `html` or in the file at `path`, as `<name>.html` in this conversation's visualization folder; where the conversation is viewed in the ChatGPT app, it is shown at this point of the conversation. The fragment has no `<html>`, `<head>`, or `<body>`, loads scripts, styles, and fonts only from `cdnjs.cloudflare.com`, `cdn.jsdelivr.net`, `esm.sh`, `unpkg.com`, `fonts.googleapis.com`, `fonts.gstatic.com`, and `fonts.bunny.net`, as no other request goes through, and is at most 5 MB.";
export const VISUALIZE_PARAMETERS = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Lowercase letters, digits, and hyphens; the same name replaces that visual, also where it was shown earlier.' },
    html: { type: 'string', description: 'The fragment, instead of `path`.' },
    path: { type: 'string', description: 'Absolute path of a file that holds the fragment, instead of `html`.' },
  },
  required: ['name'],
  additionalProperties: false,
};
// As the daemon serves them (src/handlers/files.mjs).
const maxBytes = 5 * 1000 * 1000;

const ours = info => info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o022);

/**
 * Writes `<stateDir>/visualizations/YYYY/MM/DD/<threadId>/<name>.html`, replacing one of that name, and returns its path.
 * Every folder from the state directory down is a real folder of this user that no one else may write, made private
 * when missing, and the folder is one the daemon serves, checked as it checks a read; the file goes in there by rename,
 * so a link in its place is replaced, never followed.
 */
export async function saveVisualization(stateDir, threadId, name, html) {
  if (typeof threadId !== 'string' || !uuidV7.test(threadId)) throw new Error('This conversation has no visualization folder.');
  if (typeof name !== 'string' || !htmlName.test(`${name}.html`)) throw new Error('`name` must be lowercase letters, digits, and hyphens.');
  if (typeof html !== 'string') throw new Error('The fragment must be text.');
  if (Buffer.byteLength(html) > maxBytes) throw new Error('The fragment is over 5 MB.');
  // The state directory first, so that nothing is made under one a read would refuse.
  if ((await visualization(stateDir, stateDir, () => true))?.kind !== 'directory') throw new Error('The visualization folder is not a private folder of this user.');
  let dir = stateDir;
  for (const part of [null, 'visualizations', ...dateOf(threadId), threadId]) {
    if (part) dir = join(dir, part);
    await mkdir(dir, { mode: 0o700 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
    if (!ours(await lstat(dir))) throw new Error('The visualization folder is not a private folder of this user.');
  }
  const vis = await visualization(dir, stateDir, () => true);
  if (vis?.kind !== 'directory') throw new Error('The visualization folder is not a private folder of this user.');
  const path = join(dir, `${name}.html`), real = join(vis.real, `${name}.html`), temp = join(vis.real, `.${randomUUID()}.tmp`);
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(html);
    await file.close();
    await rename(temp, real);
  } catch (e) {
    await file.close().catch(() => {});
    await rm(temp, { force: true });
    throw e;
  }
  return path;
}

const within = (p, dir) => p === dir || p.startsWith(`${dir}/`);
const kept = () => new Error("`path` is where credentials or Codex Remote's state are kept.");
// Whether a real path is in the state directory, by the identity of its folders, whatever names lead to it.
async function inState(real, stateDir) {
  const state = await stat(stateDir).catch(() => undefined);
  if (!state) return true;
  for (let d = dirname(real); ; d = dirname(d)) {
    const at = await stat(d).catch(() => undefined);
    if (!at || (at.dev === state.dev && at.ino === state.ino)) return true;
    if (d === dirname(d)) return false;
  }
}

/**
 * The fragment a file holds, as a script wrote it: `path` absolute, naming a plain file of one name, reached through folders
 * only this user or the system can change, none a link but macOS's aliases into /private, not
 * where credentials are kept (as the file layer refuses them) nor in Codex Remote's state, by its name and by the real
 * place of the file opened; at most 5 MB.
 */
export async function readFragment(stateDir, path) {
  if (typeof files.isBlocked !== 'function' || typeof files.privateTo !== 'function') throw new Error('Reading a fragment from a file needs Pi restarted.');
  if (typeof path !== 'string' || !isAbsolute(path) || normalize(path) !== path || path.endsWith('/') || /[\x00-\x1f\x7f]/.test(path)) throw new Error('`path` must be an absolute path.');
  // Before anything of the file is told.
  // The state's name in any case, as a volume may not tell cases apart.
  if (files.isBlocked(path) || within(path.toLowerCase(), resolve(stateDir).toLowerCase())) throw kept();
  // Through folders only this user or the system can change, none a link but macOS's own aliases, so that none is swapped.
  if (!(await files.privateTo(dirname(path)))) throw new Error('`path` must lead through folders of yours, without links.');
  let handle;
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0)); }
  catch (e) {
    // In code, in one more backtick than the longest run the path holds.
    if (e.code === 'ENOENT') { const fence = '`'.repeat(Math.max(0, ...(path.match(/`+/g) ?? []).map(r => r.length)) + 1); throw new Error(`No file at ${fence}${path}${fence}.`); }
    if (e.code === 'ELOOP') throw new Error('`path` must name the file itself, not a link to it.');
    throw e;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) throw new Error('`path` must name a file.');
    if (opened.nlink !== 1) throw new Error('`path` must name a file of one name.');
    // Of this user's, as a folder others may add to, as /tmp, holds theirs too.
    if (opened.uid !== process.getuid?.()) throw new Error('`path` must name a file of yours.');
    // Its real place, as the file opened: checked there too.
    const real = await realpath(path), at = await lstat(real);
    if (at.dev !== opened.dev || at.ino !== opened.ino) throw new Error('The file changed while it was opened.');
    if (files.isBlocked(real) || await inState(real, stateDir)) throw kept();
    if (!(await files.privateTo(dirname(real)))) throw new Error('`path` must lead through folders of yours, without links.');
    if (opened.size > maxBytes) throw new Error('The fragment is over 5 MB.');
    const buf = Buffer.alloc(maxBytes + 1);
    let size = 0;
    for (let n; size < buf.length && (n = (await handle.read(buf, size, buf.length - size, size)).bytesRead); size += n);
    if (size > maxBytes) throw new Error('The fragment is over 5 MB.');
    return buf.subarray(0, size).toString('utf8');
  } finally { await handle.close(); }
}

/** Copies a thread's visualizations, those a read would answer, to another thread, as a copy of its history shows them. */
export async function copyVisualizations(stateDir, fromId, toId) {
  if (!uuidV7.test(fromId) || !uuidV7.test(toId)) return;
  const from = await visualization(join(stateDir, 'visualizations', ...dateOf(fromId), fromId), stateDir, () => true);
  if (from?.kind !== 'directory') return;
  for (const file of await readdir(from.real)) {
    if (!htmlName.test(file)) continue;
    const vis = await visualization(join(stateDir, 'visualizations', ...dateOf(fromId), fromId, file), stateDir, () => true);
    if (vis?.kind === 'file') await saveVisualization(stateDir, toId, file.slice(0, -5), await readFile(vis.real, 'utf8'));
  }
}
