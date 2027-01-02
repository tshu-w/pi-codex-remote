import "./isolated.mjs";
// Steered input and notices from extensions such as pi-exec and pi-agents, in history and live.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { projectHistory, projectTurns, runningAgents, searchableText } from '../src/history.mjs';
import { noticeItems } from '../src/items.mjs';
import { Protocol } from '../src/protocol.mjs';
import { model, setup, waitFor } from './harness.mjs';

const timestamp = new Date(0).toISOString();
const user = (id, content) => ({ type: 'message', id, timestamp, message: { role: 'user', content } });
const assistant = (id, stopReason, content) => ({ type: 'message', id, timestamp, message: { role: 'assistant', stopReason, content } });
const text = value => ({ type: 'text', text: value });
const call = id => ({ type: 'toolCall', id, name: 'bash', arguments: { command: 'true' } });
const result = id => ({ type: 'message', id: `r-${id}`, timestamp, message: { role: 'toolResult', toolCallId: id, toolName: 'bash', content: [text('ok')], isError: false } });
const notice = (id, content, customType = 'pi-agents', details) => ({ type: 'custom_message', id, timestamp, customType, content, display: true, details });
const bashResult = (id, status, output) => notice(id, `<bash-result pgid="7" status="${status}">\nCommand: make\nWall time 2.0 seconds\nOutput:\n\n${output}\n</bash-result>`, 'bash-result', { pgid: 7, command: 'make\ncheck', status, seconds: 2 });
// Pi links each entry to the previous one on the branch.
const chain = entries => entries.map((entry, index) => ({ ...entry, parentId: entries[index - 1]?.id ?? null }));
const view = turns => turns.map(turn => [turn.id, turn.status, turn.items.map(item => item.type === 'agentMessage' ? `${item.id}:${item.phase}` : item.id)]);
const agentResult = (name, status, body) => `<agent-result name="${name}" id="0${name}" status="${status}">\n${body}\n</agent-result>`;
// pi-agents records each Agent it starts, and its notices carry their results.
const spawned = name => ({ type: 'custom', id: `s-${name}`, timestamp, customType: 'pi-agents-agent', data: { id: `0${name}-full`, name } });
const told = (id, value, { isError = false, intro } = {}) => [
  assistant(`a-${id}`, 'toolUse', [...(intro ? [text(intro)] : []), { type: 'toolCall', id, name: 'message_user', arguments: { text: value } }]),
  { type: 'message', id: `r-${id}`, timestamp, message: { role: 'toolResult', toolCallId: id, toolName: 'message_user', content: [text(isError ? 'failed' : 'Message sent.')], details: isError ? undefined : { toUser: { text: value } }, isError } },
];
const results = (id, ...values) => notice(id, values.map(([name, status, body]) => agentResult(name, status, body)).join('\n\n'), 'pi-agents',
  { delivery: 'steer', results: values.map(([name, status, body]) => ({ name, id: `0${name}`, status, body })) });
const programResults = (id, ...values) => notice(id,
  values.map(([pid, status, body, extra = {}]) => {
    const seconds = 'seconds' in extra ? extra.seconds : 1.5;
    const wall = Number.isFinite(seconds) ? `Wall time ${seconds} seconds\n` : '';
    return `<program-result id="${pid}" status="${status}">\nScript ${['succeeded', 'completed'].includes(status) ? 'completed' : 'failed'}\n${wall}Output:\n${body}\n</program-result>${extra.notice ? `\n\n${extra.notice}` : ''}`;
  }).join('\n\n'),
  'pi-agents',
  { delivery: 'followUp', results: values.map(([pid, status, body, extra = {}]) => ({ id: pid, status, ...('seconds' in extra ? {} : { seconds: 1.5 }), body, ...extra })) });

test('input steered into a running turn stays in that turn', () => {
  const turns = projectTurns(chain([
    user('u1', 'first'), assistant('a1', 'toolUse', [text('looking'), call('c1')]), result('c1'),
    user('u2', 'steered'), assistant('a2', 'stop', [text('answer')]),
    user('u3', 'next'), assistant('a3', 'stop', [text('again')]),
  ]));
  assert.deepEqual(view(turns), [
    ['u1', 'completed', ['u1', 'a1:0:commentary', 'c1', 'u2', 'a2:0:final_answer']],
    ['u3', 'completed', ['u3', 'a3:0:final_answer']],
  ]);
});

test('input Remote saw start another turn opens it after a run Pi never finished', () => {
  const entries = chain([
    user('u1', 'first'), assistant('a1', 'toolUse', [call('c1')]),
    user('u2', 'after restart'), user('u3', 'steered'), assistant('a2', 'stop', [text('answer')]),
  ]);
  const entryMappings = { u1: { turnId: 't1' }, u2: { turnId: 't2' }, u3: { turnId: 't2' } };
  assert.deepEqual(view(projectTurns(entries, { entryMappings })), [
    ['u1', 'inProgress', ['u1', 'c1']],
    ['u2', 'completed', ['u2', 'u3', 'a2:0:final_answer']],
  ]);
});

