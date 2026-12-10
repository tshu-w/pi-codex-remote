import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executionSettings } from '../src/codex.mjs';
import { methodStatus } from '../src/methods.mjs';
import { Protocol } from '../src/protocol.mjs';
import { protocolMethods } from '../src/schema.mjs';
import { methodsDoc } from '../scripts/methods-doc.mjs';

test('the method table matches the vendored schema and METHODS.md', async () => {
  for (const [method, [status]] of Object.entries(methodStatus)) {
    assert.ok(method === 'getAuthStatus' || protocolMethods.requests[method], `${method} (${status}) is not in the Codex schema or the legacy auth contract`);
  }
  assert.equal(await readFile(new URL('../METHODS.md', import.meta.url), 'utf8'), methodsDoc(), 'Run node scripts/methods-doc.mjs > METHODS.md');
});

test('desktop legacy auth handshake uses Pi-managed auth without exporting or refreshing credentials', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'remote-auth-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const unavailable = async () => { throw new Error('Auth handshake must not open a Pi runtime'); };
  const protocol = new Protocol({
    stateDir, cwd: stateDir,
    sessions: { open: unavailable, close: async () => {} },
    history: { listSessions: async () => [], readHistory: unavailable, loadSession: unavailable, projectTurns: () => [], projectHistory: () => ({ turns: [] }), watchSessions: () => null },
  });
  t.after(() => protocol.close());
  const output = [];
  const emit = message => output.push(message);
  await protocol.handle({ id: 1, method: 'initialize', params: { clientInfo: { name: 'desktop', version: 'test' } } }, emit);
  assert.equal(output.at(-1).error, undefined);
  // Legacy v1 GetAuthStatusResponse; absent from the vendored v2 JSON schema.
  const expected = { authMethod: null, authToken: null, requiresOpenaiAuth: false };
  for (const params of [undefined, {}, { includeToken: null, refreshToken: null },
    ...[false, true].flatMap(includeToken => [false, true].map(refreshToken => ({ includeToken, refreshToken })))]) {
    await protocol.handle({ id: 2, method: 'getAuthStatus', params }, emit);
    assert.deepEqual(output.at(-1), { id: 2, result: expected });
  }
  await protocol.handle({ id: 3, method: 'account/read', params: {} }, emit);
  assert.deepEqual(output.at(-1), { id: 3, result: { account: null, requiresOpenaiAuth: false } });
  await protocol.handle({ id: 4, method: 'unknownAuthMethod', params: {} }, emit);
  assert.equal(output.at(-1).error.code, -32601);
});

test('exactly the requests in the method table are routed', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'remote-methods-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const unavailable = async () => { throw new Error('No Pi runtime in this test'); };
  const protocol = new Protocol({
    stateDir, cwd: stateDir,
    sessions: { open: unavailable, close: async () => {} },
    history: { listSessions: async () => [], readHistory: unavailable, loadSession: unavailable, projectTurns: () => [], projectHistory: () => ({ turns: [] }), watchSessions: () => null },
    trash: { assertSessionNotOpen: async () => {} },
  });
  t.after(() => protocol.close());
  for (const method of new Set([...Object.keys(protocolMethods.requests), ...Object.keys(methodStatus)])) {
    const output = [];
    await protocol.handle({ id: 1, method, params: { threadId: 'missing' } }, message => output.push(message));
    assert.equal(output[0].error?.code === -32601, !methodStatus[method], method);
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
  const stateDir = await mkdtemp(join(tmpdir(), 'remote-handle-dup-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const record = { id: 't-1', path: join(stateDir, 't-1.jsonl'), cwd: stateDir, created: new Date(1000), modified: new Date(1000), name: 'one', firstMessage: 'hi' };
  const protocol = new Protocol({
    stateDir, cwd: stateDir,
    sessions: { open: async () => { throw new Error('unused'); }, close: async () => {} },
    history: {
      listSessions: async () => [record],
      loadSession: async () => ({ header: { version: 3, id: 't-1' }, entries: [], leafId: null }),
      readHistory: async () => ({ header: { version: 3, id: 't-1' }, entries: [] }),
      projectTurns: () => [],
      projectHistory: () => ({ turns: [] }),
      watchSessions: () => null,
    },
  });
  t.after(() => protocol.close());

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
