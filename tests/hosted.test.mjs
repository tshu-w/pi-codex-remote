import "./isolated.mjs";
// pi-agents hosts, with a fake RPC client standing in for `pi-agents --mode rpc`.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { projectHistory, projectTurns } from '../src/history.mjs';
import { Protocol } from '../src/protocol.mjs';
import { phone, waitFor } from './harness.mjs';

const model = { provider: 'fixture', id: 'scripted', input: ['text'] };

class HostedRpc {
  constructor(id, sessionFile, cwd) {
    Object.assign(this, { cwd, entries: [], requests: [], listeners: new Set(), messageEnds: 0, messageEndsAt: new WeakMap(), pending: new Map(), child: { pid: -1 } });
    this.state = { sessionId: id, sessionFile, model, thinkingLevel: 'off', isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
  }
  get id() { return this.state.sessionId; }
  get sessionFile() { return this.state.sessionFile; }
  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event) {
    if (event.type === 'message_end') this.messageEnds++;
    if (event.type === 'agent_start') this.state.isStreaming = true;
    if (event.type === 'agent_settled') this.state.isStreaming = false;
    for (const listener of this.listeners) listener(event);
  }
  // Another client's message: persisted as Pi does, right after its message_end.
  message(id, message) {
    this.emit({ type: 'message_end', message });
    this.entries.push({ type: 'message', id, parentId: this.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), message });
  }
  async request(type, params = {}) {
    this.requests.push(params.since === undefined ? type : `${type} since ${params.since}`);
    this.onRequest?.(type);
    // Pi answers after the events already in flight, as through pi-agents' relay.
    await tick();
    if (type === 'get_state') return structuredClone(this.state);
    if (type === 'get_commands') return { commands: this.commands ?? [] };
    if (type === 'get_entries') {
      // As Pi: the entries after `since`, and the leaf, which navigating the tree moves.
      const index = params.since === undefined ? -1 : this.entries.findIndex(entry => entry.id === params.since);
      if (params.since !== undefined && index === -1) throw new Error(`Entry not found: ${params.since}`);
      const data = { entries: structuredClone(this.entries.slice(index + 1)), leafId: this.leafId ?? this.entries.at(-1)?.id ?? null };
      this.messageEndsAt.set(data, this.messageEnds);
      return data;
    }
    if (type === 'abort' && this.state.isStreaming) setTimeout(() => {
      this.message('a-aborted', { role: 'assistant', content: [], stopReason: 'aborted', timestamp: Date.now() });
      this.emit({ type: 'agent_settled' });
    });
  }
  async refresh() { return this.request('get_state'); }
  async close() { this.closed = true; }
}

async function setup(t, { releaseDelayMs = 60_000, running, children = 0, meta } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'codex-remote-hosted-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const id = '01a1a514-0000-7000-8000-000000000001';
  const path = join(root, 'session.jsonl');
  await writeFile(path, '');
  const rpc = new HostedRpc(id, path, root);
  if (running) {
    rpc.state.isStreaming = true;
    running(rpc);
  }
  const stateDir = join(root, 'state');
  if (meta) {
    await mkdir(stateDir);
    await writeFile(join(stateDir, 'threads.json'), JSON.stringify(meta));
  }
  const record = { id, path, cwd: root, created: new Date(), modified: new Date(), firstMessage: '', isSubAgent: false };
  // Agents the session started, the first least recently active.
  const agents = Array.from({ length: children }, (_, index) => ({ id: `01a1a516-0000-7000-8000-${String(index).padStart(12, '0')}`, path: join(root, `child-${index}.jsonl`), cwd: root,
    created: new Date(index * 1000), modified: new Date(index * 1000), firstMessage: '', name: `agent-${index}`, isSubAgent: true, agentOwnerId: id }));
  const trash = {
    open: false, moved: [],
    async assertSessionNotOpen() { if (trash.open) throw new Error('Session is open in Pi'); },
    async sessionPids() { return trash.open ? [1] : []; },
    async trashSession(file) { trash.moved.push(file); return join(root, 'Trash.jsonl'); },
  };
  const readHistory = async file => file === path ? { header: { type: 'session', version: 3, id }, entries: structuredClone(rpc.entries) } : { header: { type: 'session', version: 3, id: agents.find(agent => agent.path === file).id }, entries: [] };
  const protocol = new Protocol({
    sessions: { hosted: { command: 'pi-agents' }, persistedPaths: new Map([[path, rpc]]), open: async () => rpc, close: async () => {} },
    history: { listSessions: async () => structuredClone([record, ...agents]), readHistory, loadSession: readHistory, readSearchText: async () => '', projectTurns, projectHistory, watchSessions: () => null },
    cwd: root, stateDir, trash, releaseDelayMs,
  });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { [id]: true };
  const client = phone(protocol);
  await protocol.rpc(id);
  await client.request('thread/read', { threadId: id });
  return { protocol, rpc, trash, client, id, agents };
}

test('a terminal turn shows hook compaction live once and matches its history', async t => {
  const { rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  // The prompt is persisted before Remote's snapshot of the entries arrives.
  rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
  const { params: { turn } } = await client.notification('turn/started');
  rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  await tick();
  rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop', timestamp: Date.now() });
  const entry = { type: 'compaction', id: 'c1', parentId: 'a1', timestamp: new Date().toISOString(), summary: 'Earlier context', firstKeptEntryId: 'u1', tokensBefore: 100, fromHook: true };
  rpc.entries.push(entry);
  rpc.emit({ type: 'entry_appended', entry });
  rpc.emit({ type: 'entry_appended', entry });
  const compactions = client.records.filter(record => record.params?.item?.type === 'contextCompaction');
  assert.deepEqual(compactions.map(record => [record.method, record.params.threadId, record.params.turnId, record.params.item]), [
    ['item/started', id, turn.id, { type: 'contextCompaction', id: entry.id }],
    ['item/completed', id, turn.id, { type: 'contextCompaction', id: entry.id }],
  ]);
  rpc.emit({ type: 'agent_settled' });
  const completed = (await client.notification('turn/completed')).params.turn;
  assert.equal(completed.id, turn.id);
  assert.equal(completed.status, 'completed');
  const live = client.records.filter(record => record.method === 'item/completed').map(record => record.params.item);
  assert.deepEqual(live.map(item => item.type), ['userMessage', 'agentMessage', 'contextCompaction']);
  const [history] = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data;
  assert.equal(history.id, turn.id);
  assert.deepEqual(history.items.map(item => item.id), live.map(item => item.id));
});

test('input Pi takes after an answer, an Agent message or a user message Pi queued, starts a new turn live and in history', async t => {
  for (const input of ['agent', 'user']) {
    const { protocol, rpc, client, id } = await setup(t);
    const table = '| File | Action |\n| --- | --- |\n| tickler.org | Review |';
    const followUp = 'Review it next week.';
    const answer = (entryId, ...content) => rpc.message(entryId, { role: 'assistant', content, stopReason: 'stop', timestamp: Date.now() });
    const { turn: first } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'What should I review?' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.message('u1', { role: 'user', content: 'What should I review?', timestamp: Date.now() });
    await tick();
    rpc.message('a0', { role: 'assistant', content: [{ type: 'text', text: 'Checking' }, { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'x' } }], stopReason: 'toolUse', timestamp: Date.now() });
    // A message steered before the answer stays in its turn.
    await client.request('turn/steer', { threadId: id, expectedTurnId: first.id, clientUserMessageId: 'c-steer', input: [{ type: 'text', text: 'Only tickler' }] });
    rpc.message('u2', { role: 'user', content: 'Only tickler', timestamp: Date.now() });
    answer('a1', { type: 'text', text: table });
    if (input === 'agent') {
      const notice = { customType: 'pi-agents', content: '<agent-message name="worker">\nReminder sent\n</agent-message>', display: true, timestamp: Date.now() };
      rpc.emit({ type: 'message_end', message: { role: 'custom', ...notice } });
      rpc.entries.push({ type: 'custom_message', id: 'n1', parentId: 'a1', ...notice, timestamp: new Date().toISOString() });
    } else rpc.message('u3', { role: 'user', content: 'And next week?', timestamp: Date.now() });
    const { params: { turn: second } } = await client.notification('turn/started', params => params.turn.id !== first.id);
    answer('a2', { type: 'text', text: 'One more detail' },
      { type: 'text', text: followUp, textSignature: JSON.stringify({ v: 1, id: 'signed', phase: 'final_answer' }) });
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === second.id);
    await protocol.active.get(id)?.finishing;
    const completed = client.records.filter(record => record.method === 'turn/completed').map(record => record.params.turn);
    const answers = turn => turn.items.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer').map(item => item.text);
    assert.deepEqual(completed.map(turn => [turn.id, answers(turn)]), [[first.id, [table]], [second.id, [followUp]]]);
    const history = (await client.request('thread/turns/list', { threadId: id, sortDirection: 'asc', itemsView: 'full' })).data;
    assert.deepEqual(history.map(turn => [turn.id, answers(turn)]), [[first.id, [table]], [second.id, [followUp]]]);
    const users = turn => turn.items.filter(item => item.type === 'userMessage').map(item => item.clientId);
    assert.deepEqual(users(history[0]).slice(1), ['c-steer']);
    assert.deepEqual(users(history[1]), input === 'user' ? [null] : []);
  }
});