test('notices join a running turn and open their own turn after an answer', () => {
  const turns = projectTurns(chain([
    spawned('a'), spawned('b'), user('u1', 'first'), assistant('a1', 'toolUse', [call('c1')]), result('c1'),
    bashResult('n1', 'completed', 'ok\n'), assistant('a2', 'stop', [text('answer')]),
    results('n2', ['a', 'completed', 'done']), results('n3', ['b', 'completed', 'done']),
    assistant('a3', 'stop', [text('reported')]),
    // Messages from other Agents show nothing: the reply one prompts is its turn, and one without a reply leaves none.
    notice('n4', '<agent-message name="a" id="0a" note="Reply with send">\nhi\n</agent-message>', 'pi-agents', { delivery: 'followUp', sender: { id: '0a', name: 'a' } }),
    assistant('a4', 'stop', [text('replied')]),
    notice('n5', '<agent-message name="a" id="0a">\nbye\n</agent-message>', 'pi-agents', { delivery: 'write', sender: { id: '0a', name: 'a' } }),
    user('u2', 'next'), assistant('a5', 'stop', [text('done')]),
  ]));
  assert.deepEqual(view(turns), [
    ['u1', 'completed', ['u1', 'c1', 'n1', 'a2:0:final_answer']],
    ['n2', 'completed', ['n2', 'n3', 'a3:0:final_answer']],
    ['n4', 'completed', ['a4:0:final_answer']],
    ['u2', 'completed', ['u2', 'a5:0:final_answer']],
  ]);
});

test('notices show as the steps they report, as a header and their body, or not at all', () => {
  const turns = projectTurns(chain([
    spawned('a'), spawned('b'), user('u1', 'go'), assistant('a1', 'toolUse', [call('c1')]), result('c1'),
    bashResult('n1', 'succeeded', 'ok\n'), bashResult('n2', 'failed', 'oops\n\nCommand exited with code 2'),
    results('n3', ['a', 'completed', '**first**'], ['b', 'aborted', 'second']),
    // Without a record of the Agent, the result reads as text.
    results('n4', ['c', 'completed', 'third']),
    notice('n5', '<agent-message name="a" id="0a" note="Reply with send">\nhi\n</agent-message>', 'pi-agents', { delivery: 'followUp', sender: { id: '0a', name: 'a' } }),
    notice('n7', '<agent-message name="a" id="0a">\nbye\n</agent-message>'),
    programResults('n8', ['p1', 'succeeded', '{"ok":true}'], ['p2', 'failed', 'boom', { seconds: undefined, notice: '[truncated]' }]),
    notice('n6', [text('Ran `/program x`'), { type: 'image', mimeType: 'image/png', data: 'AA==' }], 'pi-agents-program'),
  ]), { cwd: '/work' });
  const items = turns[0].items.slice(2);
  assert.deepEqual(items.slice(0, 2), [
    { type: 'commandExecution', id: 'n1', command: 'make\ncheck', cwd: '/work', commandActions: [], aggregatedOutput: 'ok\n',
      durationMs: 2000, exitCode: 0, processId: null, pluginId: null, scriptPath: null, source: 'agent', status: 'completed' },
    { type: 'commandExecution', id: 'n2', command: 'make\ncheck', cwd: '/work', commandActions: [], aggregatedOutput: 'oops\n\nCommand exited with code 2',
      durationMs: 2000, exitCode: 2, processId: null, pluginId: null, scriptPath: null, source: 'agent', status: 'failed' },
  ]);
  // Each result is its Agent's completion, opening the Agent's thread with the result.
  assert.deepEqual(items.slice(2, 4), [
    { type: 'subAgentActivity', id: 'n3', kind: 'completed', agentThreadId: '0a-full', agentPath: 'a', model: null, reasoningEffort: null },
    { type: 'subAgentActivity', id: 'n3:1', kind: 'interrupted', agentThreadId: '0b-full', agentPath: 'b', model: null, reasoningEffort: null },
  ]);
  // Messages from other Agents, n5 and n7, show nothing; program-result shows as commandExecution cards.
  assert.deepEqual(items.slice(5, 7), [
    { type: 'commandExecution', id: 'n8', command: 'program p1', cwd: '/work', commandActions: [], aggregatedOutput: '{"ok":true}',
      durationMs: 1500, exitCode: 0, processId: null, pluginId: null, scriptPath: null, source: 'agent', status: 'completed' },
    { type: 'commandExecution', id: 'n8:1', command: 'program p2', cwd: '/work', commandActions: [], aggregatedOutput: 'boom\n\n[truncated]',
      durationMs: null, exitCode: 1, processId: null, pluginId: null, scriptPath: null, source: 'agent', status: 'failed' },
  ]);
  assert.deepEqual([items[4], items[7]].map(item => [item.id, item.type, item.phase, item.text]), [
    ['n4', 'agentMessage', 'commentary', 'Agent result from **c** (0c): completed\n\nthird'],
    ['n6', 'agentMessage', 'commentary', 'Ran `/program x`'],
  ]);
});

test('an Agent runs while its latest input is queued or running', () => {
  const agent = (id, inputs) => ({ type: 'custom', customType: 'pi-agents-agent', data: { id, name: id, ...(inputs && { inputs }) } });
  const input = (agentId, id, state) => ({ type: 'custom', customType: 'pi-agents-input', data: { agentId, id, state } });
  assert.deepEqual([...runningAgents([
    // Older Sessions record every input with the Agent.
    agent('old', [{ id: 'i1', state: 'completed' }, { id: 'i2', state: 'running' }]),
    agent('done'), input('done', 'i1', 'running'), input('done', 'i1', 'completed'),
    agent('busy'), input('busy', 'i1', 'completed'), input('busy', 'i2', 'queued'),
    input('unknown', 'i1', 'running'),
  ])], ['old', 'busy']);
});

