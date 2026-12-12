import "./isolated.mjs";
// pi-agents hosts, with a fake RPC client standing in for `pi-agents --mode rpc`.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { projectHistory, projectTurns } from '../src/history.mjs';
import { Protocol } from '../src/protocol.mjs';
import { phone, tempDir, waitFor } from './harness.mjs';

const model = { provider: 'fixture', id: 'scripted', input: ['text'] };
const messageUserCall = (cid, text) => ({
  role: 'assistant', content: [{ type: 'toolCall', id: cid, name: 'message_user', arguments: text === undefined ? {} : { text } }],
  stopReason: 'toolUse', timestamp: Date.now(),
});
const messageUserResult = (cid, text) => ({
  role: 'toolResult', toolCallId: cid, toolName: 'message_user',
  content: [{ type: 'text', text: 'Message sent.' }], details: { toUser: { text } }, isError: false, timestamp: Date.now(),
});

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
  append(record) {
    const entry = { parentId: this.entries.at(-1)?.id ?? null, timestamp: new Date().toISOString(), ...record };
    this.entries.push(entry);
    return entry;
  }
  // Another client's message: persisted as Pi does, right after its message_end.
  message(id, message) {
    this.emit({ type: 'message_end', message });
    this.append({ type: 'message', id, message });
  }
  user(id, content) { this.message(id, { role: 'user', content, timestamp: Date.now() }); }
  answer(id, content, extra = {}) {
    this.message(id, { role: 'assistant', content: typeof content === 'string' ? [{ type: 'text', text: content }] : content, stopReason: 'stop', timestamp: Date.now(), ...extra });
  }
  // A visible notice, persisted as Pi does, right after its message_end.
  notice(id, message) {
    message = { display: true, timestamp: Date.now(), ...message };
    this.emit({ type: 'message_end', message: { role: 'custom', ...message } });
    this.append({ type: 'custom_message', id, ...message, timestamp: new Date().toISOString() });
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
      this.answer('a-aborted', [], { stopReason: 'aborted' });
      this.emit({ type: 'agent_settled' });
    });
  }
  async refresh() { return this.request('get_state'); }
  async close() { this.closed = true; }
}

async function setup(t, { releaseDelayMs = 60_000, running, children = 0, meta } = {}) {
  const root = await tempDir(t, 'codex-remote-hosted-');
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
  rpc.user('u1', 'from terminal');
  const { params: { turn } } = await client.notification('turn/started');
  rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  await tick();
  rpc.answer('a1', 'done');
  const entry = rpc.append({ type: 'compaction', id: 'c1', summary: 'Earlier context', firstKeptEntryId: 'u1', tokensBefore: 100, fromHook: true });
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
  const live = client.completedItems();
  assert.deepEqual(live.map(item => item.type), ['userMessage', 'agentMessage', 'contextCompaction']);
  const [history] = await client.turns(id);
  assert.equal(history.id, turn.id);
  assert.deepEqual(history.items.map(item => item.id), live.map(item => item.id));
});

test('input Pi takes after an answer, an Agent message or a user message Pi queued, starts a new turn live and in history', async t => {
  for (const input of ['agent', 'user']) {
    const { protocol, rpc, client, id } = await setup(t);
    const table = '| File | Action |\n| --- | --- |\n| tickler.org | Review |';
    const followUp = 'Review it next week.';
    const { turn: first } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'What should I review?' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'What should I review?');
    await tick();
    rpc.answer('a0', [{ type: 'text', text: 'Checking' }, { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'x' } }], { stopReason: 'toolUse' });
    // A message steered before the answer stays in its turn.
    await client.request('turn/steer', { threadId: id, expectedTurnId: first.id, clientUserMessageId: 'c-steer', input: [{ type: 'text', text: 'Only tickler' }] });
    rpc.user('u2', 'Only tickler');
    rpc.answer('a1', table);
    if (input === 'agent') rpc.notice('n1', { customType: 'pi-agents', content: '<agent-message name="worker">\nReminder sent\n</agent-message>' });
    else rpc.user('u3', 'And next week?');
    const { params: { turn: second } } = await client.notification('turn/started', params => params.turn.id !== first.id);
    rpc.answer('a2', [{ type: 'text', text: 'One more detail' },
      { type: 'text', text: followUp, textSignature: JSON.stringify({ v: 1, id: 'signed', phase: 'final_answer' }) }]);
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === second.id);
    await protocol.active.get(id)?.finishing;
    const completed = client.records.filter(record => record.method === 'turn/completed').map(record => record.params.turn);
    const answers = turn => turn.items.filter(item => item.type === 'agentMessage' && item.phase === 'final_answer').map(item => item.text);
    assert.deepEqual(completed.map(turn => [turn.id, answers(turn)]), [[first.id, [table]], [second.id, [followUp]]]);
    const history = await client.turns(id, { sortDirection: 'asc' });
    assert.deepEqual(history.map(turn => [turn.id, answers(turn)]), [[first.id, [table]], [second.id, [followUp]]]);
    const users = turn => turn.items.filter(item => item.type === 'userMessage').map(item => item.clientId);
    assert.deepEqual(users(history[0]).slice(1), ['c-steer']);
    assert.deepEqual(users(history[1]), input === 'user' ? [null] : []);
  }
});

