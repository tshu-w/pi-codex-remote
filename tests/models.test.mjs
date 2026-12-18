import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { paths, setEnabled } from '../src/daemon.mjs';
import { configHandlers } from '../src/handlers/config.mjs';
import { setup, stubProtocol } from './harness.mjs';

test('model/list scopes defaults, retains client session models and paginates after filtering', async () => {
  const models = ['scoped', 'default', 'loaded', 'saved', 'other'].map(id => ({ provider: 'fixture', id, input: ['text'] }));
  const emit = () => {};
  const rpc = { modelScope: [models[0]], state: { model: models[1] }, request: async () => ({ models: [models[4], ...models.slice(0, 4)] }) };
  const protocol = {
    probeRpc: async () => rpc,
    subscribers: new Map([['loaded', new Set([emit])], ['saved', new Set([emit])], ['other', new Set([() => {}])]]),
    loaded: new Map([['loaded', { state: { model: models[2] } }], ['other', { state: { model: models[4] } }]]),
    entries: async () => ({ entries: [{ id: 'model', parentId: null, type: 'model_change', provider: 'fixture', modelId: 'saved' }] }),
  };
  const list = params => configHandlers['model/list'].call(protocol, params, emit);
  const first = await list({ limit: 2 });
  const second = await list({ limit: 2, cursor: first.nextCursor });
  assert.deepEqual([...first.data, ...second.data].map(model => model.id), ['fixture/scoped', 'fixture/default', 'fixture/loaded', 'fixture/saved']);
  assert.equal(second.nextCursor, null);
  assert.deepEqual((await list({ includeHidden: true, limit: 4 })).data, [...first.data, ...second.data]);
  const hidden = await list({ includeHidden: true });
  assert.deepEqual(hidden.data.filter(model => model.hidden).map(model => model.id), ['fixture/other']);
  rpc.modelScope = [];
  assert.equal((await list({})).data.length, models.length, 'unconfigured scope keeps all available models');
});

test('Pi-side model and effort changes notify the app, whose next turn can retain the new selection', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const p = paths();
  await mkdir(p.state, { recursive: true });
  await setEnabled(true);
  const controls = [];
  const server = createServer(socket => socket.once('data', bytes => {
    const request = JSON.parse(bytes.toString());
    controls.push(request);
    void (async () => {
      if (request.action === 'settingsChanged') await protocol.refreshThreadSettings(request.sessionId);
      socket.end(`${JSON.stringify({ result: {} })}\n`);
    })().catch(error => socket.end(`${JSON.stringify({ error: error.message })}\n`));
  }));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(p.socket, resolve));
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model: 'fixture/scripted' });
  const rpc = protocol.loaded.get(thread.id);
  await rpc.request('set_model', { provider: 'fixture', modelId: 'reasoning' });
  const changed = await client.notification('thread/settings/updated', params => params.threadSettings.model === 'fixture/reasoning');
  assert.equal(changed.params.threadId, thread.id);
  assert.equal(changed.params.threadSettings.collaborationMode.settings.model, 'fixture/reasoning');
  assert.deepEqual(controls.filter(request => request.action === 'settingsChanged'), [{ action: 'settingsChanged', sessionId: thread.id }]);
  await rpc.request('set_thinking_level', { level: 'high' });
  const thinking = await client.notification('thread/settings/updated', params => params.threadSettings.effort === 'high');
  assert.equal(thinking.params.threadSettings.model, 'fixture/reasoning');
  assert.equal(thinking.params.threadSettings.collaborationMode.settings.reasoning_effort, 'high');
  const resumed = await client.request('thread/resume', { threadId: thread.id, excludeTurns: true });
  assert.equal(resumed.model, 'fixture/reasoning');
  assert.equal(resumed.reasoningEffort, 'high');
  const settings = thinking.params.threadSettings;
  await client.turn(thread.id, 'keep the selection', { model: settings.model, collaborationMode: settings.collaborationMode });
  const entries = (await readFile(thread.path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(entries.findLast(entry => entry.message?.role === 'assistant').message.model, 'reasoning');
  await client.request('thread/settings/update', { threadId: thread.id, model: 'fixture/scripted', effort: 'none' });
  assert.equal((await client.request('thread/resume', { threadId: thread.id, excludeTurns: true })).model, 'fixture/scripted', 'an explicit app selection still changes Pi');
});