test('a notice that starts a turn in an idle Pi is shown live and matches its history', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  // A saved thread's Pi is released once idle, so the notice arrives in a new thread's Pi.
  const rpc = protocol.loaded.get(thread.id);
  await rpc.request('prompt', { message: '/fixture-notify make check' });
  const { params: { turn } } = await waitFor(() => client.records.filter(record => record.method === 'turn/started')[0], 'notice turn started');
  await client.notification('turn/completed', params => params.turn.id === turn.id);
  const live = client.completedItems(turn.id);
  assert.deepEqual(live.map(item => [item.type, item.phase]), [['commandExecution', undefined], ['agentMessage', 'final_answer']]);
  assert.deepEqual([live[0].command, live[0].cwd, live[0].aggregatedOutput, live[0].exitCode, live[0].durationMs, live[0].status], ['make check', f.cwd, 'ok\n', 0, 1500, 'completed']);
  const history = await client.turns(thread.id);
  const shown = history.find(value => value.id === turn.id);
  assert.ok(shown, JSON.stringify(history.map(value => value.id)));
  assert.deepEqual(shown.items.map(item => item.id), live.map(item => item.id));
});

test('a notice an idle Pi appends without a run is shown live in its own turn', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const rpc = protocol.loaded.get(thread.id);
  const note = async (text, index) => {
    await rpc.request('prompt', { message: `/fixture-note ${text}` });
    const { params: { turn } } = await waitFor(() => client.records.filter(record => record.method === 'turn/started')[index], 'notice turn started');
    const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
    assert.equal(completed.params.turn.status, 'completed');
    return { id: turn.id, items: client.completedItems(turn.id) };
  };
  const first = await note('Navigation cancelled', 0);
  const second = await note('Tree navigation failed', 1);
  assert.deepEqual([...first.items, ...second.items].map(item => [item.type, item.phase, item.text]), [
    ['agentMessage', 'commentary', 'Navigation cancelled'], ['agentMessage', 'commentary', 'Tree navigation failed'],
  ]);
  assert.equal(client.completedItems().length, 2);
  assert.equal(client.records.filter(record => record.method === 'turn/completed').length, 2);
  const history = await client.turns(thread.id, { sortDirection: 'asc' });
  const view = turn => [turn.id, turn.items.map(item => item.id)];
  assert.deepEqual(history.map(view), [first, second].map(view));
});

test('input that arrives while a notice turn records its entries is shown once with stable IDs', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const rpc = protocol.loaded.get(thread.id);
  const save = protocol.saveMetadata;
  t.after(() => { protocol.saveMetadata = save; });
  // Runs `overlap` once the notice turn has found Pi idle and is saving its entry mappings.
  const note = async overlap => {
    let overlapped;
    protocol.saveMetadata = function (...args) {
      if (overlapped || !this.active.get(thread.id)?.finishing) return save.apply(this, args);
      overlapped = overlap();
      return overlapped.then(() => save.apply(this, args));
    };
    const started = client.records.filter(record => record.method === 'turn/started').length;
    await rpc.request('prompt', { message: '/fixture-note Navigation cancelled' });
    const { params: { turn } } = await waitFor(() => client.records.filter(record => record.method === 'turn/started')[started], 'notice turn started');
    await waitFor(() => overlapped !== undefined, 'overlap started');
    await overlapped;
    return turn.id;
  };
  const check = async (turnId, expected) => {
    const completed = await client.notification('turn/completed', params => params.turn.id === turnId);
    assert.equal(completed.params.turn.status, 'completed');
    const live = client.completedItems(turnId);
    assert.deepEqual(live.map(item => item.text ?? item.content[0].text), expected);
    const history = await client.turns(thread.id, { sortDirection: 'asc' });
    assert.deepEqual(history.find(turn => turn.id === turnId)?.items.map(item => item.id), live.map(item => item.id));
  };

  // A second notice is recorded with the turn it was shown in.
  const notices = await note(async () => {
    await rpc.request('prompt', { message: '/fixture-note Tree navigation failed' });
    await client.notification('item/completed', params => params.item.text === 'Tree navigation failed');
  });
  await check(notices, ['Navigation cancelled', 'Tree navigation failed']);

  // A notice that starts before a turn completes and ends after it is shown once, in the next turn.
  const receive = rpc.receive;
  let gate;
  rpc.receive = function (record) {
    if (!gate && record.type === 'message_end' && record.message?.content === 'Late notice') gate = [];
    if (gate) gate.push(record);
    else receive.call(this, record);
  };
  let sent;
  const before = await note(async () => {
    sent = rpc.request('prompt', { message: '/fixture-note Late notice' });
    await waitFor(() => gate, 'notice end held');
  });
  await client.notification('turn/completed', params => params.turn.id === before);
  const started = client.records.filter(record => record.method === 'turn/started').length;
  const records = gate;
  rpc.receive = receive;
  for (const record of records) rpc.receive(record);
  await sent;
  const { params: { turn: late } } = await waitFor(() => client.records.filter(record => record.method === 'turn/started')[started], 'late notice turn started');
  await check(before, ['Navigation cancelled']);
  await check(late.id, ['Late notice']);
  assert.equal(client.records.filter(record => record.method === 'item/completed' && record.params.item.text === 'Late notice').length, 1);

  // A run keeps the turn open until it settles.
  const held = await note(async () => {
    await rpc.request('prompt', { message: 'hold' });
    await client.notification('item/agentMessage/delta', params => params.delta === 'held');
  });
  await rpc.refresh();
  assert.ok(!client.records.some(record => record.method === 'turn/completed' && record.params.turn.id === held));
  await rpc.request('prompt', { message: '/fixture-release' });
  await check(held, ['Navigation cancelled', 'hold', 'held:released']);
});

