import "./isolated.mjs";
// pi-agents hosts, with a fake RPC client standing in for `pi-agents --mode rpc`.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { projectHistory, projectTurns } from '../src/history.mjs';
import { Protocol } from '../src/protocol.mjs';
import { RpcSession } from '../src/sessions.mjs';
import { responseLine } from '../src/daemon.mjs';
import { injectedContent } from '../src/handlers/threads.mjs';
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
    Object.assign(this, { cwd, entries: [], requests: [], listeners: new Set(), eventSeq: 0, eventSeqAt: new WeakMap(), messageEnds: 0, messageEndsAt: new WeakMap(), pending: new Map(), child: { pid: -1 } });
    this.state = { sessionId: id, sessionFile, model, thinkingLevel: 'off', isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
  }
  get id() { return this.state.sessionId; }
  get sessionFile() { return this.state.sessionFile; }
  onEvent(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  emit(event) {
    this.eventSeq++;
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
      this.eventSeqAt.set(data, this.eventSeq);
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
    async assertSessionNotOpen() { if (trash.open) throw Object.assign(new Error('Session is open in Pi (PID 1). Quit it there, then retry.'), { pid: 1 }); },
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

test('a turn started elsewhere while Remote sets up its own takes the message as a steer and still completes', async t => {
  const { rpc, client, id } = await setup(t);
  // The terminal starts a run while Remote switches the model for its turn.
  rpc.onRequest = type => { if (type === 'set_model') { rpc.onRequest = undefined; rpc.emit({ type: 'agent_start' }); } };
  const { turn: started } = await client.request('turn/start', { threadId: id, model: 'fixture/scripted', clientUserMessageId: 'c-mine', input: [{ type: 'text', text: 'mine', text_elements: [] }] });
  const { params: { turn } } = await client.notification('turn/started');
  assert.equal(started.id, turn.id);
  assert.deepEqual(rpc.requests.filter(type => ['prompt', 'steer'].includes(type)), ['steer']);
  rpc.user('u-mine', 'mine');
  rpc.answer('a-mine', 'done');
  rpc.emit({ type: 'agent_settled' });
  assert.equal((await client.notification('turn/completed', params => params.turn.id === turn.id)).params.turn.id, turn.id);
  // Shown once, live and in history, in the turn turn/start returned.
  const live = client.completedItems().filter(item => item.type === 'userMessage');
  assert.deepEqual(live.map(item => item.clientId), ['c-mine']);
  assert.deepEqual(client.completedItems(turn.id).filter(item => item.type === 'userMessage'), live);
  const history = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(history.map(value => [value.id, value.items.filter(item => item.type === 'userMessage').map(item => [item.id, item.clientId])]), [[turn.id, [[live[0].id, 'c-mine']]]]);
});

test('a message the App starts a turn with while a turn ends waits for it and starts the next turn', async t => {
  const { rpc, client, id } = await setup(t);
  const input = text => [{ type: 'text', text, text_elements: [] }];
  for (const end of ['settled', 'interrupted']) {
    const before = rpc.requests.length;
    rpc.emit({ type: 'agent_start' });
    const { params: { turn } } = await client.notification('turn/started', params => !client.records.some(r => r.method === 'turn/completed' && r.params.turn.id === params.turn.id));
    if (end === 'settled') { rpc.answer(`a-${end}`, 'done'); rpc.emit({ type: 'agent_settled' }); }
    else await client.request('turn/interrupt', { threadId: id, turnId: turn.id });
    // The App, which has not seen the turn complete yet, steers; on no active turn to steer it starts one.
    const steer = await client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: input(end) });
    assert.equal(steer.error?.message, 'no active turn to steer');
    const { turn: next } = await client.request('turn/start', { threadId: id, input: input(end) });
    const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
    assert.equal(completed.params.turn.status, end === 'settled' ? 'completed' : 'interrupted');
    assert.notEqual(next.id, turn.id);
    assert.deepEqual(rpc.requests.slice(before).filter(type => ['prompt', 'steer'].includes(type)), ['prompt']);
    rpc.user(`u-${end}`, end);
    rpc.answer(`a2-${end}`, 'ok');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === next.id);
  }
});

// What the App keeps in its queue, as for a compaction.
const queuedByApp = response => {
  assert.equal(response.error?.code, -32600, JSON.stringify(response.error));
  assert.equal(response.error?.data?.codexErrorInfo?.activeTurnNotSteerable?.turnKind, 'compact', JSON.stringify(response.error));
};

test('items the App adds while Pi works are taken, and one Pi never writes shows as a line in the log', async t => {
  for (const end of ['agent_settled', 'process_exit']) {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', timestamp: 0 });
    await writeFile(rpc.sessionFile, rpc.entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    protocol.catalog.get(id).path = rpc.sessionFile;
    rpc.commands = [{ name: 'codex-remote-add-items', source: 'extension' }];
    const request = rpc.request.bind(rpc);
    // Pi takes the command, and keeps the message for after its current step, which never ends here.
    rpc.request = async (type, params) => type === 'prompt' && params.message.startsWith('/codex-remote-add-items') ? { disposition: 'handled' } : request(type, params);
    rpc.emit({ type: 'agent_start' });
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    assert.deepEqual(await client.request('thread/inject_items', { threadId: id, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'context' }] }] }), {});
    assert.deepEqual(logged.filter(l => l.includes('inject_items')), []);
    rpc.emit({ type: end });
    await waitFor(() => logged.some(l => / thread\/inject_items unconfirmed thread:/.test(l)), end);
    t.mock.restoreAll();
  }
});

test('items Pi writes as Remote checks whether it still works are taken, and a run that ends before Pi takes them logs nothing', async t => {
  for (const when of ['refresh', 'earlier run']) {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', timestamp: 0 });
    await writeFile(rpc.sessionFile, rpc.entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    protocol.catalog.get(id).path = rpc.sessionFile;
    rpc.commands = [{ name: 'codex-remote-add-items', source: 'extension' }];
    const request = rpc.request.bind(rpc);
    let operationId;
    const write = () => rpc.emit({ type: 'message_end', message: { role: 'custom', customType: 'codex-remote.injected', content: [{ type: 'text', text: 'context' }], display: false, details: { operationId } } });
    rpc.request = async (type, params) => {
      if (type === 'prompt' && params.message.startsWith('/codex-remote-add-items')) {
        operationId = JSON.parse(params.message.slice(params.message.indexOf(' ') + 1)).operationId;
        // The run before ends as Pi takes the command; another begins, which keeps the items.
        if (when === 'earlier run') { rpc.emit({ type: 'agent_settled' }); rpc.emit({ type: 'agent_start' }); }
        return { disposition: 'handled' };
      }
      // Pi writes them, and stops, as Remote asks how it is.
      if (type === 'get_state' && operationId && when === 'refresh') { write(); rpc.emit({ type: 'agent_settled' }); }
      return request(type, params);
    };
    rpc.emit({ type: 'agent_start' });
    const logged = [];
    t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));
    assert.deepEqual(await client.request('thread/inject_items', { threadId: id, items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'context' }] }] }), {}, when);
    if (when === 'earlier run') { write(); rpc.emit({ type: 'agent_settled' }); }
    await new Promise(r => setTimeout(r, 50));
    assert.deepEqual(logged.filter(l => l.includes('inject_items')), [], when);
    t.mock.restoreAll();
  }
});

test('a message the App sends while a turn whose stop failed holds on is left in the App\'s queue, in time, and leaves the thread free', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  protocol.turnEndMs = 50;
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  // Pi takes the abort but goes on, with no events.
  const request = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'abort' ? undefined : request(type, params);
  await client.request('turn/interrupt', { threadId: id, turnId: turn.id });
  const response = await client.raw('turn/start', { threadId: id, input: [{ type: 'text', text: 'more', text_elements: [] }] });
  queuedByApp(response);
  assert.ok(!rpc.requests.some(type => ['prompt', 'steer'].includes(type)), rpc.requests.join());
  // Neither the thread's mutation nor its notifications stay held.
  await client.request('turn/interrupt', { threadId: id, turnId: turn.id });
  rpc.emit({ type: 'agent_settled' });
  assert.equal((await client.notification('turn/completed', params => params.turn.id === turn.id)).params.turn.status, 'interrupted');
});

test('a message with other settings the App sends as Pi starts a run Remote hears of while it checks changes nothing of that run', async t => {
  const { rpc, client, id } = await setup(t);
  const request = rpc.request.bind(rpc);
  let started = false;
  rpc.request = async (type, params) => {
    if (type === 'get_state' && !started) { started = true; rpc.state.isStreaming = true; rpc.emit({ type: 'agent_start' }); }
    if (type === 'steer') { rpc.requests.push(type); return { disposition: 'queued' }; }
    return request(type, params);
  };
  const before = rpc.requests.length;
  const response = await client.raw('turn/start', { threadId: id, model: 'fixture/other', input: [{ type: 'text', text: 'hi', text_elements: [] }] });
  // The run started elsewhere keeps its model, as before: the message is refused, and nothing of the run changed.
  assert.equal(response.error?.message, 'Cannot change model or thinking effort while its turn is active.');
  const sent = rpc.requests.slice(before);
  assert.ok(started && !sent.includes('steer') && !sent.includes('set_model'), sent.join());
  rpc.emit({ type: 'agent_settled' });
});

test('a message the App sends as Pi starts a run while Remote sets up its turn stays in the App\'s queue, and the turn is the run\'s, its messages not the App\'s; a queued submission stays queued', async t => {
  // Pi starts a run, with messages of its own or none, as Remote reads its entries for the turn, or once it sent the prompt.
  for (const when of ['get_entries', 'get_entries quiet', 'prompt', 'prompt twice']) {
    const { protocol, rpc, client, id } = await setup(t);
    const request = rpc.request.bind(rpc);
    let started = false;
    const others = when === 'prompt twice' ? [['x1', 'from elsewhere'], ['x2', 'again']] : when.endsWith('quiet') ? [] : [['x1', 'from elsewhere']];
    rpc.request = async (type, params) => {
      if (type === when.split(' ')[0] && protocol.active.has(id) && !started) { started = true; rpc.state.isStreaming = true; if (others.length) rpc.emit({ type: 'agent_start' }); for (const [k, v] of others) rpc.user(k, v); }
      if (type === 'prompt' && rpc.state.isStreaming && !params?.streamingBehavior) { rpc.requests.push(type); throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."); }
      if (type === 'steer') { rpc.requests.push(type); return { disposition: 'queued' }; }
      return request(type, params);
    };
    queuedByApp(await client.raw('turn/start', { threadId: id, clientUserMessageId: 'c-u', input: [{ type: 'text', text: 'hi', text_elements: [] }] }));
    assert.ok(!rpc.requests.includes('steer'), when);
    if (!others.length) rpc.emit({ type: 'agent_start' });
    rpc.answer('a1', 'done');
    rpc.emit({ type: 'agent_settled' });
    await waitFor(() => !protocol.active.has(id), 'settled');
    // Every turn that started completed, none failed.
    assert.ok(client.records.filter(r => r.method === 'turn/completed').every(r => r.params.turn.status === 'completed'), when);
    const users = items => items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId]);
    const expected = others.map(([, v]) => [v, null]);
    assert.deepEqual(users(client.completedItems()), expected, when);
    assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).flatMap(x => users(x.items)), expected, when);
  }
  {
    const { protocol, rpc, client, id } = await setup(t);
    await client.request('thread/queue/add', { threadId: id, clientUserMessageId: 'q1', input: [{ type: 'text', text: 'later' }] });
    const request = rpc.request.bind(rpc);
    let reads = 0;
    rpc.request = async (type, params) => {
      // Pi starts a run with a message of its own once Remote sent the queued prompt.
      if (type === 'prompt' && protocol.active.has(id) && !reads++) { rpc.state.isStreaming = true; rpc.emit({ type: 'agent_start' }); rpc.user('x1', 'from elsewhere'); }
      if (type === 'prompt' && rpc.state.isStreaming && !params?.streamingBehavior) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
      if (type === 'steer') { rpc.requests.push(type); return { disposition: 'queued' }; }
      return request(type, params);
    };
    assert.ok((await client.raw('thread/queue/start', { threadId: id })).error);
    assert.ok(!rpc.requests.includes('steer'));
    assert.equal(protocol.meta.queues[id].items.length, 1);
    assert.deepEqual(client.completedItems().filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId]), [['from elsewhere', null]]);
    rpc.answer('a1', 'done');
    rpc.emit({ type: 'agent_settled' });
    // Once Pi is done, the queue sends it.
    await waitFor(() => !protocol.meta.queues[id].items.length, 'dispatched');
    assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).flatMap(x => x.items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId])), [['from elsewhere', null]]);
  }
});

test('a compaction Pi runs on its own, then goes on with a run, ends its turn, and a message the App sends then steers into the run', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const request = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'steer' ? (rpc.requests.push(type), { disposition: 'queued' }) : request(type, params);
  rpc.emit({ type: 'compaction_start', reason: 'threshold' });
  const compaction = protocol.active.get(id);
  assert.equal(compaction.kind, 'compaction');
  await waitFor(() => compaction.priorEntries, 'read');
  // Another Agent's report arrives as it compacts, which shows once Remote has read who sent it.
  rpc.notice('n1', { customType: 'pi-agents', content: '<agent-result name="w" id="0w" status="done">\nok\n</agent-result>', details: { results: [{ name: 'w', id: '0w', status: 'done', body: 'ok' }] } });
  rpc.state.isStreaming = true;
  const result = { summary: 'Earlier', firstKeptEntryId: 'none', tokensBefore: 1 };
  rpc.append({ type: 'compaction', id: 'c1', ...result });
  rpc.emit({ type: 'compaction_end', reason: 'threshold', result });
  assert.equal((await client.notification('turn/completed', params => params.turn.id === compaction.turn.id)).params.turn.status, 'completed');
  // The report shows in the compaction's turn, before it completes, as history has it.
  const completedAt = client.records.findIndex(r => r.method === 'turn/completed' && r.params.turn.id === compaction.turn.id);
  const reportAt = client.records.findIndex(r => r.method === 'item/completed' && r.params.turnId === compaction.turn.id && r.params.item.type !== 'contextCompaction');
  assert.ok(reportAt >= 0 && reportAt < completedAt, JSON.stringify(client.records.filter(r => r.params?.turnId === compaction.turn.id).map(r => [r.method, r.params.item?.type])));
  const run = protocol.active.get(id);
  // A run started elsewhere, which keeps its settings.
  assert.ok(run && run !== compaction && !run.kind && run.external);
  const response = await client.raw('turn/start', { threadId: id, input: [{ type: 'text', text: 'more', text_elements: [] }] });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.equal(response.result.turn.id, run.turn.id);
  assert.ok(rpc.requests.includes('steer'));
  rpc.user('u1', 'more');
  rpc.answer('a1', 'done');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === run.turn.id);
});

test('a message the App sends as Pi begins compacting while Remote sets up its turn stays in the App\'s queue, and the compaction has its turn', async t => {
  // Pi begins compacting as Remote reads its entries for a queued submission: once the compaction ends, the queue sends it.
  {
    const { protocol, rpc, client, id } = await setup(t);
    await client.request('thread/queue/add', { threadId: id, clientUserMessageId: 'q1', input: [{ type: 'text', text: 'later' }] });
    const request = rpc.request.bind(rpc);
    let started = false;
    rpc.request = async (type, params) => {
      if (type === 'get_entries' && protocol.active.has(id) && !started) { started = true; rpc.state.isCompacting = true; rpc.emit({ type: 'compaction_start', reason: 'threshold' }); }
      if (type === 'prompt' && rpc.state.isCompacting) throw new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.');
      return request(type, params);
    };
    assert.ok((await client.raw('thread/queue/start', { threadId: id })).error);
    assert.equal(protocol.meta.queues[id].items.length, 1);
    assert.equal(protocol.active.get(id)?.kind, 'compaction');
    rpc.state.isCompacting = false;
    const result = { summary: 'Earlier', firstKeptEntryId: 'none', tokensBefore: 1 };
    rpc.append({ type: 'compaction', id: 'c1', ...result });
    rpc.emit({ type: 'compaction_end', reason: 'threshold', result });
    await waitFor(() => !protocol.meta.queues[id].items.length, 'queue sends it once the compaction ends');
  }
  for (const idle of [false, true]) {
    const { protocol, rpc, client, id } = await setup(t);
    if (idle) await client.request('thread/queue/add', { threadId: id, clientUserMessageId: 'q1', input: [{ type: 'text', text: 'later' }] });
    const request = rpc.request.bind(rpc);
    let started = false;
    rpc.request = async (type, params) => {
      if (type === 'prompt' && protocol.active.has(id) && !started) {
        started = true; rpc.state.isCompacting = true; rpc.emit({ type: 'compaction_start', reason: 'threshold' });
        throw new Error('Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.');
      }
      return request(type, params);
    };
    const response = idle ? await client.raw('thread/queue/start', { threadId: id }) : await client.raw('turn/start', { threadId: id, input: [{ type: 'text', text: 'hi', text_elements: [] }] });
    if (idle) { assert.ok(response.error); assert.equal(protocol.meta.queues[id].items.length, 1); }
    else queuedByApp(response);
    const compaction = protocol.active.get(id);
    assert.equal(compaction?.kind, 'compaction', String(idle));
    const mine = client.records.find(r => r.method === 'turn/started').params.turn.id;
    assert.equal(client.records.find(r => r.method === 'turn/completed' && r.params.turn.id === mine)?.params.turn.status, 'completed');
    rpc.state.isCompacting = false;
    rpc.emit({ type: 'compaction_end', reason: 'threshold', aborted: true });
    await waitFor(() => !protocol.active.has(id) || protocol.active.get(id) !== compaction, 'compaction ends');
  }
});

test('a run Pi starts and ends as Remote reads its entries for a turn shows on its own, and the App keeps the message', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const request = rpc.request.bind(rpc);
  let started = false;
  rpc.request = async (type, params) => {
    if (type === 'get_entries' && protocol.active.has(id) && !started) {
      started = true;
      rpc.emit({ type: 'agent_start' }); rpc.user('x1', 'from elsewhere'); rpc.answer('a0', 'ok'); rpc.emit({ type: 'agent_settled' });
    }
    return request(type, params);
  };
  queuedByApp(await client.raw('turn/start', { threadId: id, clientUserMessageId: 'c-u', input: [{ type: 'text', text: 'hi', text_elements: [] }] }));
  assert.ok(!rpc.requests.includes('prompt'));
  await waitFor(() => !protocol.active.has(id), 'settled');
  const users = items => items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId]);
  assert.deepEqual(users(client.completedItems()), [['from elsewhere', null]]);
  assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).flatMap(x => users(x.items)), [['from elsewhere', null]]);
});

test('events Pi sends while it refuses the prompt replay as they came: what follows an answer in them opens the next turn, live and in history', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const request = rpc.request.bind(rpc);
  let started = false;
  rpc.request = async (type, params) => {
    if (type === 'prompt' && protocol.active.has(id) && !started) {
      started = true; rpc.state.isStreaming = true;
      rpc.emit({ type: 'agent_start' });
      rpc.user('x1', 'one');
      rpc.message('c1', messageUserCall('m1', 'A'));
      rpc.message('r1', messageUserResult('m1', 'A'));
      rpc.user('x2', 'two');
      rpc.message('c2', messageUserCall('m2', 'B'));
      rpc.message('r2', messageUserResult('m2', 'B'));
      throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
    }
    return request(type, params);
  };
  queuedByApp(await client.raw('turn/start', { threadId: id, input: [{ type: 'text', text: 'hi', text_elements: [] }] }));
  rpc.answer('a3', 'done');
  rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !protocol.active.has(id), 'settled');
  const view = items => items.filter(i => ['userMessage', 'agentMessage'].includes(i.type) && (i.type === 'userMessage' || i.phase === 'final_answer')).map(i => i.text ?? i.content[0].text);
  const live = [...new Set(client.records.filter(r => r.method === 'turn/started').map(r => r.params.turn.id))].map(turnId => view(client.completedItems(turnId)));
  const read = (await phone(protocol).turns(id, { sortDirection: 'asc' })).map(x => view(x.items));
  assert.deepEqual(live, [['one', 'A'], ['two', 'B']]);
  assert.deepEqual(read, live);
});

test('a message the App sends while Remote runs a shell command of its own is left in the App\'s queue', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  protocol.turnEndMs = 50;
  let release;
  const request = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'bash' ? new Promise(r => { release = () => r({ output: '', exitCode: 0, cancelled: false }); }) : request(type, params);
  await client.request('thread/shellCommand', { threadId: id, command: 'sleep 9' });
  await waitFor(() => release, 'shell runs');
  queuedByApp(await client.raw('turn/start', { threadId: id, input: [{ type: 'text', text: 'more', text_elements: [] }] }));
  release();
  await waitFor(() => !protocol.active.has(id), 'shell done');
});

