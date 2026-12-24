import { constants } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { invalid, invalidRequest } from '../codex.mjs';

const maxBytes = 10 * 1024 * 1024, visualizationBytes = 5 * 1000 * 1000;
// Where credentials are kept, by name, in any case: folders of that name, files whose name fits a pattern (`*` for any
// text), and paths that end in, or run through, these names. Read by the file layer here and by the commands' sandbox.
export const credentialNames = {
  folders: ['.ssh', '.gnupg', '.aws', '.kube', '.azure'],
  files: [
    '.env*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', 'id_ed25519*', 'id_ecdsa*', 'id_dsa*', 'authorized_keys', 'auth.json',
    '.npmrc', '.netrc', '.pypirc', '.git-credentials', 'application_default_credentials.json', '.pgpass', '.vault-token', '.boto',
    '.s3cfg', '.terraformrc', 'credentials.tfrc.json', '.my.cnf',
  ],
  paths: ['gh/hosts.yml', 'gh/hosts.yaml', 'git/credentials', '.docker/config.json', '.config/gcloud', '.cargo/credentials', '.cargo/credentials.toml', '.gem/credentials'],
};
const blockedDirs = new Set(credentialNames.folders);
const blockedFile = new RegExp(`^(?:${credentialNames.files.map(f => f.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')).join('|')})$`, 'is');
const blockedPaths = credentialNames.paths.map(p => `/${p.toLowerCase()}/`);
const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
/** Whether a path is one where credentials are kept, by its names, as the file layer refuses it. */
export const isBlocked = p => p.split(sep).some(part => blockedDirs.has(part.toLowerCase())) || blockedFile.test(basename(p))
  || blockedPaths.some(b => `${p.toLowerCase()}/`.includes(b));
const isNormalized = v => typeof v === 'string' && v.length <= 4096 && isAbsolute(v) && !/[\x00-\x1f\x7f\\]/.test(v) && normalize(v) === v && !v.endsWith('/');

const isWithin = (p, dir) => p === dir || p.startsWith(`${dir}/`);
/** An error that says, for the log, what kind of path was refused. */
const because = (reason, error) => Object.assign(error, { reason });

/** Why a path is not normalized, for the log; never the path itself. */
const shapeOf = p => typeof p !== 'string' || !isAbsolute(p) ? 'relative' : p.length > 1 && p.endsWith('/') && isNormalized(p.slice(0, -1)) ? 'trailing-slash' : 'not-normalized';

export const uuidV7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i, htmlName = /^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/;
/** The date folders the App files a thread's visualizations under, from the time in its UUIDv7 ID. */
export const dateOf = id => {
  const d = new Date(Number.parseInt(`${id.slice(0, 8)}${id.slice(9, 13)}`, 16));
  return [String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, '0'), String(d.getUTCDate()).padStart(2, '0')];
};

// A folder only this user, or the system, can change the entries of: owned by either, writable by no one else, unless
// sticky, where others may add entries but not replace ours. Access lists are not read.
const owned = info => info.uid === process.getuid?.() && !(info.mode & 0o022);
export async function privateTo(dir) {
  for (let d = dir; ; d = dirname(d)) {
    const info = await lstat(d).catch(() => undefined);
    // The one link allowed on the way is macOS's own alias of /var, /tmp, or /etc into /private, whose real path the caller
    // checks as well.
    const alias = process.platform === 'darwin' && info?.isSymbolicLink() && info.uid === 0 && ['/var', '/tmp', '/etc'].includes(d) && await readlink(d).catch(() => undefined) === `private${d}`;
    if (!info || !(info.isDirectory() || alias)) return false;
    if (![process.getuid?.(), 0].includes(info.uid) || (info.isDirectory() && (info.mode & 0o022) && !(info.mode & 0o1000))) return false;
    if (d === dirname(d)) return true;
  }
}

/**
 * A visualization the App reads from where it files them, <codexHome>/visualizations/YYYY/MM/DD/<thread ID>/<name>.html,
 * or a folder on the way there: { kind: 'directory' | 'file', info }, or { reject } with the check a path there failed. Only real folders and a regular file, none a link,
 * of a thread in the catalog, dated as the App dates it; anything else is undefined and answers as before.
 */
/** Deletes a thread's visualization folder, only where it passes the checks of a read. */
export async function removeVisualizations(stateDir, threadId) {
  if (!uuidV7.test(threadId)) return;
  const vis = await visualization(join(stateDir, 'visualizations', ...dateOf(threadId), threadId), stateDir, () => true);
  if (vis?.kind === 'directory') await rm(vis.real, { recursive: true, force: true }).catch(e => console.error(`${new Date().toISOString()} visualizations of a deleted thread stay: ${e.code ?? 'error'}`));
}