test('an Agent result delivered while a notice turn records its entries is shown before the turn completes', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const rpc = protocol.loaded.get(thread.id);
  const { saveMetadata: save, rpcEntries: entries } = protocol;
  t.after(() => Object.assign(protocol, { saveMetadata: save, rpcEntries: entries }));
  // A second result arrives while the turn saves its entry mappings; its delivery, the read after Remote refreshes its Agents, waits until the turn has saved them again.
  let overlapped, gate, release, reads = 0;
  protocol.rpcEntries = function (...args) {
    if (!overlapped || ++reads !== 2) return entries.apply(this, args);
    gate = new Promise(resolve => { release = resolve; });
    return gate.then(() => entries.apply(this, args));
  };
  protocol.saveMetadata = function (...args) {
    if (!this.active.get(thread.id)?.finishing) return save.apply(this, args);
    if (overlapped) return save.apply(this, args).then(value => { setImmediate(release); return value; });
    overlapped = (async () => {
      await rpc.request('prompt', { message: '/fixture-agent-note second' });
      await waitFor(() => gate !== undefined, 'second delivery held');
    })();
    return overlapped.then(() => save.apply(this, args));
  };
  await rpc.request('prompt', { message: '/fixture-agent-note first' });
  const { params: { turn } } = await waitFor(() => client.records.find(record => record.method === 'turn/started'), 'notice turn started');
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  assert.equal(completed.params.turn.status, 'completed');
  const shown = client.records.slice(0, client.records.indexOf(completed)).filter(record => record.method === 'item/completed' && record.params.turnId === turn.id).map(record => record.params.item);
  assert.deepEqual(shown.map(item => item.text), ['Agent result from **first** (0first): completed\n\ndone', 'Agent result from **second** (0second): completed\n\ndone']);
  const history = await client.turns(thread.id, { sortDirection: 'asc' });
  assert.deepEqual(history.find(value => value.id === turn.id)?.items.map(item => item.id), shown.map(item => item.id));
});

test('a compaction that starts while a notice turn records its entries completes before the turn', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  // Mark in use before the seed turn finishes so idle release cannot race with driving the RPC directly.
  protocol.inUse.set(thread.id, 1);
  t.after(() => protocol.inUse.delete(thread.id));
  await client.turn(thread.id, 'first');
  const rpc = await protocol.rpc(thread.id);
  const { saveMetadata: save } = protocol, { receive } = rpc;
  t.after(() => { protocol.saveMetadata = save; rpc.receive = receive; });
  // Pi compacts while the turn saves its entry mappings, and its end is held until the turn has settled.
  let held, compacted;
  rpc.receive = function (record) {
    if (!held && record.type === 'compaction_end') held = [];
    if (held) held.push(record);
    else receive.call(this, record);
  };
  protocol.saveMetadata = function (...args) {
    if (compacted || !this.active.get(thread.id)?.finishing) return save.apply(this, args);
    compacted = rpc.request('compact');
    return waitFor(() => held !== undefined, 'compaction end held').then(() => save.apply(this, args));
  };
  const started = client.records.filter(record => record.method === 'turn/started').length;
  await rpc.request('prompt', { message: '/fixture-note Navigation cancelled' });
  const { params: { turn } } = await waitFor(() => client.records.filter(record => record.method === 'turn/started')[started], 'notice turn started');
  await waitFor(() => held !== undefined, 'compaction end held');
  await protocol.active.get(thread.id)?.finishing;
  assert.ok(!client.records.some(record => record.method === 'turn/completed' && record.params.turn.id === turn.id));
  rpc.receive = receive;
  for (const record of held) rpc.receive(record);
  await compacted;
  const completed = await client.notification('turn/completed', params => params.turn.id === turn.id);
  assert.equal(completed.params.turn.status, 'completed');
  const shown = client.records.slice(0, client.records.indexOf(completed)).filter(record => record.method === 'item/completed' && record.params.turnId === turn.id).map(record => record.params.item);
  assert.deepEqual(shown.map(item => item.type), ['agentMessage', 'contextCompaction']);
  const history = await client.turns(thread.id, { sortDirection: 'asc' });
  assert.deepEqual(history.find(value => value.id === turn.id)?.items.map(item => item.id), shown.map(item => item.id));
});

