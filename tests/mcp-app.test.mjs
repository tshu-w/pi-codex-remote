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