test('the Remote RPC extension publishes Pi-resolved enabledModels scope and thinking settings', async t => {
  const f = await setup(t);
  const path = join(f.config, 'settings.json');
  const settings = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...settings, enabledModels: ['fixture/scripted'], defaultThinkingLevel: 'low', modelThinkingLevels: { 'fixture/scripted': 'high' } }));
  const { protocol, client } = f.start();
  const result = await client.request('model/list', {});
  const rpc = await protocol.probeRpc();
  assert.deepEqual(rpc.modelScope, [{ provider: 'fixture', id: 'scripted' }]);
  assert.deepEqual(rpc.thinkingSettings, { defaultThinkingLevel: 'low', modelThinkingLevels: { 'fixture/scripted': 'high' } });
  assert.deepEqual(result.data.map(model => model.id), ['fixture/scripted']);
});

test('model/list gives other models the level Pi settings give them, else medium, as far as each goes', async () => {
  const fixed = (id, map) => ({ provider: 'fixture', id, input: ['text'], reasoning: true, thinkingLevelMap: map });
  const models = [fixed('current'), fixed('configured'), fixed('global'), fixed('no-medium', { medium: null }), { provider: 'fixture', id: 'plain', input: ['text'] }];
  const rpc = { modelScope: [], state: { model: models[0], thinkingLevel: 'low' }, request: async () => ({ models }) };
  const protocol = { probeRpc: async () => rpc, subscribers: new Map(), loaded: new Map(), entries: async () => ({ entries: [] }) };
  const efforts = async () => Object.fromEntries((await configHandlers['model/list'].call(protocol, {}, () => {})).data.map(model => [model.id.split('/')[1], model.defaultReasoningEffort]));
  assert.deepEqual(await efforts(), { current: 'low', configured: 'medium', global: 'medium', 'no-medium': 'high', plain: 'off' });
  rpc.thinkingSettings = { defaultThinkingLevel: 'minimal', modelThinkingLevels: { 'fixture/configured': 'xhigh' } };
  assert.deepEqual(await efforts(), { current: 'low', configured: 'high', global: 'minimal', 'no-medium': 'minimal', plain: 'off' });
});

test('config/batchWrite validates model and effort defaults without changing Pi settings', async () => {
  const models = [{ provider: 'fixture', id: 'plain' }, { provider: 'fixture', id: 'reasoning', reasoning: true }];
  const requests = [];
  const rpc = { state: { model: models[0] }, request: async method => { requests.push(method); return { models }; } };
  const write = params => configHandlers['config/batchWrite'].call({ stateDir: '/state', probeRpc: async () => rpc }, params);
  const edit = (keyPath, value) => ({ keyPath, value, mergeStrategy: 'replace' });
  const ok = { filePath: '/state/config.toml', version: '0', status: 'ok' };
  assert.deepEqual(await write({ edits: [edit('model', 'fixture/reasoning'), edit('model_reasoning_effort', 'high')] }), ok);
  assert.deepEqual(await write({ edits: [edit('model_reasoning_effort', 'none')], filePath: '/state/config.toml', expectedVersion: '0', reloadUserConfig: true }), ok);
  assert.deepEqual(requests, ['get_available_models'], 'only reads the model catalog');
  let probed = false;
  assert.deepEqual(await configHandlers['config/batchWrite'].call({ stateDir: '/state', probeRpc: async () => { probed = true; } }, { edits: [edit('model', null), edit('model_reasoning_effort', null)] }), ok);
  assert.equal(probed, false, 'clearing defaults needs no model catalog');
  for (const [params, message] of [
    [{ edits: [edit('approval_policy', 'never')] }, /Unsupported config key/],
    [{ edits: [edit('model', 'fixture/missing')] }, /unavailable in Pi/],
    [{ edits: [edit('model_reasoning_effort', 'high')] }, /effort is unavailable/],
    [{ edits: [edit('model_reasoning_effort', 'extreme')] }, /Unsupported reasoning effort/],
    [{ edits: [], filePath: '/elsewhere/config.toml' }, /default config file/],
    [{ edits: [], expectedVersion: '7' }, /expectedVersion/],
    [{ edits: [], filePath: '' }, /default config file/],
    [{ edits: [], reloadUserConfig: 'yes' }, /reloadUserConfig/],
    [{ edits: [{ keyPath: 'model', mergeStrategy: 'replace' }] }, /non-empty string or null/],
    [{ edits: [{ ...edit('model', null), mergeStrategy: 'merge' }] }, /mergeStrategy/],
    [{ edits: [edit('model', 'fixture/%E0')] }, /provider-qualified/],
  ]) await assert.rejects(write(params), error => error.code === -32602 && message.test(error.message));
});

