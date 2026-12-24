import "./isolated.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { answerText, toUserText, visualOf } from '../src/codex.mjs';
import { toolItem, updateToolItem } from '../src/items.mjs';

const app = (uri, path, extra = {}) => ({ mcpApp: { v: 1, uri, format: 'fragment', path, ...extra } });

test('details.mcpApp names the visual a result shows: by the end of its URI, the file it gives, of any tool', () => {
  assert.equal(visualOf('board', app('ui://pi/board/tasks', '/s/v/tasks.html')), 'tasks');
  assert.equal(visualOf('mcp__srv__tool', app('ui://pi/mcp__srv.x/tasks', '/s/v/tasks.html')), 'tasks');
  for (const details of [app('ui://pi/board/Tasks', '/s/v/Tasks.html'), app('ui://pi/board/tasks', '/s/v/other.html'), app('ui://other/board/tasks', '/s/v/tasks.html'),
    app('ui://pi/board/a/tasks', '/s/v/tasks.html'), { mcpApp: { v: 2, uri: 'ui://pi/board/tasks', format: 'fragment', path: '/s/v/tasks.html' } },
    { mcpApp: { v: 1, uri: 'ui://pi/board/tasks', format: 'document', path: '/s/v/tasks.html' } }, { mcpApp: null }])
    assert.equal(visualOf('board', details), undefined, JSON.stringify(details));
  assert.equal(visualOf('board', app('ui://pi/board/tasks', '/s/v/tasks.html'), true), undefined);
  // A visualize result from before the field shows by its name; one with a field it does not know, not at all.
  assert.equal(visualOf('visualize', { name: 'chart', path: '/s/v/chart.html' }), 'chart');
  assert.equal(visualOf('visualize', { name: 'chart', path: '/s/v/chart.html', mcpApp: { v: 9 } }), undefined);
});

test('what message_user says and a visual of its own both join the answer; only what it says answers', () => {
  const said = { toUser: { text: 'look' }, ...app('ui://pi/message_user/pic', '/s/v/pic.html') };
  assert.equal(answerText('message_user', said), 'look\n\n::codex-inline-vis{file="pic.html"}');
  const visualOnly = { toUser: { text: ' ' }, ...app('ui://pi/message_user/pic', '/s/v/pic.html') };
  assert.equal(answerText('message_user', visualOnly), '::codex-inline-vis{file="pic.html"}');
  assert.equal(toUserText('message_user', visualOnly), undefined);
});

test('an interface beside what agent did keeps its own card', () => {
  const item = toolItem('call_1', 'agent', { action: 'spawn', message: 'go' });
  updateToolItem(item, { details: { id: 'agent-0001', name: 'helper', queued: false, ...app('ui://pi/agent/board', '/s/v/board.html') } }, { complete: true, name: 'agent', args: { action: 'spawn', message: 'go' }, senderThreadId: 'parent' });
  assert.equal(item.type, 'collabAgentToolCall');
});

test('the document of an MCP App says hello to its host, tells its height, and sends as window.openai asks', async () => {
  const { mcpAppsHandlers } = await import('../src/handlers/mcp-apps.mjs');
  const { runInNewContext } = await import('node:vm');
  const { mkdtemp, mkdir, writeFile: wf, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join: j } = await import('node:path');
  const { dateOf } = await import('../src/handlers/files.mjs');
  const state = await mkdtemp(j(tmpdir(), 'mcp-app-doc-'));
  try {
    const id = '019b5c2a-0000-7000-8000-000000000001', dir = j(state, 'visualizations', ...dateOf(id), id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (let d = dir; d !== state; d = j(d, '..')) await import('node:fs/promises').then(m => m.chmod(d, 0o700));
    await wf(j(dir, 'x.html'), '<p>x</p>');
    const protocol = { mcpApps: true, stateDir: state, catalog: new Map([[id, {}]]), catalogReady: true, catalogWatcher: {}, catalogStale: false };
    const { contents: [c] } = await mcpAppsHandlers['mcpServer/resource/read'].call(protocol, { server: 'pi', uri: 'ui://pi/visualize/x', threadId: id });
    const script = /<script>([\s\S]*?)<\/script>/.exec(c.text)[1];
    const sent = [], listeners = [], parent = { postMessage: m => sent.push(m) };
    const window = { parent, addEventListener: (type, fn) => listeners.push(fn), document: { body: { getBoundingClientRect: () => ({ height: 120.2 }) } } };
    window.window = window;
    Object.assign(window, { ResizeObserver: class { observe() {} }, Promise, Map, Math, String, Array });
    runInNewContext(script, window);
    const reply = m => listeners.forEach(fn => fn({ source: parent, data: m }));
    assert.equal(sent[0].method, 'ui/initialize');
    assert.equal(sent[0].params.protocolVersion, '2026-01-26');
    // A request of the host's with the same ID is no answer to it, and is answered.
    reply({ jsonrpc: '2.0', id: sent[0].id, method: 'ui/resource-teardown', params: {} });
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(JSON.parse(JSON.stringify(sent.slice(1))), [{ jsonrpc: '2.0', id: sent[0].id, result: {} }]);
    sent.splice(1);
    assert.match(c.text, /<style>html, body \{ margin: 0; \} body \{ display: flow-root; \}<\/style>/);
    reply({ jsonrpc: '2.0', id: sent[0].id, result: { protocolVersion: '2026-01-26' } });
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(JSON.parse(JSON.stringify(sent.slice(1).map(m => [m.method, m.params]))), [['ui/notifications/initialized', {}], ['ui/notifications/size-changed', { height: 121 }]]);
    window.openai.sendFollowUpMessage({ prompt: 'pick 3' });
    window.openai.setWidgetState({ modelContent: { choice: 3 } });
    window.openai.openExternal({ href: 'https://example.com' });
    await new Promise(r => setTimeout(r, 0));
    assert.deepEqual(JSON.parse(JSON.stringify(sent.slice(3).map(m => [m.method, m.params]))), [
      ['ui/message', { role: 'user', content: [{ type: 'text', text: 'pick 3' }] }],
      ['ui/update-model-context', { structuredContent: { choice: 3 } }],
      ['ui/open-link', { url: 'https://example.com' }],
    ]);
  } finally { await rm(state, { recursive: true, force: true }); }
});