test('a Codex steer Pi takes after the final answer stays in the turn turn/steer returned, live and in history', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const { turn } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-start', input: [{ type: 'text', text: 'What should I review?' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'What should I review?');
  rpc.answer('a1', 'tickler.org');
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: turn.id, clientUserMessageId: 'c-late', input: [{ type: 'text', text: 'And next week?' }] }), { turnId: turn.id });
  rpc.user('u2', 'And next week?');
  rpc.answer('a2', 'Review it next week.');
  rpc.emit({ type: 'agent_settled' });
  const done = await client.notification('turn/completed', params => params.turn.id === turn.id);
  await protocol.active.get(id)?.finishing;
  const steered = client.records.findIndex(record => record.method === 'item/completed' && record.params.item.clientId === 'c-late');
  assert.equal(client.records[steered].params.turnId, turn.id);
  assert.ok(steered < client.records.indexOf(done));
  assert.deepEqual(client.records.filter(record => record.method === 'turn/started').map(record => record.params.turn.id), [turn.id]);
  const history = await client.turns(id, { sortDirection: 'asc' });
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
    rpc.user('u1', 'Explain the result');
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
    const ended = (await client.turns(id)).flatMap(turn => turn.items).find(item => item.type === 'reasoning');
    assert.deepEqual(ended.summary, ['Public summary at block end']);
    const thinking = text => ({ type: 'thinking', thinking: text, thinkingSignature: 'opaque-provider-signature' });
    rpc.answer('a1', [thinking('Final public summary'), thinking('Summary without deltas')], { provider, api });
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.completedItems().filter(item => item.type === 'reasoning');
    assert.deepEqual(live.map(({ summary, content }) => ({ summary, content })), [
      { summary: ['Final public summary'], content: [] },
      { summary: ['Summary without deltas'], content: [] },
    ], provider);
    const history = (await client.turns(id)).flatMap(turn => turn.items).filter(item => item.type === 'reasoning');
    assert.deepEqual(history, live, provider);
  }
});

test('an Agent result that starts a host turn after an answer shows the Agent completion live and in history', async t => {
  // Whether or not Remote read the Agent's record before its result arrives.
  for (const read of [true, false]) {
    const { rpc, client, id } = await setup(t);
    const worker = '01a1a515-0000-7000-8000-000000000002';
    const reviewer = '01a1a516-0000-7000-8000-000000000003';
    rpc.append({ type: 'custom', id: 's0', customType: 'pi-agents-agent', data: { id: worker, name: 'worker' } });
    rpc.append({ type: 'custom', id: 's1', customType: 'pi-agents-agent', data: { id: reviewer, name: 'reviewer' } });
    rpc.append({ type: 'message', id: 'u0', message: { role: 'user', content: 'earlier', timestamp: Date.now() } });
    rpc.append({ type: 'message', id: 'a0', message: { role: 'assistant', content: [{ type: 'text', text: 'answered' }], stopReason: 'stop', timestamp: Date.now() } });
    if (read) await client.request('thread/turns/list', { threadId: id });
    rpc.emit({ type: 'agent_start' });
    const { params: { turn } } = await client.notification('turn/started');
    rpc.notice('n1', {
      customType: 'pi-agents',
      content: '<agent-result name="worker" id="01a1a515" status="completed">\ndone\n</agent-result>',
      details: { delivery: 'steer', results: [{ name: 'worker', id: '01a1a515', status: 'completed', body: 'done' }, { name: 'reviewer', id: '01a1a516', status: 'aborted', body: 'stopped' }] },
    });
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    await tick();
    rpc.answer('a1', 'reported');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.completedItems();
    // Unread, the result is shown once Remote has read the Agent's record, after the reply's first events.
    const activities = live.filter(item => item.type === 'subAgentActivity').map(item => [item.kind, item.agentThreadId, item.agentPath]);
    assert.deepEqual(activities, [['completed', worker, 'worker'], ['interrupted', reviewer, 'reviewer']]);
    assert.deepEqual(live.filter(item => item.type === 'agentMessage').map(item => item.phase), ['final_answer']);
    const history = await client.turns(id);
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
  const entry = (customType, data) => rpc.append({ type: 'custom', id: `e${rpc.entries.length}`, customType, data });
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
  const running = agentId => rpc.append({ type: 'custom', id: `e-${agentId}`, parentId: null, customType: 'pi-agents-agent', data: { id: agentId, name: agentId, inputs: [{ id: 'i1', state: 'running' }] } });
  running(agents[0].id);
  running(agents[3].id);
  await client.request('thread/turns/list', { threadId: id });
  const query = { ancestorThreadId: id, sourceKinds: ['subAgentThreadSpawn'], sortKey: 'created_at', sortDirection: 'asc' };
  const listed = (await client.request('thread/list', { ...query, limit: 200 })).data;
  assert.deepEqual(listed.map(thread => [thread.id, thread.status.type]), [[agents[0].id, 'active'], [agents[3].id, 'active']]);
  // A page's cursor continues the list after its anchor stops running.
  const first = await client.request('thread/list', { ...query, limit: 1 });
  assert.deepEqual(first.data.map(thread => thread.id), [agents[0].id]);
  rpc.append({ type: 'custom', id: 'e-done', parentId: null, customType: 'pi-agents-input', data: { agentId: agents[0].id, id: 'i1', state: 'completed' } });
  await client.request('thread/turns/list', { threadId: id });
  const next = await client.request('thread/list', { ...query, limit: 1, cursor: first.nextCursor });
  assert.deepEqual(next.data.map(thread => thread.id), [agents[3].id]);
  // A card in the owner's history still opens an Agent the list leaves out.
  const hidden = agents[2].id;
  assert.equal((await client.request('thread/read', { threadId: hidden, includeTurns: true })).thread.id, hidden);
  assert.deepEqual((await client.request('thread/turns/list', { threadId: hidden })).data, []);
  assert.equal((await client.request('thread/resume', { threadId: hidden })).thread.id, hidden);
});

test('a history is read again from its last known entry, and in full on another branch or session', async t => {
  const { rpc, client, id } = await setup(t);
  const message = (entryId, parentId, role) => rpc.append({ type: 'message', id: entryId, parentId,
    message: role === 'user' ? { role, content: entryId, timestamp: Date.now() } : { role, content: [{ type: 'text', text: entryId }], stopReason: 'stop', timestamp: Date.now() } });
  const list = async () => (await client.turns(id, { sortDirection: 'asc' })).map(turn => turn.items.map(item => item.id));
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
    rpc.append({ type: 'message', id: `u${index}`, message: { role: 'user', content: 'ask', timestamp: Date.now() } });
    rpc.append({ type: 'message', id: `a${index}`, parentId: `u${index}`, message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop', timestamp: Date.now() } });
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
  assert.equal((await client.turns(id, { sortDirection: 'asc', limit: 100 }))[0].id, 'u0');
  // Scrolling back still reaches the first turn.
  let back = await client.request('thread/turns/list', { threadId: id, sortDirection: 'desc', limit: 5, itemsView: 'notLoaded', cursor: null });
  const seen = [...back.data];
  while (back.nextCursor) seen.push(...(back = await client.request('thread/turns/list', { threadId: id, sortDirection: 'desc', limit: 5, itemsView: 'notLoaded', cursor: back.nextCursor })).data);
  assert.equal(seen.at(-1).id, 'u0');
});

test('a message from another Agent shows nothing live or in history, and the reply it prompts is its turn', async t => {
  const { rpc, client, id } = await setup(t);
  rpc.append({ type: 'message', id: 'u0', message: { role: 'user', content: 'earlier', timestamp: Date.now() } });
  rpc.append({ type: 'message', id: 'a0', message: { role: 'assistant', content: [{ type: 'text', text: 'answered' }], stopReason: 'stop', timestamp: Date.now() } });
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  rpc.notice('n1', {
    customType: 'pi-agents',
    content: '<agent-message name="pi-storage-audit" id="01a1a515" note="Reply with send">\nfound it\n</agent-message>',
    details: { delivery: 'followUp', sender: { id: '01a1a515', name: 'pi-storage-audit' } },
  });
  rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  await tick();
  rpc.answer('a1', 'replied');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  const live = client.completedItems();
  assert.deepEqual(live.map(item => [item.type, item.text]), [['agentMessage', 'replied']]);
  const history = await client.turns(id, { sortDirection: 'asc' });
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
      rpc.user('u1', 'from terminal');
      if (written.length) rpc.answer('a1', 'working', { stopReason: 'toolUse' });
    } });
    assert.equal((await client.request('thread/read', { threadId: id })).thread.status.type, 'active');
    // Remote joined after this message started.
    rpc.answer('a2', 'calling', { stopReason: 'toolUse' });
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    rpc.answer('a3', 'done');
    rpc.emit({ type: 'agent_settled' });
    assert.equal((await client.notification('turn/completed')).params.turn.id, 'u1');
    const history = await client.turns(id);
    assert.deepEqual(history.map(turn => turn.id), ['u1']);
    const live = client.completedItems().map(item => item.id);
    assert.equal(new Set(live).size, 2);
    assert.deepEqual(history[0].items.map(item => item.id), ['u1', ...written, ...live]);
  }
});

