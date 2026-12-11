import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { invalid, invalidRequest } from '../codex.mjs';

const maxBytes = 10 * 1024 * 1024;
const blockedDirs = new Set(['.ssh', '.gnupg', '.aws']);
const blockedFile = /^(?:\.env.*|.+\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa|dsa).*|authorized_keys|\.(?:npmrc|netrc|pypirc))$/i;
const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
const isBlocked = p => p.split(sep).some(part => blockedDirs.has(part.toLowerCase())) || blockedFile.test(basename(p));
const isNormalized = v => typeof v === 'string' && v.length <= 4096 && isAbsolute(v) && !/[\x00-\x1f\x7f\\]/.test(v) && normalize(v) === v && !v.endsWith('/');

async function withWorkspaceFile(protocol, filePath, fn) {
  if (!isNormalized(filePath)) return null;
  await protocol.discover({ cached: true });
  const home = await realpath(homedir()).catch(() => normalize(homedir()));
  const candidates = new Set([...protocol.loaded.values(), ...protocol.catalog.values()].map(x => x.cwd).filter(Boolean));
  const roots = [...new Set((await Promise.all([...candidates].map(c => realpath(c).catch(() => null)))).filter(r => r && r !== '/' && r !== home && !home.startsWith(`${r}/`)))];
  if (!roots.length) return null;
  let link, target, targetInfo;
  try { link = await lstat(filePath); target = await realpath(filePath); targetInfo = await lstat(target); }
  catch (e) {
    if (e.code === 'ENOENT') {
      for (let cur = dirname(filePath); ; cur = dirname(cur)) {
        const res = await realpath(cur).catch(() => null);
        if (res) { if (roots.some(r => res === r || res.startsWith(`${r}/`))) throw invalidRequest('File not found.'); break; }
        if (dirname(cur) === cur) break;
      }
    }
    return null;
  }
  if (!roots.some(r => target.startsWith(`${r}/`))) return null;
  if (isBlocked(filePath) || isBlocked(target)) throw invalid('Access to sensitive files is not allowed through Codex Remote.');
  if (!targetInfo.isFile()) throw invalid('Only regular workspace files are accessible through Codex Remote.');
  let handle;
  try { handle = await open(target, openFlags); }
  catch (e) { if (e.code === 'ENOENT') throw invalidRequest('File not found.'); if (e.code === 'ELOOP') throw invalid('Workspace file changed while opening.'); throw e; }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw invalid('Only regular workspace files are accessible through Codex Remote.');
    if (info.dev !== targetInfo.dev || info.ino !== targetInfo.ino) throw invalid('Workspace file changed while opening.');
    return await fn(handle, info, link.isSymbolicLink());
  } finally { await handle.close(); }
}

const dispatchFile = (method, workspaceFn) => async function (params, emit) {
  if (this.previews.contains(params.path)) return this.previews[method](params);
  if (this.attachments.owns(params.path, emit)) return this.attachments[method](params, emit);
  return (await withWorkspaceFile(this, params.path, workspaceFn)) ?? this.attachments[method](params, emit);
};

export const filesHandlers = {
  ...Object.fromEntries(['writeFile', 'readDirectory', 'copy', 'remove'].map(m => [`fs/${m}`, async function (p, emit) { return this.attachments[m](p, emit); }])),
  async 'fs/createDirectory'(params, emit) {
    const root = `${join(this.stateDir, 'visualizations')}/`;
    const m = typeof params.path === 'string' && params.path.startsWith(root) ? /^\d{4}\/\d{2}\/\d{2}\/([0-9a-f-]{36})$/i.exec(params.path.slice(root.length)) : null;
    if (m && this.catalog.has(m[1])) throw Object.assign(new Error('EACCES: Codex Remote does not expose visualization filesystem access.'), { code: -32000 });
    return this.attachments.createDirectory(params, emit);
  },
  'fs/readFile': dispatchFile('readFile', async (handle, info) => {
    if (info.size > maxBytes) throw invalid('Workspace file exceeds the 10 MiB read limit.');
    const buf = Buffer.allocUnsafe(Math.min(info.size, maxBytes) + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) break;
      if ((offset += bytesRead) > maxBytes) throw invalid('Workspace file exceeds the 10 MiB read limit.');
    }
    return { dataBase64: buf.subarray(0, offset).toString('base64') };
  }),
  'fs/getMetadata': dispatchFile('getMetadata', async (_h, info, isSymlink) => ({
    isDirectory: false, isFile: true, isSymlink, createdAtMs: Math.floor(info.birthtimeMs || 0), modifiedAtMs: Math.floor(info.mtimeMs || 0),
  })),
};