test('a Codex steer Pi takes after the final answer stays in the turn turn/steer returned, live and in history', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const answer = (entryId, text) => rpc.message(entryId, { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now() });
  const { turn } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-start', input: [{ type: 'text', text: 'What should I review?' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.message('u1', { role: 'user', content: 'What should I review?', timestamp: Date.now() });
  answer('a1', 'tickler.org');
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: turn.id, clientUserMessageId: 'c-late', input: [{ type: 'text', text: 'And next week?' }] }), { turnId: turn.id });
  rpc.message('u2', { role: 'user', content: 'And next week?', timestamp: Date.now() });
  answer('a2', 'Review it next week.');
  rpc.emit({ type: 'agent_settled' });
  const done = await client.notification('turn/completed', params => params.turn.id === turn.id);
  await protocol.active.get(id)?.finishing;
  const steered = client.records.findIndex(record => record.method === 'item/completed' && record.params.item.clientId === 'c-late');
  assert.equal(client.records[steered].params.turnId, turn.id);
  assert.ok(steered < client.records.indexOf(done));
  assert.deepEqual(client.records.filter(record => record.method === 'turn/started').map(record => record.params.turn.id), [turn.id]);
  const history = (await client.request('thread/turns/list', { threadId: id, sortDirection: 'asc', itemsView: 'full' })).data;
  assert.deepEqual(history.map(turn => turn.id), [turn.id]);
  const view = item => [item.type, item.clientId ?? item.text];
  assert.deepEqual(history[0].items.map(view), [['userMessage', 'c-start'], ['agentMessage', 'tickler.org'], ['userMessage', 'c-late'], ['agentMessage', 'Review it next week.']]);
  const live = (await client.request('thread/items/list', { threadId: id, turnId: turn.id })).data.map(entry => entry.item.id);
  assert.deepEqual(history[0].items.map(item => item.id), live);
});

test('GPT and Claude public thinking appears as reasoning summaries live, on completion and in history', async t => {
  for (const [provider, api] of [['openai', 'openai-responses'], ['openai-codex', 'openai-codex-responses'], ['cli', 'anthropic-messages']]) {
    const { rpc, client, id } = await setup(t);
    rpc.state.model = { ...model, provider };
    rpc.emit({ type: 'agent_start' });
    rpc.message('u1', { role: 'user', content: 'Explain the result', timestamp: Date.now() });
    await client.notification('turn/started');
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [], provider, api } });
    await tick();
    const update = event => rpc.emit({ type: 'message_update', assistantMessageEvent: { contentIndex: 0, ...event } });
    update({ type: 'thinking_start' });
    const started = (await client.notification('item/started', params => params.item.type === 'reasoning')).params.item;
    assert.deepEqual({ summary: started.summary, content: started.content }, { summary: [''], content: [] }, provider);
    update({ type: 'thinking_delta', delta: 'Public summary' });
    const delta = (await client.notification('item/reasoning/summaryTextDelta')).params;
    assert.equal(delta.itemId, started.id);
    assert.equal(delta.summaryIndex, 0);
    assert.equal(delta.delta, 'Public summary');
    assert.equal(client.records.some(record => record.method === 'item/reasoning/textDelta'), false);
    update({ type: 'thinking_end', content: 'Public summary at block end' });
    const ended = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data.flatMap(turn => turn.items).find(item => item.type === 'reasoning');
    assert.deepEqual(ended.summary, ['Public summary at block end']);
    const thinking = text => ({ type: 'thinking', thinking: text, thinkingSignature: 'opaque-provider-signature' });
    rpc.message('a1', { role: 'assistant', provider, api, content: [thinking('Final public summary'), thinking('Summary without deltas')], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.records.filter(record => record.method === 'item/completed' && record.params.item.type === 'reasoning').map(record => record.params.item);
    assert.deepEqual(live.map(({ summary, content }) => ({ summary, content })), [
      { summary: ['Final public summary'], content: [] },
      { summary: ['Summary without deltas'], content: [] },
    ], provider);
    const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data.flatMap(turn => turn.items).filter(item => item.type === 'reasoning');
    assert.deepEqual(history, live, provider);
  }
});

test('an Agent result that starts a host turn after an answer shows the Agent completion live and in history', async t => {
  // Whether or not Remote read the Agent's record before its result arrives.
  for (const read of [true, false]) {
    const { rpc, client, id } = await setup(t);
    const worker = '01a1a515-0000-7000-8000-000000000002';
    const reviewer = '01a1a516-0000-7000-8000-000000000003';
    rpc.entries.push(
      { type: 'custom', id: 's0', parentId: null, timestamp: new Date().toISOString(), customType: 'pi-agents-agent', data: { id: worker, name: 'worker' } },
      { type: 'custom', id: 's1', parentId: 's0', timestamp: new Date().toISOString(), customType: 'pi-agents-agent', data: { id: reviewer, name: 'reviewer' } },
      { type: 'message', id: 'u0', parentId: 's1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'earlier', timestamp: Date.now() } },
      { type: 'message', id: 'a0', parentId: 'u0', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'answered' }], stopReason: 'stop', timestamp: Date.now() } },
    );
    if (read) await client.request('thread/turns/list', { threadId: id });
    rpc.emit({ type: 'agent_start' });
    const { params: { turn } } = await client.notification('turn/started');
    const message = { role: 'custom', customType: 'pi-agents', content: '<agent-result name="worker" id="01a1a515" status="completed">\ndone\n</agent-result>', display: true, timestamp: Date.now(),
      details: { delivery: 'steer', results: [{ name: 'worker', id: '01a1a515', status: 'completed', body: 'done' }, { name: 'reviewer', id: '01a1a516', status: 'aborted', body: 'stopped' }] } };
    rpc.emit({ type: 'message_end', message });
    rpc.entries.push({ type: 'custom_message', id: 'n1', parentId: 'a0', timestamp: new Date().toISOString(), customType: message.customType, content: message.content, display: true, details: message.details });
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    await tick();
    rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'reported' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.records.filter(record => record.method === 'item/completed').map(record => record.params.item);
    // Unread, the result is shown once Remote has read the Agent's record, after the reply's first events.
    const activities = live.filter(item => item.type === 'subAgentActivity').map(item => [item.kind, item.agentThreadId, item.agentPath]);
    assert.deepEqual(activities, [['completed', worker, 'worker'], ['interrupted', reviewer, 'reviewer']]);
    assert.deepEqual(live.filter(item => item.type === 'agentMessage').map(item => item.phase), ['final_answer']);
    const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data;
    const shown = history.find(value => value.id === turn.id);
    assert.equal(history.length, 2);
    if (read) assert.deepEqual(shown.items.map(item => item.id), live.map(item => item.id));
    else assert.deepEqual(shown.items.map(item => item.id).sort(), live.map(item => item.id).sort());
  }
});

