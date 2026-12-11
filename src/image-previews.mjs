import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { boundedCache, invalid } from './codex.mjs';

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const imageKey = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\/[a-f0-9]{64}\.(?:png|jpg|gif|webp)$/;

export class ImagePreviews {
  constructor({ stateDir, loadEntries, maxBytes = 64 * 1024 * 1024 }) {
    this.root = `${join(resolve(stateDir), 'session-images')}/`;
    this.loadEntries = loadEntries;
    this.cache = boundedCache(128, maxBytes);
  }
  contains(path) { return typeof path === 'string' && path.startsWith(this.root); }
  path(block, threadId) {
    const ext = extensions[block.mimeType];
    if (!ext) throw invalid(`Unsupported image preview type: ${block.mimeType}`);
    return `${this.root}${threadId}/${createHash('sha256').update(block.data, 'base64').digest('hex')}.${ext}`;
  }
  remember(path, data) { this.cache.set(path, undefined, data, data.length * 2); return data; }
  image(block, threadId) { const p = this.path(block, threadId); this.remember(p, block.data); return { type: 'localImage', path: p }; }
  async read(path) {
    const key = this.contains(path) ? path.slice(this.root.length) : '', m = imageKey.exec(key);
    if (!m || m[0] !== key) throw invalid('Invalid session image path.');
    const cached = this.cache.get(path);
    if (cached !== undefined) return cached;
    for (const e of await this.loadEntries(m[1])) {
      if (e.message?.role === 'user' && Array.isArray(e.message.content)) {
        for (const b of e.message.content) if (b.type === 'image' && this.path(b, m[1]) === path) return this.remember(path, b.data);
      }
    }
    throw invalid('Image not found in this session.');
  }
  async readFile({ path }) { return { dataBase64: await this.read(path) }; }
  async getMetadata({ path }) { await this.read(path); return { isDirectory: false, isFile: true, isSymlink: false, createdAtMs: 0, modifiedAtMs: 0 }; }
  close() { this.cache.clear(); }
}