test("what a main Agent said through message_user is the turn's answer, and its plain text after that stays hidden", () => {
  const [turn] = projectTurns(chain([user('u1', 'Do it'), assistant('a1', 'toolUse', [text('Working'), call('c1')]), result('c1'), ...told('m1', 'It is done.', { intro: 'Telling the user' }), assistant('a2', 'stop', [text('Record of the work')])]));
  // Before its first message_user result, a session without a tool list is not known to speak through it.
  assert.deepEqual(turn.items.filter(item => item.type !== 'userMessage').map(item => [item.type, item.id, item.text ?? null, item.phase ?? null]), [
    ['agentMessage', 'a1:0', 'Working', 'commentary'],
    ['commandExecution', 'c1', null, null],
    ['agentMessage', 'a-m1:0', 'Telling the user', 'commentary'],
    ['agentMessage', 'm1', 'It is done.', 'final_answer'],
  ]);
  // Without the mark, as before: its last text is the answer, and a failed call shows as a tool's.
  const [plain] = projectTurns(chain([user('u1', 'Do it'), ...told('m2', 'Nope', { isError: true, intro: 'Telling the user' }), assistant('a2', 'stop', [text('Answer')])]));
  assert.deepEqual(plain.items.filter(item => item.type === 'agentMessage').map(item => [item.id, item.phase]), [['a-m2:0', 'commentary'], ['a2:0', 'final_answer']]);
  assert.ok(plain.items.some(item => item.id === 'm2' && item.type !== 'agentMessage'));
});

test("live, what message_user said is the turn's answer and plain text stays hidden, as in history", { timeout: 60000 }, async t => {
  const f = await setup(t, { messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const turn = await client.turn(thread.id, 'message_user It is done.');
  const live = client.completedItems(turn.id).filter(item => item.type !== 'userMessage');
  assert.deepEqual(live.map(item => [item.type, item.text, item.phase]), [['agentMessage', 'It is done.', 'final_answer']]);
  // Streamed plain text never reached the client.
  assert.ok(!client.records.some(r => r.method === 'item/agentMessage/delta' || (r.method === 'item/started' && r.params.item.type === 'agentMessage' && r.params.item.phase !== 'final_answer')));
  const history = (await client.turns(thread.id)).find(value => value.id === turn.id);
  assert.deepEqual(history.items.filter(item => item.type !== 'userMessage').map(item => [item.id, item.phase]), live.map(item => [item.id, item.phase]));
  // A user turn of a session that has message_user, which said nothing through it, shows only the user's input.
  const quiet = await client.turn(thread.id, 'hello');
  assert.deepEqual(client.completedItems(quiet.id).map(item => item.type), ['userMessage']);
  const turns = await client.turns(thread.id), quietHistory = turns.find(value => value.id === quiet.id);
  assert.deepEqual(quietHistory.items.map(item => item.type), ['userMessage']);
  assert.equal(turns.length, 2);
});

test("a session that has message_user merges same-turn calls, splits on user input after an answer, and plain sessions use last text", () => {
  const system = (id, added, removed = []) => ({ type: 'message', id, timestamp, message: { role: 'system', content: '', toolsAdded: added.map(name => ({ name })), toolsRemoved: removed.map(name => ({ name })), timestamp: 0 } });
  const answers = turn => turn.items.filter(item => item.type === 'agentMessage').map(item => [item.id, item.text, item.phase]);
  const turns = projectTurns(chain([
    system('s1', ['read', 'message_user']),
    user('u1', 'Report'), ...told('m1', 'Long report'), ...told('m1b', 'More details'),
    user('u2', 'and test'), ...told('m2', 'Test message'), assistant('a1', 'stop', [text('Closing')]),
    user('u3', 'Quiet'), assistant('a2', 'stop', [text('Nothing to say')]),
    system('s2', [], ['message_user']),
    user('u4', 'Plain'), assistant('a3', 'stop', [text('Answer')]),
  ]));
  assert.deepEqual(turns.map(t => [t.id, t.status, answers(t)]), [
    ['u1', 'completed', [['m1', 'Long report\n\nMore details', 'final_answer']]],
    ['u2', 'completed', [['m2', 'Test message', 'final_answer']]],
    ['u3', 'completed', []],
    ['u4', 'completed', [['a3:0', 'Answer', 'final_answer']]],
  ]);
});

test("a session that has message_user keeps reasoning, tools and its answer, but neither shows nor indexes plain text", () => {
  const system = { type: 'message', id: 's1', timestamp, message: { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 } };
  const entries = chain([
    system, user('u1', 'Do it'),
    assistant('a1', 'toolUse', [{ type: 'thinking', thinking: 'Plan' }, text('hidden intro'), call('c1')]), result('c1'),
    ...told('m1', 'It is done.', { intro: 'hidden lead' }), assistant('a2', 'stop', [text('hidden closing')]),
  ]);
  const [turn] = projectTurns(entries);
  assert.deepEqual(turn.items.map(item => [item.type, item.id]), [['userMessage', 'u1'], ['reasoning', 'a1:0'], ['commandExecution', 'c1'], ['agentMessage', 'm1']]);
  assert.equal(turn.items.at(-1).phase, 'final_answer');
  assert.ok(!/hidden/.test(JSON.stringify(turn)));
  assert.ok(!/hidden/.test(searchableText(entries)) && /It is done\./.test(searchableText(entries)));
});

test('input steered while Pi settles runs once, right after it settles', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const { turn } = await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'settle-slow' }] });
  await client.notification('item/completed', params => params.turnId === turn.id && params.item.text === 'echo:settle-slow');
  await delay(300);
  await client.request('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'next' }] });
  await client.notification('item/completed', params => params.item.type === 'agentMessage' && /\|next$/.test(params.item.text));
  assert.deepEqual((await f.calls()).map(call => call.prompt), ['settle-slow', 'next']);
  await client.notification('turn/completed', params => params.turn.id === turn.id);
  const turns = await client.turns(thread.id);
  assert.deepEqual(turns.map(value => [value.status, value.items.filter(item => item.type === 'userMessage').map(item => item.content[0].text)]), [['completed', ['settle-slow', 'next']]]);
});

