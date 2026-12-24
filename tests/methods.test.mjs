import "./isolated.mjs";
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { executionSettings } from '../src/codex.mjs';
import { methodStatus } from '../src/methods.mjs';
import { protocolMethods } from '../src/schema.mjs';
import { methodsDoc } from '../scripts/methods-doc.mjs';
import { stubProtocol } from './harness.mjs';

test('the method table matches the vendored schema and METHODS.md', async () => {
  for (const [method, [status]] of Object.entries(methodStatus)) {
    assert.ok(method === 'getAuthStatus' || protocolMethods.requests[method], `${method} (${status}) is not in the Codex schema or the legacy auth contract`);
  }
  assert.equal(await readFile(new URL('../METHODS.md', import.meta.url), 'utf8'), methodsDoc(), 'Run node scripts/methods-doc.mjs > METHODS.md');
});

test('desktop legacy auth handshake uses Pi-managed auth without exporting or refreshing credentials', async t => {
  const { client } = await stubProtocol(t, { prefix: 'remote-auth-' });
  await client.request('initialize', { clientInfo: { name: 'desktop', version: 'test' } });
  // Legacy v1 GetAuthStatusResponse; absent from the vendored v2 JSON schema.
  const expected = { authMethod: null, authToken: null, requiresOpenaiAuth: false };
  for (const params of [undefined, {}, { includeToken: null, refreshToken: null },
    ...[false, true].flatMap(includeToken => [false, true].map(refreshToken => ({ includeToken, refreshToken })))]) {
    assert.deepEqual(await client.request('getAuthStatus', params), expected);
  }
  assert.deepEqual(await client.request('account/read', {}), { account: null, requiresOpenaiAuth: false });
  assert.equal((await client.raw('unknownAuthMethod', {})).error.code, -32601);
});

test('unrouted methods fail with the JSON-RPC method-not-found wording the App falls back on', async t => {
  const { client } = await stubProtocol(t, { prefix: 'remote-missing-' });
  // ChatGPT.app treats a method as unsupported when the code is -32601 or the message says "method not found".
  const appFallback = error => error.code === -32601 && error.message.toLowerCase().includes('method not found');
  for (const method of ['process/resizePty', 'unknownAuthMethod']) {
    const { error } = await client.raw(method, {});
    assert.deepEqual({ code: error.code, message: error.message }, { code: -32601, message: `Method not found: ${method}` });
    assert.ok(appFallback(error), method);
  }
});

test('exactly the requests in the method table are routed', async t => {
  const { protocol } = await stubProtocol(t, { prefix: 'remote-methods-', trash: { assertSessionNotOpen: async () => {} } });
  for (const method of new Set([...Object.keys(protocolMethods.requests), ...Object.keys(methodStatus)])) {
    const output = [];
    // process/spawn answers only `cat <file>`; any other request is unknown to it.
    const params = method === 'process/spawn' ? { command: ['cat', '/nonexistent'], cwd: '/', processHandle: 'p' } : { threadId: 'missing' };
    await protocol.handle({ id: 1, method, params }, message => output.push(message));
    // One only the MCP Apps switch routes, which is off here, is unknown as before.
    assert.equal(output[0].error?.code === -32601, !methodStatus[method] || method === 'mcpServer/resource/read', method);
  }
});

test('executionSettings accepts vendored schema defaults and config namespaces consistently', async () => {
  const { definitions: { v2 } } = JSON.parse(await readFile(new URL('../vendor/codex-app-server.schema.json', import.meta.url), 'utf8'));
  const personalities = v2.Personality.enum;
  const summaries = v2.ReasoningSummary.oneOf.find(variant => !variant.enum.includes('none')).enum;
  const defaultParams = name => Object.fromEntries(Object.entries(v2[name].properties).map(([key, prop]) => [key, 'default' in prop ? prop.default : null]));
  const config = {
    'features.async_compaction': { enabled: true },
    'apps.connector_example.tools': { enabled: false },
    'realtime.version': 'v1',
  };

  for (const options of [undefined, { ignoreDeveloperInstructions: true }]) {
    for (const schemaName of ['ThreadStartParams', 'ThreadResumeParams']) {
      assert.equal(executionSettings({ ...defaultParams(schemaName), config }, options), undefined);
    }
    for (const personality of personalities) assert.equal(executionSettings({ personality, config }, options), undefined);
    for (const summary of summaries) assert.equal(executionSettings({ summary }, options), undefined);
    assert.throws(() => executionSettings({ personality: 'unknown' }, options), { code: -32602 });
    assert.throws(() => executionSettings({ summary: 'none' }, options), { code: -32602 });
    assert.throws(() => executionSettings({ config: { ...config, sandbox_mode: 'read-only' } }, options), { code: -32602 });
  }
  assert.throws(() => executionSettings({ developerInstructions: 'override' }), { code: -32602 });
  assert.equal(executionSettings({ developerInstructions: 'override' }, { ignoreDeveloperInstructions: true }), undefined);
});

test('Protocol.handle does not send a second error response if a post-response notification throws', async t => {
  let stateDir;
  const { dir, protocol } = await stubProtocol(t, {
    prefix: 'remote-handle-dup-',
    history: {
      listSessions: async () => [{ id: 't-1', path: join(stateDir, 't-1.jsonl'), cwd: stateDir, created: new Date(1000), modified: new Date(1000), name: 'one', firstMessage: 'hi' }],
      loadSession: async () => ({ header: { version: 3, id: 't-1' }, entries: [], leafId: null }),
      readHistory: async () => ({ header: { version: 3, id: 't-1' }, entries: [] }),
    },
  });
  stateDir = dir;

  const out = [];
  const emit = message => {
    out.push(message);
    if (message.method === 'deprecationNotice') throw new Error('notice emit failed');
  };
  await protocol.handle({ id: 1, method: 'thread/read', params: { threadId: 't-1', includeTurns: true } }, emit);
  const responses = out.filter(m => m.id === 1);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].error, undefined);

  const deliveryOut = [];
  const failingEmit = message => {
    deliveryOut.push(message);
    throw new Error('result delivery failed');
  };
  await assert.rejects(
    protocol.handle({ id: 2, method: 'thread/read', params: { threadId: 't-1', includeTurns: false } }, failingEmit),
    /result delivery failed/,
  );
  assert.equal(deliveryOut.filter(m => m.id === 2).length, 1);
  assert.equal(deliveryOut[0].error, undefined);
});