test('a message the App sends as Pi starts a run Remote has not heard of yet steers into it, or is left in the App\'s queue', async t => {
  for (const heard of [true, false]) {
    const { protocol, rpc, client, id } = await setup(t);
    protocol.turnEndMs = 200;
    const request = rpc.request.bind(rpc);
    // Pi refuses a prompt while it runs, as Pi does.
    rpc.request = async (type, params) => {
      if (type === 'prompt' && rpc.state.isStreaming && !params?.streamingBehavior) throw new Error("Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.");
      if (type === 'steer') { rpc.requests.push(type); return { disposition: 'queued' }; }
      return request(type, params);
    };
    // Another Agent's report started a run, whose events are still on their way.
    rpc.state.isStreaming = true;
    if (heard) setTimeout(() => rpc.emit({ type: 'agent_start' }), 20);
    const response = await client.raw('turn/start', { threadId: id, clientUserMessageId: 'c-u', input: [{ type: 'text', text: 'hi', text_elements: [] }] });
    if (heard) {
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      assert.equal(response.result.turn.id, protocol.active.get(id).turn.id);
      assert.ok(rpc.requests.includes('steer'));
    } else queuedByApp(response);
    rpc.emit({ type: 'agent_settled' });
  }
});

test('a message the App sends after a stop resumes the queue, which the stopped turn paused as it ended', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const input = text => [{ type: 'text', text, text_elements: [] }];
  const { turn } = await client.request('turn/start', { threadId: id, input: input('one') });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'one');
  await client.request('thread/queue/add', { threadId: id, clientUserMessageId: 'q1', input: [{ type: 'text', text: 'later' }] });
  await client.request('turn/interrupt', { threadId: id, turnId: turn.id });
  const { turn: next } = await client.request('turn/start', { threadId: id, input: input('two') });
  assert.notEqual(next.id, turn.id);
  await waitFor(() => !protocol.queuePausing?.has(id) && !protocol.mutationQueues.has(id), 'queue settled');
  assert.equal(protocol.meta.queues[id].paused, false);
  assert.equal(protocol.meta.queues[id].items.length, 1);
});

test('a message the App sends to a session its host runs, before Remote owns it, steers the host\'s turn', async t => {
  const { protocol, rpc, client, id } = await setup(t, { releaseDelayMs: 50 });
  client.disconnect();
  await waitFor(() => rpc.closed, 'released');
  protocol.meta.owned = {};
  const host = new HostedRpc(id, rpc.sessionFile, rpc.cwd);
  host.state.isStreaming = true;
  const probe = new HostedRpc('probe', undefined, rpc.cwd);
  probe.request = async (type, params) => type === 'get_available_models' ? { models: [model] } : HostedRpc.prototype.request.call(probe, type, params);
  protocol.sessions.open = async options => options.ephemeral ? probe : host;
  const viewer = phone(protocol);
  const { turn } = await viewer.request('turn/start', { threadId: id, clientUserMessageId: 'c-more', input: [{ type: 'text', text: 'more', text_elements: [] }] });
  const { params: { turn: joined } } = await viewer.notification('turn/started');
  assert.equal(turn.id, joined.id);
  assert.deepEqual(host.requests.filter(type => ['prompt', 'steer'].includes(type)), ['steer']);
  assert.equal(protocol.meta.owned[id], true);
});

test('a turn the App starts that fails before turn/start returns keeps the queue paused', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  protocol.meta.queues = { [id]: { items: [{ id: 'q1', clientUserMessageId: 'c1', input: [{ type: 'text', text: 'later' }] }], paused: true } };
  // Pi takes the prompt and fails the turn before Remote has recorded it.
  rpc.onRequest = type => { if (type === 'prompt') { rpc.onRequest = undefined; setImmediate(() => rpc.emit({ type: 'process_exit' })); } };
  const { turn } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'now', text_elements: [] }] });
  assert.equal((await client.notification('turn/completed', params => params.turn.id === turn.id)).params.turn.status, 'failed');
  await waitFor(() => !protocol.queuePausing?.has(id) && !protocol.mutationQueues.has(id), 'queue settled');
  assert.equal(protocol.meta.queues[id].paused, true);
  assert.equal(rpc.requests.filter(type => type === 'prompt').length, 1);
});

test('a queued submission starts only a turn of its own: one Pi starts meanwhile leaves it queued', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const save = protocol.saveQueue.bind(protocol);
  protocol.saveQueue = async (threadId, queue, ...rest) => {
    await save(threadId, queue, ...rest);
    if (queue.intent && !rpc.state.isStreaming) rpc.emit({ type: 'agent_start' });
  };
  // Added to an idle thread, it starts at once.
  await client.request('thread/queue/add', { threadId: id, clientUserMessageId: 'q1', input: [{ type: 'text', text: 'later' }] });
  const { params } = await client.notification('error');
  protocol.saveQueue = save;
  assert.equal(params.error.message, 'Thread already has an active or pending turn.');
  assert.ok(!rpc.requests.some(type => ['prompt', 'steer'].includes(type)), rpc.requests.join());
  // Not sent, it stays queued as it was, for the queue to start once the thread is idle.
  assert.equal(protocol.meta.queues[id].items.length, 1);
  assert.equal(protocol.meta.queues[id].intent, undefined);
});

test('Remote steers and interrupts a terminal turn without clearing Pi\'s queue', async t => {
  const { rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  const { params: { turn } } = await client.notification('turn/started');
  const input = [{ type: 'text', text: 'more', text_elements: [] }];
  // The App sends turn/start before turn/started reaches it: the turn takes the message as a steer.
  assert.equal((await client.request('turn/start', { threadId: id, input })).turn.id, turn.id);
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
  assert.deepEqual(history.map(turn => [turn.id, turn.items.map(item => item.id)]), [['t1', ['u1', 'a1:0', 'u2', 't1:assistant:1:0']]]);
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

test('the log tells a turn mismatch on the App\'s retry of a message from the first, which the App recovers from', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const lines = [];
  protocol.onResponse = (req, err, res) => lines.push(responseLine(req, err, res));
  const reasons = () => lines.filter(l => / turn\/steer /.test(l)).map(l => / reason:(\S+)/.exec(l)?.[1] ?? 'ok');
  rpc.emit({ type: 'agent_start' });
  const { params: { turn: t1 } } = await client.notification('turn/started');
  const steer = (cid, expectedTurnId) => client.raw('turn/steer', { threadId: id, expectedTurnId, clientUserMessageId: cid, input: [{ type: 'text', text: cid, text_elements: [] }] });
  // Message A on a stale turn; message B, on the same stale turn, is a first try too.
  await steer('a', 'stale');
  await steer('b', 'stale');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  rpc.emit({ type: 'agent_start' });
  const { params: { turn: t2 } } = await client.notification('turn/started', params => params.turn.id !== t1.id);
  // A's retry, into the turn its error named, which went on meanwhile; then a first try of C into that same turn.
  await steer('a', t1.id);
  await steer('c', t1.id);
  // B's retry goes through, and leaves nothing behind for it.
  await steer('b', t2.id);
  await steer('b', t1.id);
  assert.deepEqual(reasons(), ['turn-mismatch', 'turn-mismatch', 'turn-mismatch-retry', 'turn-mismatch', 'ok', 'turn-mismatch']);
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

test('after message_user, a terminal turn\'s closing text stays hidden live, also when Remote joined after the call', async t => {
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
    const live = client.completedItems().filter(item => item.type === 'agentMessage').map(item => [item.id, item.text, item.phase]);
    assert.deepEqual(live, joined
      ? [['m1', 'It is done.\n\nMore.', 'final_answer']]
      : [['m1', 'It is done.', 'final_answer'], ['m1', 'It is done.\n\nMore.', 'final_answer']], `joined: ${joined}`);
    assert.ok(!JSON.stringify(client.records).includes('Closing note'), `joined: ${joined}`);
    assert.deepEqual(client.records.filter(r => r.method === 'item/started' && r.params.item.phase === 'final_answer').map(r => r.params.item.id), joined ? [] : ['m1'], `joined: ${joined}`);
    const [turn] = await client.turns(rpc.id, { sortDirection: 'asc' });
    assert.deepEqual(turn.items.filter(item => item.phase === 'final_answer').map(item => [item.id, item.text]), [['m1', 'It is done.\n\nMore.']], `joined: ${joined}`);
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
    const { turn } = (await client.notification('turn/completed')).params;
    assert.deepEqual(client.completedItems().filter(item => item.type === 'agentMessage').map(item => [item.id, item.text]), [['m1', 'First.'], ['m1', 'First.\n\nSecond.']]);
    assert.deepEqual(turn.items.map(item => [item.id, item.text]), [['m1', 'First.\n\nSecond.']]);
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
  const { rpc, client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.answer('a2', 'Closing');
    rpc.user('u2', secondPrompt);
    rpc.message('a3', messageUserCall('m2'));
    rpc.message('r2', messageUserResult('m2', 'Second.'));
  } });
  const runningTurns = await client.turns(id, { sortDirection: 'asc' });
  rpc.message('a4', messageUserCall('m3'));
  rpc.message('r3', messageUserResult('m3', 'Third.'));
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed')).params;
  const finalTurns = await client.turns(id, { sortDirection: 'asc' });
  return {
    turnId: turn.id,
    running: runningTurns.map(value => [value.id, value.items.filter(item => item.phase === 'final_answer').map(item => item.id)]),
    final: finalTurns.map(value => [value.id, value.items.filter(item => item.phase === 'final_answer').map(item => item.id)]),
    live: client.completedItems().filter(item => item.type === 'agentMessage').map(item => [item.id, item.text]),
    summary: turn.items.map(item => [item.id, item.text]),
  };
}

test('joining a host mid-turn after a committed Codex steer taken after message_user answered: the steer stays, and its answers, merged onto their first call ID, open the next turn', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  assert.deepEqual(await runMidTurnMessageUser(t, entries, 'And?'), {
    turnId: 'a3',
    running: [['t1', ['m1']], ['a3', ['m2']]],
    final: [['t1', ['m1']], ['a3', ['m2']]],
    live: [['m2', 'Second.\n\nThird.']],
    summary: [['m2', 'Second.\n\nThird.']],
  });
});

test('joining a host mid-turn takes no answer from an earlier turn that shares its stored turn', async t => {
  // Not steered, or steered into another turn.
  for (const [u2, expectedTurnId] of [[{ turnId: 't1', itemId: 'u2' }, 'u2'], [{ turnId: 't2', itemId: 'u2', steer: true }, 't2']]) {
    assert.deepEqual(await runMidTurnMessageUser(t, { u1: { turnId: 't1', itemId: 'u1' }, u2 }, 'Next'), {
      turnId: expectedTurnId,
      running: [['t1', ['m1']], [expectedTurnId, ['m2']]],
      final: [['t1', ['m1']], [expectedTurnId, ['m2']]],
      live: [['m2', 'Second.\n\nThird.']],
      summary: [['m2', 'Second.\n\nThird.']],
    });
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

// What a turn of a session that speaks through message_user shows of its work besides tools: reasoning, as its plain text stays hidden.
const thought = value => [{ type: 'thinking', thinking: value }];
const shownText = item => item.text ?? item.summary?.[0] ?? item.type;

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
  // A turn the user started in Pi's terminal that finished without calling message_user: only its plain text, which stays hidden.
  s.userComment = async text => {
    const k = ++n;
    rpc.emit({ type: 'agent_start' });
    rpc.user(`u${k}`, `ask ${k}`);
    rpc.answer(`a${k}`, text);
    await settle();
  };
  // A turn an Agent's message woke, which only reasons and reads a file.
  s.quiet = async (record, { stopReason = 'stop', answer } = {}) => {
    const k = ++n;
    rpc.emit({ type: 'agent_start' });
    rpc.notice(`n${k}`, { customType: 'pi-agents', content: `<agent-message name="w" id="0w">\nwork ${k}\n</agent-message>`, details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.emit({ type: 'tool_execution_start', toolCallId: `t${k}`, toolName: 'bash', args: { command: 'true' } });
    rpc.message(`b${k}`, { role: 'assistant', content: [...thought(`${record} before`), { type: 'toolCall', id: `t${k}`, name: 'bash', arguments: { command: 'true' } }], stopReason: 'toolUse', timestamp: Date.now() });
    rpc.emit({ type: 'tool_execution_end', toolCallId: `t${k}`, toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false });
    rpc.message(`tr${k}`, { role: 'toolResult', toolCallId: `t${k}`, toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: Date.now() });
    if (answer) { rpc.message(`qc${k}`, messageUserCall(`qm${k}`, answer)); rpc.message(`qr${k}`, messageUserResult(`qm${k}`, answer)); }
    rpc.message(`q${k}`, { role: 'assistant', content: thought(record), stopReason, ...(stopReason === 'error' ? { errorMessage: 'boom' } : {}), timestamp: Date.now() });
    await settle();
  };
  // What the client got: turns started and completed, and each item's text or type with the turn it went to.
  s.live = () => client.records.flatMap(r => r.method === 'turn/started' ? [['started', r.params.turn.id]] : r.method === 'turn/completed' ? [['completed', r.params.turn.id]]
    : r.method === 'item/completed' ? [[r.params.turnId, shownText(r.params.item)]] : []);
  s.history = async (itemsView = 'full') => (await client.request('thread/turns/list', { threadId: id, itemsView, sortDirection: 'asc' })).data.map(turn => [turn.id, turn.items.map(shownText)]);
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
  // The user turn keeps its input though its plain reply stays hidden, and holds the quiet turn after it.
  assert.ok(history[1][1][0] === 'userMessage' && !history[1][1].includes('plain reply') && history[1][1].includes('after user'));
  assert.ok(history[2][1].includes('failed') && !history[2][1].includes('after fail'));
  assert.ok(history[3][1].includes('after fail'));
});

test('a waiting turn with nothing to show besides hidden text never shows when it succeeds, and shows when it fails or is interrupted, keeping a later quiet turn out of the turn before', async t => {
  const s = await quietSession(t);
  const { rpc, client, protocol, id } = s;
  const wake = () => rpc.notice(`n${rpc.entries.length}`, { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  const settled = async () => { rpc.emit({ type: 'agent_settled' }); await waitFor(() => !protocol.active.has(id), 'settled'); await tick(); await tick(); };
  // Before any answer, with no turn to hold it, a run that only wrote plain text shows nothing at all.
  rpc.emit({ type: 'agent_start' });
  wake();
  rpc.answer('h1', 'hidden text');
  await settled();
  assert.equal(client.records.filter(r => r.method === 'turn/started' || r.method === 'turn/completed').length, 0);
  assert.deepEqual(await s.history(), []);
  await s.answered('First.');
  // A run that failed with only plain text shows as a failed turn, live and in history.
  rpc.emit({ type: 'agent_start' });
  wake();
  rpc.answer('h2', 'hidden failure', { stopReason: 'error', errorMessage: 'boom' });
  await settled();
  await s.quiet('after fail');
  // So does one interrupted with only plain text.
  rpc.emit({ type: 'agent_start' });
  wake();
  rpc.answer('h3', 'hidden abort', { stopReason: 'aborted' });
  await settled();
  await s.quiet('after abort');
  assert.ok(!/hidden/.test(JSON.stringify(client.records)));
  const started = client.records.filter(r => r.method === 'turn/started').map(r => r.params.turn.id);
  const turns = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.deepEqual(turns.map(turn => turn.id), started);
  assert.deepEqual(turns.map(turn => [turn.status, turn.items.map(shownText)]), [
    ['completed', ['userMessage', 'First.']],
    ['failed', []],
    ['completed', ['after fail before', 'commandExecution', 'after fail']],
    ['interrupted', []],
    ['completed', ['after abort before', 'commandExecution', 'after abort']],
  ]);
});

test('a waiting turn whose host exits before its loadout is known drops the plain text it held', async t => {
  const s = await quietSession(t);
  await s.answered('First.');
  s.rpc.loadout = undefined;
  s.rpc.loadoutFromHistory = false;
  const origRequest = s.rpc.request.bind(s.rpc);
  let held = false;
  s.rpc.request = async (type, params) => {
    if (type === 'get_entries' && !held) { held = true; await new Promise(() => {}); }
    return origRequest(type, params);
  };
  s.rpc.emit({ type: 'agent_start' });
  await waitFor(() => held, 'get_entries held');
  s.rpc.user('u2', 'from terminal');
  const partial = { role: 'assistant', content: [{ type: 'text', text: 'leaked words' }] };
  s.rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  s.rpc.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'leaked words', partial } });
  s.rpc.emit({ type: 'process_exit' });
  const { turn } = (await s.client.notification('turn/completed', p => p.turn.status === 'failed')).params;
  assert.deepEqual(s.client.completedItems(turn.id).map(i => i.type), ['userMessage']);
  assert.ok(!JSON.stringify(s.client.records).includes('leaked'));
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
  assert.deepEqual(resumed.thread.turns.map(t => [t.id, t.items.map(shownText)]), await s.history());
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
  rpc.answer('a2', thought('noted'));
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
  rpc.answer('q7', thought('noted'));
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
  rpc.answer('a2', thought('noted'));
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
  rpc.answer('q7', thought('noted'));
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

test('a turn of its own that switches the model sets the level asked for again after it, though it is the current one', async t => {
  const { rpc, client, id } = await setup(t);
  const before = rpc.requests.length;
  await client.request('turn/start', { threadId: id, model: 'fixture/other', effort: 'off', input: [{ type: 'text', text: 'hi', text_elements: [] }] });
  const sent = rpc.requests.slice(before);
  assert.ok(sent.indexOf('set_model') >= 0 && sent.indexOf('set_model') < sent.indexOf('set_thinking_level') && sent.indexOf('set_thinking_level') < sent.indexOf('prompt'), sent.join());
  rpc.emit({ type: 'agent_settled' });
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
  rpc.answer('q7', thought('noted'));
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

test('joining a host replays tool and message events arriving in the same stdout chunk as get_entries', async t => {
  const root = await tempDir(t, 'codex-remote-join-chunk-');
  const id = '01a1a514-0000-7000-8000-000000000009';
  const sessionFile = join(root, 'session.jsonl');
  await writeFile(sessionFile, '');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, exitCode: null, signalCode: null });
  t.after(() => { for (const s of [child.stdin, child.stdout, child.stderr]) s.destroy(); });
  const rpc = new RpcSession(child, { cwd: root, requestTimeoutMs: 2000, shutdownTimeoutMs: 100, onState() {}, onClose() {} });
  rpc.initializing = false;
  rpc.state = { sessionId: id, sessionFile, model, thinkingLevel: 'off', isStreaming: true, isCompacting: false, pendingMessageCount: 0 };
  const entries = [
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'run it', timestamp: 1 } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'echo hi' } }], stopReason: 'toolUse', timestamp: 2 } },
  ];
  const toolResult = { role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'hi' }], isError: false, timestamp: 3 };
  const closing = { role: 'assistant', content: [{ type: 'text', text: 'all done' }], stopReason: 'stop', timestamp: 4 };
  const protocol = new Protocol({
    sessions: { hosted: { command: 'pi-agents' }, persistedPaths: new Map([[sessionFile, rpc]]), open: async () => rpc, close: async () => {} },
    history: {
      listSessions: async () => [{ id, path: sessionFile, cwd: root, created: new Date(), modified: new Date(), firstMessage: '', isSubAgent: false }],
      readHistory: async () => ({ header: { type: 'session', version: 3, id }, entries }),
      loadSession: async () => ({ header: { type: 'session', version: 3, id }, entries }),
      readSearchText: async () => '', projectTurns, projectHistory, watchSessions: () => null,
    },
    cwd: root, stateDir: join(root, 'state'),
    trash: { assertSessionNotOpen: async () => {}, sessionPids: async () => [1] },
  });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { [id]: true };
  const client = phone(protocol);
  protocol.register(rpc);
  await client.request('thread/read', { threadId: id });
  const joining = protocol.joinExternalTurn(rpc);
  await waitFor(() => child.stdin.readableLength > 0, 'get_entries sent');
  const req = JSON.parse(child.stdin.read().toString().trim());
  assert.equal(req.type, 'get_entries');
  // Deliver get_entries response, tool completion, assistant answer and agent_settled in one chunk.
  child.stdout.write([
    JSON.stringify({ type: 'response', id: req.id, command: 'get_entries', success: true, data: { entries, leafId: 'a1' } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: { content: [{ type: 'text', text: 'hi' }] }, isError: false }),
    JSON.stringify({ type: 'message_end', message: toolResult }),
    JSON.stringify({ type: 'message_end', message: closing }),
    JSON.stringify({ type: 'agent_settled' }),
    '',
  ].join('\n'));
  // Respond to finish()'s refresh and post-finish get_entries.
  child.stdin.on('data', chunk => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { ...rpc.state, isStreaming: false } })}\n`);
      if (cmd.type === 'get_entries') child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_entries', success: true, data: { entries: [], leafId: 'a1' } })}\n`);
    }
  });
  await joining;
  await client.notification('turn/completed');
  const completed = client.completedItems();
  assert.ok(completed.some(i => i.id === 't1' && i.type === 'commandExecution' && i.aggregatedOutput === 'hi'), JSON.stringify(completed));
  assert.ok(completed.some(i => i.type === 'agentMessage' && i.text === 'all done'), JSON.stringify(completed));
});

