import "./isolated.mjs";
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { listSessions, loadSession, projectHistory, readFirstUserText, readHeader, readHistory, readSearchText } from '../src/history.mjs';
import { Protocol } from '../src/protocol.mjs';
import { restoreEnv, tempDir } from './harness.mjs';

const header = { type: 'session', id: 'session', cwd: '/project', timestamp: '2026-01-01T00:00:00Z' };
const message = (text, id = 'user', parentId = null) => ({ type: 'message', id, parentId, message: { role: 'user', content: text } });
const jsonl = (...records) => records.map(record => JSON.stringify(record)).join('\n') + '\n';

async function fixture(t) {
  const root = await tempDir(t, 'history-cache-');
  restoreEnv(t, { PI_CODING_AGENT_SESSION_DIR: root });
  const readFile = fs.readFile;
  let reads = 0;
  t.mock.method(fs, 'readFile', (...args) => { reads++; return readFile(...args); });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return { root, reads: () => reads };
}

test('history caches reuse reads and invalidate external edits, branches, moves and directory switches', async t => {
  const f = await fixture(t);
  const file = join(f.root, 'session.jsonl');
  await fs.writeFile(file, jsonl(header, message('first')));
  const sessions = await listSessions();
  assert.equal(f.reads(), 1);
  sessions[0].created.setFullYear(2000);
  const history = await readHistory(file);
  history.entries[0].message.content = 'mutated';
  assert.equal((await readHistory(file)).entries[0].message.content, 'first');
  assert.equal((await listSessions())[0].created.getFullYear(), 2026);
  assert.equal(await readSearchText(file), 'first');
  assert.equal(f.reads(), 1, 'warm list/history/search do not read file contents');
  assert.deepEqual(await listSessions({ cwd: '/elsewhere' }), []);

  await fs.appendFile(file, jsonl(message('second', 'second', 'user')));
  assert.equal(await readSearchText(file), 'first\nsecond');
  await fs.appendFile(file, jsonl(message('edited', 'edited', 'user')));
  assert.equal(await readSearchText(file), 'first\nedited', 'abandoned branch is not searchable');
  const previous = await fs.stat(file);
  await fs.writeFile(file, jsonl(header, message('other')));
  await fs.utimes(file, previous.atime, previous.mtime);
  assert.equal((await listSessions())[0].firstMessage, 'other');
  const sameSize = await fs.stat(file);
  await fs.writeFile(file, jsonl(header, message('third')));
  await fs.utimes(file, sameSize.atime, sameSize.mtime);
  assert.equal(await readSearchText(file), 'third', 'ctime detects same-size replacements with restored mtime');

  const moved = join(f.root, 'moved.jsonl');
  await fs.rename(file, moved);
  await assert.rejects(readHistory(file), { code: 'ENOENT' });
  assert.equal((await listSessions())[0].path, moved);
  const other = join(f.root, 'other');
  await fs.mkdir(other);
  process.env.PI_CODING_AGENT_SESSION_DIR = other;
  assert.deepEqual(await listSessions(), []);
  await fs.writeFile(join(other, 'session.jsonl'), jsonl({ ...header, id: 'other' }, message('new directory')));
  assert.equal((await listSessions())[0].id, 'other');

  await fs.writeFile(moved, jsonl(header, message('valid')) + '{"type":');
  assert.equal((await readHistory(moved)).entries.length, 1);
  const before = f.reads();
  await readHistory(moved);
  assert.equal(f.reads(), before + 1, 'incomplete tails are not cached');
  await fs.appendFile(moved, '"session_info","id":"name","parentId":"user","name":"completed"}\n');
  assert.equal(await readSearchText(moved), 'valid\ncompleted');
  await fs.writeFile(moved, jsonl(header) + 'invalid\n');
  await assert.rejects(readHistory(moved), /Invalid Pi history/);
  await assert.rejects(readHistory(moved), /Invalid Pi history/);
  await fs.writeFile(moved, jsonl(header, message('fixed')));
  assert.equal(await readSearchText(moved), 'fixed');
});