test('an owned Agent thread is active from its input until its result, while its owner is connected', async t => {
  const { rpc, client, id } = await setup(t);
  const worker = '01a1a515-0000-7000-8000-000000000002';
  const status = () => client.records.filter(record => record.method === 'thread/status/changed' && record.params.threadId === worker).map(record => record.params.status.type);
  const entry = (customType, data) => rpc.entries.push({ type: 'custom', id: `e${rpc.entries.length}`, parentId: rpc.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), customType, data });
  entry('pi-agents-agent', { id: worker, name: 'worker' });
  entry('pi-agents-input', { agentId: worker, id: 'i1', state: 'running' });
  rpc.emit({ type: 'tool_execution_end', toolCallId: 's1', toolName: 'agent', result: { content: [], details: { id: worker, name: 'worker', queued: false } }, isError: false });
  await waitFor(() => status().length === 1, 'active');
  entry('pi-agents-input', { agentId: worker, id: 'i1', state: 'completed' });
  rpc.emit({ type: 'message_end', message: { role: 'custom', customType: 'pi-agents', content: '<agent-result name="worker" id="01a1a515" status="completed">\ndone\n</agent-result>', display: true, timestamp: Date.now() } });
  await waitFor(() => status().length === 2, 'idle');
  // History read on reconnect shows the Agent running again, until its owner's Pi exits.
  entry('pi-agents-input', { agentId: worker, id: 'i2', state: 'queued' });
  await client.request('thread/turns/list', { threadId: id });
  rpc.emit({ type: 'process_exit' });
  assert.deepEqual(status(), ['active', 'notLoaded', 'active', 'notLoaded']);
});

test('a thread lists only its running Agents, and opens any other by ID', async t => {
  const { rpc, client, id, agents } = await setup(t, { children: 5 });
  const running = agentId => rpc.entries.push({ type: 'custom', id: `e-${agentId}`, parentId: null, timestamp: new Date().toISOString(), customType: 'pi-agents-agent', data: { id: agentId, name: agentId, inputs: [{ id: 'i1', state: 'running' }] } });
  running(agents[0].id);
  running(agents[3].id);
  await client.request('thread/turns/list', { threadId: id });
  const listed = (await client.request('thread/list', { ancestorThreadId: id, sourceKinds: ['subAgentThreadSpawn'], limit: 200, sortKey: 'created_at', sortDirection: 'asc' })).data;
  assert.deepEqual(listed.map(thread => [thread.id, thread.status.type]), [[agents[0].id, 'active'], [agents[3].id, 'active']]);
  // A page's cursor continues the list after its anchor stops running.
  const first = await client.request('thread/list', { ancestorThreadId: id, sourceKinds: ['subAgentThreadSpawn'], limit: 1, sortKey: 'created_at', sortDirection: 'asc' });
  assert.deepEqual(first.data.map(thread => thread.id), [agents[0].id]);
  rpc.entries.push({ type: 'custom', id: 'e-done', parentId: null, timestamp: new Date().toISOString(), customType: 'pi-agents-input', data: { agentId: agents[0].id, id: 'i1', state: 'completed' } });
  await client.request('thread/turns/list', { threadId: id });
  const next = await client.request('thread/list', { ancestorThreadId: id, sourceKinds: ['subAgentThreadSpawn'], limit: 1, sortKey: 'created_at', sortDirection: 'asc', cursor: first.nextCursor });
  assert.deepEqual(next.data.map(thread => thread.id), [agents[3].id]);
  // A card in the owner's history still opens an Agent the list leaves out.
  const hidden = agents[2].id;
  assert.equal((await client.request('thread/read', { threadId: hidden, includeTurns: true })).thread.id, hidden);
  assert.deepEqual((await client.request('thread/turns/list', { threadId: hidden })).data, []);
  assert.equal((await client.request('thread/resume', { threadId: hidden })).thread.id, hidden);
});

test('a history is read again from its last known entry, and in full on another branch or session', async t => {
  const { rpc, client, id } = await setup(t);
  const message = (entryId, parentId, role) => rpc.entries.push({ type: 'message', id: entryId, parentId, timestamp: new Date().toISOString(),
    message: role === 'user' ? { role, content: entryId, timestamp: Date.now() } : { role, content: [{ type: 'text', text: entryId }], stopReason: 'stop', timestamp: Date.now() } });
  const list = async () => (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data.map(turn => turn.items.map(item => item.id));
  message('u1', null, 'user'); message('a1', 'u1', 'assistant');
  assert.deepEqual(await list(), [['u1', 'a1:0']]);
  message('u2', 'a1', 'user'); message('a2', 'u2', 'assistant');
  rpc.requests.length = 0;
  assert.deepEqual(await list(), [['u1', 'a1:0'], ['u2', 'a2:0']]);
  assert.deepEqual(rpc.requests.filter(request => request.startsWith('get_entries')), ['get_entries since a1']);
  // Navigating the tree to the first turn and continuing there replaces the later turns.
  rpc.leafId = 'a3'; message('u3', 'a1', 'user'); message('a3', 'u3', 'assistant');
  assert.deepEqual(await list(), [['u1', 'a1:0'], ['u3', 'a3:0']]);
  // Another session has none of the entries known.
  rpc.entries = []; rpc.leafId = undefined; message('n1', null, 'user');
  rpc.requests.length = 0;
  assert.deepEqual(await list(), [['n1']]);
  assert.deepEqual(rpc.requests.filter(request => request.startsWith('get_entries')), ['get_entries since a3', 'get_entries']);
});

test('the app scans a parent from its latest 300 turns, and other reads start at its first', async t => {
  const { rpc, client, id } = await setup(t);
  for (let index = 0; index < 305; index++) {
    rpc.entries.push({ type: 'message', id: `u${index}`, parentId: rpc.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'ask', timestamp: Date.now() } });
    rpc.entries.push({ type: 'message', id: `a${index}`, parentId: `u${index}`, timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop', timestamp: Date.now() } });
  }
  const scan = [];
  let cursor = null;
  do {
    const page = await client.request('thread/turns/list', { threadId: id, sortDirection: 'asc', limit: 100, itemsView: 'notLoaded', cursor });
    scan.push(...page.data.map(turn => turn.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.deepEqual([scan.length, scan[0], scan.at(-1)], [300, 'u5', 'u304']);
  assert.equal((await client.request('thread/turns/list', { threadId: id, sortDirection: 'asc', limit: 1, itemsView: 'notLoaded' })).data[0].id, 'u0');
  assert.equal((await client.request('thread/turns/list', { threadId: id, sortDirection: 'asc', limit: 100, itemsView: 'full' })).data[0].id, 'u0');
  // Scrolling back still reaches the first turn.
  let back = await client.request('thread/turns/list', { threadId: id, sortDirection: 'desc', limit: 5, itemsView: 'notLoaded', cursor: null });
  const seen = [...back.data];
  while (back.nextCursor) seen.push(...(back = await client.request('thread/turns/list', { threadId: id, sortDirection: 'desc', limit: 5, itemsView: 'notLoaded', cursor: back.nextCursor })).data);
  assert.equal(seen.at(-1).id, 'u0');
});

test('a message from another Agent shows nothing live or in history, and the reply it prompts is its turn', async t => {
  const { rpc, client, id } = await setup(t);
  rpc.entries.push(
    { type: 'message', id: 'u0', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'earlier', timestamp: Date.now() } },
    { type: 'message', id: 'a0', parentId: 'u0', timestamp: new Date().toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'answered' }], stopReason: 'stop', timestamp: Date.now() } },
  );
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  const message = { role: 'custom', customType: 'pi-agents', content: '<agent-message name="pi-storage-audit" id="01a1a515" note="Reply with send">\nfound it\n</agent-message>', display: true, timestamp: Date.now(),
    details: { delivery: 'followUp', sender: { id: '01a1a515', name: 'pi-storage-audit' } } };
  rpc.emit({ type: 'message_end', message });
  rpc.entries.push({ type: 'custom_message', id: 'n1', parentId: 'a0', timestamp: new Date().toISOString(), customType: message.customType, content: message.content, display: true, details: message.details });
  rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  await tick();
  rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'replied' }], stopReason: 'stop', timestamp: Date.now() });
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  const live = client.records.filter(record => record.method === 'item/completed').map(record => record.params.item);
  assert.deepEqual(live.map(item => [item.type, item.text]), [['agentMessage', 'replied']]);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.deepEqual(history.map(value => [value.id, value.items.map(item => item.id)]), [['u0', ['u0', 'a0:0']], [turn.id, live.map(item => item.id)]]);
});

test('a turn started elsewhere while Remote sets up its own keeps the thread and still completes', async t => {
  const { rpc, client, id } = await setup(t);
  // The terminal starts a run while Remote switches the model for its turn.
  rpc.onRequest = type => { if (type === 'set_model') rpc.emit({ type: 'agent_start' }); };
  const response = await client.raw('turn/start', { threadId: id, model: 'fixture/scripted', input: [{ type: 'text', text: 'mine', text_elements: [] }] });
  assert.match(response.error.message, /already running/);
  const { params: { turn } } = await client.notification('turn/started');
  rpc.emit({ type: 'agent_settled' });
  assert.equal((await client.notification('turn/completed', params => params.turn.id === turn.id)).params.turn.id, turn.id);
});

