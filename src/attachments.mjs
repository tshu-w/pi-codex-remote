import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { invalid } from './codex.mjs';

const TTL = 30 * 60 * 1000;
const MAX_IMG = 20 * 1024 * 1024;
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function imageMime(b) {
  if (b.subarray(0, 8).equals(PNG)) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(b.toString('ascii', 0, 6))) return 'image/gif';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw invalid('Attachments must contain PNG, JPEG, GIF or WebP image data.');
}

const checkBools = (p, ...keys) => { for (const k of keys) if (p[k] != null && typeof p[k] !== 'boolean') throw invalid(`${k} must be a boolean.`); };

export class Attachments {
  constructor({ stateDir, now = Date.now, maxBytes = 100 * 1024 * 1024, maxDirectories = 64, maxFiles = 128 }) {
    this.roots = [...new Set(['/tmp', '/private/tmp', tmpdir(), join(stateDir, 'attachments')].map(normalize))];
    Object.assign(this, { now, maxBytes, maxDirectories, maxFiles, directories: new Map(), totalBytes: 0, fileCount: 0 });
  }

  path(v) {
    if (typeof v !== 'string' || v.length > 4096 || !isAbsolute(v) || /[\x00-\x1f\x7f\\%]/.test(v) || normalize(v) !== v || v.endsWith('/') || !this.roots.some(r => v.startsWith(`${r}/`))) {
      throw invalid('Attachment paths must be normalized absolute paths inside a temporary directory or the bridge attachments directory.');
    }
    return v;
  }

  dropDir(p) {
    const dir = this.directories.get(p);
    if (!dir) return;
    for (const f of dir.files.values()) { this.totalBytes -= f.bytes; this.fileCount--; }
    this.directories.delete(p);
  }

  prune() {
    const now = this.now();
    for (const [p, d] of this.directories) if (d.expiresAt <= now) this.dropDir(p);
    if (!this.directories.size) { clearInterval(this.timer); this.timer = undefined; }
  }

  subDirs(p, owner) {
    const out = [], pre = `${p}/`;
    for (const [k, v] of this.directories) if (k.startsWith(pre) && (owner === undefined || v.owner === owner)) out.push(k);
    return out;
  }

  owns(p, owner) {
    if (typeof p !== 'string') return false;
    this.prune();
    const parent = this.directories.get(dirname(p));
    return (parent?.owner === owner && parent.files.has(p)) || this.directories.get(p)?.owner === owner || this.subDirs(p, owner).length > 0;
  }

  directory(p, owner) {
    this.prune();
    const d = this.directories.get(p);
    if (!d || d.owner !== owner) throw invalid('Attachment directory is unavailable. Select and upload the image again.');
    return d;
  }

  file(p, owner) {
    const f = this.directory(dirname(p), owner).files.get(p);
    if (!f) throw invalid('Attachment is unavailable. Select and upload the image again.');
    return f;
  }

  createDirectory(params, owner) {
    const p = this.path(params.path);
    checkBools(params, 'recursive');
    this.prune();
    if (this.directories.has(p)) { this.directory(p, owner); return {}; }
    for (const [k, d] of this.directories) {
      if (d.owner !== owner && (p.startsWith(`${k}/`) || k.startsWith(`${p}/`))) throw invalid('Attachment directory belongs to another Codex Remote stream.');
      for (const f of d.files.keys()) if (p === f || p.startsWith(`${f}/`)) throw invalid('Attachment directory path contains an uploaded file.');
    }
    if (params.recursive === false && !this.roots.includes(dirname(p)) && !this.getMetadata({ path: dirname(p) }, owner).isDirectory) throw invalid('Attachment parent is not a directory.');
    if (this.directories.size >= this.maxDirectories) throw invalid('Attachment directory limit reached. Remove unused uploads or wait for them to expire.');
    const now = this.now();
    this.directories.set(p, { owner, createdAtMs: now, modifiedAtMs: now, expiresAt: now + TTL, files: new Map() });
    this.timer ??= setInterval(() => this.prune(), 60_000).unref();
    return {};
  }