const steerBefore = () => [user('u1', 'Report'), ...told('m1', 'First'), assistant('a1', 'stop', [text('Closing')]), user('u2', 'And?')];
const steerAll = () => chain([...steerBefore(), ...told('m2', 'Second'), assistant('a2', 'stop', [text('Done')])]);
const answersOf = turns => turns.flatMap(turn => turn.items).filter(item => item.phase === 'final_answer').map(item => [item.id, item.text]);

test("a Codex steer after a closing answer keeps each message_user answer under its own call ID", () => {
  const turns = projectTurns(steerAll(), { entryMappings: { u2: { turnId: 'u1', steer: true } } });
  assert.deepEqual(answersOf(turns), [['m1', 'First'], ['m2', 'Second']]);
});

test("a history read again after a Codex steer keeps each message_user answer without accumulating", () => {
  const options = { entryMappings: { u2: { turnId: 'u1', steer: true } } };
  const before = chain(steerBefore());
  const all = chain([...before, ...told('m2', 'Second')]);
  const previous = projectHistory(before, options);
  assert.deepEqual(answersOf(projectHistory(all, { ...options, previous }).turns), [['m1', 'First'], ['m2', 'Second']]);
});

test("a history read again at each step after a Codex steer matches one read once", () => {
  const options = { entryMappings: { u1: { turnId: 't1' }, u2: { turnId: 't1', steer: true } } };
  const all = steerAll();
  let previous;
  for (let length = 1; length <= all.length; length++) previous = projectHistory(all.slice(0, length), { ...options, previous });
  assert.deepEqual(answersOf(previous.turns), answersOf(projectHistory(all, options).turns));
  assert.deepEqual(answersOf(previous.turns), [['m1', 'First'], ['m2', 'Second']]);
  assert.equal(previous.answers.has('u2'), false);
});

test("multiple message_user calls in a turn merge onto the first call ID incrementally as on a cold read", () => {
  const all = chain([user('u1', 'Report'), ...told('m1', 'Part A'), ...told('m2', 'Part B'), ...told('m3', 'Part C'), assistant('a1', 'stop', [text('Closing')])]);
  let previous;
  for (let length = 1; length <= all.length; length++) previous = projectHistory(all.slice(0, length), { previous });
  const cold = projectHistory(all);
  assert.deepEqual(previous.turns, cold.turns);
  assert.deepEqual(answersOf(cold.turns), [['m1', 'Part A\n\nPart B\n\nPart C']]);
});