export async function visualization(path, stateDir, known) {
  const root = resolve(stateDir);
  if (!isNormalized(path) || !isWithin(path, root) || isBlocked(path)) return;
  const parts = path === root ? [] : path.slice(root.length + 1).split('/');
  if (parts.length && parts[0] !== 'visualizations') return;
  // Past this point a refusal says, for the log, which check it failed: never the path.
  const no = reject => ({ reject });
  if (parts.length > 6) return no('vis-depth');
  const [, y, m, d, id, file] = parts;
  if (id !== undefined && !uuidV7.test(id)) return no('vis-thread-id');
  if (id !== undefined && dateOf(id).join('/') !== `${y}/${m}/${d}`) return no('vis-thread-date');
  // Date folders as calendar dates go: a year, a month 01-12, a day the month has.
  if (y !== undefined && !/^\d{4}$/.test(y)) return no('vis-date');
  if (m !== undefined && !(/^\d{2}$/.test(m) && +m >= 1 && +m <= 12)) return no('vis-date');
  if (d !== undefined && !(/^\d{2}$/.test(d) && +d >= 1 && +d <= new Date(Date.UTC(+y, +m, 0)).getUTCDate())) return no('vis-date');
  if (file !== undefined && !htmlName.test(file)) return no('vis-name');
  // The catalog last, as it may have to be read again.
  if (id !== undefined && !(await known(id))) return no('vis-thread-unknown');
  // Only processes of this user may move what is checked: everything is checked and opened at the state directory's
  // real place, every folder up from which is ours or the system's alone. Access lists that grant others more are not
  // read; they are not expected on a home directory.
  // The App takes codexHome itself for a folder that is no link.
  const top = await lstat(root).catch(() => undefined), real0 = await realpath(root).catch(() => undefined);
  if (!top?.isDirectory() || !real0) return no('vis-root');
  if (!(await privateTo(dirname(root))) || !(await privateTo(real0))) return no('vis-private');
  const at = await lstat(real0).catch(() => undefined);
  if (at?.dev !== top.dev || at?.ino !== top.ino) return no('vis-root');
  let info;
  for (let i = 0; i <= parts.length; i++) {
    info = await lstat(join(real0, ...parts.slice(0, i))).catch(() => undefined);
    const last = i === parts.length;
    if (!info) return no('vis-missing');
    if (info.isSymbolicLink()) return no('vis-link');
    if (last && file !== undefined) {
      if (!info.isFile() || info.nlink !== 1) return no('vis-file');
      if (info.size > visualizationBytes) return no('vis-size');
    } else if (!info.isDirectory()) return no('vis-folder');
    else if (!owned(info)) return no('vis-private');
  }
  const real = join(real0, ...parts);
  if (isBlocked(real)) return;
  if (await realpath(real).catch(() => undefined) !== real) return no('vis-realpath');
  return { kind: file === undefined ? 'directory' : 'file', info, real };
}

/**
 * Whether a real path lies outside the state directory by identity, not by name: on a case-insensitive volume one folder
 * has more than one spelling. A folder on the way that cannot be checked, or a state directory that cannot be, counts as
 * inside.
 */
async function outside(target, privateDir) {
  const root = await lstat(privateDir).catch(() => undefined);
  if (!root?.isDirectory()) return false;
  for (let d = target; ; d = dirname(d)) {
    const info = await lstat(d).catch(() => undefined);
    if (!info || (info.dev === root.dev && info.ino === root.ino)) return false;
    if (d === dirname(d)) return true;
  }
}

