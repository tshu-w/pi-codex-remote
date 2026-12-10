import "./isolated.mjs";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Protocol } from '../src/protocol.mjs';
import { model, setup } from './harness.mjs';

test('command/exec runs the phone git checks inside the official Codex sandbox', { timeout: 60000 }, async t => {
  const f = await setup(t);
  execFileSync('git', ['init', '-q'], { cwd: f.cwd });
  await writeFile(join(f.cwd, 'tracked.txt'), 'x\n');
  const { protocol, client } = f.start();
  const run = (command, extra = {}) => client.raw('command/exec', { command, cwd: f.cwd, ...extra });

  const status = await run(['bash', '-lc', 'git status --porcelain'], { sandboxPolicy: { type: 'workspaceWrite' } });
  assert.deepEqual(status.result, { exitCode: 0, stdout: '?? tracked.txt\n', stderr: '' });
  const readOnly = await run(['sh', '-c', `echo x > ${join(f.cwd, 'denied.txt')}`], { sandboxPolicy: { type: 'readOnly' } });
  assert.notEqual(readOnly.result.exitCode, 0);
  const escape = join(homedir(), `codex-remote-escape-${process.pid}`);
  const outside = await run(['sh', '-c', `echo x > ${escape}`], { sandboxPolicy: { type: 'workspaceWrite' } });
  assert.notEqual(outside.result.exitCode, 0);
  await assert.rejects(readFile(escape), { code: 'ENOENT' });
  assert.equal((await run(['true'], { sandboxPolicy: { type: 'dangerFullAccess' } })).error?.code, -32602);
  assert.equal((await run(['sleep', '5'], { timeoutMs: 100 })).result.exitCode, 124);

  // Streaming with stdin, then terminate.
  const pending = run(['cat'], { processId: 'cat', streamStdin: true, streamStdoutStderr: true });
  await client.request('command/exec/write', { processId: 'cat', deltaBase64: Buffer.from('ping').toString('base64') });
  const delta = await client.notification('command/exec/outputDelta', params => params.processId === 'cat');
  assert.equal(Buffer.from(delta.params.deltaBase64, 'base64').toString(), 'ping');
  await client.request('command/exec/terminate', { processId: 'cat' });
  assert.notEqual((await pending).result.exitCode, 0);

  // Anonymous command/exec without timeout is tracked and killed on disconnect and protocol.close().
  const waitPid = async () => {
    for (let i = 0; i < 50; i++) {
      const entry = [...protocol.execProcesses.values()].flatMap(map => [...map.values()])[0];
      if (entry?.child.pid) return entry.child.pid;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('anonymous command/exec was not registered');
  };
  const onDisconnect = run(['sleep', '30'], { disableTimeout: true });
  const disconnectPid = await waitPid();
  client.disconnect();
  assert.notEqual((await onDisconnect).result.exitCode, 0);
  assert.equal(protocol.execProcesses.size, 0);
  assert.throws(() => process.kill(-disconnectPid, 0), { code: 'ESRCH' });

  const onClose = run(['sleep', '30'], { disableTimeout: true });
  const closePid = await waitPid();
  await protocol.close();
  assert.notEqual((await onClose).result.exitCode, 0);
  assert.equal(protocol.execProcesses.size, 0);
  assert.throws(() => process.kill(-closePid, 0), { code: 'ESRCH' });
});

test('a ! command runs through Pi, streams output and enters the model context', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  assert.deepEqual(await client.request('thread/shellCommand', { threadId: thread.id, command: 'printf shell-out' }), {});
  const item = await client.notification('item/completed', params => params.item.type === 'commandExecution');
  assert.equal(item.params.item.source, 'userShell');
  assert.equal(item.params.item.aggregatedOutput, 'shell-out');
  assert.equal(item.params.item.exitCode, 0);
  assert.equal(client.records.filter(record => record.method === 'item/commandExecution/outputDelta').map(record => record.params.delta).join(''), 'shell-out');
  await client.notification('turn/completed', params => params.turn.id === item.params.turnId);
  const turns = (await client.request('thread/turns/list', { threadId: thread.id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.deepEqual(turns.map(turn => turn.id), [item.params.turnId]);
  assert.equal(turns[0].items[0].id, item.params.item.id, 'the shell item keeps its identity in history');
  const reply = await client.turn(thread.id, 'next');
  assert.equal(reply.items.at(-1).text, 'echo:Ran `printf shell-out`\n```\nshell-out\n```|next', 'Pi adds the output to the model context');
});

test('search finds message text, and delete moves the session to Trash and removes the thread', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, 'remember the walrus');
  const other = (await client.request('thread/start', { cwd: f.cwd, model })).thread;
  await client.turn(other.id, 'unrelated');

  const found = await client.request('thread/search', { searchTerm: 'WALRUS' });
  assert.deepEqual(found.data.map(hit => hit.thread.id), [thread.id]);
  assert.match(found.data[0].snippet, /walrus/);
  assert.deepEqual((await client.request('thread/list', { excludedThreadIds: [thread.id] })).data.map(entry => entry.id), [other.id]);
  assert.deepEqual((await client.request('thread/list', { attachedToThreadId: thread.id })).data, [], 'Pi has no attached threads');

  assert.deepEqual(await client.request('thread/delete', { threadId: thread.id }), {});
  await client.notification('thread/deleted', params => params.threadId === thread.id);
  await assert.rejects(readFile(thread.path), { code: 'ENOENT' });
  for (const archived of [false, true]) {
    const listed = await client.request('thread/list', { archived });
    assert.equal(listed.data.some(entry => entry.id === thread.id), false);
  }
  assert.deepEqual((await client.request('thread/search', { searchTerm: 'walrus' })).data, []);
});

test('command/exec handles closed stdin pipes, notification filters, and throwing emitters', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const run = (command, extra = {}) => client.raw('command/exec', { command, cwd: f.cwd, ...extra });

  // Writing more than the pipe buffer while the child exits triggers a real EPIPE without crashing on an unhandled stdin error.
  const epipeProc = run(['sh', '-c', 'sleep 1 </dev/null & printf ready; sleep 0.05'], { processId: 'epipe', streamStdin: true, streamStdoutStderr: true });
  await client.notification('command/exec/outputDelta', params => params.processId === 'epipe');
  const writeRes = await client.raw('command/exec/write', { processId: 'epipe', deltaBase64: Buffer.alloc(128 * 1024, 'x').toString('base64') });
  assert.match(writeRes.error?.message ?? '', /EPIPE/, 'first write fails with EPIPE');
  const afterDestroyed = await client.raw('command/exec/write', { processId: 'epipe', deltaBase64: Buffer.from('y').toString('base64') });
  assert.equal(afterDestroyed.error?.code, -32602);
  await client.request('command/exec/terminate', { processId: 'epipe' });
  await epipeProc;

  // Streaming output respects notificationFilters.
  const filteredOut = [];
  const filteredEmit = message => filteredOut.push(message);
  await protocol.handle({ id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '1' }, capabilities: { optOutNotificationMethods: ['command/exec/outputDelta'] } } }, filteredEmit);
  await protocol.handle({ id: 2, method: 'command/exec', params: { command: ['sh', '-c', 'printf hello'], cwd: f.cwd, processId: 'filtered', streamStdoutStderr: true } }, filteredEmit);
  assert.equal(filteredOut.find(m => m.id === 2)?.result?.exitCode, 0);
  assert.equal(filteredOut.filter(m => m.method === 'command/exec/outputDelta').length, 0);

  // A throwing emitter during streaming output disconnects without crashing the process.
  const brokenOut = [];
  const brokenEmit = message => {
    brokenOut.push(message);
    if (message.method === 'command/exec/outputDelta') throw new Error('broken pipe');
  };
  await protocol.handle({ id: 3, method: 'command/exec', params: { command: ['sh', '-c', 'printf hi; sleep 5'], cwd: f.cwd, processId: 'broken', streamStdoutStderr: true } }, brokenEmit);
  assert.equal(brokenOut.find(m => m.id === 3)?.error, undefined);
  assert.equal(protocol.execProcesses.has(brokenEmit), false);
});

test('thread/shellCommand does not leave unhandled rejections when runShell fails', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'remote-shell-fail-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const rpc = {
    id: 't-shell', cwd: stateDir, sessionFile: null,
    state: { isStreaming: false, isCompacting: false, pendingMessageCount: 0 },
    pending: new Map(), messageEndsAt: new WeakMap(),
    refresh: async () => {},
    request: async method => { if (method === 'get_entries') throw new Error('entries failed'); return {}; },
    onEvent: () => () => {},
    close: async () => {},
  };
  const protocol = new Protocol({
    stateDir, cwd: stateDir,
    sessions: { open: async () => rpc, close: async () => {}, persistedPaths: new Map() },
    history: { listSessions: async () => [], watchSessions: () => null },
  });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { 't-shell': true };
  protocol.loaded.set('t-shell', rpc);

  const out = [];
  await protocol.handle({ id: 1, method: 'thread/shellCommand', params: { threadId: 't-shell', command: 'echo hi' } }, m => out.push(m));
  assert.equal(out.find(m => m.id === 1)?.error, undefined);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(out.find(m => m.method === 'turn/completed')?.params?.turn?.status, 'failed');
  assert.deepEqual(unhandled, []);
});
