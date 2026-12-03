import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { invalid, invalidRequest } from '../codex.mjs';

const maxWorkspaceFileBytes = 10 * 1024 * 1024;
const blockedDirNames = new Set(['.ssh', '.gnupg', '.aws']);
const blockedFilePattern = /^(?:\.env.*|.+\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa|dsa).*|authorized_keys|\.(?:npmrc|netrc|pypirc))$/i;
const openFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);

function isBlockedWorkspacePath(filePath) {
  const parts = filePath.split(sep).filter(Boolean);
  if (parts.some(part => blockedDirNames.has(part.toLowerCase()))) return true;
  return blockedFilePattern.test(basename(filePath));
}

function isNormalizedPath(value) {
  return typeof value === 'string' && value.length <= 4096 && isAbsolute(value)
    && !/[\x00-\x1f\x7f\\]/.test(value) && normalize(value) === value && !value.endsWith('/');
}

async function workspaceRoots(protocol) {
  await protocol.discover({ cached: true });
  const home = await realpath(homedir()).catch(() => normalize(homedir()));
  const candidates = new Set();
  for (const rpc of protocol.loaded.values()) if (rpc.cwd) candidates.add(rpc.cwd);
  for (const record of protocol.catalog.values()) if (record.cwd) candidates.add(record.cwd);
  const roots = new Set();
  for (const cwd of candidates) {
    const resolved = await realpath(cwd).catch(() => null);
    if (!resolved || resolved === '/' || resolved === home || home.startsWith(`${resolved}/`)) continue;
    roots.add(resolved);
  }
  return [...roots];
}

async function existingAncestor(filePath) {
  let current = dirname(filePath);
  while (true) {
    const resolved = await realpath(current).catch(() => null);
    if (resolved) return resolved;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function resolveWorkspaceFile(protocol, filePath) {
  if (!isNormalizedPath(filePath)) return null;
  const roots = await workspaceRoots(protocol);
  if (!roots.length) return null;
  let link;
  let target;
  let targetInfo;
  try {
    link = await lstat(filePath);
    target = await realpath(filePath);
    targetInfo = await lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') {
      const ancestor = await existingAncestor(filePath);
      if (ancestor && roots.some(root => ancestor === root || ancestor.startsWith(`${root}/`))) {
        throw invalidRequest('File not found.');
      }
    }
    return null;
  }
  if (!roots.some(root => target.startsWith(`${root}/`))) return null;
  if (isBlockedWorkspacePath(filePath) || isBlockedWorkspacePath(target)) {
    throw invalid('Access to sensitive files is not allowed through Codex Remote.');
  }
  if (!targetInfo.isFile()) {
    throw invalid('Only regular workspace files are accessible through Codex Remote.');
  }
  return { target, targetInfo, roots, isSymlink: link.isSymbolicLink() };
}

async function openWorkspaceFile(resolved) {
  let handle;
  try {
    handle = await open(resolved.target, openFlags);
  } catch (error) {
    if (error.code === 'ENOENT') throw invalidRequest('File not found.');
    if (error.code === 'ELOOP') throw invalid('Workspace file changed while opening.');
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw invalid('Only regular workspace files are accessible through Codex Remote.');
    if (info.dev !== resolved.targetInfo.dev || info.ino !== resolved.targetInfo.ino) {
      throw invalid('Workspace file changed while opening.');
    }
    return { handle, info };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readWorkspaceFile(protocol, filePath) {
  const resolved = await resolveWorkspaceFile(protocol, filePath);
  if (!resolved) return null;
  const { handle, info } = await openWorkspaceFile(resolved);
  try {
    if (info.size > maxWorkspaceFileBytes) throw invalid('Workspace file exceeds the 10 MiB read limit.');
    const buffer = Buffer.allocUnsafe(Math.min(info.size, maxWorkspaceFileBytes) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      if (offset > maxWorkspaceFileBytes) throw invalid('Workspace file exceeds the 10 MiB read limit.');
    }
    return { dataBase64: buffer.subarray(0, offset).toString('base64') };
  } finally {
    await handle.close();
  }
}

async function workspaceFileMetadata(protocol, filePath) {
  const resolved = await resolveWorkspaceFile(protocol, filePath);
  if (!resolved) return null;
  const { handle, info } = await openWorkspaceFile(resolved);
  try {
    return {
      isDirectory: false,
      isFile: true,
      isSymlink: resolved.isSymlink,
      createdAtMs: Math.floor(info.birthtimeMs || 0),
      modifiedAtMs: Math.floor(info.mtimeMs || 0),
    };
  } finally {
    await handle.close();
  }
}

export const filesHandlers = {
  async 'fs/createDirectory'(params, emit) {
    const root = `${join(this.stateDir, 'visualizations')}/`;
    const match = typeof params.path === 'string' && params.path.startsWith(root)
      ? /^(\d{4})\/(\d{2})\/(\d{2})\/([0-9a-f-]{36})$/i.exec(params.path.slice(root.length)) : null;
    if (match && this.catalog.has(match[4])) {
      // Desktop skips optional visualization setup on a filesystem permission error.
      throw Object.assign(new Error('EACCES: Codex Remote does not expose visualization filesystem access.'), { code: -32000 });
    }
    return this.attachments.createDirectory(params, emit);
  },
  async 'fs/writeFile'(params, emit) { return this.attachments.writeFile(params, emit); },
  async 'fs/readFile'(params, emit) {
    if (this.previews.contains(params.path)) return this.previews.readFile(params);
    if (this.attachments.owns(params.path, emit)) return this.attachments.readFile(params, emit);
    const workspace = await readWorkspaceFile(this, params.path);
    if (workspace) return workspace;
    return this.attachments.readFile(params, emit);
  },
  async 'fs/readDirectory'(params, emit) { return this.attachments.readDirectory(params, emit); },
  async 'fs/copy'(params, emit) { return this.attachments.copy(params, emit); },
  async 'fs/getMetadata'(params, emit) {
    if (this.previews.contains(params.path)) return this.previews.getMetadata(params);
    if (this.attachments.owns(params.path, emit)) return this.attachments.getMetadata(params, emit);
    const workspace = await workspaceFileMetadata(this, params.path);
    if (workspace) return workspace;
    return this.attachments.getMetadata(params, emit);
  },
  async 'fs/remove'(params, emit) { return this.attachments.remove(params, emit); },
};