// Codex Remote's own state stays private: its paths answer like any non-attachment path. A path left to the attachments
// comes back as { skip: <kind of path> }.
async function withFile(filePath, stateDir, fn, dirFn) {
  if (!isNormalized(filePath)) return { skip: shapeOf(filePath) };
  const privateDir = await realpath(stateDir).catch(() => resolve(stateDir)), sensitive = () => because('sensitive', invalid('Access to sensitive files is not allowed through Codex Remote.'));
  if (isWithin(filePath, resolve(stateDir)) || isWithin(filePath, privateDir)) return { skip: 'state-dir' };
  if (isBlocked(filePath)) throw sensitive();
  let link, target, targetInfo;
  try { link = await lstat(filePath); target = await realpath(filePath); targetInfo = await lstat(target); }
  catch (e) { if (e.code === 'ENOENT') throw because('missing', invalidRequest('No such file or directory (os error 2)')); return { skip: `stat-${e.code ?? 'error'}` }; }
  if (isBlocked(target) || isWithin(target, privateDir) || !(await outside(target, privateDir))) throw sensitive();
  // A folder answers as the one checked: still there after the checks.
  if (dirFn && targetInfo.isDirectory()) {
    const now = await lstat(target).catch(() => undefined), at = await realpath(filePath).catch(() => undefined);
    if (at !== target || now?.dev !== targetInfo.dev || now?.ino !== targetInfo.ino) throw because('changed', invalid('File changed while opening.'));
    return dirFn(now, link.isSymbolicLink());
  }
  if (!targetInfo.isFile()) throw because('not-file', invalid('Only regular files are accessible through Codex Remote.'));
  let handle;
  try { handle = await open(target, openFlags); }
  catch (e) { if (e.code === 'ENOENT') throw because('missing', invalidRequest('No such file or directory (os error 2)')); if (e.code === 'ELOOP') throw because('changed', invalid('File changed while opening.')); throw because(`open-${e.code ?? 'error'}`, e); }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw because('not-file', invalid('Only regular files are accessible through Codex Remote.'));
    if (info.dev !== targetInfo.dev || info.ino !== targetInfo.ino) throw because('changed', invalid('File changed while opening.'));
    // And its name still leads where it was checked, as a folder's does.
    if (await realpath(filePath).catch(() => undefined) !== target) throw because('changed', invalid('File changed while opening.'));
    return await fn(handle, info, link.isSymbolicLink());
  } finally { await handle.close(); }
}

// Folders on the way answer only that they are folders: their times would tell when private state changed.
const directoryMetadata = () => ({ isDirectory: true, isFile: false, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0, sizeBytes: null });
const metadata = (info, isSymlink) => ({
  isDirectory: info.isDirectory(), isFile: info.isFile(), isSymlink, createdAtMs: Math.floor(info.birthtimeMs || 0), modifiedAtMs: Math.floor(info.mtimeMs || 0),
  sizeBytes: info.isFile() ? info.size : null,
});
const metadataOnly = () => (invalid('Codex Remote reads metadata only for normalized absolute paths outside its own state directory.'));

/** Opens a visualization without following a link, as one that stays where it was checked. */
async function withVisualization(path, real, checked, fn) {
  let handle;
  try { handle = await open(path, openFlags); }
  catch (e) { if (e.code === 'ENOENT') throw because('missing', invalidRequest('No such file or directory (os error 2)')); throw because('changed', invalid('File changed while opening.')); }
  try {
    // The file opened is the one checked, still there, and not a second name of another.
    const info = await handle.stat(), now = await lstat(path).catch(() => undefined), at = await realpath(path).catch(() => undefined);
    if (!info.isFile() || info.nlink !== 1 || info.size > visualizationBytes || info.dev !== checked.dev || info.ino !== checked.ino || now?.ino !== info.ino || now?.dev !== info.dev || at !== real) throw because('changed', invalid('File changed while opening.'));
    const out = await fn(handle, info, false);
    // A file that grew while it was read is not the one checked.
    if (out.dataBase64 !== undefined && Buffer.byteLength(out.dataBase64, 'base64') > visualizationBytes) throw because('changed', invalid('File changed while opening.'));
    return out;
  } finally { await handle.close(); }
}

async function readAll(handle, info) {
  if (info.size > maxBytes) throw because('too-large', invalid('File exceeds the 10 MiB read limit.'));
  const buf = Buffer.allocUnsafe(Math.min(info.size, maxBytes) + 1);
  let offset = 0;
  while (offset < buf.length) {
    const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
    if (!bytesRead) break;
    if ((offset += bytesRead) > maxBytes) throw because('too-large', invalid('File exceeds the 10 MiB read limit.'));
  }
  return { dataBase64: buf.subarray(0, offset).toString('base64') };
}

/** A visualization's file, read with the checks fs/readFile makes there, and only there: never another of its places. */
export async function readVisualization(protocol, path) {
  const vis = await visualization(path, protocol.stateDir, knownThread(protocol));
  if (vis?.kind !== 'file') throw because(vis?.reject ?? 'missing', invalidRequest('No such file or directory (os error 2)'));
  return Buffer.from((await withVisualization(vis.real, vis.real, vis.info, readAll)).dataBase64, 'base64');
}

/** Whether the attachment cache takes a path at all; holding one beneath it is not enough. */
const accepted = (attachments, path) => { try { attachments.path(path); return true; } catch { return false; } };