test('compact search survives history LRU eviction and oversized images bypass the history cache', async t => {
  const f = await fixture(t);
  const files = [];
  for (let i = 0; i < 130; i++) {
    const file = join(f.root, `${i}.jsonl`);
    files.push(file);
    await fs.writeFile(file, jsonl({ ...header, id: String(i) }, message(`text ${i}`)));
  }
  await listSessions();
  assert.equal(f.reads(), 130);
  await listSessions();
  for (let i = 0; i < files.length; i++) assert.equal(await readSearchText(files[i]), `text ${i}`);
  assert.equal(f.reads(), 130, 'list plus repeated search stays warm beyond history entry capacity');

  const file = join(f.root, 'large.jsonl');
  const image = 'a'.repeat(33 * 1024 * 1024);
  await fs.writeFile(file, jsonl(header, message([{ type: 'text', text: 'caption' }, { type: 'image', mimeType: 'image/png', data: image }])));
  assert.equal((await readHistory(file)).entries[0].message.content[1].data, image);
  const before = f.reads();
  assert.equal((await readHistory(file)).entries[0].message.content[1].data.length, image.length);
  assert.equal(f.reads(), before + 1, 'oversized history is read in full but not retained');
  assert.equal(await readSearchText(file), 'caption');
  assert.equal(await readSearchText(file), 'caption');
  assert.equal(f.reads(), before + 2, 'compact search remains cached without the image');
});

test('listing more sessions than the history cache holds stays warm', async t => {
  const f = await fixture(t);
  const count = 2100;
  const text = 'x'.repeat(2048);
  for (let i = 0; i < count; i++) await fs.writeFile(join(f.root, `${i}.jsonl`), jsonl({ ...header, id: String(i) }, message(`${i} ${text}`)));
  assert.equal((await listSessions()).length, count);
  assert.equal(f.reads(), count);
  assert.equal((await listSessions()).length, count);
  assert.equal(f.reads(), count, 'a second listing reads no file contents');
  for (let i = 0; i < count; i++) assert.equal(await readSearchText(join(f.root, `${i}.jsonl`)), `${i} ${text}`);
  assert.equal(f.reads(), count, 'search reads no file contents');
});

