import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Remote } from '../src/remote.mjs';

function remote(t, options = {}) {
  const instance = new Remote({ handle() {}, ...options });
  instance.state = { installationId: 'test' };
  instance.persist = () => Promise.resolve();
  t.after(() => instance.dispatcher.destroy());
  return instance;
}

function chunk(stream, segment, part, count, size) {
  return {
    type: 'client_message_chunk', client_id: 'client', stream_id: stream, seq_id: 1,
    segment_id: segment, segment_count: count, message_size_bytes: size,
    message_chunk_base64: Buffer.from(part).toString('base64'),
  };
}

test('incoming chunks assemble out of order with duplicate and empty parts', async t => {
  const handled = [];
  const instance = remote(t, { handle(message) { handled.push(message); } });
  const message = Buffer.from(JSON.stringify({ id: 1, method: 'test', text: '中🙂' }));
  const parts = [message.subarray(0, 1), Buffer.alloc(0), message.subarray(1)];
  const send = (segment, part = parts[segment]) => instance.receive(chunk('stream', segment, part, parts.length, message.length));
  await send(2);
  await send(2);
  await send(1);
  await send(1);
  assert.equal(handled.length, 0);
  const assembly = instance.chunks.get('client\0stream\0' + 1);
  assert.equal(assembly.bytes, parts[2].length);
  assert.equal(assembly.receivedCount, 2);
  await assert.rejects(send(2, 'conflict'), /chunk content changed/);
  await assert.rejects(send(1, 'x'), /chunk content changed/);
  assert.equal(assembly.bytes, parts[2].length);
  assert.equal(assembly.receivedCount, 2);
  await send(0);
  assert.deepEqual(handled, [JSON.parse(message)]);
  assert.equal(instance.chunks.size, 0);
});

test('incoming byte budget spans assemblies and releases on closure and completion', async t => {
  const handled = [];
  const instance = remote(t, { handle(message) { handled.push(message); } });
  const cap = 100 * 1024 * 1024;
  const block = Buffer.alloc(cap / 10, ' ').toString('base64');
  const frame = (stream, segment) => ({ ...chunk(stream, segment, '', 7, cap / 2 + 2), message_chunk_base64: block });
  for (const stream of ['first', 'second']) {
    for (let segment = 1; segment <= 5; segment++) await instance.receive(frame(stream, segment));
  }
  await instance.receive(frame('first', 1));
  await assert.rejects(instance.receive(chunk('first', 0, '{', 7, cap / 2 + 2)), /chunk backlog/);
  // Budget rejection must precede content conflict when a replacement grows past the cap.
  await assert.rejects(instance.receive(chunk('first', 1, Buffer.alloc(cap / 10 + 1, 'x'), 7, cap / 2 + 2)), /chunk backlog/);
  await assert.rejects(instance.receive(chunk('first', 1, Buffer.alloc(cap / 10, 'x'), 7, cap / 2 + 2)), /chunk content changed/);
  await instance.receive({ type: 'client_closed', client_id: 'client', stream_id: 'second' });
  assert.equal(instance.chunks.size, 1);
  await instance.receive(chunk('first', 0, '{', 7, cap / 2 + 2));
  await instance.receive(chunk('first', 6, '}', 7, cap / 2 + 2));
  assert.deepEqual(handled, [{}]);
  assert.equal(instance.chunks.size, 0);
  for (let segment = 0; segment < 10; segment++) {
    await instance.receive({ ...frame('third', segment), segment_count: 11, message_size_bytes: cap });
  }
  await assert.rejects(instance.receive(chunk('third', 10, 'x', 11, cap)), /chunk backlog/);
  await instance.receive({ type: 'client_closed', client_id: 'client' });
  assert.equal(instance.chunks.size, 0);
  await instance.receive(chunk('new', 0, '{', 2, 2));
  await instance.receive(chunk('new', 1, '}', 2, 2));
  assert.deepEqual(handled, [{}, {}]);
});