test('Remote steers and interrupts a terminal turn without clearing Pi\'s queue', async t => {
  const { rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  const input = [{ type: 'text', text: 'more', text_elements: [] }];
  assert.match((await client.raw('turn/start', { threadId: id, input })).error.message, /turn\/steer/);
  await client.request('turn/steer', { threadId: id, expectedTurnId: turn.id, input });
  await client.request('turn/interrupt', { threadId: id, turnId: turn.id });
  assert.equal((await client.notification('turn/completed')).params.turn.status, 'interrupted');
  assert.ok(rpc.requests.includes('steer') && rpc.requests.includes('abort'));
  assert.ok(!rpc.requests.some(type => ['clear_queue', 'abort_bash'].includes(type)), rpc.requests.join());
});

test('releasing a hosted thread disconnects after the delay and leaves the host alone', async t => {
  const { protocol, rpc, client, id } = await setup(t, { releaseDelayMs: 50 });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(rpc.closed, undefined, 'a viewed thread stays connected');
  client.disconnect();
  await waitFor(() => rpc.closed, 'released');
  assert.equal(protocol.loaded.has(id), false);
  assert.ok(!rpc.requests.includes('prompt'), 'no release command is sent to the host');
});

test('opening a released hosted thread joins its running host, and only a running one', async t => {
  const { protocol, rpc, trash, client, id } = await setup(t, { releaseDelayMs: 50 });
  client.disconnect();
  await waitFor(() => rpc.closed, 'released');
  const host = new HostedRpc(id, rpc.sessionFile, rpc.cwd);
  let opened = 0;
  // Probes run Pi directly; only joining a session goes through pi-agents.
  protocol.sessions.open = async options => { if (!options.ephemeral) opened++; return host; };
  const viewer = phone(protocol);
  // No host runs the session: viewing reads its history.
  await viewer.request('thread/resume', { threadId: id, excludeTurns: true });
  assert.equal(opened, 0);
  trash.open = true;
  await viewer.request('thread/resume', { threadId: id, excludeTurns: true });
  assert.equal(opened, 1);
  // A turn the terminal starts streams to the viewer.
  host.emit({ type: 'agent_start' });
  await viewer.notification('turn/started');
});

test('archiving a session its host still holds moves it to Trash once the host exits', async t => {
  const { protocol, rpc, trash, client, id } = await setup(t, { releaseDelayMs: 50 });
  trash.open = true;
  rpc.emit({ type: 'agent_start' });
  await client.notification('turn/started');
  await client.request('thread/archive', { threadId: id });
  assert.ok(rpc.closed);
  assert.ok(!rpc.requests.includes('abort'), 'a terminal turn keeps running');
  assert.deepEqual((await client.request('thread/list', {})).data, []);
  await client.request('thread/unarchive', { threadId: id });
  trash.open = false;
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(trash.moved, [], 'unarchiving cancels the move');
  trash.open = true;
  await client.request('thread/delete', { threadId: id });
  assert.deepEqual((await client.request('thread/list', {})).data, []);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(trash.moved, [], 'nothing moves while the host holds the session');
  trash.open = false;
  await waitFor(() => trash.moved.length, 'moved after the host exits');
  assert.deepEqual(trash.moved, [rpc.sessionFile]);
  await waitFor(() => !protocol.meta.trashPending?.[id], 'pending mark cleared');
  assert.equal(protocol.catalog.has(id), false);
});

test('joining a host mid-turn continues the turn its history shows', async t => {
  // Before joining, the terminal's turn wrote its prompt, and possibly a reply.
  for (const written of [[], ['a1:0']]) {
    const { rpc, client, id } = await setup(t, { running: rpc => {
      rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
      if (written.length) rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'working' }], stopReason: 'toolUse', timestamp: Date.now() });
    } });
    assert.equal((await client.request('thread/read', { threadId: id })).thread.status.type, 'active');
    // Remote joined after this message started.
    rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'calling' }], stopReason: 'toolUse', timestamp: Date.now() });
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    rpc.message('a3', { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    assert.equal((await client.notification('turn/completed')).params.turn.id, 'u1');
    const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data;
    assert.deepEqual(history.map(turn => turn.id), ['u1']);
    const live = client.records.filter(record => record.method === 'item/completed').map(record => record.params.item.id);
    assert.equal(new Set(live).size, 2);
    assert.deepEqual(history[0].items.map(item => item.id), ['u1', ...written, ...live]);
  }
});

test('joining a host mid-turn keeps a Codex steer Pi took after the answer in its turn', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  const { protocol, rpc, client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('u1', { role: 'user', content: 'What should I review?', timestamp: Date.now() });
    rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'tickler.org' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.message('u2', { role: 'user', content: 'And next week?', timestamp: Date.now() });
  } });
  rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Review it next week.' }], stopReason: 'stop', timestamp: Date.now() });
  rpc.emit({ type: 'agent_settled' });
  assert.equal((await client.notification('turn/completed')).params.turn.id, 't1');
  await protocol.active.get(id)?.finishing;
  assert.equal(protocol.meta.entries.u2.steer, true);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data;
  assert.deepEqual(history.map(turn => [turn.id, turn.items.map(item => item.id)]), [['t1', ['u1', 'a1:0', 'u2', 't1:assistant:0:0']]]);
});

test('a turn whose host stopped without events still finishes', async t => {
  const { rpc, client } = await setup(t, { releaseDelayMs: 50 });
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  // pi-agents reopened the session: Pi is idle and no event or failed request reports it.
  rpc.state.isStreaming = false;
  assert.equal((await client.notification('turn/completed', params => params.turn.id === turn.id)).params.turn.id, turn.id);
});

test('a turn whose host stopped while compacting still finishes', async t => {
  const { rpc, client } = await setup(t, { releaseDelayMs: 50 });
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  rpc.state.isCompacting = true;
  rpc.emit({ type: 'compaction_start', reason: 'manual' });
  await client.notification('item/started', params => params.item.type === 'contextCompaction');
  rpc.state.isStreaming = false;
  // While Pi compacts, the turn waits for it through idle reconciliations.
  const checks = rpc.requests.filter(type => type === 'get_state').length;
  await waitFor(() => rpc.requests.filter(type => type === 'get_state').length >= checks + 3, 'idle reconciliations');
  assert.ok(!client.records.some(record => record.method === 'turn/completed'));
  // pi-agents reopened the session: Pi is idle, and the compaction never ends.
  rpc.state.isCompacting = false;
  assert.equal((await client.notification('turn/completed', params => params.turn.id === turn.id)).params.turn.id, turn.id);
});