test('a grown session is read from where it ended, and a rewritten one in full, with its turns projected again', async t => {
  const f = await fixture(t);
  const file = join(f.root, 'session.jsonl');
  const reply = (text, id, parentId) => ({ type: 'message', id, parentId, message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
  await fs.writeFile(file, jsonl(header, message('first'), reply('one', 'a1', 'user'), message('second', 'u2', 'a1')));
  const first = await loadSession(file);
  const projected = projectHistory(first.entries);
  await fs.appendFile(file, jsonl(reply('two', 'a2', 'u2')));
  const reads = f.reads();
  const grown = await loadSession(file);
  assert.equal(f.reads(), reads, 'an append is read alone');
  assert.equal(grown.entries[0], first.entries[0]);
  const extended = projectHistory(grown.entries, { previous: projected });
  assert.equal(extended.turns[0], projected.turns[0], 'turns before the last are kept');
  assert.notEqual(extended.turns[1], projected.turns[1]);
  assert.deepEqual(extended.turns, projectHistory(grown.entries).turns);
  // Rewriting a session, as slimming it does, can keep its entry IDs and change their content.
  await fs.writeFile(file, jsonl(header, message('first, rewritten'), reply('one', 'a1', 'user'), message('second', 'u2', 'a1'), reply('two', 'a2', 'u2'), message('third', 'u3', 'a2')));
  const rewritten = await loadSession(file);
  assert.equal(f.reads(), reads + 1);
  assert.equal(projectHistory(rewritten.entries, { previous: extended }).turns[0].items[0].content[0].text, 'first, rewritten');
});

test('warm RPC projections are reused until the leaf or entry mappings change', async t => {
  const { root } = await fixture(t);
  const protocol = new Protocol({ stateDir: root, sessions: { close: async () => {} } });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { session: true };
  const entries = [message('first'), message('other branch', 'other')];
  let leafId = 'user';
  protocol.loaded.set('session', {
    id: 'session', cwd: header.cwd, messageEndsAt: new WeakMap(),
    request: async (_method, { since } = {}) => ({ entries: since ? [] : entries, leafId }),
  });
  const project = t.mock.method(protocol.history, 'projectHistory');

  assert.equal((await protocol.turns('session'))[0].id, 'user');
  assert.equal((await protocol.turns('session'))[0].id, 'user');
  assert.equal(project.mock.callCount(), 1);

  leafId = 'other';
  assert.equal((await protocol.turns('session'))[0].id, 'other');
  protocol.meta.entries.other = { itemId: 'mapped', turnId: 'mapped-turn' };
  await protocol.saveMetadata();
  const [mapped] = await protocol.turns('session');
  assert.equal(mapped.id, 'mapped-turn');
  assert.equal(mapped.items[0].id, 'mapped');
  assert.equal(project.mock.callCount(), 3);
});

test('sessions follow the global sessionDir setting when the environment sets none', async t => {
  const agent = await tempDir(t, 'history-agent-');
  restoreEnv(t, { PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: undefined });
  await fs.mkdir(join(agent, 'custom'));
  await fs.writeFile(join(agent, 'settings.json'), JSON.stringify({ sessionDir: join(agent, 'custom') }));
  await fs.writeFile(join(agent, 'custom', 'session.jsonl'), jsonl(header, message('first')));
  assert.deepEqual((await listSessions()).map(session => session.path), [join(agent, 'custom', 'session.jsonl')]);
});

test('cached history endings copy the tail instead of retaining large read or append buffers', async t => {
  const f = await fixture(t);
  const file = join(f.root, 'large-tail.jsonl');
  const payload = 'x'.repeat(128 * 1024);
  const endings = [];
  const equals = Buffer.prototype.equals;
  t.mock.method(Buffer.prototype, 'equals', function (other) {
    endings.push(other);
    return equals.call(this, other);
  });

  await fs.writeFile(file, jsonl(header, message(payload, 'u1')));
  await loadSession(file);
  await fs.appendFile(file, jsonl(message(payload, 'u2', 'u1')));
  const reads = f.reads();
  await loadSession(file);
  assert.equal(f.reads(), reads, 'first append is read incrementally');
  await fs.appendFile(file, jsonl(message('tail', 'u3', 'u2')));
  const grown = await loadSession(file);
  assert.equal(f.reads(), reads, 'second append is read incrementally');
  assert.deepEqual(grown.entries.map(entry => entry.id), ['u1', 'u2', 'u3']);
  assert.equal(endings.length, 2);
  for (const ending of endings) {
    assert.equal(ending.length, 64);
    assert.equal(ending.buffer.byteLength, 64);
  }
});

test('a session file head is read whole across a multibyte character split between reads', async t => {
  const dir = await tempDir(t, 'pi-head-');
  const header = JSON.stringify({ type: 'session', version: 3, id: 'h', timestamp: new Date().toISOString(), cwd: dir }) + '\n';
  // A user text whose '中' straddles the first 64 KiB read.
  const before = { type: 'message', id: 'u', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'text', text: '' }] } };
  const prefix = header + JSON.stringify(before).replace('"text":""', '"text":"');
  const text = 'x'.repeat(64 * 1024 - Buffer.byteLength(prefix) - 1) + '中文';
  const path = join(dir, 's.jsonl');
  await fs.writeFile(path, header + JSON.stringify({ ...before, message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
  assert.equal(await readFirstUserText(path), text);
  assert.equal((await readHeader(path)).id, 'h');
});