  writeFile(params, owner) {
    const p = this.path(params.path), dir = this.directory(dirname(p), owner);
    if (this.directories.has(p) || this.subDirs(p).length) throw invalid('Attachment path is a directory.');
    const data = params.dataBase64, err = 'Invalid or oversized attachment base64 (maximum 20 MiB per image).';
    if (typeof data !== 'string' || !data.length || data.length > Math.ceil(MAX_IMG / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw invalid(err);
    const bytes = Buffer.from(data, 'base64'), canonical = bytes.toString('base64');
    if (!bytes.length || bytes.length > MAX_IMG || (data !== canonical && data !== canonical.replace(/=+$/, ''))) throw invalid(err);
    const mimeType = imageMime(bytes), prev = dir.files.get(p);
    if (this.totalBytes - (prev?.bytes ?? 0) + bytes.length > this.maxBytes || (!prev && this.fileCount >= this.maxFiles)) throw invalid('Attachment cache is full. Remove unused uploads or wait for them to expire.');
    const now = this.now();
    this.totalBytes += bytes.length - (prev?.bytes ?? 0);
    if (!prev) this.fileCount++;
    dir.files.set(p, { data: canonical, mimeType, bytes: bytes.length, createdAtMs: prev?.createdAtMs ?? now, modifiedAtMs: now });
    dir.modifiedAtMs = now;
    dir.expiresAt = now + TTL;
    return {};
  }

  readFile(params, owner) { return { dataBase64: this.file(this.path(params.path), owner).data }; }

  copy(params, owner) {
    const src = this.path(params.sourcePath), dst = this.path(params.destinationPath);
    if (params.recursive !== undefined && typeof params.recursive !== 'boolean') throw invalid('recursive must be a boolean.');
    if (this.getMetadata({ path: src }, owner).isDirectory) throw invalid('Attachment copy supports image files only; directory copies are unsupported.');
    if (src === dst) throw invalid('Attachment source and destination must be different files.');
    return this.writeFile({ path: dst, dataBase64: this.file(src, owner).data }, owner);
  }

  readDirectory(params, owner) {
    const p = this.path(params.path);
    this.prune();
    const dir = this.directories.has(p) ? this.directory(p, owner) : undefined, children = this.subDirs(p, owner);
    if (!dir && !children.length) throw invalid('Attachment directory is unavailable. Select and upload the image again.');
    const entries = new Map();
    for (const f of dir?.files.keys() ?? []) { const n = f.slice(p.length + 1); entries.set(n, { fileName: n, isDirectory: false, isFile: true }); }
    for (const c of children) { const n = c.slice(p.length + 1).split('/')[0]; entries.set(n, { fileName: n, isDirectory: true, isFile: false }); }
    return { entries: [...entries.values()].sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0)) };
  }

  getMetadata(params, owner) {
    const p = this.path(params.path);
    this.prune();
    const children = this.subDirs(p), isDirectory = this.directories.has(p) || children.length > 0;
    const entry = this.directories.has(p) ? this.directory(p, owner)
      : children.length ? children.map(k => this.directory(k, owner)).reduce((a, b) => ({ createdAtMs: Math.min(a.createdAtMs, b.createdAtMs), modifiedAtMs: Math.max(a.modifiedAtMs, b.modifiedAtMs) }))
        : this.file(p, owner);
    return { isDirectory, isFile: !isDirectory, isSymlink: false, createdAtMs: entry.createdAtMs, modifiedAtMs: entry.modifiedAtMs };
  }

  remove(params, owner) {
    const p = this.path(params.path);
    checkBools(params, 'recursive', 'force');
    this.prune();
    const dir = this.directories.get(p), children = this.subDirs(p);
    if (dir || children.length) {
      if (dir) this.directory(p, owner);
      for (const c of children) this.directory(c, owner);
      if (params.recursive === false && (dir?.files.size || children.length)) throw invalid('Attachment directory is not empty.');
      for (const c of children) this.dropDir(c);
      this.dropDir(p);
    } else {
      const parent = this.directories.get(dirname(p));
      if (parent) this.directory(dirname(p), owner);
      const prev = parent?.files.get(p);
      if (prev) { parent.files.delete(p); this.totalBytes -= prev.bytes; this.fileCount--; }
      else if (params.force === false) throw invalid('Attachment is unavailable.');
    }
    this.prune();
    return {};
  }

  image(p, owner) { const f = this.file(this.path(p), owner); return { type: 'image', url: `data:${f.mimeType};base64,${f.data}` }; }
  disconnect(owner) { for (const [p, d] of this.directories) if (d.owner === owner) this.dropDir(p); this.prune(); }
  close() { clearInterval(this.timer); this.timer = undefined; this.directories.clear(); this.totalBytes = this.fileCount = 0; }
}