test('joining an empty-projection turn after earlier turns does not crash, and a failed join leaves no active state', async t => {
  const s = await quietSession(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'first'); rpc.message('c1', messageUserCall('m1', 'One.')); rpc.message('r1', messageUserResult('m1', 'One.')); rpc.answer('a1', 'r1');
    rpc.user('u2', 'second'); rpc.message('c2', messageUserCall('m2', 'Two.')); rpc.message('r2', messageUserResult('m2', 'Two.')); rpc.answer('a2', 'r2');
    // Current running turn starts with an invisible agent-message notice, so native projection is empty.
    rpc.notice('n3', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  } });
  s.rpc.answer('a3', thought('quiet note'));
  s.rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  const history = await s.history();
  assert.equal(history.length, 2);
  assert.ok(history[1][1].includes('quiet note'));

  // If recovery fails before registration, active/waiting stay empty and no turn/started is emitted.
  const { protocol, rpc, client, id } = await setup(t);
  const orig = protocol.history.projectHistory;
  protocol.history.projectHistory = () => { throw new Error('boom'); };
  rpc.state.isStreaming = true;
  const before = client.records.length;
  await assert.rejects(protocol.joinExternalTurn(rpc), /boom/);
  protocol.history.projectHistory = orig;
  assert.equal(protocol.active.has(id), false);
  assert.equal(protocol.waiting.size, 0);
  assert.equal(client.records.length, before);
});

test('turn/steer rejects without sending RPC when active splits during async prep, and obeys F5 and F6', async t => {
  // #4: split during refresh()
  {
    const { rpc, client, id } = await setup(t);
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'from terminal');
    const { params: { turn } } = await client.notification('turn/started');
    rpc.answer('a1', 'done');
    const origRefresh = rpc.refresh.bind(rpc);
    const { promise: entered, resolve: onEnter } = Promise.withResolvers();
    const { promise: hold, resolve: release } = Promise.withResolvers();
    rpc.refresh = async () => { onEnter(); await hold; return origRefresh(); };
    const steering = client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'late steer' }] });
    await entered;
    // Notice after answer splits the turn while steer is awaiting refresh().
    rpc.notice('n2', { customType: 'fixture-note', content: 'split' });
    rpc.refresh = origRefresh;
    release();
    assert.deepEqual((await steering).error, { code: -32600, message: 'no active turn to steer' });
    assert.ok(!rpc.requests.includes('steer') && !rpc.requests.includes('prompt'));
  }
  // #6 F5: handled startTurn drops initial slot before acceptance so chained steer keeps its own clientId and steer flag
  {
    const { protocol, rpc, client, id } = await setup(t);
    const origRequest = rpc.request.bind(rpc);
    const { promise: promptSent, resolve: onPrompt } = Promise.withResolvers();
    const { promise: holdPrompt, resolve: releasePrompt } = Promise.withResolvers();
    let promptCalls = 0;
    rpc.request = async (type, params) => {
      if (type === 'prompt' && ++promptCalls === 1) { onPrompt(); await holdPrompt; return { disposition: 'handled' }; }
      if (type === 'prompt' && promptCalls === 2) { rpc.state.isStreaming = true; rpc.user('u-steer', params.message); return {}; }
      return origRequest(type, params);
    };
    const starting = client.request('turn/start', { threadId: id, clientUserMessageId: 'c-start', input: [{ type: 'text', text: '/noop' }] });
    await promptSent;
    const active = protocol.active.get(id);
    const steering = client.request('turn/steer', { threadId: id, expectedTurnId: active.turn.id, clientUserMessageId: 'c-steer', input: [{ type: 'text', text: 'real steer' }] });
    releasePrompt();
    await Promise.all([starting, steering]);
    rpc.answer('a1', 'ok');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    assert.equal(protocol.meta.entries['u-steer']?.clientId, 'c-steer');
    assert.equal(protocol.meta.entries['u-steer']?.steer, true);
  }
  // #6 F6: residual pendingMessageCount blocks idle prompt on a chained second steer
  {
    const { protocol, rpc, client, id } = await setup(t);
    const origRequest = rpc.request.bind(rpc);
    const { promise: holdS1, resolve: releaseS1 } = Promise.withResolvers();
    const { promise: s1In, resolve: onS1 } = Promise.withResolvers();
    rpc.request = async (type, params) => {
      if (type === 'prompt' && params.message === 'start') { rpc.requests.push(type); rpc.state.isStreaming = true; return {}; }
      if (type === 'steer') {
        rpc.requests.push(type);
        onS1(); await holdS1;
        rpc.state.isStreaming = false;
        rpc.state.pendingMessageCount = 1;
        return { disposition: 'queued' };
      }
      return origRequest(type, params);
    };
    const { turn } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'start' }] });
    const s1 = client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: 's1' }] });
    await s1In;
    const s2 = client.raw('turn/steer', { threadId: id, expectedTurnId: turn.id, input: [{ type: 'text', text: 's2' }] });
    await tick();
    releaseS1();
    assert.equal((await s1).error?.code, -32602);
    assert.deepEqual((await s2).error, { code: -32600, message: 'no active turn to steer' });
    assert.equal(rpc.requests.filter(r => r === 'prompt').length, 1);
  }
});

test('a split turn does not re-emit the next turn user item or overwrite its mapping after turn/completed', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const origRequest = rpc.request.bind(rpc);
  let entriesCalls = 0;
  const { promise: secondEntriesIn, resolve: onSecondEntries } = Promise.withResolvers();
  const { promise: holdSecondEntries, resolve: releaseSecondEntries } = Promise.withResolvers();
  rpc.request = async (type, params) => {
    if (type === 'prompt') {
      rpc.state.isStreaming = true;
      rpc.user('u1', 'first');
      return {};
    }
    if (type === 'get_entries' && ++entriesCalls === 2) { onSecondEntries(); await holdSecondEntries; }
    return origRequest(type, params);
  };
  const starting = client.request('turn/start', { threadId: id, clientUserMessageId: 'c1', input: [{ type: 'text', text: 'first' }] });
  await secondEntriesIn;
  const firstTurnId = protocol.active.get(id).turn.id;
  rpc.answer('a1', 'first answer');
  // Next user input after answer splits into a second turn while startTurn's post-prompt rpcEntries is still in flight.
  rpc.user('u2', 'second');
  const secondTurnId = protocol.active.get(id).turn.id;
  assert.notEqual(secondTurnId, firstTurnId);
  releaseSecondEntries();
  await starting;
  rpc.answer('a2', 'second answer');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', p => p.turn.id === secondTurnId);
  assert.equal(protocol.meta.entries.u1?.turnId, firstTurnId);
  assert.equal(protocol.meta.entries.u2?.turnId, secondTurnId);
  const completedIdx = client.records.findIndex(r => r.method === 'turn/completed' && r.params.turn.id === firstTurnId);
  assert.ok(!client.records.slice(completedIdx + 1).some(r => r.method === 'item/completed' && r.params.turnId === firstTurnId));
});

test('quiet folding uses turn-start and turn-end loadout consistently, buffers unknown loadout, and reveals normal final_answer', async t => {
  // Unknown loadout buffers an external quiet turn until readPriorEntries resolves.
  {
    const s = await quietSession(t);
    await s.answered('First.');
    s.rpc.loadout = undefined;
    s.rpc.loadoutFromHistory = false;
    await s.quiet('buffered');
    const history = await s.history();
    assert.equal(history.length, 1);
    assert.ok(history[0][1].includes('buffered'));
    assert.deepEqual(history, s.shown());
  }
  // Mid-turn toolsAdded: turn started without message_user does not fold in live or history.
  {
    const { rpc, client, id } = await setup(t);
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'plain');
    rpc.answer('a1', 'plain answer');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed');
    rpc.emit({ type: 'agent_start' });
    await client.notification('turn/started', p => p.turn.id !== undefined);
    rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.answer('a2', 'hidden after add');
    rpc.emit({ type: 'agent_settled' });
    await waitFor(() => client.records.filter(r => r.method === 'turn/completed').length === 2, 'two turns');
    const turns = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
    assert.equal(turns.length, 2);
    // It showed at once, so its plain text, hidden once message_user is added, leaves it empty, live and in history alike.
    assert.deepEqual(turns.map(turn => turn.id), client.records.filter(r => r.method === 'turn/started').map(r => r.params.turn.id));
    assert.deepEqual(turns[1].items, []);
    assert.ok(!JSON.stringify(client.records).includes('hidden after add'));
  }
  // Mid-turn toolsRemoved on a waiting turn: normal final_answer reveals it live and keeps it separate in history.
  {
    const s = await quietSession(t);
    await s.answered('First.');
    s.rpc.emit({ type: 'agent_start' });
    s.rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    s.rpc.message('s2', { role: 'system', content: '', toolsRemoved: [{ name: 'message_user' }], timestamp: 0 });
    s.rpc.answer('a2', 'Visible plain answer');
    assert.equal(s.live().filter(([kind]) => kind === 'started').length, 2);
    s.rpc.emit({ type: 'agent_settled' });
    await waitFor(() => !s.protocol.active.has(s.id), 'settled');
    const history = await s.history();
    assert.equal(history.length, 2);
    assert.deepEqual(history, s.shown());
  }
});

test('blank message_user does not reveal a quiet turn or infer capability, while valid padded text preserves whitespace', async t => {
  const s = await quietSession(t);
  await s.answered('  Padded answer  ');
  assert.equal((await s.history('summary'))[0][1][1], '  Padded answer  ');
  // Blank message_user result stays deferred and folds with the quiet turn.
  s.rpc.emit({ type: 'agent_start' });
  s.rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  s.rpc.message('c2', messageUserCall('m-blank', '   \n  '));
  s.rpc.message('r2', messageUserResult('m-blank', '   \n  '));
  assert.equal(s.live().filter(([kind]) => kind === 'started').length, 1);
  s.rpc.answer('a2', 'quiet closing');
  s.rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  assert.equal(s.live().filter(([kind]) => kind === 'started').length, 1);
  assert.equal((await s.history()).length, 1);

  // In a plain session, a blank message_user result does not infer capability.
  const plain = await setup(t);
  plain.rpc.emit({ type: 'agent_start' });
  plain.rpc.user('u1', 'hi');
  plain.rpc.message('c1', messageUserCall('m1', '  '));
  plain.rpc.message('r1', messageUserResult('m1', '  '));
  plain.rpc.answer('a1', 'Real answer');
  plain.rpc.emit({ type: 'agent_settled' });
  const { turn } = (await plain.client.notification('turn/completed')).params;
  assert.deepEqual(turn.items.map(i => [i.text, i.phase]), [['Real answer', 'final_answer']]);
});

test('failed and non-string message_user cards keep call arguments and follow message_end order live and in history', async t => {
  const { rpc, client, id } = await setup(t);
  const calls = {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'm1', name: 'message_user', arguments: { text: 'ok' } },
      { type: 'toolCall', id: 'm2', name: 'message_user', arguments: { text: 'fail' } },
      { type: 'toolCall', id: 'm3', name: 'message_user', arguments: { text: 123 } },
    ],
    stopReason: 'toolUse', timestamp: Date.now(),
  };
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'send');
  await client.notification('turn/started');
  rpc.message('a1', calls);
  for (const c of calls.content) rpc.emit({ type: 'tool_execution_start', toolCallId: c.id, toolName: 'message_user', args: c.arguments });
  // Out-of-order execution completions: m2 (error) and m3 (non-string) finish before m1 (valid).
  rpc.emit({ type: 'tool_execution_end', toolCallId: 'm2', toolName: 'message_user', result: { content: [{ type: 'text', text: 'failed' }] }, isError: true });
  rpc.emit({ type: 'tool_execution_end', toolCallId: 'm3', toolName: 'message_user', result: { content: [{ type: 'text', text: 'bad' }], details: { toUser: { text: 123 } } }, isError: false });
  rpc.emit({ type: 'tool_execution_end', toolCallId: 'm1', toolName: 'message_user', result: { content: [], details: { toUser: { text: 'ok' } } }, isError: false });
  // Pi records toolResults in call order: m1, m2, m3.
  rpc.message('r1', messageUserResult('m1', 'ok'));
  rpc.message('r2', { role: 'toolResult', toolCallId: 'm2', toolName: 'message_user', content: [{ type: 'text', text: 'failed' }], isError: true, timestamp: Date.now() });
  rpc.message('r3', { role: 'toolResult', toolCallId: 'm3', toolName: 'message_user', content: [{ type: 'text', text: 'bad' }], details: { toUser: { text: 123 } }, isError: false, timestamp: Date.now() });
  rpc.answer('a2', 'done');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  const shape = items => items.filter(i => ['m1', 'm2', 'm3'].includes(i.id)).map(i => i.type === 'agentMessage' ? [i.id, i.type, i.text] : [i.id, i.type, i.status, i.arguments]);
  const live = shape(client.completedItems());
  const history = shape((await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data[0].items);
  assert.deepEqual(live, [
    ['m1', 'agentMessage', 'ok'],
    ['m2', 'dynamicToolCall', 'failed', { text: 'fail' }],
    ['m3', 'dynamicToolCall', 'completed', { text: 123 }],
  ]);
  assert.deepEqual(history, live);
});

test('handled /noop takeover keeps a quiet turn hidden, and interrupt after stop keeps terminal status', async t => {
  // /noop handled on waiting turn
  {
    const s = await quietSession(t);
    await s.answered('First.');
    s.rpc.emit({ type: 'agent_start' });
    s.rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    s.rpc.commands = [{ name: 'noop', source: 'extension' }];
    const origRequest = s.rpc.request.bind(s.rpc);
    s.rpc.request = async (type, params) => type === 'steer' ? { disposition: 'handled' } : origRequest(type, params);
    await s.client.request('turn/start', { threadId: s.id, input: [{ type: 'text', text: '/noop' }] });
    assert.equal(s.live().filter(([kind]) => kind === 'started').length, 1);
    s.rpc.answer('a2', 'still quiet');
    s.rpc.emit({ type: 'agent_settled' });
    await waitFor(() => !s.protocol.active.has(s.id), 'settled');
    assert.equal(s.live().filter(([kind]) => kind === 'started').length, 1);
    assert.equal((await s.history()).length, 1);
  }
  // interrupt after assistant stopReason='stop' does not rewrite completed -> interrupted
  {
    const { rpc, client, id } = await setup(t);
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'hi');
    const { params: { turn } } = await client.notification('turn/started');
    rpc.answer('a1', 'finished');
    rpc.state.isStreaming = false;
    await client.request('turn/interrupt', { threadId: id, turnId: turn.id });
    rpc.emit({ type: 'agent_settled' });
    const completed = (await client.notification('turn/completed', p => p.turn.id === turn.id)).params.turn;
    assert.equal(completed.status, 'completed');
    const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data;
    assert.equal(history[0].status, 'completed');
  }
});

test('joining a visible turn restores running tools and completes them live', async t => {
  const { rpc, client } = await setup(t, { running: rpc => {
    rpc.user('u1', 'run tools');
    rpc.message('a1', {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'b1', name: 'bash', arguments: { command: 'echo ok' } },
        { type: 'toolCall', id: 'e1', name: 'edit', arguments: { path: 'a.txt', edits: [{ oldText: 'a', newText: 'b' }] } },
      ],
      stopReason: 'toolUse', timestamp: Date.now(),
    });
  } });
  rpc.emit({ type: 'tool_execution_end', toolCallId: 'b1', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false });
  rpc.message('tr1', { role: 'toolResult', toolCallId: 'b1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: Date.now() });
  rpc.emit({ type: 'tool_execution_end', toolCallId: 'e1', toolName: 'edit', result: { content: [{ type: 'text', text: 'Edited' }], details: { patch: '@@' } }, isError: false });
  rpc.message('tr2', { role: 'toolResult', toolCallId: 'e1', toolName: 'edit', content: [{ type: 'text', text: 'Edited' }], details: { patch: '@@' }, isError: false, timestamp: Date.now() });
  rpc.answer('a2', 'done');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed');
  const completed = client.completedItems();
  assert.ok(completed.some(i => i.id === 'b1' && i.type === 'commandExecution' && i.status === 'completed' && i.aggregatedOutput === 'ok'));
  assert.ok(completed.some(i => i.id === 'e1' && i.type === 'fileChange' && i.status === 'completed'));
});

test('turn/steer returns the owning turnId when a notice splits the turn before Pi consumes the steer', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'first');
  const { params: { turn: t1 } } = await client.notification('turn/started');
  const origRequest = rpc.request.bind(rpc);
  const { promise: steerIn, resolve: onSteer } = Promise.withResolvers();
  const { promise: holdSteer, resolve: releaseSteer } = Promise.withResolvers();
  rpc.request = async (type, params) => {
    if (type === 'steer') { onSteer(); await holdSteer; return { disposition: 'queued' }; }
    return origRequest(type, params);
  };
  const steering = client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-steer', input: [{ type: 'text', text: 'follow' }] });
  await steerIn;
  // T1 answers, a notice splits T1 -> T2 transferring the unconsumed steer slot, then Pi consumes the steer in T2.
  rpc.answer('a1', 'done 1');
  rpc.notice('n2', { customType: 'fixture-note', content: 'next turn' });
  const t2Id = protocol.active.get(id).turn.id;
  assert.notEqual(t2Id, t1.id);
  rpc.user('u-steer', 'follow');
  releaseSteer();
  const res = await steering;
  assert.equal(res.turnId, t2Id);
  rpc.answer('a2', 'done 2');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', p => p.turn.id === t2Id);
  const userEvent = client.records.find(r => r.method === 'item/completed' && r.params.item.type === 'userMessage' && r.params.item.clientId === 'c-steer');
  assert.equal(userEvent?.params.turnId, t2Id);
  assert.equal(protocol.meta.entries['u-steer']?.turnId, t2Id);
  assert.equal(protocol.meta.entries['u-steer']?.clientId, 'c-steer');
  assert.equal(protocol.meta.entries['u-steer']?.steer, true);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.equal(history.find(turn => turn.id === t2Id)?.items.some(i => i.type === 'userMessage' && i.clientId === 'c-steer'), true);
});

test('join replays pre-watermark extension_ui_request and unpersisted streaming deltas', async t => {
  const root = await tempDir(t, 'codex-remote-join-prewatermark-');
  const id = '01a1a514-0000-7000-8000-000000000010';
  const sessionFile = join(root, 'session.jsonl');
  await writeFile(sessionFile, '');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, exitCode: null, signalCode: null });
  t.after(() => { for (const s of [child.stdin, child.stdout, child.stderr]) s.destroy(); });
  const rpc = new RpcSession(child, { cwd: root, requestTimeoutMs: 2000, shutdownTimeoutMs: 100, onState() {}, onClose() {} });
  rpc.initializing = false;
  rpc.state = { sessionId: id, sessionFile, model, thinkingLevel: 'off', isStreaming: true, isCompacting: false, pendingMessageCount: 0 };
  const entries = [{ type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'hi', timestamp: 1 } }];
  const protocol = new Protocol({
    sessions: { hosted: { command: 'pi-agents' }, persistedPaths: new Map([[sessionFile, rpc]]), open: async () => rpc, close: async () => {} },
    history: {
      listSessions: async () => [{ id, path: sessionFile, cwd: root, created: new Date(), modified: new Date(), firstMessage: '', isSubAgent: false }],
      readHistory: async () => ({ header: { type: 'session', version: 3, id }, entries }),
      loadSession: async () => ({ header: { type: 'session', version: 3, id }, entries }),
      readSearchText: async () => '', projectTurns, projectHistory, watchSessions: () => null,
    },
    cwd: root, stateDir: join(root, 'state'),
    trash: { assertSessionNotOpen: async () => {}, sessionPids: async () => [1] },
  });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { [id]: true };
  const client = phone(protocol);
  protocol.register(rpc);
  await client.request('thread/read', { threadId: id });
  const joining = protocol.joinExternalTurn(rpc);
  await waitFor(() => child.stdin.readableLength > 0, 'get_entries sent');
  const req = JSON.parse(child.stdin.read().toString().trim());
  const sent = [];
  child.stdin.on('data', chunk => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const cmd = JSON.parse(line);
      sent.push(cmd);
      if (cmd.type === 'get_state') child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { ...rpc.state, isStreaming: false } })}\n`);
      if (cmd.type === 'get_entries') child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_entries', success: true, data: { entries: [], leafId: 'u1' } })}\n`);
    }
  });
  // Before get_entries response: dialog request + unpersisted assistant thinking/text prefix; after response: tail + end.
  child.stdout.write([
    JSON.stringify({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Approve?' }),
    JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [] } }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hmm' } }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hel' } }),
    JSON.stringify({ type: 'response', id: req.id, command: 'get_entries', success: true, data: { entries, leafId: 'u1' } }),
    JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'lo' } }),
    JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Hello' }], stopReason: 'stop', timestamp: 2 } }),
    JSON.stringify({ type: 'agent_settled' }),
    '',
  ].join('\n'));
  await joining;
  await client.notification('turn/completed');
  assert.ok(sent.some(cmd => cmd.type === 'extension_ui_response' && cmd.id === 'ui-1' && cmd.cancelled === true), JSON.stringify(sent));
  assert.deepEqual(client.records.filter(r => r.method === 'item/agentMessage/delta').map(r => r.params.delta), ['Hel', 'lo']);
  assert.deepEqual(client.records.filter(r => r.method === 'item/reasoning/summaryTextDelta').map(r => r.params.delta), ['hmm']);
});

