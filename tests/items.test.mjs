import "./isolated.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { failToolItem, toolItem, updateToolItem } from '../src/items.mjs';

test('a bash command without a process exit code gets its outcome, as pi-domo gives it', () => {
  const run = (result, isError) => {
    const item = toolItem('call', 'bash', { command: 'make' });
    updateToolItem(item, result, { complete: true, isError, name: 'bash', args: { command: 'make' } });
    return item.exitCode;
  };
  assert.equal(run({ content: [{ type: 'text', text: 'boom' }] }, true), 1);
  assert.equal(run({ content: [{ type: 'text', text: 'ok' }] }, false), 0);
  assert.equal(run({ content: [], structuredContent: { exit_code: 127 } }, true), 127);
});

test('a web tool shows as a web search only with what the App shows for it, and keeps its shape until it fails', () => {
  assert.equal(toolItem('call', 'web_search', { query: ' ' }).type, 'dynamicToolCall');
  assert.equal(toolItem('call', 'web_fetch', {}).type, 'dynamicToolCall');
  const item = toolItem('call', 'web_search', { query: 'pi' }), shown = structuredClone(item);
  updateToolItem(item, { content: [{ type: 'text', text: 'Searching: pi' }], details: { phase: 'searching' } }, { name: 'web_search', args: { query: 'pi' } });
  updateToolItem(item, { content: [{ type: 'text', text: '- Result' }], details: { count: 1 } }, { complete: true, durationMs: 5, name: 'web_search', args: { query: 'pi' } });
  assert.deepEqual(item, shown);
  // Pi exiting leaves it as history has it.
  failToolItem(item, 5);
  assert.deepEqual(item, shown);
});
