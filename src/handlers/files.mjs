import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { invalid, invalidRequest } from '../codex.mjs';

const maxBytes = 10 * 1024 * 1024;
const blockedDirs = new Set(['.ssh', '.gnupg', '.aws']);
const blockedFile = /^(?:\.env.*|.+\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa|dsa).*|authorized_keys|auth\.json|\.(?:npmrc|netrc|pypirc|git-credentials))$/i;
const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const isBlocked = p => p.split(sep).some(part => blockedDirs.has(part.toLowerCase())) || blockedFile.test(basename(p)) || /\/gh\/hosts\.ya?ml$/i.test(p);
const isNormalized = v => typeof v === 'string' && v.length <= 4096 && isAbsolute(v) && !/[\x00-\x1f\x7f\\]/.test(v) && normalize(v) === v && !v.endsWith('/');

const isWithin = (p, dir) => p === dir || p.startsWith(`${dir}/`);
/** An error that says, for the log, what kind of path was refused. */
const because = (reason, error) => Object.assign(error, { reason });

/** Why a path is not normalized, for the log; never the path itself. */
const shapeOf = p => typeof p !== 'string' || !isAbsolute(p) ? 'relative' : p.length > 1 && p.endsWith('/') && isNormalized(p.slice(0, -1)) ? 'trailing-slash' : 'not-normalized';

// Codex Remote's own state stays private: its paths answer like any non-attachment path. A path left to the attachments
// comes back as { skip: <kind of path> }.
async function withFile(filePath, stateDir, fn) {
  if (!isNormalized(filePath)) return { skip: shapeOf(filePath) };
  const privateDir = await realpath(stateDir).catch(() => resolve(stateDir)), sensitive = () => because('sensitive', invalid('Access to sensitive files is not allowed through Codex Remote.'));
  if (isWithin(filePath, resolve(stateDir)) || isWithin(filePath, privateDir)) return { skip: 'state-dir' };
  if (isBlocked(filePath)) throw sensitive();
  let link, target, targetInfo;
  try { link = await lstat(filePath); target = await realpath(filePath); targetInfo = await lstat(target); }
  catch (e) { if (e.code === 'ENOENT') throw because('missing', invalidRequest('File not found.')); return { skip: `stat-${e.code ?? 'error'}` }; }
  if (isBlocked(target) || isWithin(target, privateDir)) throw sensitive();
  if (!targetInfo.isFile()) throw because('not-file', invalid('Only regular files are accessible through Codex Remote.'));
  let handle;
  try { handle = await open(target, openFlags); }
  catch (e) { if (e.code === 'ENOENT') throw because('missing', invalidRequest('File not found.')); if (e.code === 'ELOOP') throw because('changed', invalid('File changed while opening.')); throw because(`open-${e.code ?? 'error'}`, e); }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw because('not-file', invalid('Only regular files are accessible through Codex Remote.'));
    if (info.dev !== targetInfo.dev || info.ino !== targetInfo.ino) throw because('changed', invalid('File changed while opening.'));
    return await fn(handle, info, link.isSymbolicLink());
  } finally { await handle.close(); }
}

const dispatchFile = (method, fileFn) => async function (params, emit) {
  const tagged = async (reason, read) => { try { return await read(); } catch (e) { e.reason ??= reason; throw e; } };
  if (this.previews.contains(params.path)) return tagged('preview', () => this.previews[method](params));
  if (this.attachments.owns(params.path, emit)) return tagged('attachment', () => this.attachments[method](params, emit));
  const found = await withFile(params.path, this.stateDir, fileFn);
  return found.skip ? tagged(found.skip, () => this.attachments[method](params, emit)) : found;
};

export const filesHandlers = {
  ...Object.fromEntries(['writeFile', 'readDirectory', 'copy', 'remove'].map(m => [`fs/${m}`, async function (p, emit) { return this.attachments[m](p, emit); }])),
  async 'fs/createDirectory'(params, emit) {
    const root = `${join(this.stateDir, 'visualizations')}/`;
    const m = typeof params.path === 'string' && params.path.startsWith(root) ? /^\d{4}\/\d{2}\/\d{2}\/([0-9a-f-]{36})$/i.exec(params.path.slice(root.length)) : null;
    if (m && this.catalog.has(m[1])) throw Object.assign(new Error('EACCES: Codex Remote does not expose visualization filesystem access.'), { code: -32000, expected: true });
    return this.attachments.createDirectory(params, emit);
  },
  'fs/readFile': dispatchFile('readFile', async (handle, info) => {
    if (info.size > maxBytes) throw because('too-large', invalid('File exceeds the 10 MiB read limit.'));
    const buf = Buffer.allocUnsafe(Math.min(info.size, maxBytes) + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) break;
      if ((offset += bytesRead) > maxBytes) throw because('too-large', invalid('File exceeds the 10 MiB read limit.'));
    }
    return { dataBase64: buf.subarray(0, offset).toString('base64') };
  }),
  'fs/getMetadata': dispatchFile('getMetadata', async (_h, info, isSymlink) => ({
    isDirectory: false, isFile: true, isSymlink, createdAtMs: Math.floor(info.birthtimeMs || 0), modifiedAtMs: Math.floor(info.mtimeMs || 0),
  })),
};