test('joining a waiting turn that already failed or was interrupted with only plain text shows it so, as history does', async t => {
  for (const [stopReason, status] of [['error', 'failed'], ['aborted', 'interrupted']]) {
    const s = await quietSession(t, { running: rpc => {
      rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
      rpc.user('u1', 'ask');
      rpc.message('c1', messageUserCall('m1', 'First.'));
      rpc.message('r1', messageUserResult('m1', 'First.'));
      rpc.answer('a1', 'record');
      rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
      rpc.answer('a2', 'hidden end', { stopReason, ...(stopReason === 'error' ? { errorMessage: 'boom' } : {}) });
    } });
    s.rpc.emit({ type: 'agent_settled' });
    const { turn } = (await s.client.notification('turn/completed')).params;
    assert.equal(turn.status, status, stopReason);
    const history = (await s.client.request('thread/turns/list', { threadId: s.id, itemsView: 'full', sortDirection: 'asc' })).data;
    assert.deepEqual(history.map(t => [t.id, t.status, t.items.length]).at(-1), [turn.id, status, 0], stopReason);
    assert.ok(!JSON.stringify(s.client.records).includes('hidden end'), stopReason);
  }
});

test('join uses stop-time quiet eligibility from history even if toolsRemoved arrives before agent_settled', async t => {
  const s = await quietSession(t, { running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'ask');
    rpc.message('c1', messageUserCall('m1', 'First.'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.answer('a1', 'record');
    rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
    rpc.answer('a2', thought('quiet note'));
    // message_user removed after stop, before agent_settled.
    rpc.message('s2', { role: 'system', content: '', toolsRemoved: [{ name: 'message_user' }], timestamp: 1 });
  } });
  s.rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  assert.equal(s.live().filter(([kind]) => kind === 'started').length, 0);
  const history = await s.history();
  assert.equal(history.length, 1);
  assert.ok(history[0][1].includes('quiet note'));
});

test('hook compaction mapping written by entry_appended is persisted to threads.json on finish', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'hello');
  const { params: { turn } } = await client.notification('turn/started');
  rpc.answer('a1', 'done');
  // Persist user/assistant mappings via a read before hook compaction arrives so reconcileEntries sees no further changes at finish.
  await client.turns(id);
  const entry = rpc.append({ type: 'compaction', id: 'cmp-hook', summary: 'Hook summary', firstKeptEntryId: 'u1', tokensBefore: 100, fromHook: true });
  rpc.emit({ type: 'entry_appended', entry });
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', p => p.turn.id === turn.id);
  await protocol.saving;
  const saved = JSON.parse(await readFile(join(protocol.stateDir, 'threads.json'), 'utf8'));
  assert.deepEqual(saved.entries['cmp-hook'], { itemId: 'cmp-hook', turnId: turn.id });
});

test('a notice arriving after turn/steer returned T1 keeps the pending steer in T1 live and in history', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'first');
  const { params: { turn: t1 } } = await client.notification('turn/started');
  const origRequest = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : origRequest(type, params);
  const res = await client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-committed', input: [{ type: 'text', text: 'follow' }] });
  assert.equal(res.turnId, t1.id);
  // T1 answers, a visible notice arrives BEFORE Pi consumes the already-committed steer.
  rpc.answer('a1', 'done 1');
  rpc.notice('n1', { customType: 'fixture-note', content: 'interleaved notice' });
  assert.equal(protocol.active.get(id)?.turn.id, t1.id);
  rpc.user('u-steer', 'follow');
  rpc.answer('a2', 'done 2');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', p => p.turn.id === t1.id);
  const userEvent = client.records.find(r => r.method === 'item/completed' && r.params.item.type === 'userMessage' && r.params.item.clientId === 'c-committed');
  assert.equal(userEvent?.params.turnId, t1.id);
  assert.equal(protocol.meta.entries['u-steer']?.turnId, t1.id);
  assert.equal(protocol.meta.entries['u-steer']?.clientId, 'c-committed');
  assert.equal(protocol.meta.entries['n1']?.turnId, t1.id);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.equal(history.length, 1);
  assert.equal(history[0].id, t1.id);
  assert.ok(history[0].items.some(i => i.type === 'userMessage' && i.clientId === 'c-committed'));
});

test('a failed join cancels extension_ui_request dialogs buffered while get_entries was in flight', async t => {
  const { protocol, rpc } = await setup(t);
  const sent = [];
  rpc.send = async record => { sent.push(record); };
  rpc.state.isStreaming = true;
  const origRequest = rpc.request.bind(rpc);
  rpc.request = async (type, params) => {
    if (type !== 'get_entries') return origRequest(type, params);
    rpc.emit({ type: 'extension_ui_request', id: 'ui-fail', method: 'confirm', title: 'Approve?' });
    throw new Error('get_entries timed out');
  };
  await assert.rejects(protocol.joinExternalTurn(rpc), /get_entries timed out/);
  assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'ui-fail', cancelled: true }]);
});

test('process_exit persists hook compaction mapping written by entry_appended', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'hello');
  const { params: { turn } } = await client.notification('turn/started');
  const entry = rpc.append({ type: 'compaction', id: 'cmp-exit', summary: 'Hook before exit', firstKeptEntryId: 'u1', tokensBefore: 100, fromHook: true });
  rpc.emit({ type: 'entry_appended', entry });
  rpc.emit({ type: 'process_exit', code: 1, signal: null, error: 'crashed' });
  await client.notification('turn/completed', p => p.turn.id === turn.id);
  await protocol.saving;
  const saved = JSON.parse(await readFile(join(protocol.stateDir, 'threads.json'), 'utf8'));
  assert.deepEqual(saved.entries['cmp-exit'], { itemId: 'cmp-exit', turnId: turn.id });
});

test('rejoining mid-turn preserves a steered notice flag so history stays a single turn', async t => {
  const entries = {
    u1: { turnId: 't1', clientId: 'c1', itemId: 'u1' },
    n1: { turnId: 't1', itemId: 'n1-item', steer: true },
  };
  const { protocol, rpc, client, id } = await setup(t, {
    meta: { archives: {}, entries, parents: {} },
    running: rpc => {
      rpc.user('u1', 'first');
      rpc.answer('a1', 'done 1');
      rpc.notice('n1', { customType: 'fixture-note', content: 'interleaved notice' });
    },
  });
  rpc.user('u2', 'follow');
  rpc.answer('a2', 'done 2');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', p => p.turn.id === 't1');
  assert.equal(protocol.meta.entries.n1?.turnId, 't1');
  assert.equal(protocol.meta.entries.n1?.steer, true);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.deepEqual(history.map(turn => turn.id), ['t1']);
});

test('a replay error during join cancels remaining buffered dialogs and cleans up active state', async t => {
  const { protocol, rpc, id } = await setup(t);
  const sent = [];
  rpc.send = async record => { sent.push(record); };
  rpc.user('u1', 'first');
  rpc.state.isStreaming = true;
  const origRequest = rpc.request.bind(rpc);
  const origEvent = protocol.event.bind(protocol);
  rpc.request = async (type, params) => {
    const res = await origRequest(type, params);
    if (type === 'get_entries') {
      rpc.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'boom' }], stopReason: 'stop', timestamp: 1 } });
      rpc.emit({ type: 'extension_ui_request', id: 'ui-after-boom', method: 'confirm', title: 'Approve?' });
    }
    return res;
  };
  protocol.event = (r, e) => {
    if (!protocol.joining.has(r) && e.type === 'message_end' && e.message?.role === 'assistant') throw new Error('replay boom');
    return origEvent(r, e);
  };
  try {
    await assert.rejects(protocol.joinExternalTurn(rpc), /replay boom/);
  } finally {
    protocol.event = origEvent;
  }
  assert.equal(protocol.active.has(id), false);
  assert.equal(protocol.waiting.size, 0);
  assert.equal(protocol.joining.has(rpc), false);
  assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'ui-after-boom', cancelled: true }]);
});

test('turn/start taking over a waiting turn returns the owning turnId if a notice splits before steer consumption', async t => {
  const s = await quietSession(t);
  const { protocol, rpc, client, id } = s;
  await s.answered('First.');
  rpc.emit({ type: 'agent_start' });
  rpc.notice('n1', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  const waitingId = protocol.active.get(id).turn.id;
  const origRequest = rpc.request.bind(rpc);
  const { promise: steerIn, resolve: onSteer } = Promise.withResolvers();
  const { promise: holdSteer, resolve: releaseSteer } = Promise.withResolvers();
  rpc.request = async (type, params) => {
    if (type === 'steer') { onSteer(); await holdSteer; return { disposition: 'queued' }; }
    return origRequest(type, params);
  };
  const starting = client.request('turn/start', { threadId: id, clientUserMessageId: 'c-takeover', input: [{ type: 'text', text: 'take over' }] });
  await steerIn;
  // Waiting turn stops quietly, then a notice splits it into T2 carrying the unconsumed steer slot.
  rpc.answer('a-quiet', 'quiet note');
  rpc.notice('n2', { customType: 'fixture-note', content: 'split notice' });
  const t2Id = protocol.active.get(id).turn.id;
  assert.notEqual(t2Id, waitingId);
  rpc.user('u-takeover', 'take over');
  releaseSteer();
  const { turn } = await starting;
  assert.equal(turn.id, t2Id);
  rpc.answer('a2', 'done 2');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', p => p.turn.id === t2Id);
  assert.equal(protocol.meta.entries['u-takeover']?.turnId, t2Id);
  assert.equal(protocol.meta.entries['u-takeover']?.clientId, 'c-takeover');
});

test('rejoining a turn reuses persisted itemId for a normal final_answer without duplicating it', async t => {
  const entries = {
    u1: { turnId: 't1', clientId: 'c1', itemId: 'u1' },
    'a1:0': { itemId: 't1:assistant:0:0' },
  };
  const { rpc, client, id } = await setup(t, {
    meta: { archives: {}, entries, parents: {} },
    running: rpc => {
      rpc.user('u1', 'hello');
      rpc.answer('a1', 'Normal answer');
    },
  });
  const liveTurns = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data;
  const liveAnswers = liveTurns[0].items.filter(i => i.type === 'agentMessage');
  assert.deepEqual(liveAnswers.map(i => [i.id, i.text]), [['t1:assistant:0:0', 'Normal answer']]);
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed', p => p.turn.id === 't1')).params;
  assert.deepEqual(turn.items.map(i => [i.id, i.text]), [['t1:assistant:0:0', 'Normal answer']]);
});

test('queued async notice show does not emit items after join replay fails and cleans up active', async t => {
  const { protocol, rpc, client, id, agents } = await setup(t, { children: 1 });
  rpc.user('u1', 'first');
  rpc.state.isStreaming = true;
  const origRequest = rpc.request.bind(rpc);
  const origEvent = protocol.event.bind(protocol);
  const { promise: holdAgentRead, resolve: releaseAgentRead } = Promise.withResolvers();
  let getEntriesCalls = 0;
  const results = [{ name: agents[0].name, id: agents[0].id, status: 'completed', body: 'done' }];
  const noticeMsg = {
    role: 'custom', display: true, customType: 'pi-agents', details: { delivery: 'steer', results }, timestamp: 1,
    content: `<agent-result name="${agents[0].name}" id="${agents[0].id}" status="completed">\ndone\n</agent-result>`,
  };
  rpc.request = async (type, params) => {
    if (type === 'get_entries' && ++getEntriesCalls === 1) {
      const res = await origRequest(type, params);
      rpc.emit({ type: 'message_end', message: noticeMsg });
      rpc.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'boom' }], stopReason: 'stop', timestamp: 2 } });
      return res;
    }
    if (type === 'get_entries') { await holdAgentRead; return origRequest(type, params); }
    return origRequest(type, params);
  };
  protocol.event = (r, e) => {
    if (!protocol.joining.has(r) && e.type === 'message_end' && e.message?.role === 'assistant') throw new Error('replay boom');
    return origEvent(r, e);
  };
  const before = client.records.length;
  try {
    await assert.rejects(protocol.joinExternalTurn(rpc), /replay boom/);
  } finally {
    protocol.event = origEvent;
  }
  releaseAgentRead();
  await tick(); await tick();
  assert.equal(protocol.active.has(id), false);
  const emitted = client.records.slice(before).filter(r => r.method === 'item/started' || r.method === 'item/completed');
  assert.deepEqual(emitted, []);
});

test('rejoining after a Codex steer advances messageIndex across merged parts so the second answer does not collide with the first', async t => {
  const entries = {
    u1: { turnId: 't1', clientId: 'c1', itemId: 'u1' },
    'a1:0': { itemId: 't1:assistant:0:0' },
    u2: { turnId: 't1', clientId: 'c2', itemId: 'u2', steer: true },
  };
  const { rpc, client, id } = await setup(t, {
    meta: { archives: {}, entries, parents: {} },
    running: rpc => {
      rpc.user('u1', 'first');
      rpc.answer('a1', 'First answer');
      rpc.user('u2', 'second');
    },
  });
  rpc.answer('a2', 'Second answer');
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed', p => p.turn.id === 't1')).params;
  assert.deepEqual(turn.items.map(i => [i.id, i.text]), [
    ['t1:assistant:0:0', 'First answer'],
    ['t1:assistant:1:0', 'Second answer'],
  ]);
  const history = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full' })).data;
  assert.deepEqual(
    history[0].items.filter(i => i.type === 'agentMessage').map(i => [i.id, i.text]),
    [['t1:assistant:0:0', 'First answer'], ['t1:assistant:1:0', 'Second answer']],
  );
});

test('unknown-loadout quiet turn uses stop-time loadout even when toolsRemoved arrives before get_entries returns', async t => {
  const s = await quietSession(t);
  await s.answered('First.');
  s.rpc.loadout = undefined;
  s.rpc.loadoutFromHistory = false;
  const origRequest = s.rpc.request.bind(s.rpc);
  const { promise: entriesIn, resolve: onEntries } = Promise.withResolvers();
  const { promise: holdEntries, resolve: releaseEntries } = Promise.withResolvers();
  let held = false;
  s.rpc.request = async (type, params) => {
    if (type === 'get_entries' && !held) { held = true; onEntries(); await holdEntries; }
    return origRequest(type, params);
  };
  s.rpc.emit({ type: 'agent_start' });
  await entriesIn;
  s.rpc.notice('n2', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } });
  s.rpc.answer('a2', thought('quiet note'));
  // toolsRemoved arrives after stop, before the first get_entries response returns.
  s.rpc.message('s2', { role: 'system', content: '', toolsRemoved: [{ name: 'message_user' }], timestamp: 1 });
  releaseEntries();
  s.rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  const history = await s.history();
  assert.equal(history.length, 1);
  assert.ok(history[0][1].includes('quiet note'));
  assert.deepEqual(history, s.shown());
});

test('unknown-loadout user turn holds plain text streamed before the loadout is known, and drops it once the session speaks through message_user', async t => {
  const s = await quietSession(t);
  await s.answered('First.');
  s.rpc.loadout = undefined;
  s.rpc.loadoutFromHistory = false;
  const origRequest = s.rpc.request.bind(s.rpc);
  const { promise: entriesIn, resolve: onEntries } = Promise.withResolvers();
  const { promise: holdEntries, resolve: releaseEntries } = Promise.withResolvers();
  let held = false;
  s.rpc.request = async (type, params) => {
    if (type === 'get_entries' && !held) { held = true; onEntries(); await holdEntries; }
    return origRequest(type, params);
  };
  s.rpc.emit({ type: 'agent_start' });
  await entriesIn;
  s.rpc.user('u2', 'from terminal');
  const partial = { role: 'assistant', content: [...thought('mulling'), { type: 'text', text: 'leaked words' }] };
  const update = (type, contentIndex, delta) => s.rpc.emit({ type: 'message_update', assistantMessageEvent: { type, contentIndex, delta, partial } });
  s.rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  update('thinking_delta', 0, 'mulling');
  update('text_delta', 1, 'leaked ');
  // The loadout becomes known mid-message; the turn shows as the user started it, without the text it held.
  releaseEntries();
  await s.protocol.active.get(s.id).inputs;
  update('text_delta', 1, 'words');
  s.rpc.answer('a2', partial.content);
  s.rpc.emit({ type: 'agent_settled' });
  await waitFor(() => !s.protocol.active.has(s.id), 'settled');
  assert.ok(!JSON.stringify(s.client.records).includes('leaked'), JSON.stringify(s.live()));
  const history = await s.history();
  assert.deepEqual(history.at(-1)[1], ['userMessage', 'mulling']);
  assert.deepEqual(history, s.shown());
});

test('unknown-loadout quiet turn folds its reasoning and hides its plain text when get_entries response, assistant stop and toolsRemoved arrive in one chunk', async t => {
  const root = await tempDir(t, 'codex-remote-unknown-chunk-');
  const id = '01a1a514-0000-7000-8000-000000000011';
  const sessionFile = join(root, 'session.jsonl');
  await writeFile(sessionFile, '');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, exitCode: null, signalCode: null });
  t.after(() => { for (const s of [child.stdin, child.stdout, child.stderr]) s.destroy(); });
  const rpc = new RpcSession(child, { cwd: root, requestTimeoutMs: 2000, shutdownTimeoutMs: 100, onState() {}, onClose() {} });
  rpc.initializing = false;
  rpc.state = { sessionId: id, sessionFile, model, thinkingLevel: 'off', isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
  const prior = [
    { type: 'message', id: 's1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 } },
    { type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'ask', timestamp: 1 } },
    { type: 'message', id: 'c1', parentId: 'u1', timestamp: '2026-01-01T00:00:02Z', message: messageUserCall('m1', 'First.') },
    { type: 'message', id: 'r1', parentId: 'c1', timestamp: '2026-01-01T00:00:03Z', message: messageUserResult('m1', 'First.') },
    { type: 'message', id: 'a1', parentId: 'r1', timestamp: '2026-01-01T00:00:04Z', message: { role: 'assistant', content: [{ type: 'text', text: 'record 1' }], stopReason: 'stop', timestamp: 4 } },
  ];
  const quietMsg = { role: 'assistant', content: [...thought('quiet thought'), { type: 'text', text: 'quiet note' }], stopReason: 'stop', timestamp: 6 };
  const removedMsg = { role: 'system', content: '', toolsRemoved: [{ name: 'message_user' }], timestamp: 7 };
  const allEntries = [
    ...prior,
    { type: 'custom_message', id: 'n2', parentId: 'a1', timestamp: '2026-01-01T00:00:05Z', display: true, customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } },
    { type: 'message', id: 'a2', parentId: 'n2', timestamp: '2026-01-01T00:00:06Z', message: quietMsg },
    { type: 'message', id: 's2', parentId: 'a2', timestamp: '2026-01-01T00:00:07Z', message: removedMsg },
  ];
  let currentEntries = prior;
  const protocol = new Protocol({
    sessions: { hosted: { command: 'pi-agents' }, persistedPaths: new Map([[sessionFile, rpc]]), open: async () => rpc, close: async () => {} },
    history: {
      listSessions: async () => [{ id, path: sessionFile, cwd: root, created: new Date(), modified: new Date(), firstMessage: '', isSubAgent: false }],
      readHistory: async () => ({ header: { type: 'session', version: 3, id }, entries: currentEntries }),
      loadSession: async () => ({ header: { type: 'session', version: 3, id }, entries: currentEntries }),
      readSearchText: async () => '', projectTurns, projectHistory, watchSessions: () => null,
    },
    cwd: root, stateDir: join(root, 'state'),
    trash: { assertSessionNotOpen: async () => {}, sessionPids: async () => [1] },
  });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { [id]: true };
  const client = phone(protocol);
  protocol.register(rpc);
  await client.request('thread/read', { threadId: id });
  // Start an external turn while rpc.loadout is still unknown.
  child.stdout.write(`${JSON.stringify({ type: 'agent_start' })}\n`);
  await waitFor(() => child.stdin.readableLength > 0, 'get_entries sent');
  const req = JSON.parse(child.stdin.read().toString().trim());
  assert.equal(req.type, 'get_entries');
  child.stdin.on('data', chunk => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { ...rpc.state, isStreaming: false } })}\n`);
      if (cmd.type === 'get_entries') {
        const sinceIdx = cmd.since === undefined ? -1 : currentEntries.findIndex(e => e.id === cmd.since);
        child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_entries', success: true, data: { entries: currentEntries.slice(sinceIdx + 1), leafId: currentEntries.at(-1)?.id ?? null } })}\n`);
      }
    }
  });
  // Single stdout chunk: get_entries response (prior only), then assistant stop, then toolsRemoved, then agent_settled.
  currentEntries = allEntries;
  child.stdout.write([
    JSON.stringify({ type: 'response', id: req.id, command: 'get_entries', success: true, data: { entries: prior, leafId: 'a1' } }),
    JSON.stringify({ type: 'message_end', message: quietMsg }),
    JSON.stringify({ type: 'message_end', message: removedMsg }),
    JSON.stringify({ type: 'agent_settled' }),
    '',
  ].join('\n'));
  await waitFor(() => !protocol.active.has(id) && client.records.some(r => r.method === 'item/completed' && r.params.item.summary?.[0] === 'quiet thought'), 'quiet turn folded');
  assert.equal(client.records.filter(r => r.method === 'turn/started').length, 0);
  const folded = client.records.find(r => r.method === 'item/completed' && r.params.item.summary?.[0] === 'quiet thought');
  assert.equal(folded.params.turnId, 'u1');
  const turns = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].id, 'u1');
  assert.ok(turns[0].items.some(i => i.summary?.[0] === 'quiet thought'));
  // Its plain text, held while the loadout was unknown, never reached the client, nor history.
  assert.ok(!JSON.stringify(client.records).includes('quiet note'));
  assert.ok(!JSON.stringify(turns).includes('quiet note'));
});