test('joining a host mid-turn keeps a Codex steer Pi took after the answer in its turn', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  const { protocol, rpc, client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.user('u1', 'What should I review?');
    rpc.answer('a1', 'tickler.org');
    rpc.user('u2', 'And next week?');
  } });
  rpc.answer('a2', 'Review it next week.');
  rpc.emit({ type: 'agent_settled' });
  assert.equal((await client.notification('turn/completed')).params.turn.id, 't1');
  await protocol.active.get(id)?.finishing;
  assert.equal(protocol.meta.entries.u2.steer, true);
  const history = await client.turns(id);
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
    rpc.user(`u-${entryId}`, 'hi');
    rpc.answer(entryId, [], { stopReason: 'error', errorMessage });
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
  rpc.user('u-a4', 'retry');
  rpc.answer('a4-err', [], { stopReason: 'error', errorMessage: 'Transient error' });
  rpc.answer('a4-ok', 'recovered');
  rpc.emit({ type: 'agent_settled' });
  const recovered = await client.notification('turn/completed', params => params.turn.id === retried.id);
  assert.equal(recovered.params.turn.status, 'completed');
  assert.equal(recovered.params.turn.error, null);
  assert.equal(client.records.some(record => record.method === 'error' && record.params.turnId === retried.id), false);

  rpc.emit({ type: 'agent_start' });
  const aborted = await nextTurn();
  rpc.user('u-a3', 'stop');
  rpc.answer('a3', [], { stopReason: 'aborted', errorMessage: 'Request was aborted' });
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
  const { promise: refreshing, resolve: enteredRefresh } = Promise.withResolvers();
  const { promise: holdRefresh, resolve: releaseRefresh } = Promise.withResolvers();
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

  const originalRequest = rpc.request.bind(rpc);
  const startQueuedSteer = async (turnId, afterFirstHold) => {
    const { promise: entered, resolve: onEnter } = Promise.withResolvers();
    const { promise: hold, resolve: release } = Promise.withResolvers();
    let calls = 0;
    rpc.request = async (method, payload) => {
      if (method !== 'steer') return originalRequest(method, payload);
      if (++calls === 1) { onEnter(); await hold; await afterFirstHold?.(); }
      return { disposition: 'queued' };
    };
    const first = steer(turnId);
    await entered;
    const active = protocol.active.get(id);
    const beforeQueue = active.inputs;
    const queued = steer(turnId);
    await waitFor(() => active.inputs !== beforeQueue);
    return { first, queued, release, calls: () => calls };
  };

  // Queued steer rejects without calling RPC if the turn finishes before it runs.
  rpc.emit({ type: 'agent_start' });
  const { params: { turn: second } } = await client.notification('turn/started', params => ![turn.id, interrupted.id].includes(params.turn.id));
  const exited = await startQueuedSteer(second.id);
  try {
    rpc.emit({ type: 'process_exit' });
    await client.notification('turn/completed', params => params.turn.id === second.id);
  } finally {
    exited.release();
    rpc.request = originalRequest;
  }
  await exited.first;
  assert.deepEqual((await exited.queued).error, { code: -32600, message: 'no active turn to steer' });
  assert.equal(exited.calls(), 1);

  // Speculative reconcileTurn() after a failed steer must not reject a queued steer while Pi is still streaming.
  rpc.emit({ type: 'agent_start' });
  const { params: { turn: third } } = await client.notification('turn/started', params => ![turn.id, interrupted.id, second.id].includes(params.turn.id));
  const failed = await startQueuedSteer(third.id, () => {
    rpc.emit({ type: 'request_failed' });
    throw new Error('transient steer failure');
  });
  failed.release();
  try {
    assert.ok((await failed.first).error);
    assert.deepEqual((await failed.queued).result, { turnId: third.id });
    assert.equal(failed.calls(), 2);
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

test('Agent cards whose read is pending show in their turn before it completes and before the next turn starts', async t => {
  const { protocol, rpc, client, id, agents } = await setup(t, { children: 2 });
  const request = rpc.request.bind(rpc);
  const { promise: held, resolve: release } = Promise.withResolvers();
  rpc.request = async (type, params) => {
    if (type === 'get_entries') await held;
    return request(type, params);
  };
  // Two Agents' results open a turn in an idle Pi; their cards wait for the read that names the Agents.
  const results = agents.map(agent => ({ name: agent.name, id: agent.id, status: 'completed', body: 'done' }));
  rpc.notice('n1', { customType: 'pi-agents', details: { delivery: 'steer', results },
    content: results.map(result => `<agent-result name="${result.name}" id="${result.id}" status="completed">\ndone\n</agent-result>`).join('\n\n') });
  const { params: { turn } } = await client.notification('turn/started');
  for (const agent of agents) rpc.append({ type: 'custom', id: `s-${agent.name}`, customType: 'pi-agents-agent', data: { id: agent.id, name: agent.name } });
  // A terminal run answers, and a notice after the answer ends that turn before the read returns.
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'from terminal');
  rpc.answer('a1', 'ok');
  rpc.emit({ type: 'agent_settled' });
  rpc.notice('n2', { customType: 'fixture-note', content: 'Navigation cancelled' });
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
  const history = await client.turns(id, { sortDirection: 'asc' });
  // Live, the cards follow the items Pi wrote after them while their read was pending.
  assert.deepEqual(history.find(value => value.id === turn.id)?.items.map(item => item.id).sort(), live.map(record => record.params.item.id).sort());
});