const backlogBytes = instance => [...instance.pending.values()].flat()
  .reduce((total, frame) => total + Buffer.byteLength(JSON.stringify(frame)), 0);

test('a send costs the same however many frames await acknowledgement', async t => {
  const instance = remote(t);
  const sizes = [];
  for (const backlog of [10, 1000]) {
    instance.receive({ type: 'client_closed', client_id: 'client' });
    for (let i = 0; i < backlog; i++) await instance.emit('client', 'stream', { id: i });
    let lookups = 0;
    const frameSize = instance.frameSize;
    instance.frameSize = frame => { lookups++; return frameSize.call(instance, frame); };
    await instance.emit('client', 'stream', { id: 'next' });
    instance.frameSize = frameSize;
    sizes.push(lookups);
  }
  assert.equal(sizes[0], sizes[1]);
  assert.equal(instance.pendingBytes, backlogBytes(instance));
});

test('outbound backlog enforces encoded byte cap and releases capacity on ACK and client closure', async t => {
  const instance = remote(t);
  const cap = 100 * 1024 * 1024;
  let sentBytes = 0;
  instance.socket = { readyState: 1, send(text) { sentBytes += Buffer.byteLength(text); } };
  const message = { id: 1, result: '中'.repeat(33_000) };
  const chunkedMessage = { id: 2, result: '中🙂'.repeat(40_000) };
  let count = 0;
  for (;;) {
    const next = { client_id: 'client', stream_id: 'stream', seq_id: count + 1, type: 'server_message', message };
    const nextBytes = Buffer.byteLength(JSON.stringify(next));
    if (sentBytes + nextBytes > cap) {
      assert.throws(() => instance.emit('client', 'stream', message), /acknowledgement backlog/);
      assert.throws(() => instance.emit('client', 'stream', chunkedMessage), /acknowledgement backlog/);
      assert.equal(instance.sequences.get('client\0stream'), count);
      break;
    }
    await instance.emit('client', 'stream', message);
    count++;
  }
  assert.equal(instance.pending.size, count);
  assert.equal(backlogBytes(instance), sentBytes);
  assert.equal(instance.pendingBytes, sentBytes);
  await instance.receive({ type: 'ack', client_id: 'client', stream_id: 'stream', seq_id: count - 1 });
  assert.equal(instance.pending.size, 1);
  assert.equal(instance.pendingBytes, backlogBytes(instance));
  await instance.emit('client', 'stream', chunkedMessage);
  await instance.emit('client', 'other', message);
  await instance.receive({ type: 'client_closed', client_id: 'client', stream_id: 'stream' });
  assert.equal(instance.pending.size, 1);
  await instance.receive({ type: 'client_closed', client_id: 'client' });
  assert.equal(instance.pending.size, 0);
  assert.equal(instance.pendingBytes, 0);
  await instance.emit('new-client', 'stream', message);
  assert.equal(instance.pending.size, 1);
});

test('cached chunk sizes follow partial and duplicate ACKs and reconnect replay', async t => {
  const replayed = [];
  const instance = remote(t, {
    socketFactory() {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1, send(text) { replayed.push(JSON.parse(text)); }, ping() {}, terminate() {},
      });
      queueMicrotask(() => { socket.emit('open'); queueMicrotask(() => socket.emit('close')); });
      return socket;
    },
  });
  await instance.emit('client', 'stream', { id: 1, result: '中🙂'.repeat(40_000) });
  const frames = instance.pending.get(`client\0stream\0${1}`);
  assert.ok(frames.length > 1);
  for (const frame of frames) assert.equal(instance.frameSize(frame), Buffer.byteLength(JSON.stringify(frame)));
  const total = backlogBytes(instance);
  const acknowledged = instance.frameSize(frames[0]);
  const ack = { type: 'ack', client_id: 'client', stream_id: 'stream', seq_id: 1, segment_id: 0 };
  await instance.receive(ack);
  assert.equal(backlogBytes(instance), total - acknowledged);
  assert.equal(instance.pendingBytes, total - acknowledged);
  await instance.receive(ack);
  await instance.receive({ ...ack, seq_id: 2 });
  assert.equal(backlogBytes(instance), total - acknowledged);
  await instance.connect({ remote_control_token: 'test', server_id: 'test' });
  assert.deepEqual(replayed, frames.slice(1));
  assert.equal(backlogBytes(instance), total - acknowledged);
  await instance.receive({ type: 'ack', client_id: 'client', stream_id: 'stream', seq_id: 1 });
  assert.equal(instance.pending.size, 0);
  await instance.emit('client', 'stream', { id: 2, result: 'ok' });
  assert.equal(instance.pending.size, 1);
});