test('unknown-loadout user turn delays showTurn until backfill when get_entries response, user, assistant stop and toolsRemoved arrive in one chunk', async t => {
  const root = await tempDir(t, 'codex-remote-unknown-user-chunk-');
  const id = '01a1a514-0000-7000-8000-000000000012';
  const sessionFile = join(root, 'session.jsonl');
  await writeFile(sessionFile, '');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, exitCode: null, signalCode: null });
  t.after(() => { for (const s of [child.stdin, child.stdout, child.stderr]) s.destroy(); });
  const rpc = new RpcSession(child, { cwd: root, requestTimeoutMs: 2000, shutdownTimeoutMs: 100, onState() {}, onClose() {} });
  rpc.initializing = false;
  rpc.state = { sessionId: id, sessionFile, model, thinkingLevel: 'off', isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
  const prior = [
    { type: 'message', id: 's1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 } },
  ];
  const userMsg = { role: 'user', content: 'from terminal', timestamp: 1 };
  const assistantMsg = { role: 'assistant', content: [{ type: 'text', text: 'closing note' }], stopReason: 'stop', timestamp: 2 };
  const removedMsg = { role: 'system', content: '', toolsRemoved: [{ name: 'message_user' }], timestamp: 3 };
  const allEntries = [
    ...prior,
    { type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-01-01T00:00:01Z', message: userMsg },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02Z', message: assistantMsg },
    { type: 'message', id: 's2', parentId: 'a1', timestamp: '2026-01-01T00:00:03Z', message: removedMsg },
  ];
  let currentEntries = prior;
  const protocol = new Protocol({
    sessions: { hosted: { command: 'pi-agents' }, persistedPaths: new Map([[sessionFile, rpc]]), open: async () => rpc, close: async () => {} },
    history: {
      listSessions: async () => [{ id, path: sessionFile, cwd: root, created: new Date(), modified: new Date(), firstMessage: '', isSubAgent: false }],
      readHistory: async () => ({ header: { type: 'session', version: 3, id }, entries: currentEntries }),
      loadSession: async () => ({ header: { type: 'session', version: 3, id }, entries: currentEntries }),
      readSearchText: async () => '', projectTurns, projectHistory, watchSessions: () => null,
    },
    cwd: root, stateDir: join(root, 'state'),
    trash: { assertSessionNotOpen: async () => {}, sessionPids: async () => [1] },
  });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { [id]: true };
  const client = phone(protocol);
  protocol.register(rpc);
  await client.request('thread/read', { threadId: id });
  child.stdout.write(`${JSON.stringify({ type: 'agent_start' })}\n`);
  await waitFor(() => child.stdin.readableLength > 0, 'get_entries sent');
  const req = JSON.parse(child.stdin.read().toString().trim());
  child.stdin.on('data', chunk => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { ...rpc.state, isStreaming: false } })}\n`);
      if (cmd.type === 'get_entries') {
        const sinceIdx = cmd.since === undefined ? -1 : currentEntries.findIndex(e => e.id === cmd.since);
        child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_entries', success: true, data: { entries: currentEntries.slice(sinceIdx + 1), leafId: currentEntries.at(-1)?.id ?? null } })}\n`);
      }
    }
  });
  currentEntries = allEntries;
  child.stdout.write([
    JSON.stringify({ type: 'response', id: req.id, command: 'get_entries', success: true, data: { entries: prior, leafId: 's1' } }),
    JSON.stringify({ type: 'message_end', message: userMsg }),
    JSON.stringify({ type: 'message_end', message: assistantMsg }),
    JSON.stringify({ type: 'message_end', message: removedMsg }),
    JSON.stringify({ type: 'agent_settled' }),
    '',
  ].join('\n'));
  const { turn } = (await client.notification('turn/completed')).params;
  // The user turn keeps its input and a full lifecycle; its plain reply, held while the loadout was unknown, never shows.
  assert.equal(turn.status, 'completed');
  assert.deepEqual(client.completedItems(turn.id).map(i => i.type), ['userMessage']);
  assert.ok(!client.records.some(r => r.method?.startsWith('item/agentMessage') || r.params?.item?.type === 'agentMessage'));
  assert.ok(!JSON.stringify(client.records).includes('closing note'));
  const turns = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.deepEqual(turns.map(t => t.items.map(i => i.type)), [['userMessage']]);
});

