import "./isolated.mjs";
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { model, setup } from './harness.mjs';

test('editing an earlier message reverts Pi context, keeps the old branch on disk and survives a restart', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const first = f.start();
  const phone = first.client;
  const { thread } = await phone.request('thread/start', { cwd: f.cwd, model });
  const one = await phone.turn(thread.id, 'first');
  const two = await phone.turn(thread.id, 'second');
  assert.equal(two.items.at(-1).text, 'echo:first|second');
  const before = await readFile(thread.path, 'utf8');

  const reverted = await phone.request('thread/revert', { threadId: thread.id, beforeTurnId: two.id });
  assert.deepEqual(reverted.thread.turns, []);
  await phone.notification('thread/reverted', params => params.threadId === thread.id);
  const kept = await phone.request('thread/turns/list', { threadId: thread.id, cursor: reverted.turnsBackwardsCursor, sortDirection: 'desc' });
  assert.deepEqual(kept.data.map(turn => turn.id), [one.id]);

  const edited = await phone.turn(thread.id, 'edited');
  assert.equal(edited.items.at(-1).text, 'echo:first|edited', 'the reverted message is gone from Pi context');
  assert.ok((await readFile(thread.path, 'utf8')).startsWith(before), 'the abandoned branch stays in the session file');
  await first.protocol.close();

  const restarted = f.start();
  const resumed = await restarted.client.request('thread/resume', { threadId: thread.id, excludeTurns: true, initialTurnsPage: { limit: 10 } });
  assert.deepEqual(resumed.initialTurnsPage.data.map(turn => turn.id), [edited.id, one.id]);
  assert.equal((await restarted.client.raw('thread/revert', { threadId: thread.id, beforeTurnId: two.id })).error?.code, -32602);
});

test('a revert a Pi cannot make says which side runs older code', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, 'first');
  const two = await client.turn(thread.id, 'second');
  // A Pi whose Codex Remote code has no history command.
  const rpcOf = protocol.rpc.bind(protocol), sent = [];
  protocol.rpc = async id => {
    const rpc = await rpcOf(id);
    if (!rpc.lacking) {
      const request = rpc.request.bind(rpc);
      rpc.lacking = true;
      rpc.request = async (type, params) => { sent.push(type); return type === 'get_commands' ? { commands: [] } : request(type, params); };
    }
    return rpc;
  };
  const revert = async () => (await client.raw('thread/revert', { threadId: thread.id, beforeTurnId: two.id })).error?.message;
  // The daemon runs the code on disk: the session is the older side.
  assert.equal(await revert(), 'This session started before a Codex Remote update. Restart it in Pi, then try again.');
  const session = 'This session started before a Codex Remote update. Restart it in Pi, then try again.';
  const asked = [];
  protocol.code = { running: 'a', current: async () => 'a', update: async v => { asked.push(v); return true; } };
  assert.equal((await client.raw('thread/revert', { threadId: thread.id, beforeTurnId: two.id })).error?.code, -32602);
  assert.equal(await revert(), session);
  assert.deepEqual(asked, [], 'the same code is no update');
  // The code on disk moved on since the daemon started: the daemon hands over to it once idle.
  protocol.code = { running: 'a', current: async () => 'b', update: async v => { asked.push(v); return true; } };
  assert.equal(await revert(), 'Codex Remote is updating. Try again shortly.');
  assert.deepEqual(asked, ['b']);
  // Code it will not hand over to, as code that does not load.
  protocol.code = { running: 'a', current: async () => 'b', update: async () => false };
  assert.equal(await revert(), session);
  // One it cannot read says nothing of the daemon.
  protocol.code = { running: 'a', current: async () => { throw new Error('no git'); } };
  assert.equal(await revert(), 'This session started before a Codex Remote update. Restart it in Pi, then try again.');
  assert.equal(sent.filter(type => type === 'get_commands').length, 6);
  assert.equal(sent.includes('prompt'), false);
});