test('a notice that joins a compaction Pi started itself is mapped to the item and turn it was shown in', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.user('u0', 'earlier');
  rpc.state.isCompacting = true;
  rpc.emit({ type: 'compaction_start', reason: 'threshold' });
  const { params: { turn } } = await client.notification('turn/started');
  rpc.notice('n1', { customType: 'fixture-note', content: 'Navigation cancelled' });
  const result = { summary: 'Earlier context', firstKeptEntryId: 'u0', tokensBefore: 100 };
  rpc.append({ type: 'compaction', id: 'c1', ...result });
  rpc.state.isCompacting = false;
  rpc.emit({ type: 'compaction_end', reason: 'threshold', result, aborted: false, willRetry: false });
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  await protocol.active.get(id)?.finishing;
  assert.equal(completed.params.turn.status, 'completed');
  const live = client.completedItems(turn.id);
  assert.deepEqual(live.map(item => item.type), ['agentMessage', 'contextCompaction']);
  const history = await client.turns(id, { sortDirection: 'asc' });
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
  rpc.user('u0', 'earlier');
  const result = { summary: 'Earlier context', firstKeptEntryId: 'u0', tokensBefore: 100 };
  rpc.append({ type: 'compaction', id: 'c0', ...result });
  rpc.state.isCompacting = true;
  rpc.emit({ type: 'compaction_start', reason: 'manual' });
  const { params: { turn } } = await client.notification('turn/started');
  rpc.append({ type: 'compaction', id: 'c1', ...result });
  rpc.state.isCompacting = false;
  rpc.emit({ type: 'compaction_end', reason: 'manual', result, aborted: false, willRetry: false });
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  await protocol.active.get(id)?.finishing;
  assert.equal(completed.params.turn.status, 'completed');
  const item = client.completedItems().find(entry => entry.type === 'contextCompaction');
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
  rpc.user('u1', 'from terminal');
  rpc.answer('a1', 'ok');
  rpc.notice('n1', { customType: 'fixture-note', content: 'Navigation cancelled' });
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
  rpc.user('u1', 'What should I review?');
  rpc.answer('a1', 'tickler.org');
  const active = protocol.active.get(id);
  const { promise: gate, resolve: open } = Promise.withResolvers();
  active.inputs = gate;
  const steer = client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'And next week?' }] });
  await waitFor(() => active.inputs !== gate, 'steer queued behind the inputs');
  rpc.notice('n1', { customType: 'fixture-note', content: 'Navigation cancelled' });
  open();
  assert.deepEqual((await steer).error, { code: -32600, message: 'no active turn to steer' });
  assert.ok(!rpc.requests.includes('steer'));
  await client.notification('turn/completed', params => params.turn.id === turn.id);
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id !== turn.id);
});

