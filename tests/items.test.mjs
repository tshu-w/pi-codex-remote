import "./isolated.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { toolItem, updateToolItem } from '../src/items.mjs';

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
