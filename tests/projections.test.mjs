import "./isolated.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { model, phone as client, setup } from './harness.mjs';

const stable = items => items.map(({ durationMs, ...item }) => item).sort((a, b) => a.id.localeCompare(b.id));

test('web searches and fetches show as the App\'s web searches, live and in history; a failed one as a failed tool', { timeout: 60000 }, async t => {
  const f = await setup(t, { web: true });
  const first = f.start(), phone = first.client;
  const { thread } = await phone.request('thread/start', { cwd: f.cwd, model });
  const calls = [['web_search', { query: 'pi docs', numResults: 3 }], ['web_fetch', { url: 'https://example.com/a', pattern: 'install' }], ['web_fetch', { url: 'https://example.com/b' }], ['web_fetch', { url: 'https://fail.example/' }]];
  const turn = await phone.turn(thread.id, `calls ${JSON.stringify(calls)}`);
  assert.equal(turn.status, 'completed');
  const live = phone.completedItems(turn.id);
  const tools = live.filter(item => !['agentMessage', 'userMessage'].includes(item.type));
  assert.deepEqual(tools.map(({ id, ...item }) => item), [
    { type: 'webSearch', query: 'pi docs', action: { type: 'search', query: 'pi docs', queries: null }, results: null },
    { type: 'webSearch', query: "'install' in https://example.com/a", action: { type: 'findInPage', url: 'https://example.com/a', pattern: 'install' }, results: null },
    { type: 'webSearch', query: 'https://example.com/b', action: { type: 'openPage', url: 'https://example.com/b' }, results: null },
    { type: 'dynamicToolCall', tool: 'web_fetch', arguments: { url: 'https://fail.example/' }, namespace: null, contentItems: [{ type: 'inputText', text: 'Web fetch failed: 404' }], durationMs: tools[3].durationMs, status: 'failed', success: false },
  ]);
  // A search shows while it runs.
  for (const item of tools) {
    const started = phone.records.find(record => record.method === 'item/started' && record.params.item.id === item.id).params.item;
    assert.equal(started.type, 'webSearch');
  }
  await first.protocol.close();
  const history = await f.start().client.turns(thread.id);
  assert.deepEqual(stable(history.at(-1).items), stable(live));
});

test('a model request Pi retries shows as reconnecting', { timeout: 60000 }, async t => {
  const f = await setup(t, { retry: true });
  const phone = f.start().client;
  const { thread } = await phone.request('thread/start', { cwd: f.cwd, model });
  const turn = await phone.turn(thread.id, 'flaky');
  assert.equal(turn.status, 'completed');
  const errors = phone.records.filter(record => record.method === 'error');
  assert.deepEqual(errors.map(record => record.params), [{ threadId: thread.id, turnId: turn.id, willRetry: true, error: { message: 'Reconnecting 1/2', codexErrorInfo: null, additionalDetails: '503 overloaded' } }]);
  assert.ok(phone.records.indexOf(errors[0]) < phone.records.findIndex(record => record.method === 'turn/completed'));
});

test('the context Pi uses shows as the thread\'s token usage, after each answer and on resume', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const first = f.start(), phone = first.client;
  const { thread } = await phone.request('thread/start', { cwd: f.cwd, model });
  const turn = await phone.turn(thread.id, 'usage');
  const used = { inputTokens: 1500, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1500 };
  const expected = { threadId: thread.id, turnId: turn.id, tokenUsage: {
    total: { inputTokens: 1300, cachedInputTokens: 300, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 0, totalTokens: 1500 },
    last: used, modelContextWindow: 128000,
  } };
  assert.deepEqual((await phone.notification('thread/tokenUsage/updated')).params, expected);
  // A phone opening the thread after Pi stopped gets what the session keeps, after its response.
  const other = client(first.protocol);
  await other.request('thread/resume', { threadId: thread.id, excludeTurns: true });
  assert.equal(first.protocol.loaded.has(thread.id), false);
  const resumed = other.records.findIndex(record => record.result?.thread?.id === thread.id);
  const update = await other.notification('thread/tokenUsage/updated');
  assert.deepEqual(update.params, expected);
  assert.ok(other.records.indexOf(update) > resumed);
  // One opening it while Pi runs gets what Pi counts, its prompt since the answer too.
  const { turn: held } = await phone.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hold', text_elements: [] }] });
  await phone.notification('item/agentMessage/delta', params => params.turnId === held.id);
  const third = client(first.protocol);
  await third.request('thread/resume', { threadId: thread.id, excludeTurns: true });
  const running = (await third.notification('thread/tokenUsage/updated')).params;
  assert.equal(running.turnId, held.id);
  assert.equal(running.tokenUsage.modelContextWindow, 128000);
  assert.ok(running.tokenUsage.last.totalTokens > 1500, JSON.stringify(running));
  await phone.request('turn/interrupt', { threadId: thread.id, turnId: held.id });
  await phone.notification('turn/completed', params => params.turn.id === held.id);
  // After a compaction Pi does not know it until its next answer, and the ring goes.
  await phone.request('thread/compact/start', { threadId: thread.id });
  const compacted = (await phone.notification('turn/completed', params => params.turn.id !== turn.id && params.turn.id !== held.id)).params.turn;
  const unknown = (await phone.notification('thread/tokenUsage/updated', params => params.turnId === compacted.id)).params.tokenUsage;
  assert.deepEqual([unknown.last.totalTokens, unknown.modelContextWindow], [0, null]);
});