test('closed stream state keeps only the most recent streams', async t => {
  const instance = remote(t);
  for (let index = 0; index < 300; index++) {
    await instance.emit('client', `stream-${index}`, { id: index });
    await instance.receive({ type: 'client_closed', client_id: 'client', stream_id: `stream-${index}` });
  }
  assert.equal(instance.closedStreams.size, 256);
  assert.equal(instance.sequences.size, 256);
  assert.equal(instance.closedStreams.has('client\0stream-43'), false);
  assert.equal(instance.sequences.get('client\0stream-299'), 1);
});

test('state writes coalesce while preserving callers\' snapshot boundaries', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'codex-remote-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const instance = new Remote({ stateDir, handle() {} });
  t.after(() => instance.dispatcher.destroy());
  await instance.initialize();
  const snapshots = [];
  let started;
  instance.state = { cursor: 'first', toJSON() {
    snapshots.push(this.cursor);
    started?.();
    return { cursor: this.cursor };
  } };
  await Promise.all(Array.from({ length: 20 }, () => instance.persist()));
  assert.deepEqual(snapshots, ['first']);

  const writing = new Promise(resolve => { started = resolve; });
  instance.state.cursor = 'second';
  const first = instance.persist();
  await writing;
  instance.state.cursor = 'third';
  let resolved = false;
  const next = Array.from({ length: 20 }, () => instance.persist());
  const completed = next[0].then(() => { resolved = true; });
  await first;
  assert.equal(resolved, false);
  await Promise.all([...next, completed]);
  assert.deepEqual(snapshots, ['first', 'second', 'third']);
  assert.equal(JSON.parse(await readFile(instance.file, 'utf8')).cursor, 'third');
});

test('stopping Remote does not save its open streams as closed', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'codex-remote-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const instance = new Remote({ stateDir, handle() {} });
  await instance.initialize();
  await instance.receive({ type: 'client_message', client_id: 'client', stream_id: 'stream', seq_id: 1, message: { method: 'note' } });
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  instance.saving = instance.saving.then(() => blocked);
  const queued = instance.emit('client', 'stream', { id: 1 });
  const closing = instance.close();
  release();
  await Promise.all([queued, closing]);
  const saved = JSON.parse(await readFile(instance.file, 'utf8'));
  assert.deepEqual(saved.closedStreams, []);
  assert.equal(saved.sequences['client\0stream'], 1);
});

test('a failed state write does not stop later ones', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'codex-remote-state-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const instance = new Remote({ stateDir, authPath: join(stateDir, 'auth.json'), handle() {} });
  t.after(() => instance.dispatcher.destroy());
  await instance.initialize();
  const file = instance.file;
  instance.file = join(stateDir, 'missing', 'remote.json');
  await Promise.all([
    assert.rejects(instance.persist(), { code: 'ENOENT' }),
    assert.rejects(instance.persist(), { code: 'ENOENT' }),
  ]);
  instance.file = file;
  instance.state.cursor = 'after';
  await instance.persist();
  assert.equal(JSON.parse(await readFile(file, 'utf8')).cursor, 'after');
});