test('thread/settings/update changes model and effort mid-turn without disturbing the running turn', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model: 'fixture/scripted' });
  const rpc = protocol.loaded.get(thread.id);
  const { turn } = await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hold' }] });
  await client.notification('item/agentMessage/delta', params => params.turnId === turn.id);
  assert.deepEqual(await client.request('thread/settings/update', { threadId: thread.id, model: 'fixture/reasoning' }), {});
  await client.notification('thread/settings/updated', params => params.threadSettings.model === 'fixture/reasoning');
  assert.deepEqual(await client.request('thread/settings/update', { threadId: thread.id, effort: 'high' }), {});
  await client.notification('thread/settings/updated', params => params.threadSettings.effort === 'high');
  assert.equal(protocol.active.get(thread.id)?.turn.id, turn.id, 'the turn is still running');
  assert.deepEqual(await client.request('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'also this' }] }), { turnId: turn.id });
  await rpc.request('prompt', { message: '/fixture-release' });
  const done = await client.notification('turn/completed', params => params.turn.id === turn.id);
  assert.equal(done.params.turn.status, 'completed');
  assert.equal(protocol.active.has(thread.id), false);
  const items = (await client.request('thread/items/list', { threadId: thread.id, turnId: turn.id })).data.map(entry => entry.item);
  assert.deepEqual(items.filter(item => item.type === 'agentMessage').map(item => item.text), ['held:released', 'echo:hold|also this']);
  // Pi's next model call within the same turn uses the new settings.
  const entries = (await readFile(thread.path, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.filter(entry => entry.message?.role === 'assistant').map(entry => entry.message.model), ['scripted', 'reasoning']);
  assert.equal(entries.findLast(entry => entry.type === 'thinking_level_change').thinkingLevel, 'high');
  const resumed = await client.request('thread/resume', { threadId: thread.id, excludeTurns: true });
  assert.deepEqual([resumed.model, resumed.reasoningEffort], ['fixture/reasoning', 'high']);
});

test('thread/settings/update keeps the settings of external turns and compaction, even when they begin mid-request', async t => {
  const { protocol, client } = await stubProtocol(t, { prefix: 'remote-external-settings-' });
  await protocol.ready;
  protocol.meta.owned = { owned: true };
  const writes = [];
  let begin = () => {};
  const rpc = { state: {}, request: async type => {
    if (type !== 'get_available_models') return writes.push(type);
    begin(); // Starts while validation awaits Pi.
    return { models: [{ provider: 'fixture', id: 'reasoning', reasoning: true }] };
  } };
  protocol.takeover = protocol.rpc = async () => rpc;
  const update = threadId => client.request('thread/settings/update', { threadId, model: 'fixture/reasoning', effort: 'high' });
  protocol.active.set('external', { rpc, turn: { id: 'turn' } });
  await assert.rejects(update('external'), /Cannot change settings while its turn is active/);
  protocol.active.delete('external');
  const cases = [
    [() => protocol.active.set('owned', { external: true, rpc, turn: { id: 'turn' } }), /while its turn is active/],
    [() => protocol.active.set('owned', { kind: 'compaction', rpc, turn: { id: 'turn' } }), /while its turn is active/],
    [() => { rpc.compacting = true; }, /while Pi is compacting/],
  ];
  for (const [start, error] of cases) {
    rpc.state = { model: { provider: 'fixture', id: 'scripted' }, thinkingLevel: 'off' };
    begin = start;
    await assert.rejects(update('owned'), error);
    protocol.active.delete('owned'); rpc.compacting = false;
  }
  assert.deepEqual(writes, [], 'no setting reaches Pi');
});
