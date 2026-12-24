import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
// By namespace: a running Pi may hold an older files.mjs, against which named imports would fail to link (see index.ts).
import * as files from './handlers/files.mjs';

const { dateOf, htmlName, uuidV7, visualization } = files;

export const VISUALIZE_TOOL = 'visualize';
export const VISUALIZE_DESCRIPTION = "Saves an HTML fragment as <name>.html in this conversation's visualization folder; where the conversation is viewed in the ChatGPT app, it is shown at this point of the conversation. `name` is lowercase letters, digits, and hyphens; the same name replaces that visual, also where it was shown earlier. The fragment has no <html>, <head>, or <body>, loads scripts, styles, and fonts only from cdnjs.cloudflare.com, cdn.jsdelivr.net, esm.sh, unpkg.com, fonts.googleapis.com, fonts.gstatic.com, and fonts.bunny.net, as no other request goes through, and is at most 5 MB. The result gives the file's path.";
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
  if (typeof threadId !== 'string' || !uuidV7.test(threadId)) throw new Error("This conversation's ID has no date, so it has no visualization folder.");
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