/** Whether a thread is in the catalog: one not yet in it, as after a restart, is looked for again, at most once a minute for
 * these reads, and a failed look finds nothing. */
const knownThread = protocol => async id => {
  if (protocol.catalog.has(id)) return true;
  // A rescan under way serves this request too.
  if (protocol.discovery) { await protocol.discovery.catch(() => {}); if (protocol.catalog.has(id)) return true; }
  // A catalog the watcher keeps current needs no rescan; one that does counts against the limit only when it runs.
  if (protocol.catalogReady && protocol.catalogWatcher && !protocol.catalogStale) return false;
  if (Date.now() - (protocol.visualizationLookAt ?? 0) < 60_000) return false;
  protocol.visualizationLookAt = Date.now();
  await protocol.discover({ cached: true }).catch(() => {});
  return protocol.catalog.has(id);
};

const dispatchFile = (method, fileFn, dirFn) => async function (params, emit) {
  const tagged = async (reason, read) => { try { return await read(); } catch (e) { e.reason ??= reason; throw e; } };
  if (this.previews.contains(params.path)) return tagged('preview', () => this.previews[method](params));
  if (this.attachments.owns(params.path, emit) && accepted(this.attachments, params.path)) return tagged('attachment', () => this.attachments[method](params, emit));
  const known = knownThread(this);
  const vis = await visualization(params.path, this.stateDir, known);
  if (vis?.kind === 'directory' && method === 'getMetadata') return directoryMetadata();
  if (vis?.kind === 'file') return tagged('visualization', () => withVisualization(vis.real, vis.real, vis.info, fileFn));
  const found = await withFile(params.path, this.stateDir, fileFn, dirFn);
  if (!found.skip) return found;
  const reason = vis?.reject ?? found.skip;
  // Metadata of a path the attachments do not hold is refused for what it is, not as a misplaced attachment.
  const attachmentPath = typeof params.path === 'string' && this.attachments.roots.some(r => params.path.startsWith(`${r}/`))
    && (found.skip !== 'state-dir' || isWithin(params.path, join(resolve(this.stateDir), 'attachments')));
  if (method === 'getMetadata' && !attachmentPath) throw because(reason, metadataOnly());
  return tagged(reason, () => this.attachments[method](params, emit));
};

const getMetadata = dispatchFile('getMetadata', async (_h, info, isSymlink) => metadata(info, isSymlink), async (info, isSymlink) => metadata(info, isSymlink));

export const filesHandlers = {
  ...Object.fromEntries(['writeFile', 'copy', 'remove'].map(m => [`fs/${m}`, async function (p, emit) { return this.attachments[m](p, emit); }])),
  // A thread's visualization folders list what a read there would answer, as the native server lists a folder; other
  // folders are the attachment cache's.
  async 'fs/readDirectory'(params, emit) {
    const vis = await visualization(params.path, this.stateDir, knownThread(this));
    if (vis?.kind !== 'directory') return this.attachments.readDirectory(params, emit);
    const entries = [];
    for (const e of await readdir(vis.real, { withFileTypes: true }).catch(() => [])) {
      const child = await visualization(join(params.path, e.name), this.stateDir, knownThread(this));
      // A file only when it opens as a read there opens it.
      if (child?.kind === 'file' && !(await withVisualization(child.real, child.real, child.info, async () => ({})).then(() => true, () => false))) continue;
      if (child?.kind) entries.push({ fileName: e.name, isDirectory: child.kind === 'directory', isFile: child.kind === 'file' });
    }
    return { entries };
  },
  async 'fs/createDirectory'(params, emit) {
    const root = `${join(this.stateDir, 'visualizations')}/`;
    const m = typeof params.path === 'string' && params.path.startsWith(root) ? /^\d{4}\/\d{2}\/\d{2}\/([0-9a-f-]{36})$/i.exec(params.path.slice(root.length)) : null;
    if (m && this.catalog.has(m[1])) throw Object.assign(new Error('EACCES: Codex Remote does not expose visualization filesystem access.'), { code: -32000, expected: true });
    return this.attachments.createDirectory(params, emit);
  },
  'fs/readFile': dispatchFile('readFile', readAll),
  // As the native server: a single trailing slash names the same path; folders answer their metadata, never contents.
  async 'fs/getMetadata'(params, emit) {
    const p = params.path, path = typeof p === 'string' && p.length > 1 && p.endsWith('/') && !p.endsWith('//') ? p.slice(0, -1) : p;
    if (path === '/') return metadata(await lstat('/'), false);
    return getMetadata.call(this, { ...params, path }, emit);
  },
};