test('after message_user, a terminal turn\'s closing text is commentary live, also when Remote joined after the call', async t => {
  const call = messageUserCall('m1', 'It is done.');
  const told = messageUserResult('m1', 'It is done.');
  for (const joined of [false, true]) {
    const { rpc, client } = await setup(t, joined ? { running: rpc => {
      rpc.user('u1', 'from terminal');
      rpc.message('a1', call);
      rpc.message('r1', told);
    } } : {});
    if (!joined) {
      rpc.emit({ type: 'agent_start' });
      rpc.user('u1', 'from terminal');
      await client.notification('turn/started');
      rpc.message('a1', call);
      rpc.emit({ type: 'tool_execution_start', toolCallId: 'm1', toolName: 'message_user', args: { text: 'It is done.' } });
      rpc.emit({ type: 'tool_execution_end', toolCallId: 'm1', toolName: 'message_user', result: { content: told.content, details: told.details }, isError: false });
      rpc.message('r1', told);
    }
    // A second message in the turn shows with the first, as its answer.
    const more = messageUserResult('m2', 'More.');
    rpc.message('a1b', messageUserCall('m2', 'More.'));
    rpc.emit({ type: 'tool_execution_start', toolCallId: 'm2', toolName: 'message_user', args: { text: 'More.' } });
    rpc.emit({ type: 'tool_execution_end', toolCallId: 'm2', toolName: 'message_user', result: { content: more.content, details: more.details }, isError: false });
    rpc.message('r2', more);
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
    rpc.answer('a2', 'Closing note');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    const live = client.completedItems().filter(item => item.type === 'agentMessage').map(item => [item.text, item.phase]);
    const both = ['It is done.\n\nMore.', 'final_answer'];
    assert.deepEqual(live, joined ? [both, ['Closing note', 'commentary']] : [['It is done.', 'final_answer'], both, ['Closing note', 'commentary']], `joined: ${joined}`);
  }
});

test('message_user answers follow the order Pi records results, a joined turn keeps its earlier answer, and a command steered while Pi settles stays a steer', async t => {
  const calls = { role: 'assistant', content: ['m1', 'm2'].map(id => ({ type: 'toolCall', id, name: 'message_user', arguments: { text: id } })), stopReason: 'toolUse', timestamp: Date.now() };
  {
    const { rpc, client } = await setup(t);
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'from terminal');
    await client.notification('turn/started');
    rpc.message('a1', calls);
    // The second call ends first; Pi records the results in call order.
    for (const id of ['m2', 'm1']) rpc.emit({ type: 'tool_execution_end', toolCallId: id, toolName: 'message_user', result: { content: [], details: { toUser: { text: id } } }, isError: false });
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.message('r2', messageUserResult('m2', 'Second.'));
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    assert.deepEqual(client.completedItems().filter(item => item.type === 'agentMessage').map(item => item.text), ['First.', 'First.\n\nSecond.']);
  }
  {
    const { rpc, client } = await setup(t, { running: rpc => {
      rpc.user('u1', 'from terminal');
      rpc.message('a1', { ...calls, content: calls.content.slice(0, 1) });
      rpc.message('r1', messageUserResult('m1', 'First.'));
    } });
    rpc.answer('a2', 'Closing note');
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

async function runMidTurnMessageUser(t, entries, secondPrompt) {
  const { rpc, client } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.answer('a2', 'Closing');
    rpc.user('u2', secondPrompt);
    rpc.message('a3', messageUserCall('m2'));
    rpc.message('r2', messageUserResult('m2', 'Second.'));
  } });
  rpc.message('a4', messageUserCall('m3'));
  rpc.message('r3', messageUserResult('m3', 'Third.'));
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  return client.completedItems().filter(item => item.type === 'agentMessage').map(item => item.text);
}

test('joining a host mid-turn after a Codex steer keeps what the turn said before the steer', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  assert.deepEqual(await runMidTurnMessageUser(t, entries, 'And?'), ['First.\n\nSecond.\n\nThird.']);
});

test('joining a host mid-turn takes no answer from an earlier turn that shares its stored turn', async t => {
  // Not steered, or steered into another turn.
  for (const u2 of [{ turnId: 't1', itemId: 'u2' }, { turnId: 't2', itemId: 'u2', steer: true }]) {
    assert.deepEqual(await runMidTurnMessageUser(t, { u1: { turnId: 't1', itemId: 'u1' }, u2 }, 'Next'), ['Second.\n\nThird.']);
  }
});

test('archiving a thread whose session is gone succeeds, so the app drops it', async t => {
  const { client } = await setup(t);
  const gone = '01a1a514-0000-7000-8000-0000000000ff';
  assert.deepEqual(await client.request('thread/archive', { threadId: gone }), {});
  await client.notification('thread/archived', params => params.threadId === gone);
});

test('archiving needs a thread ID, and looks again for a session a scan in progress missed', async t => {
  const { client, protocol } = await setup(t);
  assert.equal((await client.raw('thread/archive', {})).error.code, -32602);
  // A scan that started before the session was written misses it; the archive looks again and finds it.
  const late = '01a1a514-0000-7000-8000-0000000000fe';
  const list = protocol.history.listSessions;
  let scans = 0;
  protocol.history.listSessions = async (...args) => { const found = await list(...args); return ++scans > 1 ? [...found, { ...found[0], id: late, isSubAgent: true }] : found; };
  protocol.catalogStale = true;
  const scanning = protocol.discover();
  assert.equal((await client.raw('thread/archive', { threadId: late })).error?.message, 'Sub-agent threads are read-only in Codex Remote.');
  await scanning;
});

