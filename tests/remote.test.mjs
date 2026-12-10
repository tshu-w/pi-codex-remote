import "./isolated.mjs";
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Remote, STREAM_IDLE_MS } from '../src/remote.mjs';

function remote(t, options = {}) {
  const instance = new Remote({ handle() {}, ...options });
  instance.state = { installationId: 'test' };
  instance.persist = () => Promise.resolve();
  t.after(() => { clearInterval(instance.sweep); return instance.dispatcher.destroy(); });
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

test('a stream silent for the idle period drops its unacknowledged frames but stays open', async t => {
  let clock = 0;
  const handled = [];
  const instance = remote(t, { now: () => clock, handle(message) { handled.push(message); } });
  const request = (stream, seq) => instance.receive({ type: 'client_message', client_id: 'client', stream_id: stream, seq_id: seq, message: { id: seq, method: 'test' } });
  for (const stream of ['quiet', 'acking', 'pinging', 'other']) {
    await request(stream, 1);
    await instance.emit('client', stream, { id: 1 });
    await instance.emit('client', stream, { id: 2 });
  }
  const pending = stream => [...instance.pending.keys()].filter(id => id.startsWith(`client\0${stream}\0`)).length;
  clock = STREAM_IDLE_MS - 1;
  // Any message from a stream counts: an ACK of part of its backlog, or a ping on it.
  await instance.receive({ type: 'ack', client_id: 'client', stream_id: 'acking', seq_id: 1 });
  await instance.receive({ type: 'ping', client_id: 'client', stream_id: 'pinging' });
  instance.expirePending();
  assert.deepEqual(['quiet', 'acking', 'pinging', 'other'].map(pending), [2, 1, 3, 2]);
  clock = STREAM_IDLE_MS;
  instance.expirePending();
  assert.deepEqual(['quiet', 'acking', 'pinging', 'other'].map(pending), [0, 1, 3, 0]);
  assert.equal(instance.pendingBytes, backlogBytes(instance));
  // The stream is not closed: it may still send, and its replies continue its sequence.
  assert.equal(instance.closedStreams.has('client\0quiet'), false);
  await request('quiet', 2);
  assert.equal(handled.filter(message => message.id === 2).length, 1);
  await instance.emit('client', 'quiet', { id: 3 });
  assert.deepEqual([...instance.pending.keys()].filter(id => id.startsWith('client\0quiet\0')), [`client\0quiet\0${3}`]);
  // An ACK for a dropped frame changes nothing.
  await instance.receive({ type: 'ack', client_id: 'client', stream_id: 'quiet', seq_id: 2 });
  assert.equal(pending('quiet'), 1);
});

test('frames sent to a stream with a backlog do not extend its idle period', async t => {
  let clock = 0;
  const instance = remote(t, { now: () => clock });
  await instance.receive({ type: 'client_message', client_id: 'client', stream_id: 'used', seq_id: 1, message: { id: 1, method: 'test' } });
  await instance.emit('client', 'used', { id: 1 });
  clock = STREAM_IDLE_MS - 1;
  await instance.receive({ type: 'ping', client_id: 'client' });
  clock = STREAM_IDLE_MS;
  instance.expirePending();
  assert.equal(instance.pendingByStream.has('client\0used'), true);
  clock = 2 * STREAM_IDLE_MS - 2;
  await instance.emit('client', 'used', { id: 2 });
  clock = 2 * STREAM_IDLE_MS - 1;
  instance.expirePending();
  assert.equal(instance.pendingByStream.has('client\0used'), false);
});

test('a client ping keeps the streams it uses, not a pong stream it never used', async t => {
  let clock = 0;
  const instance = remote(t, { now: () => clock });
  await instance.receive({ type: 'client_message', client_id: 'client', stream_id: 'used', seq_id: 1, message: { id: 1, method: 'test' } });
  await instance.emit('client', 'used', { id: 1 });
  await instance.receive({ type: 'ping', client_id: 'client' });
  clock = STREAM_IDLE_MS - 1;
  await instance.receive({ type: 'ping', client_id: 'client' });
  clock = STREAM_IDLE_MS;
  instance.expirePending();
  const streams = [...instance.pendingByStream.keys()];
  assert.ok(streams.includes('client\0used'));
  assert.equal(streams.length, 2, 'only the newest pong is younger than the idle period');
  // Times of acknowledged pong streams and of a client that went away are forgotten too.
  await instance.receive({ type: 'ack', client_id: 'client', stream_id: streams.find(key => key !== 'client\0used').split('\0')[1], seq_id: 1 });
  await instance.receive({ type: 'ping', client_id: 'gone' });
  clock = 3 * STREAM_IDLE_MS;
  instance.expirePending();
  assert.equal(instance.pendingByStream.size, 0);
  assert.equal(instance.streamHeard.size, 0);
  assert.equal(instance.clientHeard.size, 0);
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
  const statuses = [];
  const instance = remote(t, {
    onStatus: event => statuses.push(event),
    socketFactory() {
      const socket = Object.assign(new EventEmitter(), {
        readyState: 1, send(text) { replayed.push(JSON.parse(text)); }, ping() {}, terminate() {},
      });
      queueMicrotask(() => { socket.emit('open'); queueMicrotask(() => socket.emit('close', 1006, Buffer.from('not for logging'))); });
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
  assert.deepEqual(statuses.at(-1), { status: 'socket closed', category: 'websocket', closeCode: 1006 });
  assert.equal(backlogBytes(instance), total - acknowledged);
  await instance.receive({ type: 'ack', client_id: 'client', stream_id: 'stream', seq_id: 1 });
  assert.equal(instance.pending.size, 0);
  await instance.emit('client', 'stream', { id: 2, result: 'ok' });
  assert.equal(instance.pending.size, 1);
});

test('a segmented cumulative ACK releases earlier frames only on its stream', async t => {
  const instance = remote(t);
  await instance.emit('client', 'stream', { id: 1, result: 'earlier' });
  await instance.emit('client', 'stream', { id: 2, result: '中🙂'.repeat(40_000) });
  await instance.emit('client', 'stream', { id: 3, result: 'later' });
  await instance.emit('client', 'other', { id: 4, result: 'other' });
  const ids = [...instance.pending.keys()];
  const frames = instance.pending.get(ids[1]);
  assert.ok(frames.length > 1);
  await instance.receive({ type: 'ack', client_id: 'client', stream_id: 'stream', seq_id: 2, segment_id: 0 });
  assert.deepEqual([...instance.pending.keys()], ids.slice(1));
  assert.deepEqual(instance.pending.get(ids[1]), frames.slice(1));
  assert.equal(instance.pendingBytes, backlogBytes(instance));
});

test('an ACK finds a restarted sequence behind a pending pong from before pruning', async t => {
  const instance = remote(t);
  const envelope = { client_id: 'client', stream_id: 'stream' };
  await instance.receive({ ...envelope, type: 'ping' });
  await instance.receive({ ...envelope, type: 'client_closed' });
  await instance.receive({ ...envelope, type: 'ping' });
  for (let index = 0; index < 256; index++) {
    await instance.receive({ ...envelope, type: 'client_closed', stream_id: `other-${index}` });
  }
  await instance.receive({ ...envelope, type: 'ping' });
  const sequences = () => [...instance.pending.values()].map(frames => frames[0].seq_id);
  assert.deepEqual(sequences(), [2, 1]);
  await instance.receive({ ...envelope, type: 'ack', seq_id: 1 });
  assert.deepEqual(sequences(), [2]);
  assert.equal(instance.pendingBytes, backlogBytes(instance));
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

test('silent backlog expiry, closed stream cap, send cost and write coalescing hold under concurrent traffic', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'codex-remote-contract-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  let clock = 1_000;
  const instance = new Remote({ stateDir, handle() {}, now: () => clock });
  t.after(() => { clearInterval(instance.sweep); return instance.dispatcher.destroy(); });
  await instance.initialize();

  let writes = 0;
  Object.defineProperty(instance.state, 'toJSON', { value() { writes++; return { ...this }; } });

  await Promise.all(Array.from({ length: 280 }, (_, index) =>
    instance.emit('client', `closed-${index}`, { id: index })
      .then(() => instance.receive({ type: 'client_closed', client_id: 'client', stream_id: `closed-${index}` }))));
  assert.equal(instance.closedStreams.size, 256);

  const measureTraffic = async (startSeq, count) => {
    let lookups = 0;
    const frameSize = instance.frameSize;
    instance.frameSize = frame => { lookups++; return frameSize.call(instance, frame); };
    try {
      await Promise.all(Array.from({ length: count }, (_, index) =>
        instance.receive({ type: 'client_message', client_id: 'client', stream_id: 'active', seq_id: startSeq + index, message: { id: startSeq + index, method: 'ping' } })
          .then(() => instance.emit('client', 'active', { id: startSeq + index, result: 'ok' }))));
    } finally { instance.frameSize = frameSize; }
    return lookups;
  };

  const baselineLookups = await measureTraffic(1, 20);

  let deliverySnapshots = 0;
  const saveDeliveryState = instance.saveDeliveryState;
  instance.saveDeliveryState = function () { deliverySnapshots++; return saveDeliveryState.call(this); };
  await Promise.all(Array.from({ length: 200 }, (_, index) => instance.emit('client', 'silent', { id: index })));
  instance.saveDeliveryState = saveDeliveryState;
  assert.ok(deliverySnapshots < 20, `expected coalesced delivery snapshots across 200 emits, saw ${deliverySnapshots}`);
  assert.equal(instance.pending.size, 220);
  assert.equal(instance.pendingBytes, backlogBytes(instance));

  const backlogLookups = await measureTraffic(21, 20);
  assert.equal(backlogLookups, baselineLookups, 'send frame sizing stays constant regardless of silent backlog');

  clock += STREAM_IDLE_MS;
  await instance.receive({ type: 'client_message', client_id: 'client', stream_id: 'active', seq_id: 41, message: { id: 41, method: 'ping' } });
  instance.expirePending();
  assert.equal(instance.pendingByStream.has('client\0silent'), false);
  assert.equal(instance.pending.size, 40);
  assert.equal(instance.pendingBytes, backlogBytes(instance));
  assert.equal(instance.closedStreams.size, 256);
  assert.ok(writes < 50, `expected coalesced writes, saw ${writes}`);

  await instance.persist();
  const saved = JSON.parse(await readFile(instance.file, 'utf8'));
  assert.equal(saved.closedStreams.length, 256);
  assert.equal(saved.sequences['client\0active'], 40);
});

test('in-flight receive during shutdown does not overwrite frozen delivery state', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'codex-remote-shutdown-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const handled = [];
  let socket;
  const instance = new Remote({
    stateDir,
    handle: async message => { handled.push(message.method); },
    socketFactory: () => {
      socket = Object.assign(new EventEmitter(), {
        readyState: 1, send() {}, ping() {},
        close() { this.emit('close'); }, terminate() { this.emit('close'); },
      });
      return socket;
    },
  });
  await instance.initialize();
  const connected = instance.connect({ remote_control_token: 'tok', server_id: 'srv' });
  socket.emit('open');
  socket.emit('message', Buffer.from(JSON.stringify({ type: 'client_message', client_id: 'c1', stream_id: 's1', seq_id: 0, message: { method: 'm1' } })));
  await Promise.allSettled(instance.tasks);

  socket.emit('message', Buffer.from(JSON.stringify({ type: 'client_message', client_id: 'c2', stream_id: 's1', seq_id: 0, message: { method: 'm2' } })));
  await instance.close();
  await connected.catch(() => {});

  const saved = JSON.parse(await readFile(instance.file, 'utf8'));
  assert.deepEqual(handled, ['m1']);
  assert.deepEqual(saved.closedStreams, []);
  assert.equal(saved.incoming['c1\0s1'], 0);
});