test("same-run user input splits after a valid message_user answer unless already committed as a steer in the same turn", () => {
  const withAnswer = chain([user('u1', 'First'), ...told('m1', 'A'), user('u2', 'Second'), ...told('m2', 'B'), assistant('a1', 'stop', [text('Done')])]);
  for (const entryMappings of [{}, { u1: { turnId: 't1' }, u2: { turnId: 't2' } }]) {
    let prev;
    for (let len = 1; len <= withAnswer.length; len++) prev = projectHistory(withAnswer.slice(0, len), { entryMappings, previous: prev });
    const cold = projectHistory(withAnswer, { entryMappings });
    assert.deepEqual(prev.turns, cold.turns);
    assert.deepEqual(cold.turns.map(t => [t.id, t.status, answersOf([t])]), [
      ['u1', 'completed', [['m1', 'A']]],
      ['u2', 'completed', [['m2', 'B']]],
    ]);
    assert.ok(cold.answers.has('u2'));
  }
  // A steer already committed to the same turn before message_user ran stays in that turn; the message after it, Pi's
  // answer to it, opens the next, so the App does not fold A away.
  const committedSteer = { u1: { turnId: 't1' }, u2: { turnId: 't1', steer: true } };
  let prevSteer;
  for (let len = 1; len <= withAnswer.length; len++) prevSteer = projectHistory(withAnswer.slice(0, len), { entryMappings: committedSteer, previous: prevSteer });
  const coldSteer = projectHistory(withAnswer, { entryMappings: committedSteer });
  assert.deepEqual(prevSteer.turns, coldSteer.turns);
  assert.deepEqual(coldSteer.turns.map(t => [t.id, t.status, answersOf([t])]), [['u1', 'completed', [['m1', 'A']]], ['a-m2', 'completed', [['m2', 'B']]]]);
  assert.deepEqual(coldSteer.turns[0].items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.id), ['u1', 'm1', 'u2']);
  assert.equal(coldSteer.answers.has('u2'), false);
  assert.ok(coldSteer.answers.has('a-m2'));
  // The turn the steer opened holds what follows it, as live: the shell result Pi writes after a stop, and that stop.
  const shellAfterSteer = chain([user('u1', 'First'), ...told('m1', 'A'), user('u2', 'Steer'), assistant('a9', 'aborted', []),
    { type: 'message', id: 'b1', timestamp, message: { role: 'bashExecution', command: 'ls', output: '', exitCode: 0, cwd: '/' } }]);
  const shellTurns = projectHistory(shellAfterSteer, { entryMappings: { ...committedSteer, b1: { itemId: 'shell-1' } } }).turns;
  assert.deepEqual(shellTurns.map(t => [t.id, t.status, t.items.filter(i => ['userMessage', 'commandExecution'].includes(i.type)).map(i => i.id)]), [['u1', 'completed', ['u1', 'u2']], ['a9', 'interrupted', ['b1']]]);
  // A session recorded before the next turn opened with the steer keeps what live put in the steer's turn there.
  const recorded = chain([user('u1', 'First'), ...told('m1', 'A'), user('u2', 'Steer'), { type: 'compaction', id: 'c1', timestamp, summary: 's', firstKeptEntryId: 'u1', tokensBefore: 1 }, ...told('m2', 'B')]);
  const recordedTurns = projectHistory(recorded, { entryMappings: { ...committedSteer, c1: { itemId: 'cmp', turnId: 't1' }, 'a-m2': { turnId: 't2' } } }).turns;
  assert.deepEqual(recordedTurns.map(t => [t.id, t.items.map(i => i.id)]), [['u1', ['u1', 'm1', 'u2', 'c1']], ['a-m2', ['m2']]]);
  // Read as it grows, as read at once: a turn the steer opened stays one part, whatever starts it.
  const grows = chain([user('u1', 'First'), ...told('m1', 'A'), user('u2', 'Steer'),
    { type: 'message', id: 'r-x', timestamp, message: { role: 'toolResult', toolCallId: 'x', toolName: 'read', content: [text('ok')], isError: false } },
    user('u3', 'Then'), ...told('m3', 'C')]);
  let prevGrows;
  for (let len = 1; len <= grows.length; len++) prevGrows = projectHistory(grows.slice(0, len), { entryMappings: committedSteer, previous: prevGrows });
  const coldGrows = projectHistory(grows, { entryMappings: committedSteer });
  assert.deepEqual(prevGrows.turns, coldGrows.turns);
  assert.deepEqual(coldGrows.turns.map(t => t.items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.id)), [['u1', 'm1', 'u2'], ['u3', 'm3']]);
  // The turn still answered after the steer: an ordinary user message then starts a new turn.
  const afterSteer = chain([user('u1', 'First'), ...told('m1', 'A'), user('u2', 'Steer'), user('u3', 'Third'), ...told('m3', 'C'), assistant('a1', 'stop', [text('Done')])]);
  let prevAfter;
  for (let len = 1; len <= afterSteer.length; len++) prevAfter = projectHistory(afterSteer.slice(0, len), { entryMappings: committedSteer, previous: prevAfter });
  const coldAfter = projectHistory(afterSteer, { entryMappings: committedSteer });
  assert.deepEqual(prevAfter.turns, coldAfter.turns);
  assert.deepEqual(coldAfter.turns.map(t => [t.id, t.items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.id)]), [['u1', ['u1', 'm1', 'u2']], ['u3', ['u3', 'm3']]]);
  assert.ok(coldAfter.answers.has('u3'));
  // Also when Pi stopped before taking the steer, so the steer opens a part of the same turn.
  const afterStop = chain([user('u1', 'First'), ...told('m1', 'A'), assistant('a0', 'stop', [text('Closing')]), user('u2', 'Steer'), user('u3', 'Third'), ...told('m3', 'C'), assistant('a1', 'stop', [text('Done')])]);
  let prevStop;
  for (let len = 1; len <= afterStop.length; len++) prevStop = projectHistory(afterStop.slice(0, len), { entryMappings: committedSteer, previous: prevStop });
  const coldStop = projectHistory(afterStop, { entryMappings: committedSteer });
  assert.deepEqual(prevStop.turns, coldStop.turns);
  assert.deepEqual(coldStop.turns.map(t => t.items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.id)), [['u1', 'm1'], ['u2'], ['u3', 'm3']]);
  assert.ok(coldStop.answers.has('u3'));
  const protocol = Object.create(Protocol.prototype, { meta: { value: { entries: committedSteer } } });
  assert.deepEqual(protocol.mergeTurns(coldStop).map(t => [t.id, t.items.filter(i => ['userMessage', 'agentMessage'].includes(i.type)).map(i => i.id)]), [['t1', ['u1', 'm1', 'u2']], ['u3', ['u3', 'm3']]]);
  // Before any valid message_user answer (including a failed message_user), same-run user input stays in the turn.
  const withoutAnswer = chain([user('u1', 'First'), ...told('m1', 'Nope', { isError: true }), user('u2', 'Steer'), assistant('a1', 'stop', [text('Done')])]);
  const single = projectHistory(withoutAnswer);
  assert.equal(single.turns.length, 1);
  assert.deepEqual(single.turns[0].items.filter(i => i.type === 'userMessage').map(i => i.id), ['u1', 'u2']);
});

test("a message from another Agent recorded before details listed its sender and note shows nothing, nor the note", () => {
  const note = '\n\n[User last wrote at 2026-12-11 22:40. You have sent the user 1 message since then.]';
  const system = { type: 'message', id: 's1', timestamp, message: { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }], timestamp: 0 } };
  const turns = projectTurns(chain([
    system, user('u1', 'hi'), assistant('a1', 'stop', [text('ok')]),
    notice('n1', `<agent-message name="pi-domo" id="698b9b69">\nOld plugins carry back finished\n</agent-message>${note}`, 'pi-agents', { delivery: 'followUp' }),
    assistant('a2', 'stop', [text('Noted')]),
  ]));
  // Its plain reply stays hidden too, so the run it woke shows nothing.
  assert.deepEqual(turns.map(turn => turn.items.map(item => item.type)), [['userMessage']]);
  assert.ok(!JSON.stringify(turns).includes('User last wrote'));
});