test('a model error emits an error notification before failing the turn, while aborted stays silent', async t => {
  const { rpc, client, id } = await setup(t);
  const seenTurns = new Set();
  const nextTurn = async () => {
    const { params: { turn } } = await client.notification('turn/started', params => !seenTurns.has(params.turn.id));
    seenTurns.add(turn.id);
    return turn;
  };
  for (const [entryId, errorMessage, expected] of [['a1', 'Upstream failed', 'Upstream failed'], ['a2', '', 'Pi model request failed']]) {
    rpc.emit({ type: 'agent_start' });
    const turn = await nextTurn();
    rpc.message(`u-${entryId}`, { role: 'user', content: 'hi', timestamp: Date.now() });
    rpc.message(entryId, { role: 'assistant', content: [], stopReason: 'error', errorMessage, timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    const err = await client.notification('error', params => params.turnId === turn.id);
    const done = await client.notification('turn/completed', params => params.turn.id === turn.id);
    assert.ok(client.records.indexOf(err) < client.records.indexOf(done));
    assert.deepEqual(err.params, { threadId: id, turnId: turn.id, willRetry: false, error: { message: expected, codexErrorInfo: null, additionalDetails: null } });
    assert.equal(done.params.turn.status, 'failed');
    assert.equal(done.params.turn.error.message, expected);
  }
  const history = (await client.request('thread/turns/list', { threadId: id, sortDirection: 'asc' })).data;
  assert.deepEqual(history.map(turn => [turn.status, turn.error?.message]), [['failed', 'Upstream failed'], ['failed', 'Pi model request failed']]);

  rpc.emit({ type: 'agent_start' });
  const retried = await nextTurn();
  rpc.message('u-a4', { role: 'user', content: 'retry', timestamp: Date.now() });
  rpc.message('a4-err', { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Transient error', timestamp: Date.now() });
  rpc.message('a4-ok', { role: 'assistant', content: [{ type: 'text', text: 'recovered' }], stopReason: 'stop', timestamp: Date.now() });
  rpc.emit({ type: 'agent_settled' });
  const recovered = await client.notification('turn/completed', params => params.turn.id === retried.id);
  assert.equal(recovered.params.turn.status, 'completed');
  assert.equal(recovered.params.turn.error, null);
  assert.equal(client.records.some(record => record.method === 'error' && record.params.turnId === retried.id), false);

  rpc.emit({ type: 'agent_start' });
  const aborted = await nextTurn();
  rpc.message('u-a3', { role: 'user', content: 'stop', timestamp: Date.now() });
  rpc.message('a3', { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Request was aborted', timestamp: Date.now() });
  rpc.emit({ type: 'agent_settled' });
  const done = await client.notification('turn/completed', params => params.turn.id === aborted.id);
  assert.equal(done.params.turn.status, 'interrupted');
  assert.equal(done.params.turn.error, null);
  assert.equal(client.records.some(record => record.method === 'error' && record.params.turnId === aborted.id), false);
});

test('turn/steer reports native Codex -32600 race errors when idle, finishing, interrupted or mismatched', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const steer = expectedTurnId => client.raw('turn/steer', { threadId: id, expectedTurnId, input: [{ type: 'text', text: 'follow-up' }] });

  assert.equal((await client.raw('turn/steer', { threadId: id, input: [{ type: 'text', text: 'follow-up' }] })).error?.code, -32602);
  assert.deepEqual((await steer('')).error, { code: -32600, message: 'expectedTurnId must not be empty' });
  assert.deepEqual((await steer('idle-turn')).error, { code: -32600, message: 'no active turn to steer' });

  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  assert.deepEqual((await steer('wrong-turn')).error, { code: -32600, message: `expected active turn id \`wrong-turn\` but found \`${turn.id}\`` });

  // Pause finish() in rpc.refresh() to exercise the active.finishing window.
  let enteredRefresh;
  let releaseRefresh;
  const refreshing = new Promise(resolve => { enteredRefresh = resolve; });
  const holdRefresh = new Promise(resolve => { releaseRefresh = resolve; });
  const originalRefresh = rpc.refresh.bind(rpc);
  rpc.refresh = async () => { enteredRefresh(); await holdRefresh; return originalRefresh(); };
  try {
    rpc.emit({ type: 'agent_settled' });
    await refreshing;
    assert.deepEqual((await steer(turn.id)).error, { code: -32600, message: 'no active turn to steer' });
  } finally {
    releaseRefresh();
    rpc.refresh = originalRefresh;
  }
  await client.notification('turn/completed', params => params.turn.id === turn.id);

  // Interrupted turn reports no active turn to steer.
  rpc.emit({ type: 'agent_start' });
  const { params: { turn: interrupted } } = await client.notification('turn/started', params => params.turn.id !== turn.id);
  await client.request('turn/interrupt', { threadId: id, turnId: interrupted.id });
  assert.deepEqual((await steer(interrupted.id)).error, { code: -32600, message: 'no active turn to steer' });
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === interrupted.id);

  // Queued steer rejects without calling RPC if the turn finishes before it runs.
  rpc.emit({ type: 'agent_start' });
  const { params: { turn: second } } = await client.notification('turn/started', params => params.turn.id !== turn.id && params.turn.id !== interrupted.id);
  let enteredSteer;
  let releaseSteer;
  let steerCalls = 0;
  const steering = new Promise(resolve => { enteredSteer = resolve; });
  const holdSteer = new Promise(resolve => { releaseSteer = resolve; });
  const originalRequest = rpc.request.bind(rpc);
  rpc.request = async (method, payload) => {
    if (method === 'steer') {
      steerCalls++;
      if (steerCalls === 1) {
        enteredSteer();
        await holdSteer;
      }
      return { disposition: 'queued' };
    }
    return originalRequest(method, payload);
  };
  let firstPending;
  let queuedPending;
  try {
    firstPending = steer(second.id);
    await steering;
    const active = protocol.active.get(id);
    const beforeQueue = active.inputs;
    queuedPending = steer(second.id);
    await waitFor(() => active.inputs !== beforeQueue);
    rpc.emit({ type: 'process_exit' });
    await client.notification('turn/completed', params => params.turn.id === second.id);
  } finally {
    releaseSteer();
    rpc.request = originalRequest;
  }
  await firstPending;
  assert.deepEqual((await queuedPending).error, { code: -32600, message: 'no active turn to steer' });
  assert.equal(steerCalls, 1);

  // Speculative reconcileTurn() after a failed steer must not reject a queued steer while Pi is still streaming.
  rpc.emit({ type: 'agent_start' });
  const { params: { turn: third } } = await client.notification('turn/started', params => ![turn.id, interrupted.id, second.id].includes(params.turn.id));
  let enteredThird;
  let releaseThird;
  let thirdSteerCalls = 0;
  const thirdSteering = new Promise(resolve => { enteredThird = resolve; });
  const holdThird = new Promise(resolve => { releaseThird = resolve; });
  rpc.request = async (method, payload) => {
    if (method === 'steer') {
      thirdSteerCalls++;
      if (thirdSteerCalls === 1) {
        enteredThird();
        await holdThird;
        rpc.emit({ type: 'request_failed' });
        throw new Error('transient steer failure');
      }
      return { disposition: 'queued' };
    }
    return originalRequest(method, payload);
  };
  let failedSteer;
  let survivorSteer;
  try {
    failedSteer = steer(third.id);
    await thirdSteering;
    const active = protocol.active.get(id);
    const beforeQueue = active.inputs;
    survivorSteer = steer(third.id);
    await waitFor(() => active.inputs !== beforeQueue);
  } finally {
    releaseThird();
  }
  try {
    assert.ok((await failedSteer).error);
    assert.deepEqual((await survivorSteer).result, { turnId: third.id });
    assert.equal(thirdSteerCalls, 2);
  } finally {
    rpc.request = originalRequest;
  }
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === third.id);
});

test('interrupt, compact steer, and draining errors match native Codex contracts', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const steer = expectedTurnId => client.raw('turn/steer', { threadId: id, expectedTurnId, input: [{ type: 'text', text: 'follow-up' }] });

  assert.deepEqual((await client.raw('turn/interrupt', { threadId: id, turnId: 'idle-turn' })).error, {
    code: -32600, message: 'no active turn to interrupt',
  });
  assert.deepEqual(await client.request('turn/interrupt', { threadId: id, turnId: '' }), {});

  rpc.emit({ type: 'compaction_start' });
  const { params: { turn: compact } } = await client.notification('turn/started');
  assert.deepEqual((await client.raw('turn/interrupt', { threadId: id, turnId: 'wrong-turn' })).error, {
    code: -32600, message: `expected active turn id wrong-turn but found ${compact.id}`,
  });
  assert.deepEqual((await steer('wrong-turn')).error, {
    code: -32600, message: `expected active turn id \`wrong-turn\` but found \`${compact.id}\``,
  });
  assert.deepEqual((await steer(compact.id)).error, {
    code: -32600,
    message: 'cannot steer a compact turn',
    data: {
      misalignment: null,
      message: 'cannot steer a compact turn',
      codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } },
      additionalDetails: null,
    },
  });
  rpc.emit({ type: 'compaction_end', aborted: true });
  await client.notification('turn/completed', params => params.turn.id === compact.id);

  await client.request('thread/queue/add', { threadId: id, clientUserMessageId: 'q1', input: [{ type: 'text', text: 'later' }] });
  const originalSave = protocol.saveQueue.bind(protocol);
  let startCalls = 0;
  const originalStart = protocol.startTurn.bind(protocol);
  protocol.startTurn = async (...args) => { startCalls++; return originalStart(...args); };
  let tripped = false;
  protocol.saveQueue = async (threadId, queue) => {
    await originalSave(threadId, queue);
    if (!tripped && queue.intent) {
      tripped = true;
      protocol.queueClosing = true;
    }
  };
  try {
    assert.deepEqual((await client.raw('thread/queue/start', { threadId: id })).error, {
      code: -32600,
      message: 'Server is draining; retry after reconnecting',
      data: { reason: 'serverShuttingDown' },
    });
  } finally {
    protocol.saveQueue = originalSave;
    protocol.startTurn = originalStart;
  }
  assert.equal(startCalls, 0);
  assert.equal(protocol.meta.queues[id].intent, undefined);
  assert.equal(protocol.meta.queues[id].items.length, 1);
});