// A session that speaks through message_user: turns no user started that answer nothing show in the latest turn that answered.
async function quietSession(t, options) {
  const s = await setup(t, options);
  const { rpc, client, id } = s;
  if (!options?.running) rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  let n = 0;
  const settle = async () => { rpc.emit({ type: 'agent_settled' }); await waitFor(() => !s.protocol.active.has(id) && s.protocol.active.get(id)?.finishing === undefined, 'settled'); await tick(); await tick(); };
  // A turn the user started in Pi's terminal, which answers through message_user.
  s.answered = async text => {
    const k = ++n;
    rpc.emit({ type: 'agent_start' });
    rpc.user(`u${k}`, `ask ${k}`);
    rpc.message(`c${k}`, messageUserCall(`m${k}`, text));
    rpc.message(`r${k}`, messageUserResult(`m${k}`, text));
    rpc.answer(`a${k}`, `record ${k}`);
    await settle();
  };
  // A turn the user started in Pi's terminal that finished without calling message_user.
  s.userComment = async text => {
    const k = ++n;
    rpc.emit({ type: 'agent_start' });
    rpc.user(`u${k}`, `ask ${k}`);
    rpc.answer(`a${k}`, text);
    await settle();
  };
  // A turn an Agent's message woke, which only writes a record and reads a file.
  s.quiet = async (record, { stopReason = 'stop', answer } = {}) => {
    const k = ++n;
    rpc.emit({ type: 'agent_start' });
    rpc.notice(`n${k}`, { customType: 'pi-agents', content: `<agent-message name="w" id="0w">\nwork ${k}\n</agent-message>`, details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.emit({ type: 'tool_execution_start', toolCallId: `t${k}`, toolName: 'bash', args: { command: 'true' } });
    rpc.message(`b${k}`, { role: 'assistant', content: [{ type: 'text', text: `${record} before` }, { type: 'toolCall', id: `t${k}`, name: 'bash', arguments: { command: 'true' } }], stopReason: 'toolUse', timestamp: Date.now() });
    rpc.emit({ type: 'tool_execution_end', toolCallId: `t${k}`, toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false });
    rpc.message(`tr${k}`, { role: 'toolResult', toolCallId: `t${k}`, toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: Date.now() });
    if (answer) { rpc.message(`qc${k}`, messageUserCall(`qm${k}`, answer)); rpc.message(`qr${k}`, messageUserResult(`qm${k}`, answer)); }
    rpc.message(`q${k}`, { role: 'assistant', content: [{ type: 'text', text: record }], stopReason, ...(stopReason === 'error' ? { errorMessage: 'boom' } : {}), timestamp: Date.now() });
    await settle();
  };
  // What the client got: turns started and completed, and each item's text or type with the turn it went to.
  s.live = () => client.records.flatMap(r => r.method === 'turn/started' ? [['started', r.params.turn.id]] : r.method === 'turn/completed' ? [['completed', r.params.turn.id]]
    : r.method === 'item/completed' ? [[r.params.turnId, r.params.item.text ?? r.params.item.type]] : []);
  s.history = async (itemsView = 'full') => (await client.request('thread/turns/list', { threadId: id, itemsView, sortDirection: 'asc' })).data.map(turn => [turn.id, turn.items.map(i => i.text ?? i.type)]);
  // What live showed, turn by turn, as history shows it.
  s.shown = () => {
    const turns = new Map();
    for (const [turnId, value] of s.live()) if (!['started', 'completed'].includes(turnId)) (turns.get(turnId) ?? turns.set(turnId, []).get(turnId)).push(value);
    return [...turns];
  };
  return s;
}

test('a quiet turn shows in the latest turn that answered, live and read again, and a later answer shows as its own turn', async t => {
  const s = await quietSession(t);
  await s.answered('First.');
  const before = await s.history();
  await s.quiet('noted');
  await s.answered('Second.');
  const live = s.live(), turns = live.filter(([kind]) => kind === 'started').map(([, id]) => id);
  assert.equal(turns.length, 2, JSON.stringify(live));
  assert.equal(live.filter(([kind]) => kind === 'completed').length, 2);
  // Its record and tool went to the first turn, after it completed.
  assert.ok(live.some(([turnId, value]) => turnId === turns[0] && value === 'noted'));
  assert.ok(live.some(([turnId, value]) => turnId === turns[0] && value === 'commandExecution'));
  const history = await s.history();
  assert.deepEqual(history, s.shown());
  // A read made before it, resumed incrementally, gets it too.
  assert.deepEqual(before.map(([id]) => id), [turns[0]]);
  // The summary of the turn it joined keeps only its answer.
  assert.deepEqual((await s.history('summary')).map(([, items]) => items), [['userMessage', 'First.'], ['userMessage', 'Second.']]);
});

test('quiet turns in a row show in the same answered turn, and one before any answer shows as its own turn', async t => {
  const s = await quietSession(t);
  await s.quiet('opening');
  await s.answered('First.');
  await s.quiet('one');
  await s.quiet('two');
  const live = s.live(), turns = live.filter(([kind]) => kind === 'started').map(([, id]) => id);
  assert.equal(turns.length, 2, JSON.stringify(live));
  const history = await s.history();
  assert.deepEqual(history, s.shown());
  assert.deepEqual(history.map(([, items]) => items.filter(i => ['opening', 'one', 'two'].includes(i))), [['opening'], ['one', 'two']]);
});

test('a quiet turn after a user turn without message_user shows in that user turn, and never jumps back across a failed turn', async t => {
  const s = await quietSession(t);
  await s.answered('First.');
  await s.userComment('plain reply');
  await s.quiet('after user');
  await s.quiet('failed', { stopReason: 'error' });
  await s.quiet('after fail');
  const history = await s.history();
  assert.deepEqual(history, s.shown());
  assert.equal(history.length, 4);
  assert.ok(!history[0][1].includes('after user') && !history[0][1].includes('after fail'));
  assert.ok(history[1][1].includes('plain reply') && history[1][1].includes('after user'));
  assert.ok(history[2][1].includes('failed') && !history[2][1].includes('after fail'));
  assert.ok(history[3][1].includes('after fail'));
});

test('a quiet turn that comes to answer, fails or is interrupted shows as its own turn, with nothing in the turn before', async t => {
  for (const options of [{ answer: 'Late answer.' }, { stopReason: 'error' }, { stopReason: 'aborted' }]) {
    const s = await quietSession(t);
    await s.answered('First.');
    const firstItems = (await s.history())[0][1];
    await s.quiet('noted', options);
    const live = s.live();
    assert.equal(live.filter(([kind]) => kind === 'started').length, 2, JSON.stringify(options));
    const history = await s.history();
    assert.deepEqual(history[0][1], firstItems, JSON.stringify(options));
    assert.deepEqual(history, s.shown());
  }
});

test('a session without message_user shows every turn as before', async t => {
  const s = await setup(t);
  const { rpc, client } = s;
  rpc.emit({ type: 'agent_start' });
  // Shown at once, before it answers.
  await waitFor(() => client.records.some(r => r.method === 'turn/started'), 'turn started');
  rpc.notice('n1', { customType: 'note', content: 'hello' });
  rpc.answer('a1', 'noted');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
});

test('a waiting turn the user writes to shows, with the input in it, and live matches history', async t => {
  const s = await quietSession(t);
  const { rpc, client, id } = s;
  await s.answered('First.');
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n9', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  rpc.answer('b9', 'working');
  assert.equal(s.live().filter(([kind]) => kind === 'started').length, 1);
  rpc.onRequest = type => { if (type === 'steer') rpc.user('u9', 'and this'); };
  const { turn } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c9', input: [{ type: 'text', text: 'and this' }] });
  assert.equal(s.live().filter(([kind]) => kind === 'started').at(-1)[1], turn.id);
  rpc.answer('a9', 'done');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', p => p.turn.id === turn.id);
  await waitFor(() => !s.protocol.active.has(id), 'settled');
  const history = await s.history();
  assert.equal(history.length, 2);
  assert.ok(history[1][1].includes('userMessage'));
  assert.deepEqual(history, s.shown());
});

test('a quiet turn keeps the time of the turn it shows in, and reads after a reconnect match', async t => {
  const s = await quietSession(t);
  await s.answered('First.');
  const [turn] = (await s.client.request('thread/turns/list', { threadId: s.id, itemsView: 'full' })).data;
  await new Promise(r => setTimeout(r, 1100));
  await s.quiet('noted');
  const [after] = (await s.client.request('thread/turns/list', { threadId: s.id, itemsView: 'full' })).data;
  assert.deepEqual([after.startedAt, after.completedAt, after.durationMs], [turn.startedAt, turn.completedAt, turn.durationMs]);
  // A client that connects again reads the same.
  const again = phone(s.protocol);
  const resumed = await again.request('thread/resume', { threadId: s.id });
  assert.deepEqual(resumed.thread.turns.map(t => [t.id, t.items.map(i => i.text ?? i.type)]), await s.history());
});

test('joining a host while a quiet turn runs waits for it, and it shows in the turn that answered', async t => {
  const s = await quietSession(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'ask');
    rpc.message('c1', messageUserCall('m1', 'First.'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.answer('a1', 'record');
    rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  } });
  const { rpc } = s;
  rpc.answer('a2', 'noted');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  assert.equal(s.live().filter(([kind]) => kind === 'started').length, 0);
  const history = await s.history();
  assert.equal(history.length, 1);
  assert.ok(history[0][1].includes('noted'));
});

test('a quiet turn a notice split from the run shows in the turn before it, not the one after that answers', async t => {
  const s = await quietSession(t);
  const { rpc, client } = s;
  await s.answered('First.');
  const [first] = (await s.history()).map(([id]) => id);
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n7', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  rpc.answer('q7', 'noted');
  // A notice the run takes after that answer starts the next turn, which answers.
  rpc.notice('n8', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nmore\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  rpc.message('c8', messageUserCall('m8', 'Second.'));
  rpc.message('r8', messageUserResult('m8', 'Second.'));
  rpc.answer('a8', 'record 8');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => client.records.filter(r => r.method === 'turn/completed').length === 2 && !s.protocol.active.has(s.id), 'settled');
  const live = s.live();
  const noted = live.findIndex(([, value]) => value === 'noted');
  assert.equal(live[noted][0], first);
  // It shows before the next turn starts.
  assert.ok(noted < live.findLastIndex(([kind]) => kind === 'started'), JSON.stringify(live));
  assert.deepEqual(await s.history(), s.shown());
});

test('joining a quiet turn after it ran a tool shows that tool live in the turn that answered', async t => {
  const s = await quietSession(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'ask');
    rpc.message('c1', messageUserCall('m1', 'First.'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.answer('a1', 'record');
    rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.message('b2', { role: 'assistant', content: [{ type: 'toolCall', id: 't2', name: 'bash', arguments: { command: 'true' } }], stopReason: 'toolUse', timestamp: Date.now() });
    rpc.message('tr2', { role: 'toolResult', toolCallId: 't2', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: Date.now() });
  } });
  const { rpc } = s;
  rpc.answer('a2', 'noted');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  assert.deepEqual(s.shown().map(([, items]) => items), [['commandExecution', 'noted']]);
  const history = await s.history();
  assert.deepEqual(history[0][1].slice(-2), ['commandExecution', 'noted']);
});

