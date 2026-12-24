import "./isolated.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { model, setup } from './harness.mjs';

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