test("another extension's notice keeps a line that reads as pi-agents' note", () => {
  const [turn] = projectTurns(chain([notice('n1', 'Ran `/program x`\n\n[User last wrote at 2026-12-11 22:40.]', 'pi-programs')]));
  assert.match(turn.items[0].text, /\[User last wrote at 2026-12-11 22:40\.\]$/);
});

test("pi-agents' messages show by their details: one from another Agent nothing, and no note it lists, whatever its text", () => {
  const notes = ['[A note for the model.]'];
  const turns = projectTurns(chain([
    user('u1', 'hi'), assistant('a1', 'stop', [text('ok')]),
    notice('n1', `From pi-domo: carry back finished\n\n${notes[0]}`, 'pi-agents', { delivery: 'followUp', sender: { id: '698b9b69', name: 'pi-domo' }, notes }),
    assistant('a2', 'stop', [text('Noted')]),
    notice('n2', `Something finished\n\n${notes[0]}`, 'pi-agents', { delivery: 'followUp', notes }),
    assistant('a3', 'stop', [text('Seen')]),
  ]));
  assert.deepEqual(turns.slice(1).map(turn => turn.items.map(item => item.id)), [['a2:0'], ['n2', 'a3:0']]);
  assert.ok(!JSON.stringify(turns).includes('A note for the model'));
});

test("a turn that answered nothing completes without an answer in its summary, live and read again, as Codex", { timeout: 90000 }, async t => {
  const f = await setup(t, { messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const run = async text => {
    const { turn } = await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }] });
    const completed = (await client.notification('turn/completed', params => params.turn.id === turn.id)).params.turn;
    const summary = (await client.request('thread/turns/list', { threadId: thread.id, itemsView: 'summary' })).data.find(value => value.id === turn.id);
    const view = items => items.map(item => [item.type, item.text ?? item.content?.[0]?.text ?? null]);
    return { live: [completed.itemsView, view(completed.items)], read: view(summary.items) };
  };
  // Only a record of its work.
  assert.deepEqual(await run('hello'), { live: ['notLoaded', []], read: [['userMessage', 'hello']] });
  // Real work, and records of it.
  assert.deepEqual(await run('bash true'), { live: ['notLoaded', []], read: [['userMessage', 'bash true']] });
  // What it said through message_user.
  assert.deepEqual(await run('message_user It is done.'), { live: ['summary', [['agentMessage', 'It is done.']]], read: [['userMessage', 'message_user It is done.'], ['agentMessage', 'It is done.']] });
});

test('a background command whose outcome Pi lost across a restart shows as what Pi says of it, not as failed', () => {
  const lost = (id, kept) => notice(id, `<bash-result pgid="7" status="unknown">\nCommand: make\nOutcome unknown after restart; the command may still be running. Check before retrying.${kept ? '\nFull output: /tmp/7.log' : ''}\n</bash-result>`,
    'bash-result', { id: 'j1', pgid: 7, command: 'make\ncheck', status: 'unknown', seconds: 0 });
  const turns = projectTurns(chain([user('u1', 'go'), lost('n1', true), lost('n2', false)]), { cwd: '/work' });
  assert.deepEqual(turns[0].items.slice(1).map(({ type, text, phase }) => ({ type, text, phase })), [
    { type: 'agentMessage', phase: 'commentary', text: 'Outcome unknown after restart; the command may still be running. Check before retrying.\n\n```sh\nmake\ncheck\n```\n\nFull output: /tmp/7.log' },
    { type: 'agentMessage', phase: 'commentary', text: 'Outcome unknown after restart; the command may still be running. Check before retrying.\n\n```sh\nmake\ncheck\n```' },
  ]);
  // Live, as in history.
  const [live] = noticeItems('n1', lost('n1', true));
  assert.deepEqual([live.type, live.phase, live.text], ['agentMessage', 'commentary', turns[0].items[1].text]);
  // Text in another shape reads as any notice, whole; as does the notice of a pi-exec that gave no details.
  const odd = { ...lost('n3', false), content: 'Outcome unknown; check before retrying.' };
  assert.deepEqual(noticeItems('n3', odd).map(({ type, text }) => [type, text]), [['agentMessage', 'Outcome unknown; check before retrying.']]);
  // A running command whose stop did not reach its environment: its outcome unknown too, but with its output, a step.
  const stopped = notice('n5', '<bash-result pgid="7" status="unknown">\nCommand: make\nWall time 2.0 seconds\nOutput:\n\nok\n</bash-result>', 'bash-result', { id: 'j2', pgid: 7, command: 'make', status: 'unknown', seconds: 2 });
  assert.deepEqual(noticeItems('n5', stopped, { cwd: '/work' }).map(({ type, aggregatedOutput, durationMs }) => [type, aggregatedOutput, durationMs]), [['commandExecution', 'ok', 2000]]);
  // What a log path in the lost notice holds is no output.
  const plain = lost('n6', false);
  const oddPath = { ...plain, content: plain.content.replace('retrying.\n', 'retrying.\nFull output: /tmp/a\nOutput:\n\nb\n') };
  assert.equal(noticeItems('n6', oddPath)[0].type, 'agentMessage');
  const bare = { ...lost('n4', false), details: undefined };
  assert.deepEqual(noticeItems('n4', bare).map(({ type, text }) => [type, text]),
    [['agentMessage', '**bash-result** unknown pgid=7\n\nCommand: make\nOutcome unknown after restart; the command may still be running. Check before retrying.']]);
});