test('input the user sends while a quiet turn ends waits for it, then starts its own turn', async t => {
  const s = await quietSession(t);
  const { rpc, client, id } = s;
  await s.answered('First.');
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n7', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  rpc.answer('q7', 'noted');
  rpc.emit({ type: 'agent_settled' });
  const { turn } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'next' }] });
  const live = s.live();
  assert.equal(live.filter(([kind]) => kind === 'started').length, 2, JSON.stringify(live));
  assert.notEqual(live.find(([, value]) => value === 'noted')[0], turn.id);
});

test('a compaction that starts while a quiet turn looks for where to show completes in it', async t => {
  const s = await quietSession(t);
  const { rpc, client, protocol, id } = s;
  await s.answered('First.');
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n7', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  rpc.answer('q7', 'noted');
  let started = false;
  rpc.onRequest = type => {
    if (type !== 'get_entries' || started || !new Error().stack.includes('quietTarget')) return;
    started = true;
    rpc.state.isCompacting = true;
    rpc.emit({ type: 'compaction_start' });
  };
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => started, 'compaction started');
  await tick(); await tick();
  const entry = rpc.append({ type: 'compaction', id: 'cmp7', summary: 'S', firstKeptEntryId: 'q7', tokensBefore: 1 });
  rpc.state.isCompacting = false;
  rpc.emit({ type: 'compaction_end', result: { summary: entry.summary, firstKeptEntryId: entry.firstKeptEntryId, tokensBefore: 1 } });
  await waitFor(() => !protocol.active.has(id), 'finished');
  assert.ok(client.records.some(r => r.method === 'item/completed' && r.params.item.type === 'contextCompaction'), JSON.stringify(s.live()));
});