// A visible notice, persisted as Pi does, right after its message_end.
function notice(rpc, id, message) {
  message = { display: true, timestamp: Date.now(), ...message };
  rpc.emit({ type: 'message_end', message: { role: 'custom', ...message } });
  rpc.entries.push({ type: 'custom_message', id, parentId: rpc.entries.at(-1)?.id ?? null, ...message, timestamp: new Date().toISOString() });
}

test('Agent cards whose read is pending show in their turn before it completes and before the next turn starts', async t => {
  const { protocol, rpc, client, id, agents } = await setup(t, { children: 2 });
  const request = rpc.request.bind(rpc);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  rpc.request = async (type, params) => {
    if (type === 'get_entries') await held;
    return request(type, params);
  };
  // Two Agents' results open a turn in an idle Pi; their cards wait for the read that names the Agents.
  const results = agents.map(agent => ({ name: agent.name, id: agent.id, status: 'completed', body: 'done' }));
  notice(rpc, 'n1', { customType: 'pi-agents', details: { delivery: 'steer', results },
    content: results.map(result => `<agent-result name="${result.name}" id="${result.id}" status="completed">\ndone\n</agent-result>`).join('\n\n') });
  const { params: { turn } } = await client.notification('turn/started');
  for (const agent of agents) rpc.entries.push({ type: 'custom', id: `s-${agent.name}`, parentId: rpc.entries.at(-1).id, timestamp: new Date().toISOString(), customType: 'pi-agents-agent', data: { id: agent.id, name: agent.name } });
  // A terminal run answers, and a notice after the answer ends that turn before the read returns.
  rpc.emit({ type: 'agent_start' });
  rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
  rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop', timestamp: Date.now() });
  rpc.emit({ type: 'agent_settled' });
  notice(rpc, 'n2', { customType: 'fixture-note', content: 'Navigation cancelled' });
  await tick();
  assert.deepEqual(client.records.filter(record => record.method === 'turn/started').map(record => record.params.turn.id), [turn.id]);
  release();
  const { params: { turn: next } } = await client.notification('turn/started', params => params.turn.id !== turn.id);
  await client.notification('turn/completed', params => params.turn.id === next.id);
  await protocol.active.get(id)?.finishing;
  const completed = client.records.findIndex(record => record.method === 'turn/completed' && record.params.turn.id === turn.id);
  const later = client.records.findIndex(record => record.params?.turnId === next.id || record.params?.turn?.id === next.id);
  assert.ok(completed < later, 'the next turn starts after the ended one completes');
  const live = client.records.filter(record => record.method === 'item/completed' && record.params.turnId === turn.id);
  assert.ok(live.every(record => client.records.indexOf(record) < completed));
  const cards = live.map(record => record.params.item).filter(item => item.type === 'subAgentActivity');
  assert.deepEqual(cards.map(item => item.agentThreadId), agents.map(agent => agent.id));
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  // Live, the cards follow the items Pi wrote after them while their read was pending.
  assert.deepEqual(history.find(value => value.id === turn.id)?.items.map(item => item.id).sort(), live.map(record => record.params.item.id).sort());
});

test('a notice that joins a compaction Pi started itself is mapped to the item and turn it was shown in', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('u0', { role: 'user', content: 'earlier', timestamp: Date.now() });
  rpc.state.isCompacting = true;
  rpc.emit({ type: 'compaction_start', reason: 'threshold' });
  const { params: { turn } } = await client.notification('turn/started');
  notice(rpc, 'n1', { customType: 'fixture-note', content: 'Navigation cancelled' });
  const result = { summary: 'Earlier context', firstKeptEntryId: 'u0', tokensBefore: 100 };
  rpc.entries.push({ type: 'compaction', id: 'c1', parentId: 'n1', timestamp: new Date().toISOString(), ...result });
  rpc.state.isCompacting = false;
  rpc.emit({ type: 'compaction_end', reason: 'threshold', result, aborted: false, willRetry: false });
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  await protocol.active.get(id)?.finishing;
  assert.equal(completed.params.turn.status, 'completed');
  const live = client.records.filter(record => record.method === 'item/completed' && record.params.turnId === turn.id).map(record => record.params.item);
  assert.deepEqual(live.map(item => item.type), ['agentMessage', 'contextCompaction']);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.deepEqual(history.find(value => value.id === turn.id)?.items.map(item => item.id), live.map(item => item.id));
});

test('a queued Codex turn that fails while another queue request saves pauses the queue before an earlier schedule dispatches', async t => {
  const { protocol, rpc, id } = await setup(t);
  protocol.meta.queues = { [id]: { items: [{ id: 'q2', clientUserMessageId: 'c2', input: [{ type: 'text', text: 'next' }] }], paused: false } };
  const dispatched = [];
  protocol.dispatchQueue = async threadId => { dispatched.push(threadId); };
  // thread/queue/reorder holds the thread mutation while it saves, and thread/queue/add's scheduleQueue() waits behind it.
  const releaseReorder = await protocol.acquireThreadMutation(id);
  protocol.scheduleQueue(id);
  // The Codex turn the queue started fails meanwhile.
  protocol.queueFinished({ rpc, external: false, error: 'Pi model request failed' });
  releaseReorder();
  await waitFor(() => !protocol.mutationQueues.has(id), 'queue schedules settled');
  assert.deepEqual(dispatched, []);
  assert.equal(protocol.meta.queues[id].paused, true);
});

test('a compaction Pi started itself is mapped to its own entry when an older unmapped one has the same result', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('u0', { role: 'user', content: 'earlier', timestamp: Date.now() });
  const result = { summary: 'Earlier context', firstKeptEntryId: 'u0', tokensBefore: 100 };
  rpc.entries.push({ type: 'compaction', id: 'c0', parentId: 'u0', timestamp: new Date().toISOString(), ...result });
  rpc.state.isCompacting = true;
  rpc.emit({ type: 'compaction_start', reason: 'manual' });
  const { params: { turn } } = await client.notification('turn/started');
  rpc.entries.push({ type: 'compaction', id: 'c1', parentId: 'c0', timestamp: new Date().toISOString(), ...result });
  rpc.state.isCompacting = false;
  rpc.emit({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  await protocol.active.get(id)?.finishing;
  assert.equal(completed.params.turn.status, 'completed');
  const item = client.records.find(record => record.method === 'item/completed' && record.params.item.type === 'contextCompaction').params.item;
  assert.equal(protocol.meta.entries.c1?.itemId, item.id);
  assert.equal(protocol.meta.entries.c0, undefined);
});

test('a queue pause whose write fails still keeps later schedules from dispatching', async t => {
  const { protocol, rpc, id } = await setup(t);
  protocol.meta.queues = { [id]: { items: [{ id: 'q2', clientUserMessageId: 'c2', input: [{ type: 'text', text: 'next' }] }], paused: false } };
  const dispatched = [];
  protocol.dispatchQueue = async threadId => { dispatched.push(threadId); };
  const save = protocol.saveMetadata;
  t.after(() => { protocol.saveMetadata = save; });
  protocol.saveMetadata = async () => { throw new Error('disk full'); };
  const release = await protocol.acquireThreadMutation(id);
  // The Codex turn the queue started fails, and a later thread/queue/add schedules the queue again.
  protocol.queueFinished({ rpc, external: false, error: 'Pi model request failed' });
  protocol.scheduleQueue(id);
  release();
  await waitFor(() => !protocol.mutationQueues.has(id), 'queue schedules settled');
  assert.deepEqual(dispatched, []);
  assert.equal(protocol.meta.queues[id].paused, true);
});

test('a turn that input after the answer ended completes even if its inputs fail, and releases the next turn', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  const active = protocol.active.get(id);
  active.inputs = active.inputs.then(() => { throw new Error('read failed'); });
  rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
  rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'ok' }], stopReason: 'stop', timestamp: Date.now() });
  notice(rpc, 'n1', { customType: 'fixture-note', content: 'Navigation cancelled' });
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  assert.equal(completed.params.turn.error?.message, 'read failed');
  const { params: { turn: next } } = await client.notification('turn/started', params => params.turn.id !== turn.id);
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === next.id);
  assert.ok(client.records.indexOf(completed) < client.records.findIndex(record => record.params?.turn?.id === next.id));
  assert.equal(protocol.turnHolds.has(id), false);
});