test('a turn split in the same chunk after an unrelated toolsAdded before initial history loads still buffers and backfills', async t => {
  const root = await tempDir(t, 'codex-remote-provisional-loadout-');
  const id = '01a1a514-0000-7000-8000-000000000013';
  const sessionFile = join(root, 'session.jsonl');
  await writeFile(sessionFile, '');
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {}, exitCode: null, signalCode: null });
  t.after(() => { for (const s of [child.stdin, child.stdout, child.stderr]) s.destroy(); });
  const rpc = new RpcSession(child, { cwd: root, requestTimeoutMs: 2000, shutdownTimeoutMs: 100, onState() {}, onClose() {} });
  rpc.initializing = false;
  rpc.state = { sessionId: id, sessionFile, model, thinkingLevel: 'off', isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
  const prior = [
    { type: 'message', id: 's1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 } },
    { type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'ask', timestamp: 1 } },
    { type: 'message', id: 'c1', parentId: 'u1', timestamp: '2026-01-01T00:00:02Z', message: messageUserCall('m1', 'First.') },
    { type: 'message', id: 'r1', parentId: 'c1', timestamp: '2026-01-01T00:00:03Z', message: messageUserResult('m1', 'First.') },
    { type: 'message', id: 'a1', parentId: 'r1', timestamp: '2026-01-01T00:00:04Z', message: { role: 'assistant', content: [{ type: 'text', text: 'record 1' }], stopReason: 'stop', timestamp: 4 } },
  ];
  const a2Msg = { role: 'assistant', content: thought('note 1'), stopReason: 'stop', timestamp: 6 };
  const otherToolMsg = { role: 'system', content: '', toolsAdded: [{ name: 'other_tool' }], timestamp: 7 };
  const n3Notice = { display: true, customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nmore\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } }, timestamp: 8 };
  const a3Msg = { role: 'assistant', content: thought('note 2'), stopReason: 'stop', timestamp: 9 };
  const allEntries = [
    ...prior,
    { type: 'custom_message', id: 'n2', parentId: 'a1', timestamp: '2026-01-01T00:00:05Z', display: true, customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'followUp', sender: { id: '0w', name: 'w' } } },
    { type: 'message', id: 'a2', parentId: 'n2', timestamp: '2026-01-01T00:00:06Z', message: a2Msg },
    { type: 'message', id: 's2', parentId: 'a2', timestamp: '2026-01-01T00:00:07Z', message: otherToolMsg },
    { type: 'custom_message', id: 'n3', parentId: 's2', timestamp: '2026-01-01T00:00:08Z', ...n3Notice },
    { type: 'message', id: 'a3', parentId: 'n3', timestamp: '2026-01-01T00:00:09Z', message: a3Msg },
  ];
  let currentEntries = prior;
  const protocol = new Protocol({
    sessions: { hosted: { command: 'pi-agents' }, persistedPaths: new Map([[sessionFile, rpc]]), open: async () => rpc, close: async () => {} },
    history: {
      listSessions: async () => [{ id, path: sessionFile, cwd: root, created: new Date(), modified: new Date(), firstMessage: '', isSubAgent: false }],
      readHistory: async () => ({ header: { type: 'session', version: 3, id }, entries: currentEntries }),
      loadSession: async () => ({ header: { type: 'session', version: 3, id }, entries: currentEntries }),
      readSearchText: async () => '', projectTurns, projectHistory, watchSessions: () => null,
    },
    cwd: root, stateDir: join(root, 'state'),
    trash: { assertSessionNotOpen: async () => {}, sessionPids: async () => [1] },
  });
  t.after(() => protocol.close());
  await protocol.ready;
  protocol.meta.owned = { [id]: true };
  const client = phone(protocol);
  protocol.register(rpc);
  await client.request('thread/read', { threadId: id });
  child.stdout.write(`${JSON.stringify({ type: 'agent_start' })}\n`);
  await waitFor(() => child.stdin.readableLength > 0, 'get_entries sent');
  const req = JSON.parse(child.stdin.read().toString().trim());
  child.stdin.on('data', chunk => {
    for (const line of chunk.toString().split('\n').filter(Boolean)) {
      const cmd = JSON.parse(line);
      if (cmd.type === 'get_state') child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { ...rpc.state, isStreaming: false } })}\n`);
      if (cmd.type === 'get_entries') {
        const sinceIdx = cmd.since === undefined ? -1 : currentEntries.findIndex(e => e.id === cmd.since);
        child.stdout.write(`${JSON.stringify({ type: 'response', id: cmd.id, command: 'get_entries', success: true, data: { entries: currentEntries.slice(sinceIdx + 1), leafId: currentEntries.at(-1)?.id ?? null } })}\n`);
      }
    }
  });
  currentEntries = allEntries;
  child.stdout.write([
    JSON.stringify({ type: 'response', id: req.id, command: 'get_entries', success: true, data: { entries: prior, leafId: 'a1' } }),
    JSON.stringify({ type: 'message_end', message: a2Msg }),
    JSON.stringify({ type: 'message_end', message: otherToolMsg }),
    JSON.stringify({ type: 'message_end', message: { role: 'custom', ...n3Notice } }),
    JSON.stringify({ type: 'message_end', message: a3Msg }),
    JSON.stringify({ type: 'agent_settled' }),
    '',
  ].join('\n'));
  await waitFor(() => !protocol.active.has(id) && client.records.some(r => r.method === 'item/completed' && r.params.item.summary?.[0] === 'note 2'), 'split quiet turns folded');
  assert.equal(client.records.filter(r => r.method === 'turn/started').length, 0);
  for (const text of ['note 1', 'note 2']) {
    const item = client.records.find(r => r.method === 'item/completed' && r.params.item.summary?.[0] === text);
    assert.equal(item?.params.turnId, 'u1', text);
  }
  const turns = (await client.request('thread/turns/list', { threadId: id, itemsView: 'full', sortDirection: 'asc' })).data;
  assert.equal(turns.length, 1);
  assert.equal(turns[0].id, 'u1');
  assert.deepEqual(turns[0].items.map(shownText).filter(v => ['note 1', 'note 2'].includes(v)), ['note 1', 'note 2']);
});

test('joining a non-steer turn sharing a persisted turnId binds to its split turnId without duplicating items while running', async t => {
  const entries = {
    u1: { turnId: 't1', itemId: 'u1' },
    u2: { turnId: 't1', itemId: 'u2' },
    u3: { turnId: 't1', itemId: 'u3', steer: true },
  };
  const { protocol, rpc, client, id } = await setup(t, {
    meta: { archives: {}, entries, parents: {} },
    running: rpc => {
      rpc.user('u1', 'First');
      rpc.answer('a2', 'One.');
      rpc.user('u2', 'Second');
      rpc.answer('a4', 'Two.');
      rpc.user('u3', 'Steer on second');
    },
  });
  assert.equal(protocol.active.get(id)?.turn.id, 'u2');
  const running = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(
    running.map(turn => [turn.id, turn.items.filter(item => item.phase === 'final_answer').map(item => item.text)]),
    [['t1', ['One.']], ['u2', ['Two.']]],
  );
  rpc.answer('a5', 'Three.');
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed')).params;
  assert.equal(turn.id, 'u2');
  assert.deepEqual(turn.items.map(item => item.text), ['Two.', 'Three.']);
  const history = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(
    history.map(t => [t.id, t.items.filter(item => item.phase === 'final_answer').map(item => item.text)]),
    [['t1', ['One.']], ['u2', ['Two.', 'Three.']]],
  );
});

test('joining an empty-projection steered notice after a split turn merges message_user answers onto the first call ID', async t => {
  const entries = {
    u1: { turnId: 't1', itemId: 'u1' },
    u2: { turnId: 't1', itemId: 'u2' },
    n3: { turnId: 't1', itemId: 'n3', steer: true },
  };
  const { protocol, rpc, client, id } = await setup(t, {
    meta: { archives: {}, entries, parents: {} },
    running: rpc => {
      rpc.user('u1', 'First');
      rpc.message('a1', messageUserCall('m1'));
      rpc.message('r1', messageUserResult('m1', 'One.'));
      rpc.answer('a2', 'Done 1');
      rpc.user('u2', 'Second');
      rpc.message('a3', messageUserCall('m2'));
      rpc.message('r2', messageUserResult('m2', 'Two.'));
      rpc.answer('a4', 'Done 2');
      // Invisible agent-message notice yields empty native projection while merging into u2 via steer.
      rpc.notice('n3', { customType: 'pi-agents', content: '<agent-message name="w" id="0w">\nwork\n</agent-message>', details: { delivery: 'steer', sender: { id: '0w', name: 'w' } } });
    },
  });
  assert.equal(protocol.active.get(id)?.turn.id, 'u2');
  rpc.message('a5', messageUserCall('m3'));
  rpc.message('r3', messageUserResult('m3', 'Three.'));
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed')).params;
  assert.equal(turn.id, 'u2');
  assert.deepEqual(turn.items.map(item => [item.id, item.text]), [['m2', 'Two.\n\nThree.']]);
  assert.deepEqual(client.records.filter(r => r.method === 'item/started' && r.params.item.phase === 'final_answer'), []);
  // Repeated reads must keep the same merged text without mutating cached projections.
  for (let i = 0; i < 2; i++) {
    const history = await client.turns(id, { sortDirection: 'asc' });
    assert.deepEqual(
      history.map(t => [t.id, t.items.filter(item => item.phase === 'final_answer').map(item => [item.id, item.text])]),
      [['t1', [['m1', 'One.']]], ['u2', [['m2', 'Two.\n\nThree.']]]],
    );
  }
});

test('Scenario X: steering after a message_user answer closes T1, rejects steer, and fallback turn/start steers running Pi into T2', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const { turn: t1 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  // Before any valid message_user answer (including a failed one), turn/steer stays in T1.
  rpc.message('a0', messageUserCall('m0', 'bad'));
  rpc.message('r0', { role: 'toolResult', toolCallId: 'm0', toolName: 'message_user', content: [{ type: 'text', text: 'err' }], isError: true, timestamp: Date.now() });
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u1-steer' }] }), { turnId: t1.id });
  rpc.user('u1b', 'u1-steer');

  // Now T1 emits a valid message_user answer A while Pi keeps streaming.
  rpc.message('a1', messageUserCall('m1', 'A'));
  rpc.message('r1', messageUserResult('m1', 'A'));
  const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-u2', input: [{ type: 'text', text: 'u2' }] });
  assert.equal(steerRes.error?.code, -32600);
  assert.equal(steerRes.error?.message, 'no active turn to steer');
  const t1Done = client.records.find(r => r.method === 'turn/completed' && r.params.turn.id === t1.id);
  assert.equal(t1Done?.params.turn.status, 'completed');
  assert.deepEqual(t1Done?.params.turn.items.map(i => [i.id, i.text]), [['m1', 'A']]);
  assert.equal(protocol.active.has(id), false);

  // Interim plain text from T1 before fallback turn/start does not leak or leave dirty state.
  rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  rpc.answer('a1-tail-gap', 'Gap commentary');

  // Fallback turn/start recognizes the streaming split and sends steer to Pi instead of rejecting.
  const reqBefore = rpc.requests.length;
  const { turn: t2 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u2', input: [{ type: 'text', text: 'u2' }] });
  assert.notEqual(t2.id, t1.id);
  assert.ok(rpc.requests.slice(reqBefore).includes('steer'));
  assert.ok(!rpc.requests.slice(reqBefore).includes('prompt'));
  assert.equal(protocol.steerSplits.size, 0);

  // Trailing T1 stop before Pi consumes u2 must not pollute or split T2.
  rpc.answer('a1-tail-pre-u2', 'Tail before u2');
  rpc.user('u2', 'u2');
  rpc.message('a2', messageUserCall('m2', 'B'));
  rpc.message('r2', messageUserResult('m2', 'B'));
  rpc.answer('a3', 'Closing T2');
  rpc.emit({ type: 'agent_settled' });
  const { turn: t2Done } = (await client.notification('turn/completed', params => params.turn.id === t2.id)).params;
  assert.equal(t2Done.status, 'completed');
  assert.deepEqual(t2Done.items.map(i => [i.id, i.text]), [['m2', 'B']]);
  assert.equal(protocol.meta.entries.u2?.turnId, t2.id);
  assert.equal(protocol.meta.entries.u2?.steer, undefined);

  // Live items in T2 contain only T2's u2 and m2(B): no T1 tail, and Closing T2 stays hidden.
  const t2LiveTexts = client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t2.id && r.params.item.type === 'agentMessage').map(r => [r.params.item.id, r.params.item.text, r.params.item.phase]);
  assert.deepEqual(t2LiveTexts.map(([, text, phase]) => [text, phase]), [['B', 'final_answer']]);

  // History and thread/read match [T1(u1, A), T2(u2, B)].
  const turns = await client.turns(id, { sortDirection: 'asc' });
  const read = (await client.request('thread/read', { threadId: id, includeTurns: true })).thread.turns;
  for (const list of [turns, read]) {
    assert.deepEqual(
      list.map(turn => [turn.id, turn.status, turn.items.filter(i => i.type === 'userMessage').map(i => i.content[0].text), turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
      [
        [t1.id, 'completed', ['u1', 'u1-steer'], [['m1', 'A']]],
        [t2.id, 'completed', ['u2'], [['m2', 'B']]],
      ],
    );
  }
});

test('Scenario X: if Pi settles before fallback turn/start, transitional state clears and turn/start sends prompt', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  rpc.message('a1', messageUserCall('m1', 'A'));
  rpc.message('r1', messageUserResult('m1', 'A'));

  const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
  assert.equal(steerRes.error?.code, -32600);
  assert.equal(protocol.steerSplits.has(id), true);

  // Pi settles before fallback turn/start arrives.
  rpc.answer('a1-done', 'Done');
  rpc.emit({ type: 'agent_settled' });
  assert.equal(protocol.steerSplits.size, 0);

  const reqBefore = rpc.requests.length;
  const { turn: t2 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
  assert.notEqual(t2.id, t1.id);
  assert.ok(rpc.requests.slice(reqBefore).includes('prompt'));
  assert.ok(!rpc.requests.slice(reqBefore).includes('steer'));
  rpc.emit({ type: 'agent_start' });
  rpc.user('u2', 'u2');
  rpc.message('a2', messageUserCall('m2', 'B'));
  rpc.message('r2', messageUserResult('m2', 'B'));
  rpc.answer('a3', 'Done 2');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === t2.id);

  assert.equal(protocol.meta.entries.u2?.steer, undefined);
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(
    turns.map(turn => [turn.id, turn.status, turn.items.filter(i => i.type === 'userMessage').map(i => i.content[0].text), turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
    [
      [t1.id, 'completed', ['u1'], [['m1', 'A']]],
      [t2.id, 'completed', ['u2'], [['m2', 'B']]],
    ],
  );
});

test('Scenario X: joining mid-run after u1 -> message_user(A) -> u2 produces [T1(u1, A), T2(u2, B)]', async t => {
  const { protocol, rpc, client, id } = await setup(t, {
    running: rpc => {
      rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
      rpc.user('u1', 'u1');
      rpc.message('a1', messageUserCall('m1', 'A'));
      rpc.message('r1', messageUserResult('m1', 'A'));
      rpc.user('u2', 'u2');
    },
  });
  assert.equal(protocol.active.get(id)?.turn.id, 'u2');
  assert.equal(protocol.active.get(id)?.answerItem, undefined);
  rpc.message('a2', messageUserCall('m2', 'B'));
  rpc.message('r2', messageUserResult('m2', 'B'));
  rpc.answer('a3', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed')).params;
  assert.equal(turn.id, 'u2');
  assert.deepEqual(turn.items.map(i => [i.id, i.text]), [['m2', 'B']]);
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(
    turns.map(t => [t.id, t.status, t.items.filter(i => i.type === 'userMessage').map(i => i.content[0].text), t.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
    [
      ['u1', 'completed', ['u1'], [['m1', 'A']]],
      ['u2', 'completed', ['u2'], [['m2', 'B']]],
    ],
  );
});

test('Scenario Y: multiple message_user calls in one turn reuse m1 in place across live, join, and history', async t => {
  for (const joined of [false, true]) {
    const { rpc, client, id } = await setup(t, joined ? {
      running: rpc => {
        rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
        rpc.user('u1', 'u1');
        rpc.message('a1', messageUserCall('m1', 'A'));
        rpc.message('r1', messageUserResult('m1', 'A'));
      },
    } : {});
    if (!joined) {
      rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
      await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
      rpc.emit({ type: 'agent_start' });
      rpc.user('u1', 'u1');
      rpc.message('a1', messageUserCall('m1', 'A'));
      rpc.message('r1', messageUserResult('m1', 'A'));
    }
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    const { turn } = (await client.notification('turn/completed')).params;
    assert.deepEqual(
      client.records.filter(r => r.method === 'item/started' && r.params.item.phase === 'final_answer').map(r => r.params.item.id),
      joined ? [] : ['m1'],
      `joined: ${joined}`,
    );
    assert.deepEqual(
      client.records.filter(r => r.method === 'item/completed' && r.params.item.phase === 'final_answer').map(r => [r.params.item.id, r.params.item.text]),
      joined ? [['m1', 'A\n\nB']] : [['m1', 'A'], ['m1', 'A\n\nB']],
      `joined: ${joined}`,
    );
    assert.deepEqual(turn.items.map(i => [i.id, i.text]), [['m1', 'A\n\nB']], `joined: ${joined}`);
    const turns = await client.turns(id, { sortDirection: 'asc' });
    const read = (await client.request('thread/read', { threadId: id, includeTurns: true })).thread.turns;
    for (const list of [turns, read]) {
      assert.equal(list.length, 1, `joined: ${joined}`);
      assert.deepEqual(list[0].items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text]), [['m1', 'A\n\nB']], `joined: ${joined}`);
    }
  }
});

test('turn/steer re-checks active.answerItem after async prep, and a committed steer Pi takes after message_user answered stays in its turn, whose answer opens the next', async t => {
  // Part A: message_user arrives during turn/steer async prep (get_state/refresh).
  {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    const origRequest = rpc.request.bind(rpc);
    let injected = false;
    rpc.request = async (type, params) => {
      if (type === 'get_state' && !injected) {
        injected = true;
        rpc.message('a1', messageUserCall('m1', 'Late A'));
        rpc.message('r1', messageUserResult('m1', 'Late A'));
      }
      return origRequest(type, params);
    };
    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);
    assert.equal(steerRes.error?.message, 'no active turn to steer');
    assert.ok(!rpc.requests.includes('steer'));
    assert.equal(protocol.active.has(id), false);
    assert.equal(protocol.steerSplits.get(id)?.turnId, t1.id);
    rpc.emit({ type: 'agent_settled' });
  }
  // Part B: a steer committed to T1 before message_user answered, which Pi takes after that answer, stays in T1, where the
  // App shows it as sent; what Pi says next opens T2, live as in history, so that neither the message shows twice nor A folds.
  {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    const origRequest = rpc.request.bind(rpc);
    rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : origRequest(type, params);
    assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-steer', input: [{ type: 'text', text: 'u2-steered' }] }), { turnId: t1.id });
    // Pi emits message_user(A) before consuming u2-steered.
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));
    rpc.user('u2', 'u2-steered');
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    const { turn } = (await client.notification('turn/completed', params => params.turn.id === t1.id)).params;
    const t2 = (await client.notification('turn/started', params => params.turn.id !== t1.id)).params.turn;
    const { turn: second } = (await client.notification('turn/completed', params => params.turn.id === t2.id)).params;
    const shown = items => items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => [i.type, i.text ?? i.content[0].text]);
    assert.deepEqual(turn.items.map(i => [i.id, i.text]), [['m1', 'A']]);
    assert.deepEqual(second.items.map(i => [i.id, i.text]), [['m2', 'B']]);
    const live = turnId => shown(client.completedItems(turnId));
    assert.deepEqual(live(t1.id), [['userMessage', 'u1'], ['agentMessage', 'A'], ['userMessage', 'u2-steered']]);
    assert.deepEqual(live(t2.id), [['agentMessage', 'B']]);
    assert.equal(client.completedItems(t1.id).find(i => i.type === 'userMessage' && i.clientId === 'c-steer')?.content[0].text, 'u2-steered');
    assert.equal(client.completedItems().filter(i => i.type === 'userMessage' && i.clientId === 'c-steer').length, 1);
    assert.deepEqual(protocol.meta.entries.u2, { turnId: t1.id, clientId: 'c-steer', itemId: protocol.meta.entries.u2.itemId, steer: true });
    assert.equal(protocol.meta.entries.a2?.turnId, t2.id);
    // As history has it, read again on another connection.
    for (const c of [client, phone(protocol)]) {
      const turns = await c.turns(id, { sortDirection: 'asc' });
      assert.deepEqual(turns.map(x => x.id), [t1.id, t2.id]);
      assert.deepEqual(turns.map(x => x.items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId])), [[['u1', 'c-u1'], ['u2-steered', 'c-steer']], []]);
      assert.deepEqual(turns.map(x => shown(x.items)), [live(t1.id), live(t2.id)]);
    }
    // Resumed and read again, the steer is still one bubble, in T1.
    const viewer = phone(protocol);
    for (const thread of [(await viewer.request('thread/resume', { threadId: id })).thread, (await viewer.request('thread/read', { threadId: id, includeTurns: true })).thread]) {
      assert.deepEqual(thread.turns.map(x => x.items.filter(i => i.type === 'userMessage' && i.clientId === 'c-steer').length), [1, 0]);
    }
  }
});

// A steer committed to T1 before message_user answered A, which Pi has just taken after that answer.
async function steeredAfterAnswer(t) {
  const s = await setup(t);
  const { rpc, client, id } = s;
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  s.t1 = (await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] })).turn.id;
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  const request = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : request(type, params);
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: s.t1, clientUserMessageId: 'c-steer', input: [{ type: 'text', text: 'u2' }] }), { turnId: s.t1 });
  rpc.message('a1', messageUserCall('m1', 'A'));
  rpc.message('r1', messageUserResult('m1', 'A'));
  rpc.user('u2', 'u2');
  const view = items => items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.text ?? i.content[0].text);
  // Each turn as live showed it, and as history has it, read again on another connection.
  s.shown = async () => {
    const live = [...new Set(client.records.filter(n => n.method === 'turn/started').map(n => n.params.turn.id))].map(turnId => view(client.completedItems(turnId)));
    const read = (await phone(s.protocol).turns(id, { sortDirection: 'asc' })).map(x => view(x.items));
    return { live, read };
  };
  return s;
}

// The turn the App steers into: the last that started and has not completed, as the App knows it.
const appTurn = client => {
  const done = new Set(client.records.filter(r => r.method === 'turn/completed').map(r => r.params.turn.id));
  return client.records.filter(r => r.method === 'turn/started').map(r => r.params.turn.id).findLast(id => !done.has(id));
};

test('steers and answers in turn: the turn each steer opens shows as Pi takes it, so the next steer, and its message, are in it, live and in history', async t => {
  const s = await steeredAfterAnswer(t);
  const { rpc, client, id, t1 } = s;
  const turns = [t1];
  // Each steer reaches Pi before its answer in the turn the last steer opened, and Pi takes it after that answer.
  for (const [k, said] of [[2, 'B'], [3, 'C'], [4, 'D']]) {
    // Taken after an answer, the steer opened the next turn, which the App already knows, before Pi says anything.
    const next = await waitFor(() => { const x = appTurn(client); return x && !turns.includes(x) ? x : undefined; }, `turn after s${k - 1}`);
    assert.equal(s.protocol.active.get(id).turn.id, next);
    turns.push(next);
    if (k < 4) assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: next, clientUserMessageId: `c-s${k}`, input: [{ type: 'text', text: `s${k}` }] }), { turnId: next });
    rpc.message(`a${k}`, messageUserCall(`m${k}`, said));
    rpc.message(`r${k}`, messageUserResult(`m${k}`, said));
    if (k < 4) rpc.user(`u${k + 1}`, `s${k}`);
  }
  rpc.answer('a9', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === turns.at(-1));
  const expected = [['u1', 'A', 'u2'], ['B', 's2'], ['C', 's3'], ['D']];
  const { live, read } = await s.shown();
  assert.deepEqual(live, expected);
  assert.deepEqual(read, expected);
  // Each message once, in the turn its steer named.
  for (const [k, turnId] of [['c-steer', t1], ['c-s2', turns[1]], ['c-s3', turns[2]]]) {
    assert.deepEqual(client.records.filter(r => r.method === 'item/completed' && r.params.item.type === 'userMessage' && r.params.item.clientId === k).map(r => r.params.turnId), [turnId], k);
  }
  const viewer = phone(s.protocol);
  const view = items => items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.text ?? i.content[0].text);
  for (const thread of [(await viewer.request('thread/resume', { threadId: id })).thread, (await viewer.request('thread/read', { threadId: id, includeTurns: true })).thread]) {
    assert.deepEqual(thread.turns.map(x => x.id), turns);
    assert.deepEqual(thread.turns.map(x => view(x.items)), expected);
  }
});

test('joining between steers and answers in turn: history as live had it, and what Pi says after the last steer opens the next turn', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-s1', itemId: 'u2', steer: true }, a2: { turnId: 't2' }, u3: { turnId: 't2', clientId: 'c-s2', itemId: 'u3', steer: true } };
  const { rpc, client, id, protocol } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'A'));
    rpc.user('u2', 's1');
    rpc.message('a2', messageUserCall('m2'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.user('u3', 's2');
  } });
  const view = items => items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.text ?? i.content[0].text);
  assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).map(x => [x.id, view(x.items)]), [['t1', ['Report', 'A', 's1']], ['t2', ['B', 's2']]]);
  rpc.message('a3', messageUserCall('m3'));
  rpc.message('r3', messageUserResult('m3', 'C'));
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed', params => !['t1', 't2'].includes(params.turn.id))).params;
  for (const c of [client, phone(protocol)]) {
    assert.deepEqual((await c.turns(id, { sortDirection: 'asc' })).map(x => [x.id, view(x.items)]), [['t1', ['Report', 'A', 's1']], ['t2', ['B', 's2']], [turn.id, ['C']]]);
  }
});

test('the turn a steer Pi took after message_user answered opens, as live, so in history, at once and later', async t => {
  // It opens and shows once Pi took the steer, before Pi says anything, so that what the user sends next is in it; where the
  // steer stays and where the turn starts are recorded before anything reads history, as a join after a restart would.
  {
    const s = await steeredAfterAnswer(t);
    const { rpc, client, id, t1 } = s;
    const t2 = s.protocol.active.get(id).turn.id;
    assert.notEqual(t2, t1);
    await client.notification('turn/started', params => params.turn.id === t2);
    await waitFor(() => s.protocol.meta.entries.u2, 'steer recorded');
    assert.deepEqual(s.protocol.meta.entries.u2, { turnId: t1, clientId: 'c-steer', itemId: s.protocol.meta.entries.u2.itemId, steer: true });
    rpc.message('a2', messageUserCall('m2', 'B'));
    await waitFor(() => s.protocol.meta.entries.a2, 'opening recorded');
    assert.equal(s.protocol.meta.entries.a2.turnId, t2);
    await waitFor(async () => JSON.parse(await readFile(join(s.protocol.stateDir, 'threads.json'), 'utf8')).entries?.a2?.turnId === t2, 'opening saved');
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2);
    assert.deepEqual(await s.shown(), { live: [['u1', 'A', 'u2'], ['B']], read: [['u1', 'A', 'u2'], ['B']] });
  }
  // A steer still waiting in Pi belongs to the turn that answered: the next opens once Pi has taken that one too.
  {
    const { rpc, client, id, protocol } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const t1 = (await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] })).turn.id;
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    const request = rpc.request.bind(rpc);
    rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : request(type, params);
    for (const k of ['c-steer', 'c-s2']) assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t1, clientUserMessageId: k, input: [{ type: 'text', text: k }] }), { turnId: t1 });
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));
    // Pi takes them one at a time: the first leaves the next turn waiting for the second.
    rpc.user('u2', 'c-steer');
    assert.equal(protocol.active.get(id).turn.id, t1);
    rpc.user('u3', 'c-s2');
    const t2 = protocol.active.get(id).turn.id;
    assert.notEqual(t2, t1);
    const view = items => items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.text ?? i.content[0].text);
    const s = { protocol, id, shown: async () => ({
      live: [...new Set(client.records.filter(n => n.method === 'turn/started').map(n => n.params.turn.id))].map(turnId => view(client.completedItems(turnId))),
      read: (await phone(protocol).turns(id, { sortDirection: 'asc' })).map(x => view(x.items)),
    }) };
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2);
    const { live, read } = await s.shown();
    assert.deepEqual(live, [['u1', 'A', 'c-steer', 'c-s2'], ['B']]);
    assert.deepEqual(read, live);
  }
  // A notice Pi shows next is in the turn the steer opened.
  {
    const s = await steeredAfterAnswer(t);
    const { rpc, client, id, t1 } = s;
    const t2 = s.protocol.active.get(id).turn.id;
    rpc.notice('n1', { customType: 'pi-agents', content: '<agent-message name="worker">\nDone\n</agent-message>' });
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2);
    const { live, read } = await s.shown();
    assert.deepEqual(live, [['u1', 'A', 'u2'], ['B']]);
    assert.deepEqual(read, live);
    // It shows nothing of its own here, and belongs to T2.
    assert.equal(s.protocol.meta.entries.n1?.turnId, t2);
    assert.deepEqual((await phone(s.protocol).turns(id, { sortDirection: 'asc' })).map(x => x.status), ['completed', 'completed']);
  }
  // What history shows first after the steer starts the turn there, under the ID live gave it: a hidden message of Pi's, or
  // a compaction; a turn that then answers nothing still shows, as live showed it.
  for (const first of ['hidden', 'compaction']) {
    const s = await steeredAfterAnswer(t);
    const { rpc, client, id, t1 } = s;
    const t2 = s.protocol.active.get(id).turn.id;
    if (first === 'hidden') rpc.message('h1', { role: 'custom', customType: 'hidden', content: 'x', display: false, timestamp: Date.now() });
    else {
      // Compacting right as the turn opens, before it read what came before it.
      rpc.emit({ type: 'compaction_start', reason: 'threshold' });
      const result = { summary: 'Earlier context', firstKeptEntryId: 'u1', tokensBefore: 100 };
      rpc.append({ type: 'compaction', id: 'c1', ...result });
      rpc.emit({ type: 'compaction_end', reason: 'threshold', result });
    }
    rpc.answer('a2', 'hidden text');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2);
    await waitFor(() => !s.protocol.active.has(id), 'settled');
    const read = await phone(s.protocol).turns(id, { sortDirection: 'asc' });
    assert.deepEqual(read.map(x => x.id), [t1, t2], first);
    if (first === 'compaction') assert.deepEqual(read[1].items.map(i => i.type), ['contextCompaction'], first);
  }
  // A stop before Pi says anything stops the turn the steer opened, which stays, empty and interrupted, live and in history.
  {
    const s = await steeredAfterAnswer(t);
    const { client, id, t1 } = s;
    const t2 = await waitFor(() => { const x = appTurn(client); return x !== t1 ? x : undefined; }, 'opened');
    await client.request('turn/interrupt', { threadId: id, turnId: t2 });
    await waitFor(() => !s.protocol.active.has(id), 'settled');
    const completed = client.records.filter(r => r.method === 'turn/completed').map(r => [r.params.turn.id, r.params.turn.status]);
    assert.deepEqual(completed, [[t1, 'completed'], [t2, 'interrupted']]);
    const read = await phone(s.protocol).turns(id, { sortDirection: 'asc' });
    assert.deepEqual(read.map(x => [x.id, x.status]), completed);
    assert.deepEqual(read[1].items, []);
  }
  // A stop the App sends for the turn the steer kept, before it learned of the next one, stops that one.
  {
    const s = await steeredAfterAnswer(t);
    const { rpc, client, id, t1 } = s;
    const t2 = s.protocol.active.get(id).turn.id;
    await client.request('turn/interrupt', { threadId: id, turnId: t1 });
    assert.ok(rpc.requests.includes('abort'));
    await waitFor(() => !s.protocol.active.has(id), 'settled');
    assert.deepEqual(client.records.filter(r => r.method === 'turn/completed').map(r => [r.params.turn.id, r.params.turn.status]), [[t1, 'completed'], [t2, 'interrupted']]);
  }
  // A stop whose pause fails to save stops nothing, and the turn goes on.
  {
    const s = await steeredAfterAnswer(t);
    const { rpc, client, id, t1 } = s;
    const t2 = s.protocol.active.get(id).turn.id;
    const save = s.protocol.saveMetadata.bind(s.protocol);
    s.protocol.saveMetadata = async (...args) => { if (s.protocol.meta.queues?.[id]?.paused) { s.protocol.saveMetadata = save; throw new Error('disk full'); } return save(...args); };
    assert.equal((await client.raw('turn/interrupt', { threadId: id, turnId: t2 })).error?.message, 'disk full');
    assert.equal(s.protocol.active.get(id).interruptRequested, false);
    assert.ok(!rpc.requests.includes('abort'));
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2);
    const { live, read } = await s.shown();
    assert.deepEqual(live, [['u1', 'A', 'u2'], ['B']]);
    assert.deepEqual(read, live);
  }
});

test('a stop for the turn a steer kept, once the App knows the turn it opened, is not that turn\'s', async t => {
  const s = await steeredAfterAnswer(t);
  const { client, id, t1 } = s;
  await waitFor(() => { const x = appTurn(client); return x !== t1 ? x : undefined; }, 'opened');
  assert.match((await client.raw('turn/interrupt', { threadId: id, turnId: t1 })).error?.message ?? '', /expected active turn id/);
});

test('input sent once a steer Pi took after message_user answered opened the next turn is in it, drawn once', async t => {
  for (const method of ['turn/steer', 'turn/start']) {
    const s = await steeredAfterAnswer(t);
    const { rpc, client, id, t1 } = s;
    const t2 = await waitFor(() => { const x = appTurn(client); return x !== t1 ? x : undefined; }, 'opened');
    const sent = method === 'turn/steer'
      ? await client.request('turn/steer', { threadId: id, expectedTurnId: t2, clientUserMessageId: 'c-s2', input: [{ type: 'text', text: 's2' }] })
      : (await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-s2', input: [{ type: 'text', text: 's2' }] })).turn;
    assert.equal(sent.turnId ?? sent.id, t2, method);
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.user('u3', 's2');
    rpc.message('a3', messageUserCall('m3', 'C'));
    rpc.message('r3', messageUserResult('m3', 'C'));
    rpc.answer('a4', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => ![t1, t2].includes(params.turn.id));
    // s2 is in the turn it was sent to, drawn once there; C, which answers it, opens the next.
    const { live, read } = await s.shown();
    assert.deepEqual(live, [['u1', 'A', 'u2'], ['B', 's2'], ['C']], method);
    assert.deepEqual(read, live, method);
    assert.deepEqual(client.records.filter(r => r.method === 'item/completed' && r.params.item.clientId === 'c-s2').map(r => r.params.turnId), [t2], method);
  }
});

test('the turn a steer Pi took after message_user answered completed is saved so, though an earlier save ends after it opened the next', async t => {
  const s = await steeredAfterAnswer(t);
  const { rpc, client, id, t1 } = s;
  const save = s.protocol.saveMetadata.bind(s.protocol);
  let held;
  s.protocol.saveMetadata = async (...args) => {
    if (held || !s.protocol.meta.entries.u2) return save(...args);
    await save(...args);
    held = true;
    // Pi starts its next message once the steer's place is written, before the save returns.
    rpc.emit({ type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
  };
  await waitFor(() => held && s.protocol.active.get(id)?.turn.id !== t1, 'opened');
  // Saved by the time T1 shows as completed, before anything else is.
  await client.notification('turn/completed', params => params.turn.id === t1);
  assert.equal(JSON.parse(await readFile(join(s.protocol.stateDir, 'threads.json'), 'utf8')).completedTurns?.[t1], true);
  rpc.message('a2', messageUserCall('m2', 'B'));
  rpc.message('r2', messageUserResult('m2', 'B'));
  rpc.answer('a3', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id !== t1);
  await waitFor(async () => JSON.parse(await readFile(join(s.protocol.stateDir, 'threads.json'), 'utf8')).completedTurns?.[t1] === true, 'saved');
});

test('the next turn a steer Pi took after message_user answered waits for is saved, though a save fails once', async t => {
  const s = await steeredAfterAnswer(t);
  const { rpc, client, id, t1 } = s;
  const save = s.protocol.saveMetadata.bind(s.protocol);
  let failed = false;
  s.protocol.saveMetadata = async (...args) => { if (!failed && s.protocol.meta.entries.a2) { failed = true; throw new Error('disk busy'); } return save(...args); };
  rpc.message('a2', messageUserCall('m2', 'B'));
  rpc.message('r2', messageUserResult('m2', 'B'));
  await waitFor(() => failed, 'failed once');
  const t2 = s.protocol.active.get(id).turn.id;
  rpc.answer('a3', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === t2);
  await waitFor(async () => JSON.parse(await readFile(join(s.protocol.stateDir, 'threads.json'), 'utf8')).entries?.a2?.turnId === t2, 'saved');
  assert.notEqual(t2, t1);
});

test('joining after a steer Pi took after message_user answered, once Pi started its next message, opens the next turn at its first update', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  const { rpc, client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.user('u2', 'And?');
  } });
  assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).map(x => x.id), ['t1']);
  const update = event => rpc.emit({ type: 'message_update', assistantMessageEvent: { contentIndex: 0, ...event } });
  update({ type: 'thinking_start' });
  update({ type: 'thinking_delta', delta: 'Thinking' });
  rpc.message('a3', { role: 'assistant', content: [{ type: 'thinking', thinking: 'Thinking' }, ...messageUserCall('m2').content], stopReason: 'toolUse', timestamp: Date.now() });
  rpc.message('r2', messageUserResult('m2', 'Second.'));
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed', params => params.turn.id !== 't1')).params;
  assert.deepEqual(client.records.filter(r => r.method === 'item/started' && r.params.item.type === 'reasoning').map(r => r.params.turnId), [turn.id]);
  const read = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(read.map(x => [x.id, x.items.filter(i => i.type === 'reasoning' || i.phase === 'final_answer').map(i => i.type)]), [['t1', ['agentMessage']], [turn.id, ['reasoning', 'agentMessage']]]);
});

test('joining after a steer Pi took after message_user answered, the turn what Pi says next opens shows, though it answers nothing', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  const { rpc, client, id, protocol } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.user('u2', 'And?');
  } });
  assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).map(x => x.id), ['t1']);
  rpc.answer('a3', 'hidden text');
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed', params => params.turn.id !== 't1')).params;
  assert.ok(client.records.some(r => r.method === 'turn/started' && r.params.turn.id === turn.id));
  await waitFor(() => !protocol.active.has(id), 'settled');
  for (const c of [client, phone(protocol)]) assert.deepEqual((await c.turns(id, { sortDirection: 'asc' })).map(x => x.id), ['t1', turn.id]);
});

test('joining after a steer Pi took after message_user answered, what comes next opens the next turn where history does', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  for (const next of ['hidden', 'hook-compaction']) {
    const { rpc, client, id, protocol } = await setup(t, { meta: { archives: {}, entries: structuredClone(entries), parents: {} }, running: rpc => {
      rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
      rpc.user('u1', 'Report');
      rpc.message('a1', messageUserCall('m1'));
      rpc.message('r1', messageUserResult('m1', 'First.'));
      rpc.user('u2', 'And?');
    } });
    assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).map(x => x.id), ['t1'], next);
    if (next === 'hidden') rpc.message('h1', { role: 'custom', customType: 'hidden', content: 'x', display: false, timestamp: Date.now() });
    else rpc.emit({ type: 'entry_appended', entry: rpc.append({ type: 'compaction', id: 'c1', summary: 'Earlier context', firstKeptEntryId: 'u1', tokensBefore: 100, fromHook: true }) });
    rpc.message('a3', messageUserCall('m2'));
    rpc.message('r2', messageUserResult('m2', 'Second.'));
    rpc.emit({ type: 'agent_settled' });
    const { turn } = (await client.notification('turn/completed', params => params.turn.id !== 't1')).params;
    await waitFor(() => !protocol.active.has(id), 'settled');
    const view = x => [x.id, x.items.filter(i => i.type === 'contextCompaction' || i.phase === 'final_answer').map(i => i.type)];
    const expected = [['t1', ['agentMessage']], [turn.id, next === 'hidden' ? ['agentMessage'] : ['contextCompaction', 'agentMessage']]];
    for (const c of [client, phone(protocol)]) assert.deepEqual((await c.turns(id, { sortDirection: 'asc' })).map(view), expected, next);
  }
});

test('joining again while the turn a steer opened runs, though it answered nothing yet, shows it', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true }, a2: { turnId: 't2' } };
  const { client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.user('u2', 'And?');
    rpc.answer('a2', 'hidden text');
  } });
  assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).map(x => x.id), ['t1', 't2']);
});

test('joining after a steer Pi took after message_user answered, a compaction Pi starts next opens the next turn, as history has it', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  const { rpc, client, id, protocol } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.user('u2', 'And?');
  } });
  assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).map(x => x.id), ['t1']);
  rpc.emit({ type: 'compaction_start', reason: 'threshold' });
  const opened = protocol.active.get(id);
  assert.notEqual(opened.turn.id, 't1');
  await waitFor(() => opened.priorEntries, 'read');
  const result = { summary: 'Earlier context', firstKeptEntryId: 'u1', tokensBefore: 100 };
  rpc.append({ type: 'compaction', id: 'c1', ...result });
  rpc.emit({ type: 'compaction_end', reason: 'threshold', result });
  rpc.message('a3', messageUserCall('m2'));
  rpc.message('r2', messageUserResult('m2', 'Second.'));
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === opened.turn.id);
  await waitFor(() => !protocol.active.has(id), 'settled');
  for (const c of [client, phone(protocol)]) {
    assert.deepEqual((await c.turns(id, { sortDirection: 'asc' })).map(x => [x.id, x.items.filter(i => i.type === 'contextCompaction' || i.phase === 'final_answer').map(i => i.type)]), [['t1', ['agentMessage']], [opened.turn.id, ['contextCompaction', 'agentMessage']]]);
  }
});

test('joining after a steer Pi took after message_user answered, and a compaction since, joins the turn that compaction opened', async t => {
  const entries = { u1: { turnId: 't1', clientId: 'c-start', itemId: 'u1' }, u2: { turnId: 't1', clientId: 'c-late', itemId: 'u2', steer: true } };
  const { rpc, client, id } = await setup(t, { meta: { archives: {}, entries, parents: {} }, running: rpc => {
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    rpc.user('u1', 'Report');
    rpc.message('a1', messageUserCall('m1'));
    rpc.message('r1', messageUserResult('m1', 'First.'));
    rpc.user('u2', 'And?');
    rpc.append({ type: 'compaction', id: 'c1', summary: 'Earlier context', firstKeptEntryId: 'u1', tokensBefore: 100 });
  } });
  // The compaction after the steer opened the next turn, as live would have; Remote joins that one.
  assert.deepEqual((await client.turns(id, { sortDirection: 'asc' })).map(x => x.id), ['t1', 'c1']);
  rpc.message('a3', messageUserCall('m2'));
  rpc.message('r2', messageUserResult('m2', 'Second.'));
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed', params => params.turn.id !== 't1')).params;
  assert.deepEqual(turn.items.map(i => [i.id, i.text]), [['m2', 'Second.']]);
  const read = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(read.map(x => [x.id, x.items.filter(i => i.phase === 'final_answer').map(i => i.id)]), [['t1', ['m1']], [turn.id, ['m2']]]);
});

test('a steer Pi takes after message_user answered stays in its turn, and the answers after it open the next, live, joined, and in history', async t => {
  // Pi may consume the steer mid-run or after a closing stop, and Remote may join after it: on a session where the steer
  // stays in the first turn (recorded now, or before the steer had a turn of its own), whose next answer then opens the
  // next turn; or on one recorded while it had a turn of its own (d5eb8a3), shown as recorded.
  for (const stop of [false, true]) for (const mode of ['live', 'joined', 'joined-before']) {
    const label = `stop: ${stop}, ${mode}`, joined = mode !== 'live';
    const before = rpc => {
      rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
      if (joined) rpc.user('u1', 'u1');
    };
    const answered = rpc => {
      rpc.message('a1', messageUserCall('m1', 'A1'));
      rpc.message('r1', messageUserResult('m1', 'A1'));
      rpc.message('a2', messageUserCall('m2', 'A2'));
      rpc.message('r2', messageUserResult('m2', 'A2'));
      if (stop) rpc.answer('a2s', 'Closing A');
      rpc.user('u2', 'Agent Team');
    };
    const steerTurn = mode === 'joined' ? 't2' : 't1';
    const { protocol, rpc, client, id } = await setup(t, joined ? {
      meta: { archives: {}, entries: { u1: { turnId: 't1', itemId: 'u1' }, u2: { turnId: steerTurn, itemId: 'u2', steer: true } }, parents: {} },
      running: rpc => { before(rpc); answered(rpc); },
    } : {});
    let first = 't1', last = steerTurn;
    if (!joined) {
      before(rpc);
      ({ turn: { id: first } } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] }));
      rpc.emit({ type: 'agent_start' });
      rpc.user('u1', 'u1');
      const origRequest = rpc.request.bind(rpc);
      rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : origRequest(type, params);
      assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: first, input: [{ type: 'text', text: 'Agent Team' }] }), { turnId: first }, label);
      answered(rpc);
    }
    // The steer stays in the first turn; the next one opened with it, or, after a join, at what Pi says next.
    if (mode === 'live') last = protocol.active.get(id).turn.id;
    else assert.equal(protocol.active.get(id)?.turn.id, mode === 'joined' ? last : first, label);
    rpc.message('a3', messageUserCall('m3', 'B1'));
    if (mode === 'joined-before') last = protocol.active.get(id).turn.id;
    assert.notEqual(last, first, label);
    rpc.message('r3', messageUserResult('m3', 'B1'));
    rpc.message('a4', messageUserCall('m4', 'B2'));
    rpc.message('r4', messageUserResult('m4', 'B2'));
    rpc.answer('a5', 'Closing B');
    rpc.emit({ type: 'agent_settled' });
    const { turn } = (await client.notification('turn/completed', params => params.turn.id === last)).params;
    const shown = items => items.filter(i => i.type === 'userMessage' || i.phase === 'final_answer').map(i => [i.type, i.text ?? i.content[0].text]);
    const answersA = [['userMessage', 'u1'], ['agentMessage', 'A1\n\nA2']], steer = ['userMessage', 'Agent Team'], answersB = ['agentMessage', 'B1\n\nB2'];
    const expected = mode === 'joined' ? [answersA, [steer, answersB]] : [[...answersA, steer], [answersB]];
    assert.deepEqual(turn.items.map(i => [i.id, i.text]), [['m3', 'B1\n\nB2']], label);
    if (!joined) {
      // Live order is the order items start in; each shows the text it last completed with.
      const liveOf = turnId => {
        const texts = new Map(client.completedItems(turnId).map(i => [i.id, i]));
        return shown(client.records.filter(r => r.method === 'item/started' && r.params.turnId === turnId).map(r => texts.get(r.params.item.id)));
      };
      assert.deepEqual([liveOf(first), liveOf(last)], expected, label);
    }
    const listed = await client.turns(id, { sortDirection: 'asc' });
    const read = (await client.request('thread/read', { threadId: id, includeTurns: true })).thread.turns;
    for (const list of [listed, read]) {
      assert.deepEqual(list.map(t => t.id), [first, last], label);
      assert.deepEqual(list.map(t => shown(t.items)), expected, label);
    }
  }
});

test('each steer Pi takes after message_user answered stays in its turn, and the answer to it opens the next', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  const origRequest = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : origRequest(type, params);
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 's1' }] }), { turnId: t1.id });
  rpc.message('a1', messageUserCall('m1', 'A'));
  rpc.message('r1', messageUserResult('m1', 'A'));
  // S1, queued before A, taken after it, stays in T1; T2 opens and shows at once, so the App steers into it.
  rpc.user('u-s1', 's1');
  const t2 = protocol.active.get(id).turn;
  assert.notEqual(t2.id, t1.id);
  await client.notification('turn/started', params => params.turn.id === t2.id);
  rpc.message('a2', messageUserCall('m2', 'B'));
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t2.id, input: [{ type: 'text', text: 's2' }] }), { turnId: t2.id });
  rpc.message('r2', messageUserResult('m2', 'B'));
  // S2, taken after B, stays in T2; T3 opens with it.
  rpc.user('u-s2', 's2');
  const t3 = protocol.active.get(id).turn;
  assert.ok(![t1.id, t2.id].includes(t3.id));
  rpc.message('a3', messageUserCall('m3', 'C'));
  rpc.message('r3', messageUserResult('m3', 'C'));
  rpc.answer('a4', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === t3.id);

  const shown = items => items.filter(i => i.type === 'userMessage' || i.phase === 'final_answer').map(i => i.text ?? i.content[0].text);
  const live = turnId => {
    const texts = new Map(client.completedItems(turnId).map(i => [i.id, i]));
    return shown(client.records.filter(r => r.method === 'item/started' && r.params.turnId === turnId).map(r => texts.get(r.params.item.id)));
  };
  const expected = [['u1', 'A', 's1'], ['B', 's2'], ['C']];
  assert.deepEqual([live(t1.id), live(t2.id), live(t3.id)], expected);
  for (const turnId of [t1.id, t2.id]) assert.ok(client.records.some(r => r.method === 'turn/completed' && r.params.turn.id === turnId), turnId);
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(turns.map(turn => [turn.id, turn.status, shown(turn.items)]), [[t1.id, 'completed', expected[0]], [t2.id, 'completed', expected[1]], [t3.id, 'completed', expected[2]]]);
});

test('Scenario X fallback turn/start ignores an external user arriving before the steer RPC is sent', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const { turn: t1 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  rpc.message('a1', messageUserCall('m1', 'A'));
  rpc.message('r1', messageUserResult('m1', 'A'));

  const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-phone', input: [{ type: 'text', text: 'from phone' }] });
  assert.equal(steerRes.error?.code, -32600);

  // An external user message and its reply arrive during startTurn's pre-send rpc.refresh(), before steer is sent.
  const origRequest = rpc.request.bind(rpc);
  let stateCalls = 0;
  rpc.request = async (type, params) => {
    const res = await origRequest(type, params);
    if (type === 'get_state' && ++stateCalls === 2) {
      rpc.user('u-ext', 'from terminal');
      rpc.message('a-ext', messageUserCall('m-ext', 'Ext reply'));
      rpc.message('r-ext', messageUserResult('m-ext', 'Ext reply'));
    }
    return res;
  };
  const { turn: t2 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-phone', input: [{ type: 'text', text: 'from phone' }] });

  // Now Pi consumes the phone's steered message.
  rpc.user('u-phone', 'from phone');
  rpc.message('a2', messageUserCall('m2', 'Phone reply'));
  rpc.message('r2', messageUserResult('m2', 'Phone reply'));
  rpc.answer('a3', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === t2.id);

  assert.equal(protocol.meta.entries['u-ext'], undefined);
  assert.equal(protocol.meta.entries['u-phone']?.turnId, t2.id);
  assert.equal(protocol.meta.entries['u-phone']?.clientId, 'c-phone');
  // m-ext must not have been appended to T1 after u-ext arrived.
  assert.deepEqual(
    client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t1.id && r.params.item.phase === 'final_answer').map(r => [r.params.item.id, r.params.item.text]),
    [['m1', 'A']],
  );
  const t2Users = client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t2.id && r.params.item.type === 'userMessage').map(r => [r.params.item.content[0].text, r.params.item.clientId]);
  assert.deepEqual(t2Users, [['from phone', 'c-phone']]);
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(
    turns.map(turn => [turn.id, turn.status, turn.items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId]), turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
    [
      [t1.id, 'completed', [['u1', 'c-u1']], [['m1', 'A']]],
      ['u-ext', 'completed', [['from terminal', null]], [['m-ext', 'Ext reply']]],
      [t2.id, 'completed', [['from phone', 'c-phone']], [['m2', 'Phone reply']]],
    ],
  );
});

test('Scenario X window isolates compaction_start from T2, updates T1 in place on late message_user, and keeps T1 completed on process_exit', async t => {
  // Part A: compaction_start/end and late message_user(B)/(C) in steerSplits + awaitingSteerUser window.
  {
    const { rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);
    // Late message_user(B) during steerSplits gap updates T1's m1 in place.
    rpc.message('a1b', messageUserCall('m1b', 'B'));
    rpc.message('r1b', messageUserResult('m1b', 'B'));

    const { turn: t2 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
    // Compaction and another late message_user(C) before u2 arrive during T2.awaitingSteerUser.
    rpc.emit({ type: 'compaction_start' });
    rpc.emit({ type: 'compaction_end', result: { summary: 's', firstKeptEntryId: 'u1' } });
    rpc.message('a1c', messageUserCall('m1c', 'C'));
    rpc.message('r1c', messageUserResult('m1c', 'C'));

    rpc.user('u2', 'u2');
    rpc.message('a2', messageUserCall('m2', 'D'));
    rpc.message('r2', messageUserResult('m2', 'D'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2.id);

    // T2 must not have received an orphaned contextCompaction item.
    assert.deepEqual(client.records.filter(r => r.params?.turnId === t2.id && r.params?.item?.type === 'contextCompaction'), []);
    // T1 received in-place updates A -> A\n\nB -> A\n\nB\n\nC under m1.
    assert.deepEqual(
      client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t1.id && r.params.item.phase === 'final_answer').map(r => [r.params.item.id, r.params.item.text]),
      [['m1', 'A'], ['m1', 'A\n\nB'], ['m1', 'A\n\nB\n\nC']],
    );
    const turns = await client.turns(id, { sortDirection: 'asc' });
    assert.deepEqual(
      turns.map(turn => [turn.id, turn.status, turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
      [
        [t1.id, 'completed', [['m1', 'A\n\nB\n\nC']]],
        [t2.id, 'completed', [['m2', 'D']]],
      ],
    );
  }
  // Part B: process_exit with no new user keeps live-completed T1 as completed in history (never interrupted).
  {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));
    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);
    // Persist the session JSONL as Pi has it on disk, then emit process_exit before any u2/stop.
    const header = { type: 'session', version: 3, id, cwd: rpc.cwd, timestamp: new Date().toISOString() };
    await writeFile(rpc.sessionFile, [header, ...rpc.entries].map(e => JSON.stringify(e)).join('\n') + '\n');
    rpc.emit({ type: 'process_exit', code: 1 });
    assert.equal(protocol.steerSplits.size, 0);
    const turns = await client.turns(id, { sortDirection: 'asc' });
    assert.deepEqual(turns.map(turn => [turn.id, turn.status, turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]), [
      [t1.id, 'completed', [['m1', 'A']]],
    ]);
  }
});

test('durable queue resumes when agent_settled or process_exit clears steerSplits without a fallback turn/start', async t => {
  for (const trigger of ['agent_settled', 'process_exit']) {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));
    await client.request('thread/queue/add', { threadId: id, clientUserMessageId: 'c-q1', input: [{ type: 'text', text: 'queued-msg' }] });

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);
    assert.equal(protocol.steerSplits.has(id), true);
    // Queue must not dispatch while Pi is still streaming under steerSplits.
    assert.equal(protocol.meta.queues[id]?.items.length, 1);

    if (trigger === 'agent_settled') {
      rpc.answer('a1-done', 'Done');
      rpc.emit({ type: 'agent_settled' });
    } else {
      const header = { type: 'session', version: 3, id, cwd: rpc.cwd, timestamp: new Date().toISOString() };
      await writeFile(rpc.sessionFile, [header, ...rpc.entries].map(e => JSON.stringify(e)).join('\n') + '\n');
      rpc.state.isStreaming = false;
      rpc.emit({ type: 'process_exit', code: 1 });
    }

    await waitFor(() => protocol.meta.queues[id]?.items.length === 0, 2000);
    assert.equal(protocol.steerSplits.size, 0);
    assert.ok(protocol.active.has(id), `trigger: ${trigger}`);
  }
});

test('a second turn/steer after message_user does not close T1 while an earlier committed steer is still unconsumed, and both stay in T1 when Pi takes them', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const { turn: t1 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  const origRequest = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : origRequest(type, params);

  // S1 commits to T1 before message_user runs, and has not been consumed by Pi yet.
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-s1', input: [{ type: 'text', text: 's1' }] }), { turnId: t1.id });
  rpc.message('a1', messageUserCall('m1', 'A'));
  rpc.message('r1', messageUserResult('m1', 'A'));

  // S2 arrives while S1 is still unconsumed: T1 must remain open so S1 keeps its T1 ownership and clientId.
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-s2', input: [{ type: 'text', text: 's2' }] }), { turnId: t1.id });
  assert.equal(protocol.active.get(id)?.turn.id, t1.id);
  assert.equal(protocol.steerSplits.size, 0);

  // Pi takes S1 and S2 after A: both stay in T1, and the answer to them opens T2.
  rpc.user('u-s1', 's1');
  rpc.user('u-s2', 's2');
  rpc.message('a2', messageUserCall('m2', 'B'));
  rpc.message('r2', messageUserResult('m2', 'B'));
  rpc.answer('a3', 'Done');
  rpc.emit({ type: 'agent_settled' });
  const { turn } = (await client.notification('turn/completed', params => params.turn.id === t1.id)).params;
  const t2 = (await client.notification('turn/started', params => params.turn.id !== t1.id)).params.turn;
  const { turn: second } = (await client.notification('turn/completed', params => params.turn.id === t2.id)).params;
  assert.deepEqual(turn.items.map(i => [i.id, i.text]), [['m1', 'A']]);
  assert.deepEqual(second.items.map(i => [i.id, i.text]), [['m2', 'B']]);
  for (const [entry, clientId] of [['u-s1', 'c-s1'], ['u-s2', 'c-s2']]) {
    assert.equal(protocol.meta.entries[entry]?.turnId, t1.id, entry);
    assert.equal(protocol.meta.entries[entry]?.clientId, clientId, entry);
  }
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(turns.map(x => x.id), [t1.id, t2.id]);
  assert.deepEqual(turns.map(x => x.items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId])), [[['u1', 'c-u1'], ['s1', 'c-s1'], ['s2', 'c-s2']], []]);
  assert.deepEqual(turns.map(x => x.items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.text ?? i.content[0].text)), [['u1', 'A', 's1', 's2'], ['B']]);
});

test('compaction_start during steerSplits gap preserves the split, updates T1 on late message_user, and allows fallback turn/start', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  rpc.message('a1', messageUserCall('m1', 'A'));
  rpc.message('r1', messageUserResult('m1', 'A'));

  const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
  assert.equal(steerRes.error?.code, -32600);
  assert.equal(protocol.steerSplits.has(id), true);

  // Compaction and a late message_user(B) arrive during the steerSplits gap before fallback turn/start.
  rpc.emit({ type: 'compaction_start' });
  rpc.emit({ type: 'compaction_end', result: { summary: 's', firstKeptEntryId: 'u1' } });
  assert.equal(protocol.steerSplits.has(id), true);
  assert.equal(protocol.active.has(id), false);
  rpc.message('a1b', messageUserCall('m1b', 'B'));
  rpc.message('r1b', messageUserResult('m1b', 'B'));

  // Fallback turn/start must succeed and steer Pi into T2.
  const { turn: t2 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
  assert.notEqual(t2.id, t1.id);
  rpc.user('u2', 'u2');
  rpc.message('a2', messageUserCall('m2', 'C'));
  rpc.message('r2', messageUserResult('m2', 'C'));
  rpc.answer('a3', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === t2.id);

  assert.deepEqual(
    client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t1.id && r.params.item.phase === 'final_answer').map(r => [r.params.item.id, r.params.item.text]),
    [['m1', 'A'], ['m1', 'A\n\nB']],
  );
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(
    turns.map(turn => [turn.id, turn.status, turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
    [
      [t1.id, 'completed', [['m1', 'A\n\nB']]],
      [t2.id, 'completed', [['m2', 'C']]],
    ],
  );
});

test('Scenario X fallback turn/start binds T2 with queued follow-up and with template-expanded user text', async t => {
  // Part A: low-priority follow-up already queued (pendingMessageCount > 0) does not skip phone steer.
  {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-phone', input: [{ type: 'text', text: 'urgent steer' }] });
    assert.equal(steerRes.error?.code, -32600);

    // Lower-priority followUp is queued in Pi (pendingMessageCount === 1); steer still runs ahead of it.
    rpc.state.pendingMessageCount = 1;
    const { turn: t2 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-phone', input: [{ type: 'text', text: 'urgent steer' }] });
    rpc.user('u2', 'urgent steer');
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Done');
    rpc.emit({ type: 'agent_settled' });
    const { turn: t2Done } = (await client.notification('turn/completed', params => params.turn.id === t2.id)).params;
    assert.deepEqual(t2Done.items.map(i => [i.id, i.text]), [['m2', 'B']]);
    assert.equal(protocol.meta.entries.u2?.turnId, t2.id);
    assert.equal(protocol.meta.entries.u2?.clientId, 'c-phone');
    const t2Live = client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t2.id && r.params.item.phase === 'final_answer').map(r => [r.params.item.id, r.params.item.text]);
    assert.deepEqual(t2Live, [['m2', 'B']]);
  }
  // Part B: Pi expands a /skill or prompt template so emitted user text differs from raw input; T2 still binds and streams live.
  {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-tpl', input: [{ type: 'text', text: '/review src/index.ts' }] });
    assert.equal(steerRes.error?.code, -32600);
    const { turn: t2 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-tpl', input: [{ type: 'text', text: '/review src/index.ts' }] });

    // Pi expands the prompt template before emitting message_end(user).
    rpc.user('u2', 'Expanded review template for src/index.ts');
    rpc.message('a2', messageUserCall('m2', 'Review done'));
    rpc.message('r2', messageUserResult('m2', 'Review done'));
    rpc.answer('a3', 'Closing');
    rpc.emit({ type: 'agent_settled' });
    const { turn: t2Done } = (await client.notification('turn/completed', params => params.turn.id === t2.id)).params;
    assert.deepEqual(t2Done.items.map(i => [i.id, i.text]), [['m2', 'Review done']]);
    assert.equal(protocol.meta.entries.u2?.turnId, t2.id);
    assert.equal(protocol.meta.entries.u2?.clientId, 'c-tpl');
    const t2Live = client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t2.id && r.params.item.phase === 'final_answer').map(r => [r.params.item.id, r.params.item.text]);
    assert.deepEqual(t2Live, [['m2', 'Review done']]);
    const turns = await client.turns(id, { sortDirection: 'asc' });
    assert.deepEqual(
      turns.map(turn => [turn.id, turn.status, turn.items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId]), turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
      [
        [t1.id, 'completed', [['u1', 'c-u1']], [['m1', 'A']]],
        [t2.id, 'completed', [['Expanded review template for src/index.ts', 'c-tpl']], [['m2', 'Review done']]],
      ],
    );
  }
});

test('in-flight T1 tool completes under T1 across steerSplits and awaitingSteerUser windows', async t => {
  const { rpc, client, id } = await setup(t);
  rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
  const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  rpc.message('a1', {
    role: 'assistant',
    content: [
      { type: 'toolCall', id: 'm1', name: 'message_user', arguments: { text: 'A' } },
      { type: 'toolCall', id: 'bash1', name: 'bash', arguments: { command: 'echo ok' } },
    ],
    stopReason: 'toolUse',
    timestamp: Date.now(),
  });
  rpc.message('r1', messageUserResult('m1', 'A'));
  rpc.emit({ type: 'tool_execution_start', toolCallId: 'bash1', toolName: 'bash', args: { command: 'echo ok' } });

  // turn/steer closes T1 while bash1 is still running.
  const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
  assert.equal(steerRes.error?.code, -32600);

  // Output update arrives during steerSplits gap; completion arrives during T2.awaitingSteerUser.
  rpc.emit({ type: 'tool_execution_update', toolCallId: 'bash1', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'o' }] } });
  const { turn: t2 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
  rpc.emit({ type: 'tool_execution_end', toolCallId: 'bash1', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok\n' }], details: { exitCode: 0 } }, isError: false });
  rpc.message('r-bash1', { role: 'toolResult', toolCallId: 'bash1', toolName: 'bash', content: [{ type: 'text', text: 'ok\n' }], details: { exitCode: 0 }, isError: false, timestamp: Date.now() });

  rpc.user('u2', 'u2');
  rpc.message('a2', messageUserCall('m2', 'B'));
  rpc.message('r2', messageUserResult('m2', 'B'));
  rpc.answer('a3', 'Closing');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === t2.id);

  const deltas = client.records.filter(r => r.method === 'item/commandExecution/outputDelta' && r.params.itemId === 'bash1').map(r => [r.params.turnId, r.params.delta]);
  assert.deepEqual(deltas, [[t1.id, 'o'], [t1.id, 'k\n']]);
  const completedBash = client.records.find(r => r.method === 'item/completed' && r.params.item.id === 'bash1');
  assert.equal(completedBash?.params.turnId, t1.id);
  assert.equal(completedBash?.params.item.status, 'completed');
  assert.equal(completedBash?.params.item.aggregatedOutput, 'ok\n');
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(
    turns.map(turn => [turn.id, turn.status, turn.items.filter(i => i.phase === 'final_answer').map(i => [i.id, i.text])]),
    [
      [t1.id, 'completed', [['m1', 'A']]],
      [t2.id, 'completed', [['m2', 'B']]],
    ],
  );
  assert.equal(turns[0].items.find(i => i.id === 'bash1')?.status, 'completed');
});

test('split window handles sequential tool_execution_start and fails started split tools on process_exit', async t => {
  // Part A: sequential tool starting during steerSplits completes under T1 during awaitingSteerUser.
  {
    const { rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'm1', name: 'message_user', arguments: { text: 'A' } },
        { type: 'toolCall', id: 'bash2', name: 'bash', arguments: { command: 'echo seq' } },
      ],
      stopReason: 'toolUse',
      timestamp: Date.now(),
    });
    rpc.message('r1', messageUserResult('m1', 'A'));

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);

    // bash2 starts AFTER T1 closed, inside steerSplits gap, then finishes inside T2.awaitingSteerUser.
    rpc.emit({ type: 'tool_execution_start', toolCallId: 'bash2', toolName: 'bash', args: { command: 'echo seq' } });
    const { turn: t2 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
    rpc.emit({ type: 'tool_execution_end', toolCallId: 'bash2', toolName: 'bash', result: { content: [{ type: 'text', text: 'seq\n' }], details: { exitCode: 0 } }, isError: false });
    rpc.message('r-bash2', { role: 'toolResult', toolCallId: 'bash2', toolName: 'bash', content: [{ type: 'text', text: 'seq\n' }], details: { exitCode: 0 }, isError: false, timestamp: Date.now() });
    rpc.user('u2', 'u2');
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Done');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2.id);

    assert.equal(client.records.find(r => r.method === 'item/started' && r.params.item.id === 'bash2')?.params.turnId, t1.id);
    const doneBash2 = client.records.find(r => r.method === 'item/completed' && r.params.item.id === 'bash2');
    assert.equal(doneBash2?.params.turnId, t1.id);
    assert.equal(doneBash2?.params.item.status, 'completed');
    assert.equal(doneBash2?.params.item.aggregatedOutput, 'seq\n');
  }
  // Part B: process_exit during steerSplits and during T2.awaitingSteerUser fails started split tools under T1.
  for (const afterStart of [false, true]) {
    const { rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'm1', name: 'message_user', arguments: { text: 'A' } },
        { type: 'toolCall', id: 'bash-exit', name: 'bash', arguments: { command: 'sleep 10' } },
      ],
      stopReason: 'toolUse',
      timestamp: Date.now(),
    });
    rpc.message('r1', messageUserResult('m1', 'A'));
    rpc.emit({ type: 'tool_execution_start', toolCallId: 'bash-exit', toolName: 'bash', args: { command: 'sleep 10' } });

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);
    if (afterStart) await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
    const header = { type: 'session', version: 3, id, cwd: rpc.cwd, timestamp: new Date().toISOString() };
    await writeFile(rpc.sessionFile, [header, ...rpc.entries].map(e => JSON.stringify(e)).join('\n') + '\n');
    rpc.emit({ type: 'process_exit', code: 1 });

    const failedBash = client.records.find(r => r.method === 'item/completed' && r.params.item.id === 'bash-exit');
    assert.equal(failedBash?.params.turnId, t1.id, `afterStart: ${afterStart}`);
    assert.equal(failedBash?.params.item.status, 'failed', `afterStart: ${afterStart}`);
    // History read after process_exit must also converge uncompleted T1 tool items to failed.
    const turns = await client.turns(id, { sortDirection: 'asc' });
    assert.equal(turns[0].id, t1.id, `afterStart: ${afterStart}`);
    assert.equal(turns[0].status, 'completed', `afterStart: ${afterStart}`);
    assert.equal(turns[0].items.find(i => i.id === 'bash-exit')?.status, 'failed', `afterStart: ${afterStart}`);
  }
  // Part C: failed or invalid message_user in split window emits tool card under T1 matching history.
  {
    const { rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);

    // Failed message_user arrives during steerSplits gap; invalid non-string arrives during awaitingSteerUser.
    rpc.message('a1-fail', messageUserCall('m-fail', 'oops'));
    rpc.message('r1-fail', { role: 'toolResult', toolCallId: 'm-fail', toolName: 'message_user', content: [{ type: 'text', text: 'boom' }], isError: true, timestamp: Date.now() });
    const { turn: t2 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
    rpc.message('a1-bad', { role: 'assistant', content: [{ type: 'toolCall', id: 'm-bad', name: 'message_user', arguments: { text: 123 } }], stopReason: 'toolUse', timestamp: Date.now() });
    rpc.message('r1-bad', { role: 'toolResult', toolCallId: 'm-bad', toolName: 'message_user', content: [{ type: 'text', text: 'bad' }], details: { toUser: { text: 123 } }, isError: false, timestamp: Date.now() });

    rpc.user('u2', 'u2');
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Done');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2.id);

    for (const [cid, expectedArgs] of [['m-fail', { text: 'oops' }], ['m-bad', { text: 123 }]]) {
      const started = client.records.find(r => r.method === 'item/started' && r.params.item.id === cid);
      const completed = client.records.find(r => r.method === 'item/completed' && r.params.item.id === cid);
      assert.equal(started?.params.turnId, t1.id);
      assert.equal(completed?.params.turnId, t1.id);
      assert.equal(completed?.params.item.type, 'dynamicToolCall');
      assert.deepEqual(completed?.params.item.arguments, expectedArgs);
    }
    const turns = await client.turns(id, { sortDirection: 'asc' });
    assert.deepEqual(
      turns[0].items.filter(i => ['m-fail', 'm-bad'].includes(i.id)).map(i => [i.id, i.type, i.arguments]),
      [['m-fail', 'dynamicToolCall', { text: 'oops' }], ['m-bad', 'dynamicToolCall', { text: 123 }]],
    );
  }
  // Part D: visible custom notices arriving during steerSplits and awaitingSteerUser emit under T1 matching history.
  {
    const { rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 });
    const { turn: t1 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u1' }] });
    rpc.emit({ type: 'agent_start' });
    rpc.user('u1', 'u1');
    rpc.message('a1', messageUserCall('m1', 'A'));
    rpc.message('r1', messageUserResult('m1', 'A'));

    const steerRes = await client.raw('turn/steer', { threadId: id, expectedTurnId: t1.id, input: [{ type: 'text', text: 'u2' }] });
    assert.equal(steerRes.error?.code, -32600);

    rpc.notice('n-gap', { customType: 'ext-note', content: 'Gap notice' });
    const { turn: t2 } = await client.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'u2' }] });
    rpc.notice('n-wait', { customType: 'ext-note', content: 'Wait notice' });

    rpc.user('u2', 'u2');
    rpc.message('a2', messageUserCall('m2', 'B'));
    rpc.message('r2', messageUserResult('m2', 'B'));
    rpc.answer('a3', 'Done');
    rpc.emit({ type: 'agent_settled' });
    await client.notification('turn/completed', params => params.turn.id === t2.id);

    const liveNotices = client.records.filter(r => r.method === 'item/completed' && r.params.turnId === t1.id && r.params.item.phase === 'commentary' && /notice/.test(r.params.item.text)).map(r => r.params.item.text);
    assert.deepEqual(liveNotices, ['Gap notice', 'Wait notice']);
    const turns = await client.turns(id, { sortDirection: 'asc' });
    const histNotices = turns[0].items.filter(i => i.phase === 'commentary' && /notice/.test(i.text)).map(i => i.text);
    assert.deepEqual(histNotices, liveNotices);
  }
});

test('without message_user, a steer queued before a plain answer and taken after it stays in its turn, as in Codex', async t => {
  const { protocol, rpc, client, id } = await setup(t);
  const { turn: t1 } = await client.request('turn/start', { threadId: id, clientUserMessageId: 'c-u1', input: [{ type: 'text', text: 'u1' }] });
  rpc.emit({ type: 'agent_start' });
  rpc.user('u1', 'u1');
  const origRequest = rpc.request.bind(rpc);
  rpc.request = async (type, params) => type === 'steer' ? { disposition: 'queued' } : origRequest(type, params);
  assert.deepEqual(await client.request('turn/steer', { threadId: id, expectedTurnId: t1.id, clientUserMessageId: 'c-s1', input: [{ type: 'text', text: 's1' }] }), { turnId: t1.id });
  rpc.answer('a1', 'A');
  rpc.user('u-s1', 's1');
  rpc.answer('a2', 'B');
  rpc.emit({ type: 'agent_settled' });
  await client.notification('turn/completed', params => params.turn.id === t1.id);
  assert.ok(!client.records.some(r => r.method === 'turn/started' && r.params.turn.id !== t1.id));
  assert.equal(protocol.meta.entries['u-s1']?.turnId, t1.id);
  const turns = await client.turns(id, { sortDirection: 'asc' });
  assert.deepEqual(turns.map(x => x.id), [t1.id]);
  assert.deepEqual(turns[0].items.filter(i => i.type === 'userMessage').map(i => [i.content[0].text, i.clientId]), [['u1', 'c-u1'], ['s1', 'c-s1']]);
});

test('items, with images or without, go through one command, and a Pi without it is told which side runs older code', async t => {
  const text = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'context' }] }];
  // A visualization's follow-up with an image, as the App sends it.
  const image = [
    { type: 'function_call', call_id: 'call_1', name: 'untrusted_input', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: JSON.stringify({ kind: 'message', source: 'visualization', text: 'June' }) }, { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' }] },
  ];
  for (const items of [text, image]) {
    const { protocol, rpc, client, id } = await setup(t);
    rpc.message('s1', { role: 'system', content: '', timestamp: 0 });
    await writeFile(rpc.sessionFile, rpc.entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    protocol.catalog.get(id).path = rpc.sessionFile;
    const sent = [];
    const request = rpc.request.bind(rpc);
    rpc.request = async (type, params) => {
      if (type !== 'prompt') return request(type, params);
      const at = params.message.indexOf(' ');
      sent.push([params.message.slice(0, at), JSON.parse(params.message.slice(at + 1))]);
      return { disposition: 'handled' };
    };
    // The commands of the code before, which would keep only the text of these.
    rpc.commands = [{ name: 'codex-remote-inject', source: 'extension' }, { name: 'codex-remote-inject-content', source: 'extension' }];
    const lines = [];
    protocol.onResponse = (req, err, res) => lines.push(responseLine(req, err, res).replace(/^\S+ /, ''));
    protocol.code = { running: 'a', current: async () => 'a' };
    const refused = await client.raw('thread/inject_items', { threadId: id, items });
    assert.deepEqual([refused.error?.code, refused.error?.message], [-32602, 'This session started before a Codex Remote update. Restart it in Pi, then try again.']);
    // A daemon behind the code on disk is the older side, which hands over to it once idle.
    protocol.code = { running: 'a', current: async () => 'b', update: async () => true };
    assert.equal((await client.raw('thread/inject_items', { threadId: id, items })).error?.message, 'Codex Remote is updating. Try again shortly.');
    // The log says which, by the fixed text alone.
    assert.deepEqual(lines.filter(l => l.startsWith('thread/inject_items')).map(l => l.replace(/ thread:\S+/, '')), [
      'thread/inject_items error:-32602 This session started before a Codex Remote update. Restart it in Pi, then try again.',
      'thread/inject_items error:-32602 Codex Remote is updating. Try again shortly.',
    ]);
    delete protocol.code;
    protocol.onResponse = () => {};
    assert.deepEqual(sent, []);
    rpc.commands = [{ name: 'codex-remote-add-items', source: 'extension' }];
    rpc.emit({ type: 'agent_start' });
    t.mock.method(console, 'error', () => {});
    assert.deepEqual(await client.request('thread/inject_items', { threadId: id, items }), {});
    const [[name, { operationId, ...args }]] = sent;
    assert.equal(name, '/codex-remote-add-items');
    assert.equal(typeof operationId, 'string');
    assert.deepEqual(args, { threadId: id, content: injectedContent(items) });
    rpc.emit({ type: 'agent_settled' });
    t.mock.restoreAll();
  }
});

test('Codex Remote registers one item command, which adds the items it gets, images included', async () => {
  const { registerInjectCommand } = await import('../src/inject-command.mjs');
  const commands = new Map(), sent = [];
  registerInjectCommand({ registerCommand: (name, options) => commands.set(name, options), sendMessage: (...args) => sent.push(args) });
  assert.deepEqual([...commands.keys()], ['codex-remote-add-items']);
  assert.equal(commands.get('codex-remote-add-items').description, 'Internal step of Codex Remote item additions; not for direct use');
  const content = [{ type: 'text', text: 'a' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }];
  await commands.get('codex-remote-add-items').handler(JSON.stringify({ operationId: 'op', threadId: 's', content }), { sessionManager: { getSessionId: () => 's' } });
  assert.deepEqual(sent, [[{ customType: 'codex-remote.injected', content, display: false, details: { operationId: 'op' } }, { triggerTurn: false }]]);
});

test('a thread that cannot take another model or thinking effort says why', async t => {
  const { protocol, rpc, trash, client, id, agents } = await setup(t, { children: 1 });
  const change = async (threadId, params = { model: `${rpc.state.model?.provider ?? 'p'}/other` }) => {
    const { error } = await client.raw('thread/resume', { threadId, ...params });
    assert.equal(error?.code, -32602);
    return error.message;
  };
  protocol.sessions.hosted = undefined;
  protocol.loaded.delete(id);
  // Open in a Pi on its own.
  trash.open = true;
  assert.equal(await change(id), 'This session is open in Pi (PID 1). Quit it there before changing its model or thinking effort.');
  // A thinking effort alone, alike.
  assert.equal(await change(id, { effort: 'high' }), 'This session is open in Pi (PID 1). Quit it there before changing its model or thinking effort.');
  // Pi's processes could not be read: that says it.
  const check = trash.assertSessionNotOpen;
  trash.assertSessionNotOpen = async () => { throw new Error('Cannot check whether Pi has this session open. Try again shortly.'); };
  assert.equal(await change(id), 'Cannot check whether Pi has this session open. Try again shortly.');
  trash.assertSessionNotOpen = check;
  trash.open = false;
  protocol.meta.owned = {};
  assert.equal(await change(id), 'This session was created outside Codex Remote. Send a message to take it over before changing its model or thinking effort.');
  assert.equal(await change(agents[0].id), 'Subagent sessions are read-only in Codex Remote. Manage this one from its parent session.');
});
