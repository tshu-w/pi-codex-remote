import "./isolated.mjs";
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { model, setup } from './harness.mjs';

const itemsOf = (client, turn) => [...new Map(client.records.filter(r => r.method === 'item/completed' && r.params.turnId === turn.id).map(r => [r.params.item.id, r.params.item])).values()];
const visible = items => items.filter(i => i.type !== 'userMessage').map(i => i.type === 'agentMessage' ? [i.text, i.phase] : i.type === 'mcpToolCall' ? [i.type, i.server, i.tool, i.mcpAppUi] : [i.type]);

test('with the switch off, nothing of MCP Apps is offered: no server, no resource read, visuals as inline visualizations', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const turn = await client.turn(thread.id, 'visualize chart <div>one</div>');
  assert.ok(itemsOf(client, turn).some(i => i.type === 'agentMessage' && i.text === '::codex-inline-vis{file="chart.html"}'));
  assert.deepEqual(await client.request('mcpServerStatus/list', { threadId: thread.id }), { data: [], nextCursor: null });
  const read = await client.raw('mcpServer/resource/read', { server: 'pi', uri: 'ui://pi/visualize/chart', threadId: thread.id });
  assert.equal(read.error?.code, -32601);
});

test('with the switch on, a visual is an MCP App of the server pi, which reads it from the conversation\'s folder alone', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true });
  await writeFile(join(f.state, 'pi/codex-remote/mcp-apps'), '');
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const turn = await client.turn(thread.id, 'visualize chart <div id="x">one</div>');
  const expected = [['Working on it.', 'commentary'], ['mcpToolCall', 'pi', 'visualize', { resourceUri: 'ui://pi/visualize/chart', preferredModelDisplayMode: 'inline' }], ['done:visualize', 'final_answer']];
  assert.deepEqual(visible(itemsOf(client, turn)), expected);
  const { thread: reread } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.deepEqual(visible(reread.turns[0].items), expected);
  assert.deepEqual((await client.request('mcpServerStatus/list', { serverName: 'other' })).data, []);
  // A turn's summary shows its MCP Apps, as it shows its answers.
  const { data: summary } = await client.request('thread/turns/list', { threadId: thread.id });
  assert.ok(summary.some(t => t.items.some(i => i.type === 'mcpToolCall' && i.mcpAppUi?.resourceUri === 'ui://pi/visualize/chart')), JSON.stringify(summary));
  // Search reads past them.
  assert.ok(await client.request('thread/searchOccurrences', { threadId: thread.id, searchTerm: 'chart', limit: 10 }));
  const [status] = (await client.request('mcpServerStatus/list', { threadId: thread.id })).data;
  assert.deepEqual([status.name, status.authStatus, status.tools, status.resources], ['pi', 'unsupported', {}, []]);
  const { contents: [content] } = await client.request('mcpServer/resource/read', { server: 'pi', uri: 'ui://pi/visualize/chart', threadId: thread.id });
  assert.equal(content.uri, 'ui://pi/visualize/chart');
  assert.equal(content.mimeType, 'text/html;profile=mcp-app');
  assert.match(content.text, /^<!doctype html>/i);
  assert.match(content.text, /<div id="x">one<\/div>/);
  assert.match(content.text, /ui\/initialize/);
  assert.ok(content._meta.ui.csp.resourceDomains.includes('https://cdn.jsdelivr.net'));
  assert.deepEqual(content._meta.ui.csp.connectDomains, []);
  // Only pi's, of a thread it has, by a name of the rule, from that thread's folder.
  const { thread: other } = await client.request('thread/start', { cwd: f.cwd, model });
  for (const params of [{ server: 'other', uri: 'ui://pi/visualize/chart', threadId: thread.id }, { server: 'pi', uri: 'ui://pi/visualize/chart', threadId: other.id },
    { server: 'pi', uri: 'ui://pi/visualize/../chart', threadId: thread.id }, { server: 'pi', uri: 'ui://pi/visualize/Chart', threadId: thread.id },
    { server: 'pi', uri: 'ui://pi/visualize/chart' }, { server: 'pi', uri: 'ui://pi/visualize/missing', threadId: thread.id }]) {
    const r = await client.raw('mcpServer/resource/read', params);
    assert.ok(r.error, JSON.stringify(params));
  }
});

test('with the switch on, any tool\'s interface is an item of its own beside the tool\'s, and what message_user says stays in the answer', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true, messageUser: true });
  await writeFile(join(f.state, 'pi/codex-remote/mcp-apps'), '');
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const turn = await client.turn(thread.id, `calls ${JSON.stringify([['board', { name: 'tasks' }], ['message_user', { text: 'said', visual: 'also' }]])}`);
  const live = itemsOf(client, turn);
  assert.equal(new Set(live.map(i => i.id)).size, live.length);
  const apps = live.filter(i => i.type === 'mcpToolCall');
  assert.deepEqual(apps.map(i => [i.tool, i.mcpAppUi.resourceUri, i.result.content[0].text]), [['board', 'ui://pi/board/tasks', 'Tasks'], ['message_user', 'ui://pi/message_user/also', 'ui://pi/message_user/also']]);
  assert.deepEqual(live.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer').map(i => i.text), ['said']);
  assert.ok(live.some(i => i.type === 'dynamicToolCall' && i.status === 'completed'));
  const { thread: read } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  const items = read.turns[0].items;
  assert.equal(new Set(items.map(i => i.id)).size, items.length);
  assert.deepEqual(items.filter(i => i.type === 'mcpToolCall').map(i => i.mcpAppUi.resourceUri), apps.map(i => i.mcpAppUi.resourceUri));
  assert.deepEqual(items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer').map(i => i.text), ['said']);
});

test('with the switch on, each item is announced once, and a conversation not known has no resources', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true, messageUser: true });
  await writeFile(join(f.state, 'pi/codex-remote/mcp-apps'), '');
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const turn = await client.turn(thread.id, `calls ${JSON.stringify([['visualize', { name: 'one', html: '<b>1</b>' }], ['board', { name: 'two' }], ['message_user', { text: 'x', visual: 'three' }]])}`);
  const started = client.records.filter(r => r.method === 'item/started' && r.params.turnId === turn.id).map(r => r.params.item.id);
  assert.equal(new Set(started).size, started.length, JSON.stringify(started));
  const apps = client.records.filter(r => r.method === 'item/completed' && r.params.turnId === turn.id && r.params.item.type === 'mcpToolCall').map(r => r.params.item.id);
  assert.equal(new Set(apps).size, 3);
  const { thread: read } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.deepEqual(read.turns[0].items.filter(i => i.type === 'mcpToolCall').map(i => i.id).sort(), [...new Set(apps)].sort());
  const unknown = '019b5c2a-0000-7000-8000-000000000000';
  assert.ok((await client.raw('mcpServer/resource/read', { server: 'pi', uri: 'ui://pi/visualize/one', threadId: unknown })).error);
});
