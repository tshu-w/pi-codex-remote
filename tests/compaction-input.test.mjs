import "./isolated.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { model, setup } from './harness.mjs';

// The user sends a message while Pi compacts after a turn, as pi-tape's `tape compact` does: the App, which sees the
// turn still running, steers.
test('a message the App sends while Pi compacts after a turn is queued by the App, and runs once the turn ends', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const { turn } = await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'compact-after', text_elements: [] }] });
  await client.notification('item/started', params => params.item.type === 'contextCompaction');
  const started = Date.now();
  const steer = await client.raw('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, clientUserMessageId: 'c-during', input: [{ type: 'text', text: 'during', text_elements: [] }] });
  const waited = Date.now() - started;
  console.log('steer', JSON.stringify(steer.error ?? steer.result), `${waited} ms`);
  // As native Codex answers a steer into a compacting turn: the App keeps the message and sends it after the turn.
  assert.equal(steer.error?.code, -32600);
  assert.deepEqual(steer.error?.data?.codexErrorInfo, { activeTurnNotSteerable: { turnKind: 'compact' } });
  assert.ok(waited < 1000, `answered after ${waited} ms`);
  await client.notification('turn/completed', params => params.turn.id === turn.id);
  const next = await client.turn(thread.id, 'during', { clientUserMessageId: 'c-during' });
  assert.equal(next.status, 'completed');
  const users = client.completedItems().filter(item => item.type === 'userMessage' && item.clientId === 'c-during');
  assert.equal(users.length, 1);
});

test('turn/start while Pi compacts on its own gets what a steer would, so the App keeps the message', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, 'compact-slowly');
  assert.deepEqual(await client.request('thread/compact/start', { threadId: thread.id }), {});
  const item = await client.notification('item/started', params => params.item.type === 'contextCompaction');
  const start = await client.raw('turn/start', { threadId: thread.id, clientUserMessageId: 'c-crossed', input: [{ type: 'text', text: 'crossed', text_elements: [] }] });
  assert.equal(start.error?.code, -32600);
  assert.deepEqual(start.error?.data?.codexErrorInfo, { activeTurnNotSteerable: { turnKind: 'compact' } });
  await client.notification('turn/completed', params => params.turn.id === item.params.turnId);
});

test('turn/start into a turn whose compaction runs as Pi settles gets the same answer, whatever settings it carries', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'compact-after', text_elements: [] }] });
  await client.notification('item/started', params => params.item.type === 'contextCompaction');
  // The App sends turn/start when its turn/started crossed it, with the thread's model and an effort the turn does not have.
  const start = await client.raw('turn/start', { threadId: thread.id, model, effort: 'high', clientUserMessageId: 'c-crossed', input: [{ type: 'text', text: 'crossed', text_elements: [] }] });
  assert.equal(start.error?.code, -32600);
  assert.deepEqual(start.error?.data?.codexErrorInfo, { activeTurnNotSteerable: { turnKind: 'compact' } });
});

test('a turn that answered through message_user and then compacts as Pi settles stays open for the compaction', { timeout: 60000 }, async t => {
  const f = await setup(t, { messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const { turn } = await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'message_user done then-compact', text_elements: [] }] });
  await client.notification('item/started', params => params.item.type === 'contextCompaction');
  const steer = await client.raw('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, clientUserMessageId: 'c-during', input: [{ type: 'text', text: 'during', text_elements: [] }] });
  assert.deepEqual(steer.error?.data?.codexErrorInfo, { activeTurnNotSteerable: { turnKind: 'compact' } });
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  const compacted = client.records.findIndex(r => r.method === 'item/completed' && r.params.item.type === 'contextCompaction');
  assert.ok(compacted >= 0 && compacted < client.records.indexOf(completed), 'the turn completes after its compaction');
});