test('a steer still waiting for the inputs of a turn that input after the answer ended does not reach Pi', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const { turn } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'What should I review?' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.message('u1', { role: 'user', content: 'What should I review?', timestamp: Date.now() });
  rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'tickler.org' }], stopReason: 'stop', timestamp: Date.now() });
  const active = protocol.active.get(id);
  let open;
  const gate = active.inputs = new Promise(resolve => { open = resolve; });
  const steer = client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'And next week?' }] });
  await waitFor(() => active.inputs !== gate, 'steer queued behind the inputs');
  notice(rpc, 'n1', { customType: 'fixture-note', content: 'Navigation cancelled' });
  open();
  assert.deepEqual((await steer).error, { code: -32600, message: 'no active turn to steer' });
  assert.ok(!rpc.requests.includes('steer'));
  await client.notification('turn/completed', params => params.turn.id === turn.id);
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id !== turn.id);
});

test('after message_user, a terminal turn\'s closing text is commentary live, also when Remote joined after the call', async t => {
  const told = { role: 'toolResult', toolCallId: 'm1', toolName: 'message_user', content: [{ type: 'text', text: 'Message sent.' }], details: { toUser: { text: 'It is done.' } }, isError: false, timestamp: Date.now() };
  const call = { role: 'assistant', content: [{ type: 'toolCall', id: 'm1', name: 'message_user', arguments: { text: 'It is done.' } }], stopReason: 'toolUse', timestamp: Date.now() };
  for (const joined of [false, true]) {
    const { rpc, client } = await setup(t, joined ? { running: rpc => {
      rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
      rpc.message('a1', call);
      rpc.message('r1', told);
    } } : {});
    if (!joined) {
      rpc.emit({ type: 'agent_start' });
      rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
      await client.notification('turn/started');
      rpc.message('a1', call);
      rpc.emit({ type: 'tool_execution_start', toolCallId: 'm1', toolName: 'message_user', args: { text: 'It is done.' } });
      rpc.emit({ type: 'tool_execution_end', toolCallId: 'm1', toolName: 'message_user', result: { content: told.content, details: told.details }, isError: false });
      rpc.message('r1', told);
    }
    // A second message in the turn shows with the first, as its answer.
    const more = { ...told, toolCallId: 'm2', details: { toUser: { text: 'More.' } } };
    rpc.message('a1b', { ...call, content: [{ type: 'toolCall', id: 'm2', name: 'message_user', arguments: { text: 'More.' } }] });
    rpc.emit({ type: 'tool_execution_start', toolCallId: 'm2', toolName: 'message_user', args: { text: 'More.' } });
    rpc.emit({ type: 'tool_execution_end', toolCallId: 'm2', toolName: 'message_user', result: { content: more.content, details: more.details }, isError: false });
    rpc.message('r2', more);
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Closing note' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.records.filter(record => record.method === 'item/completed' && record.params.item.type === 'agentMessage').map(record => [record.params.item.text, record.params.item.phase]);
    const both = ['It is done.\n\nMore.', 'final_answer'];
    assert.deepEqual(live, joined ? [both, ['Closing note', 'commentary']] : [['It is done.', 'final_answer'], both, ['Closing note', 'commentary']], `joined: ${joined}`);
  }
});

test('message_user answers follow the order Pi records results, a joined turn keeps its earlier answer, and a command steered while Pi settles stays a steer', async t => {
  const result = (cid, text) => ({ role: 'toolResult', toolCallId: cid, toolName: 'message_user', content: [{ type: 'text', text: 'Message sent.' }], details: { toUser: { text } }, isError: false, timestamp: Date.now() });
  const calls = { role: 'assistant', content: ['m1', 'm2'].map(id => ({ type: 'toolCall', id, name: 'message_user', arguments: { text: id } })), stopReason: 'toolUse', timestamp: Date.now() };
  {
    const { rpc, client } = await setup(t);
    rpc.emit({ type: 'agent_start' });
    rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
    await client.notification('turn/started');
    rpc.message('a1', calls);
    // The second call ends first; Pi records the results in call order.
    for (const id of ['m2', 'm1']) rpc.emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'message_user', result: { content: [], details: { toUser: { text: id } } }, isError: false });
    rpc.message('r1', result('m1', 'First.'));
    rpc.message('r2', result('m2', 'Second.'));
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.records.filter(record => record.method === 'item/completed' && record.params.item.type === 'agentMessage').map(record => record.params.item.text);
    assert.deepEqual(live, ['First.', 'First.\n\nSecond.']);
  }
  {
    const { rpc, client } = await setup(t, { running: rpc => {
      rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
      rpc.message('a1', { ...calls, content: calls.content.slice(0, 1) });
      rpc.message('r1', result('m1', 'First.'));
    } });
    rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Closing note' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    const { turn } = (await client.notification('turn/completed')).params;
    assert.deepEqual(turn.items.map(item => item.text), ['First.']);
  }
  {
    const { rpc, client, id } = await setup(t);
    const { turn } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'go' }] });
    rpc.state.isStreaming = false;
    rpc.commands = [{ name: 'note', source: 'extension' }];
    await client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: '/note this' }] });
    assert.deepEqual(rpc.requests.filter(type => ['steer', 'prompt'].includes(type)), ['prompt', 'steer']);
    // Text that only starts with a slash, as a path, runs as any other.
    await client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: '/tmp/report' }] });
    assert.deepEqual(rpc.requests.filter(type => ['steer', 'prompt'].includes(type)), ['prompt', 'steer', 'prompt']);
    // A command name ends at a space, as Pi reads it.
    await client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: '/note\nshow status' }] });
    assert.deepEqual(rpc.requests.filter(type => ['steer', 'prompt'].includes(type)), ['prompt', 'steer', 'prompt', 'prompt']);
  }
});

test('joining a host mid-turn after a Codex steer keeps what the turn said before the steer', async t => {
  const result = (cid, text) => ({ role: 'toolResult', toolCallId: cid, toolName: 'message_user', content: [{ type: 'text', text: 'Message sent.' }], details: { toUser: { text } }, isError: false, timestamp: Date.now() });
  const call = cid => ({ role: 'assistant', content: [{ type: 'toolCall', id: cid, name: 'message_user', arguments: {} }], stopReason: 'toolUse', timestamp: Date.now() });
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  const { rpc, client } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('u1', { role: 'user', content: 'Report', timestamp: Date.now() });
    rpc.message('a1', call('m1'));
    rpc.message('r1', result('m1', 'First.'));
    rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Closing' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.message('u2', { role: 'user', content: 'And?', timestamp: Date.now() });
    rpc.message('a3', call('m2'));
    rpc.message('r2', result('m2', 'Second.'));
  } });
  rpc.message('a4', call('m3'));
  rpc.message('r3', result('m3', 'Third.'));
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  const live = client.records.filter(record => record.method === 'item/completed' && record.params.item.type === 'agentMessage').map(record => record.params.item.text);
  assert.deepEqual(live, ['First.\n\nSecond.\n\nThird.']);
});

test('joining a host mid-turn takes no answer from an earlier turn that shares its stored turn', async t => {
  const result = (cid, text) => ({ role: 'toolResult', toolCallId: cid, toolName: 'message_user', content: [{ type: 'text', text: 'Message sent.' }], details: { toUser: { text } }, isError: false, timestamp: Date.now() });
  const call = cid => ({ role: 'assistant', content: [{ type: 'toolCall', id: cid, name: 'message_user', arguments: {} }], stopReason: 'toolUse', timestamp: Date.now() });
  // Not steered, or steered into another turn.
  for (const u2 of [{ turnId: 't1', itemId: 'u2' }, { turnId: 't2', itemId: 'u2', steer: true }]) {
  const entries = { u1: { turnId: 't1', itemId: 'u1' }, u2 };
  const { rpc, client } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('u1', { role: 'user', content: 'Report', timestamp: Date.now() });
    rpc.message('a1', call('m1'));
    rpc.message('r1', result('m1', 'First.'));
    rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Closing' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.message('u2', { role: 'user', content: 'Next', timestamp: Date.now() });
    rpc.message('a3', call('m2'));
    rpc.message('r2', result('m2', 'Second.'));
  } });
  rpc.message('a4', call('m3'));
  rpc.message('r3', result('m3', 'Third.'));
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  const live = client.records.filter(record => record.method === 'item/completed' && record.params.item.type === 'agentMessage').map(record => record.params.item.text);
  assert.deepEqual(live, ['Second.\n\nThird.']);
  }
});

