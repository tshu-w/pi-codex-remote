import "./isolated.mjs";
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { RpcSession } from '../src/sessions.mjs';

function fakeRpc(t, { child: childExtra, ...options } = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() {}, ...childExtra,
  });
  t.after(() => { for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy(); });
  const rpc = new RpcSession(child, { cwd: '/tmp', requestTimeoutMs: 1000, onState() {}, onClose() {}, ...options });
  return { child, rpc };
}

test('RPC framing preserves chunked Unicode responses, events and invalid-output failures', async t => {
  let signal;
  const { child, rpc } = fakeRpc(t, { child: { kill(value) { signal = value; } } });
  const events = [];
  rpc.onEvent(event => events.push(event.type));
  const data = { entries: [{ text: '中文🙂\u2028\u2029\n'.repeat(8192) }] };
  const result = rpc.request('get_entries');
  const command = JSON.parse(child.stdin.read().toString());
  const wire = Buffer.from([
    '', JSON.stringify({ type: 'agent_start' }),
    JSON.stringify({ type: 'response', id: command.id, success: true, data }),
    JSON.stringify({ type: 'agent_settled' }), '',
  ].join('\r\n'));
  // Odd byte boundaries split UTF-8 characters, CRLF pairs and JSON records.
  for (let offset = 0; offset < wire.length; offset += 31) child.stdout.write(wire.subarray(offset, offset + 31));
  assert.deepEqual(await result, data);
  assert.deepEqual(events, ['agent_start', 'agent_settled']);
  assert.equal(rpc.state.isStreaming, false);

  const failed = rpc.request('get_entries');
  child.stdout.write('invalid JSON\n');
  await assert.rejects(failed, /Invalid output from Pi: /);
  assert.equal(signal, 'SIGTERM');
});

test('a state snapshot does not overwrite a run that starts in the same chunk', async t => {
  const { child, rpc } = fakeRpc(t);
  const refreshed = rpc.refresh();
  const command = JSON.parse(child.stdin.read().toString());
  child.stdout.write([
    JSON.stringify({ type: 'response', id: command.id, success: true, data: { sessionId: 's', isStreaming: false } }),
    JSON.stringify({ type: 'agent_start' }), '',
  ].join('\n'));
  await refreshed;
  assert.equal(rpc.state.isStreaming, true);
});

test('a failed session stops its Pi', async t => {
  const { child, rpc } = fakeRpc(t, { child: { exitCode: null, signalCode: null }, shutdownTimeoutMs: 1000 });
  child.stdin.emit('error', new Error('EPIPE'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(rpc.closing);
  assert.equal(child.stdin.writableEnded, true);
  child.emit('close', 0, null);
  await rpc.closing;
});

test('prompt and compact outlast requestTimeoutMs only while Pi compacts', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const session = () => {
    const { child, rpc } = fakeRpc(t, { requestTimeoutMs: 30, compactionTimeoutMs: 150 });
    const write = record => { child.stdout.write(`${JSON.stringify(record)}\n`); return flush(); };
    const request = (type, params) => {
      const status = { state: 'pending' };
      rpc.request(type, params).then(data => Object.assign(status, { state: 'resolved', data }), e => Object.assign(status, { state: 'rejected', error: e.message }));
      return status;
    };
    return { request, event: type => write({ type }), respond: (id, data) => write({ type: 'response', id, success: true, data }) };
  };
  const after = async (ms, status, state) => { t.mock.timers.tick(ms); await flush(); assert.equal(status.state, state); };

  // Once a compaction that outlasted requestTimeoutMs ends, prompts get requestTimeoutMs again.
  let s = session();
  const answered = s.request('prompt', { message: 'a' }), stuck = s.request('prompt', { message: 'b' });
  await s.event('compaction_start');
  await after(60, stuck, 'pending');
  await s.event('compaction_end');
  await s.respond('remote-1', { disposition: 'started' });
  assert.deepEqual(answered.data, { disposition: 'started' });
  await after(29, stuck, 'pending');
  await after(1, stuck, 'rejected');
  assert.match(stuck.error, /did not respond in time/);

  // A stray compaction_end does not extend a prompt, nor a repeated compaction_start its limit.
  s = session();
  const prompt = s.request('prompt', { message: 'a' });
  await after(20, prompt, 'pending');
  await s.event('compaction_end');
  await after(10, prompt, 'rejected');
  s = session();
  const compact = s.request('compact');
  await s.event('compaction_start');
  await after(100, compact, 'pending');
  await s.event('compaction_start');
  await after(50, compact, 'rejected');

  // A prompt sent during compaction starts with compactionTimeoutMs; other requests keep requestTimeoutMs.
  s = session();
  await s.event('compaction_start');
  const late = s.request('prompt', { message: 'a' });
  await after(149, late, 'pending');
  await after(1, late, 'rejected');
  s = session();
  const state = s.request('get_state');
  await after(10, state, 'pending');
  await s.event('compaction_start');
  await after(20, state, 'rejected');

  // Pi reports isCompacting during tree navigation too, which ends without compaction_end.
  s = session();
  const navigating = s.request('get_state');
  await s.respond('remote-1', { isCompacting: true });
  assert.deepEqual(navigating.data, { isCompacting: true });
  const navPrompt = s.request('prompt', { message: 'a' });
  await after(30, navPrompt, 'rejected');
});

test('a Pi that exits is said with what it wrote to stderr, else as a sentence of its own', async t => {
  for (const [stderr, expected] of [['', 'Pi exited (1).'], ['boom\n', 'Pi exited (SIGTERM): boom']]) {
    const { child, rpc } = fakeRpc(t);
    const pending = rpc.request('get_state');
    if (stderr) child.stderr.write(stderr);
    await new Promise(resolve => setImmediate(resolve));
    child.emit('close', stderr ? null : 1, stderr ? 'SIGTERM' : null);
    await assert.rejects(pending, { message: expected });
  }
});