test('joining a run an Agent message woke after an answer joins that run, not the answered turn', async t => {
  const s = await quietSession(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'ask');
    rpc.message('c1', messageUserCall('m1', 'Old answer'));
    rpc.message('r1', messageUserResult('m1', 'Old answer'));
    rpc.answer('a1', 'record');
    rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  } });
  const { rpc } = s;
  rpc.message('c2', messageUserCall('m2', 'New answer'));
  rpc.message('r2', messageUserResult('m2', 'New answer'));
  rpc.answer('a2', 'record 2');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  const history = await s.history();
  assert.deepEqual(history.map(([, items]) => items.filter(i => /answer/.test(i))), [['Old answer'], ['New answer']]);
  assert.ok(!s.live().some(([turnId, value]) => turnId === history[0][0] && /New answer/.test(value)), JSON.stringify(s.live()));
});

test('joining a quiet turn while its tool runs shows the tool when it ends', async t => {
  const s = await quietSession(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'ask');
    rpc.message('c1', messageUserCall('m1', 'First.'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.answer('a1', 'record');
    rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.message('b2', { role: 'assistant', content: [{ type: 'toolCall', id: 't2', name: 'bash', arguments: { command: 'true' } }], stopReason: 'toolUse', timestamp: Date.now() });
  } });
  const { rpc, client } = s;
  rpc.emit({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false });
  rpc.message('tr2', { role: 'toolResult', toolCallId: 't2', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: Date.now() });
  rpc.answer('a2', 'noted');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  const tools = client.records.filter(r => r.method === 'item/completed' && r.params.item.type === 'commandExecution').map(r => r.params.item);
  assert.deepEqual(tools.map(i => [i.status, i.aggregatedOutput]), [['completed', 'ok']]);
});

test('an item of a waiting turn stays with it after another turn starts', async t => {
  const s = await quietSession(t);
  const { rpc, protocol, client, id } = s;
  await s.answered('First.');
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n7', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  const waiting = protocol.active.get(id);
  protocol.active.set(id, { rpc, turn: { id: 'other' } });
  const before = client.records.length;
  protocol.notify(id, 'item/completed', { threadId: id, turnId: waiting.turn.id, item: { type: 'agentMessage', id: 'late', text: 'late', phase: 'commentary', memoryCitation: null }, completedAtMs: 0 });
  assert.equal(client.records.length, before);
  assert.ok(waiting.deferred.some(([, params]) => params.item?.id === 'late'));
  protocol.active.set(id, waiting);
});

test('input for a waiting turn may not change its workspace or model', async t => {
  const s = await quietSession(t);
  const { rpc, client, id } = s;
  await s.answered('First.');
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n7', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  assert.equal((await client.raw('turn/start', { threadId: id, cwd: '/elsewhere', input: [{ type: 'text', text: 'x' }] })).error?.code, -32602);
  assert.equal((await client.raw('turn/start', { threadId: id, model: 'other/model', input: [{ type: 'text', text: 'x' }] })).error?.code, -32602);
  assert.ok(!rpc.requests.includes('steer') && !rpc.requests.includes('set_model'));
});

test('joining a quiet turn while it edits a file shows the edit as one when it ends', async t => {
  const s = await quietSession(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'ask');
    rpc.message('c1', messageUserCall('m1', 'First.'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.answer('a1', 'record');
    rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.message('b2', { role: 'assistant', content: [{ type: 'toolCall', id: 't2', name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: 'a', newText: 'b' }] } }], stopReason: 'toolUse', timestamp: Date.now() });
  } });
  const { rpc, client } = s;
  rpc.emit({ type: 'tool_execution_end', toolCallId: 't2', toolName: 'edit', result: { content: [{ type: 'text', text: 'Edited' }], details: { diff: '' } }, isError: false });
  rpc.message('tr2', { role: 'toolResult', toolCallId: 't2', toolName: 'edit', content: [{ type: 'text', text: 'Edited' }], details: { diff: '' }, isError: false, timestamp: Date.now() });
  rpc.answer('a2', 'noted');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  const live = client.records.filter(r => r.method === 'item/completed' && r.params.item.id === 't2').map(r => r.params.item.type);
  const history = (await client.request('thread/turns/list', { threadId: s.id, itemsView: 'full' })).data.flatMap(turn => turn.items).filter(i => i.id === 't2').map(i => i.type);
  assert.deepEqual(live, history);
});

test('a quiet turn shows in the turn before it even when the next run answers before it ends', async t => {
  const s = await quietSession(t);
  const { rpc, protocol, id } = s;
  await s.answered('First.');
  const [first] = (await s.history()).map(([turnId]) => turnId);
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n7', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  rpc.answer('q7', 'noted');
  // While it looks for where to show, the next run is taken in and answers.
  let added = false;
  rpc.onRequest = type => {
    if (type !== 'get_entries' || added || !new Error().stack.includes('quietTarget')) return;
    added = true;
    rpc.notice('n8', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nmore\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.message('c8', messageUserCall('m8', 'Second.'));
    rpc.message('r8', messageUserResult('m8', 'Second.'));
    rpc.answer('a8', 'record 8');
  };
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => added && !protocol.active.has(id), 'settled');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !protocol.active.has(id), 'settled again');
  assert.equal(s.live().find(([, value]) => value === 'noted')[0], first, JSON.stringify(s.live()));
});