test('a quiet message_user turn ends with the empty final answer only once it answered, live as in history, and keeps it after the tools change', async t => {
  const system = (id, added, removed = []) => rpc => rpc.message(id, { role: 'system', content: '', toolsAdded: added.map(name => ({ name })), toolsRemoved: removed.map(name => ({ name })), timestamp: 0 });
  const marks = (items) => items.filter(item => item.id.endsWith(':answer')).map(item => item.id);
  const { protocol, rpc, client, id } = await setup(t, {});
  system('s1', ['message_user'])(rpc);
  await client.request('thread/turns/list', { threadId: id, itemsView: 'full' });
  const run = async (n, stopReason) => {
    rpc.emit({ type: 'agent_start' });
    rpc.message(`u${n}`, { role: 'user', content: 'note it', timestamp: Date.now() });
    const { params: { turn } } = await client.notification('turn/started', params => !client.seen?.has(params.turn.id));
    (client.seen ??= new Set()).add(turn.id);
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    rpc.message(`a${n}`, { role: 'assistant', content: [{ type: 'text', text: 'Noted' }], stopReason, ...(stopReason === 'error' ? { errorMessage: 'boom' } : {}), timestamp: Date.now() });
    // Before Pi settles, history shows no mark.
    assert.deepEqual(marks((await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data.find(value => value.id === turn.id).items), []);
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === turn.id);
    await protocol.active.get(id)?.finishing;
    const live = marks(client.records.filter(record => record.method === 'item/completed' && record.params.turnId === turn.id).map(record => record.params.item));
    return { turn, live };
  };
  const quiet = await run(1, 'stop');
  const failed = await run(2, 'error');
  assert.deepEqual([quiet.live, failed.live], [[`${quiet.turn.id}:answer`], []]);
  const history = async () => (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.deepEqual((await history()).map(turn => marks(turn.items)), [quiet.live, []]);
  // Turning message_user off later leaves the turns as they ended.
  system('s2', [], ['message_user'])(rpc);
  assert.deepEqual((await history()).map(turn => marks(turn.items)), [quiet.live, []]);
});

test('joining a quiet message_user turn after its commentary still ends it with the empty final answer', async t => {
  const { rpc, client, id } = await setup(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
    rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'Noted' }], stopReason: 'stop', timestamp: Date.now() });
  } });
  await client.request('thread/read', { threadId: id });
  rpc.state.isStreaming = false;
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed')).params;
  const live = client.records.filter(record => record.method === 'item/completed' && record.params.turnId === turn.id).map(record => record.params.item.text);
  assert.deepEqual(live, ['']);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data.find(value => value.id === turn.id);
  assert.deepEqual(history.items.filter(item => item.type === 'agentMessage').map(item => item.text), ['Noted', '']);
});

test('a quiet message_user turn gets the empty final answer only for a reply that stopped, and not after input taken after it', async t => {
  const marks = (items) => items.filter(item => item.id.endsWith(':answer')).length;
  for (const [stopReason, steered] of [['length', false], ['aborted', false], ['stop', true]]) {
    const { rpc, client, id } = await setup(t, {});
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    await client.request('thread/turns/list', { threadId: id, itemsView: 'full' });
    rpc.emit({ type: 'agent_start' });
    rpc.message('u1', { role: 'user', content: 'note it', timestamp: Date.now() });
    const { params: { turn } } = await client.notification('turn/started');
    rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'Noted' }], stopReason, timestamp: Date.now() });
    // A Codex steer Pi takes after the answer, its run ending before another.
    if (steered) {
      rpc.state.isStreaming = true;
      await client.request('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'more' }] });
      rpc.message('u2', { role: 'user', content: 'more', timestamp: Date.now() });
      rpc.state.isStreaming = false;
    }
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.records.filter(record => record.method === 'item/completed').map(record => record.params.item);
    const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data.flatMap(value => value.items);
    assert.deepEqual([marks(live), marks(history)], [0, 0], `${stopReason} ${steered} ${turn.id}`);
  }
});

test('joining a quiet message_user turn takes whether it was quiet from when its reply ended', async t => {
  const { rpc, client, id } = await setup(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.message('u1', { role: 'user', content: 'from terminal', timestamp: Date.now() });
    rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'Noted' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.message('s2', { role: 'system', content: '', toolsRemoved: [{ name: 'message_user' }], timestamp: 0 });
  } });
  await client.request('thread/read', { threadId: id });
  rpc.state.isStreaming = false;
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed')).params;
  const live = client.records.filter(record => record.method === 'item/completed' && record.params.turnId === turn.id).map(record => record.params.item.text);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data.find(value => value.id === turn.id);
  assert.deepEqual([live, history.items.filter(item => item.type === 'agentMessage').map(item => item.text)], [[''], ['Noted', '']]);
});

test('a quiet message_user turn stays searchable by its record, and a joined follow-up after an answer keeps its own turn', async t => {
  {
    const { rpc, client, id } = await setup(t, {});
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    await client.request('thread/turns/list', { threadId: id, itemsView: 'full' });
    rpc.emit({ type: 'agent_start' });
    rpc.message('u1', { role: 'user', content: 'note it', timestamp: Date.now() });
    await client.notification('turn/started');
    rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'Noted the needle' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const { data } = await client.request('thread/searchOccurrences', { threadId: id, searchTerm: 'needle' });
    assert.equal(data.length, 1);
  }
  {
    const entries = { u1: { turnId: 't1', itemId: 'u1' }, u2: { turnId: 't1', itemId: 'u2' } };
    const { rpc, client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
      rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
      rpc.message('u1', { role: 'user', content: 'first', timestamp: Date.now() });
      rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'One' }], stopReason: 'stop', timestamp: Date.now() });
      rpc.message('u2', { role: 'user', content: 'second', timestamp: Date.now() });
    } });
    rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Two' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    const { turn } = (await client.notification('turn/completed')).params;
    const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
    assert.equal(turn.id, 'u2');
    assert.deepEqual(history.map(value => [value.id, value.items.filter(item => item.id.endsWith(':answer')).map(item => item.id)]), [['t1', ['t1:answer']], ['u2', ['u2:answer']]]);
  }
  {
    // And a Codex steer of that follow-up stays in its turn.
    const entries = { u1: { turnId: 't1', itemId: 'u1' }, u2: { turnId: 't1', itemId: 'u2' }, u3: { turnId: 't1', itemId: 'u3', steer: true } };
    const { protocol, rpc, client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
      rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
      rpc.message('u1', { role: 'user', content: 'first', timestamp: Date.now() });
      rpc.message('a1', { role: 'assistant', content: [{ type: 'text', text: 'One' }], stopReason: 'stop', timestamp: Date.now() });
      rpc.message('u2', { role: 'user', content: 'second', timestamp: Date.now() });
      rpc.message('a2', { role: 'assistant', content: [{ type: 'text', text: 'Two' }], stopReason: 'stop', timestamp: Date.now() });
      rpc.message('u3', { role: 'user', content: 'third', timestamp: Date.now() });
    } });
    // A compaction in the joined turn.
    const compaction = { type: 'compaction', id: 'c1', parentId: 'u3', timestamp: new Date().toISOString(), summary: 'Earlier', firstKeptEntryId: 'u2', tokensBefore: 10 };
    rpc.entries.push(compaction);
    rpc.emit({ type: 'entry_appended', entry: compaction });
    rpc.message('a3', { role: 'assistant', content: [{ type: 'text', text: 'Three' }], stopReason: 'stop', timestamp: Date.now() });
    rpc.emit({ type: 'agent_settled' });
    const { turn } = (await client.notification('turn/completed')).params;
    assert.equal(turn.id, 'u2');
    // Its stored entries keep the turn they were stored with.
    assert.deepEqual([protocol.meta.entries.u3.turnId, protocol.meta.entries.c1.turnId], ['t1', 't1']);
    const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
    assert.deepEqual(history.map(value => [value.id, value.items.filter(item => item.id.endsWith(':answer')).map(item => item.id)]), [['t1', ['t1:answer']], ['u2', ['u2:answer']]]);
  }
});
