import "./isolated.mjs";
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import * as piPackage from '@earendil-works/pi-coding-agent';
import { visibleContext, writeCopy } from '../src/fork-command.mjs';
import { uuidV7 } from '../src/handlers/files.mjs';

const { buildSessionContext } = piPackage, buildSessionProjection = piPackage.buildSessionProjection;
import { RpcSession } from '../src/sessions.mjs';
import { setup, waitFor } from './harness.mjs';

// As the Codex App opens a Side Chat: a fork of the whole thread with side-chat instructions, attached to its source when
// persistent, else ephemeral; it sends no sandbox, approval, or permission settings.
const sideChat = (threadId, extra) => ({ threadId, path: null, threadSource: 'user', developerInstructions: 'SIDE CHAT RULES', excludeTurns: true, ...extra });

test('a persistent Side Chat forks the thread beside it, keeps its instructions, and stays out of the thread list', { timeout: 120000 }, async t => {
  const f = await setup(t);
  let { protocol, client } = f.start();
  const parent = (await client.request('thread/start', { cwd: f.cwd })).thread;
  await client.turn(parent.id, 'first');

  // The App's requests as it opens a Side Chat: fork, resume of the child, its context copied in, its queue, then turns.
  // Opening one rescans no sessions, and logs how long its steps took, as numbers alone.
  await protocol.discover();
  // No file change the parent's turn left behind may stale the catalog meanwhile.
  protocol.catalogWatcher?.close(); protocol.catalogWatcher = { close() {} }; protocol.catalogStale = false;
  const listSessions = protocol.history.listSessions;
  let scans = 0;
  protocol.history.listSessions = (...args) => { scans++; return listSessions(...args); };
  // Nor does it read whole sessions from Pi: the client reads the turns itself.
  const request = RpcSession.prototype.request;
  let wholeReads = 0;
  RpcSession.prototype.request = function (type, params) { if (type === 'get_entries' && !params?.since) wholeReads++; return request.call(this, type, params); };
  const logged = [], error = console.error;
  console.error = (...args) => logged.push(args.join(' '));
  let thread;
  try { ({ thread } = await client.request('thread/fork', sideChat(parent.id, { attachToSource: true }))); }
  finally { console.error = error; RpcSession.prototype.request = request; }
  assert.equal(thread.preview, 'first');
  assert.equal((await client.request('thread/read', { threadId: thread.id })).thread.preview, 'first');
  protocol.history.listSessions = listSessions;
  assert.equal(scans, 0);
  assert.equal(wholeReads, 0);
  assert.ok(logged.some(line => /^\S+ thread\/fork side chat ms(?: [a-z]+=\d+)+$/.test(line)), JSON.stringify(logged));
  await client.request('thread/resume', { threadId: thread.id, developerInstructions: 'SIDE CHAT RULES' });
  assert.equal(thread.ephemeral, false);
  assert.equal(thread.attachedToThreadId, parent.id);
  assert.equal(thread.forkedFromId, parent.id);
  assert.equal(client.records.some(r => r.method === 'thread/started' && r.params.thread.id === thread.id), false, 'no thread/started');
  assert.notEqual(dirname(thread.path), dirname(parent.path), 'kept apart from the sessions');

  // As the App then copies the parent context in: model-visible, not shown as a turn.
  const item = { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'PARENT CONTEXT' }] };
  const before = await client.turns(thread.id);
  wholeReads = 0;
  RpcSession.prototype.request = function (type, params) { if (type === 'get_entries' && !params?.since) wholeReads++; return request.call(this, type, params); };
  try { assert.deepEqual(await client.request('thread/inject_items', { threadId: thread.id, items: [item] }), {}); }
  finally { RpcSession.prototype.request = request; }
  assert.equal(wholeReads, 0, 'the injected items are checked from the file tail');
  assert.deepEqual(await client.turns(thread.id), before);
  await client.request('thread/queue/list', { threadId: thread.id });
  assert.equal((await client.turns(thread.id)).flatMap(t => t.items).some(i => i.type !== 'agentMessage' && JSON.stringify(i).includes('PARENT CONTEXT')), false);
  assert.equal((await client.turn(thread.id, 'aside')).items.at(-1).text, 'echo:first|PARENT CONTEXT|aside');
  assert.match((await f.calls()).at(-1).system, /SIDE CHAT RULES/);
  assert.equal((await client.turns(thread.id)).flatMap(t => t.items).some(i => i.type !== 'agentMessage' && JSON.stringify(i).includes('PARENT CONTEXT')), false);
  // The parent goes on as before.
  assert.equal((await client.turn(parent.id, 'second')).items.at(-1).text, 'echo:first|second');
  assert.doesNotMatch((await f.calls()).at(-1).system, /SIDE CHAT RULES/);

  const listed = async params => (await client.request('thread/list', params)).data.map(t => t.id);
  assert.deepEqual(await listed({}), [parent.id]);
  assert.deepEqual(await listed({ attachedToThreadId: parent.id }), [thread.id]);

  // After a restart, the Side Chat opens again with its instructions.
  await protocol.close();
  ({ protocol, client } = f.start());
  assert.deepEqual(await listed({ attachedToThreadId: parent.id }), [thread.id]);
  await client.request('thread/resume', { threadId: thread.id, developerInstructions: 'ignored' });
  assert.equal((await client.turn(thread.id, 'again')).items.at(-1).text, 'echo:first|PARENT CONTEXT|aside|again');
  assert.match((await f.calls()).at(-1).system, /SIDE CHAT RULES/);

  // Deleting the parent deletes its Side Chats.
  await client.request('thread/delete', { threadId: parent.id });
  await waitFor(() => !existsSync(thread.path), 'Side Chat moved to Trash');
  assert.deepEqual(await listed({ attachedToThreadId: parent.id }), []);
});

const entriesOf = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

test('a Side Chat carries only what its source\'s model sees, so its model sees the same', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  // Not the default model: the Side Chat, opened without one, takes the source's.
  const parent = (await client.request('thread/start', { cwd: f.cwd, model: 'fixture/reasoning' })).thread;
  await client.turn(parent.id, 'first');
  await client.turn(parent.id, 'second');
  await client.request('thread/compact/start', { threadId: parent.id });
  const compacted = await client.notification('item/completed', params => params.threadId === parent.id && params.item.type === 'contextCompaction');
  await client.notification('turn/completed', params => params.turn.id === compacted.params.turnId);
  await client.turn(parent.id, 'third');

  const { thread } = await client.request('thread/fork', sideChat(parent.id, { attachToSource: true }));
  const side = entriesOf(thread.path), source = entriesOf(parent.path);
  assert.equal(protocol.loaded.get(thread.id).state.model.id, 'reasoning');
  assert.equal(side[0].parentSession, parent.path);
  assert.equal(side[0].cwd, source[0].cwd);
  // The source's compaction, as one of its own.
  assert.deepEqual(side.filter(e => e.type === 'compaction').map(e => e.summary), source.filter(e => e.type === 'compaction').map(e => e.summary));
  assert.ok(side.findIndex(e => e.type === 'compaction') < side.findLastIndex(e => e.type === 'message'));
  const sees = entries => JSON.stringify(buildSessionContext(entries.filter(e => e.type !== 'session')).messages.map(({ timestamp, ...m }) => m));
  assert.equal(sees(side), sees(source));
  assert.ok(statSync(thread.path).size < statSync(parent.path).size);
  assert.equal(side.filter(e => e.type === 'message' && e.message.role === 'user').some(e => JSON.stringify(e.message.content).includes('first')), false, 'nothing from before the compaction');
  // Its model gets what the source's would.
  const aside = (await client.turn(thread.id, 'aside')).items.at(-1).text;
  assert.match((await f.calls()).at(-1).system, /SIDE CHAT RULES/);
  assert.equal(aside, (await client.turn(parent.id, 'aside')).items.at(-1).text);
  assert.match(aside, /third\|aside$/);
  // One asking for an effort alone takes it on the source's model.
  const { thread: high } = await client.request('thread/fork', sideChat(parent.id, { attachToSource: true, effort: 'high' }));
  assert.deepEqual([protocol.loaded.get(high.id).state.model.id, protocol.loaded.get(high.id).state.thinkingLevel], ['reasoning', 'high']);
});

test('a Side Chat takes the memory snapshots of the source\'s latest compaction as its own, where they were', () => {
  const line = e => JSON.stringify(e);
  const message = (id, parentId, role, text) => ({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:00.000Z', message: role === 'assistant'
    ? { role, content: [{ type: 'text', text }], api: 'x', provider: 'p', model: 'm', stopReason: 'stop', timestamp: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }
    : { role, content: text, timestamp: 1 } });
  const memory = (id, parentId, boundary, kind, section) => ({ type: 'custom', id, parentId, timestamp: '2026-01-01T00:00:00.000Z', customType: 'tape-memory', data: { boundary, kind, section, timestamp: 1 } });
  const text = [
    { type: 'session', version: 3, id: 's', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/w' },
    memory('m0', null, null, 'base', 'old'),
    message('u1', 'm0', 'user', 'first'), message('a1', 'u1', 'assistant', 'one'),
    message('u2', 'a1', 'user', 'second'), message('a2', 'u2', 'assistant', 'two'),
    { type: 'compaction', id: 'c1', parentId: 'a2', timestamp: '2026-01-01T00:00:00.000Z', summary: 'S', firstKeptEntryId: 'u2', tokensBefore: 10 },
    memory('m1', 'c1', 'c1', 'base', 'new'),
    message('u3', 'm1', 'user', 'third'), message('a3', 'u3', 'assistant', 'three'),
    memory('m2', 'a3', 'c1', 'update', 'newer'),
  ].map(line).join('\n') + '\n{"type":"mess\n' + line(message('u4', 'm2', 'user', 'fourth')) + '\n';
  const { header, steps } = visibleContext(text, { buildSessionContext, buildSessionProjection });
  assert.equal(header.id, 's');
  const order = steps.map(s => s.compaction ? `compaction:${s.compaction.summary}` : s.custom ? `${s.custom.kind}:${s.custom.section}` : s.message.role);
  if (buildSessionProjection) assert.deepEqual(order, ['user', 'assistant', 'compaction:S', 'base:new', 'user', 'assistant', 'update:newer', 'user']);
  else assert.deepEqual(order, ['compactionSummary', 'user', 'assistant', 'user', 'assistant', 'user']);
});

test('a copy sees what its source sees, through compactions and a prompt kept only in a compaction', { skip: !buildSessionProjection }, () => {
  const { SessionManager } = piPackage;
  const answer = text => ({ role: 'assistant', content: [{ type: 'text', text }], api: 'x', provider: 'p', model: 'm', stopReason: 'stop', timestamp: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
  const user = text => ({ role: 'user', content: text, timestamp: 1 });
  const system = (sections, content = '') => ({ role: 'system', content, sections, timestamp: 1 });
  const sees = sm => JSON.stringify(buildSessionContext(sm.getEntries()).messages.map(({ timestamp, ...m }) => m));
  const copyOf = source => {
    const text = [source.getHeader(), ...source.getEntries()].map(e => JSON.stringify(e)).join('\n');
    const copy = SessionManager.inMemory('/w');
    writeCopy(copy, visibleContext(text, { buildSessionContext, buildSessionProjection }).steps);
    return copy;
  };
  // Two compactions, with a prompt section changed between them.
  const a = SessionManager.inMemory('/w');
  a.appendMessage(system({ preamble: 'P', cwd: '/w' }, 'base instructions')); a.appendMessage(user('one')); a.appendMessage(answer('1'));
  a.appendCompaction('S1', null, 10);
  a.appendMessage(system({ cwd: '/x' }, 'more instructions')); const kept = a.appendMessage(user('two')); a.appendMessage(answer('2'));
  a.appendCompaction('S2', kept, 20);
  a.appendMessage(user('three')); a.appendMessage(answer('3'));
  assert.equal(sees(copyOf(a)), sees(a));
  // A history whose prompt is only in its compaction's record: the raw system message is on another branch.
  const b = SessionManager.inMemory('/w');
  b.appendMessage(system({ preamble: 'Q' })); b.appendMessage(user('x')); b.appendMessage(answer('x'));
  b.appendCompaction('S', null, 10);
  const entries = b.getEntries(), compaction = entries.at(-1);
  const text = [b.getHeader(), { ...compaction, parentId: null }, { type: 'message', id: 'u9', parentId: compaction.id, timestamp: compaction.timestamp, message: user('y') }].map(e => JSON.stringify(e)).join('\n');
  const copy = SessionManager.inMemory('/w');
  writeCopy(copy, visibleContext(text, { buildSessionContext, buildSessionProjection }).steps);
  const sourceEntries = text.split('\n').slice(1).map(l => JSON.parse(l));
  assert.equal(JSON.stringify(buildSessionContext(copy.getEntries()).messages.map(({ timestamp, ...m }) => m)), JSON.stringify(buildSessionContext(sourceEntries).messages.map(({ timestamp, ...m }) => m)));
});

test('an ephemeral Side Chat leaves nothing behind once it closes', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start({ releaseDelayMs: 200 });
  const parent = (await client.request('thread/start', { cwd: f.cwd })).thread;
  await client.turn(parent.id, 'first');

  const { thread } = await client.request('thread/fork', sideChat(parent.id, { ephemeral: true }));
  assert.equal(thread.ephemeral, true);
  // Time-ordered, as the App dates the visualizations of a thread by its ID.
  assert.match(thread.id, uuidV7);
  assert.equal(thread.attachedToThreadId ?? null, null);
  assert.equal((await client.turn(thread.id, 'aside')).items.at(-1).text, 'echo:first|aside');
  assert.match((await f.calls()).at(-1).system, /SIDE CHAT RULES/);
  assert.deepEqual((await client.request('thread/list', {})).data.map(t => t.id), [parent.id]);
  const file = protocol.loaded.get(thread.id).sessionFile;
  assert.ok(existsSync(file));

  client.disconnect();
  await waitFor(async () => { await protocol.releaseIdle(); return !protocol.loaded.has(thread.id); }, 'released');
  assert.equal(existsSync(dirname(file)), false);
  assert.deepEqual((await client.request('thread/list', {})).data.map(t => t.id), [parent.id]);
  assert.equal(protocol.meta.owned[thread.id], undefined);
  assert.ok(existsSync(join(f.sessions)), 'the sessions stay');
});

test('a Side Chat rejects settings it cannot honour', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const parent = (await client.request('thread/start', { cwd: f.cwd })).thread;
  await client.turn(parent.id, 'first');
  const error = async params => (await client.raw('thread/fork', params)).error?.message;
  assert.equal(await error(sideChat(parent.id, { attachToSource: true, ephemeral: true })), 'attachToSource and ephemeral cannot be combined.');
  assert.match(await error(sideChat(parent.id, { ephemeral: true, lastTurnId: 'x' })), /whole thread/);
  // A Side Chat is forked from its source.
  const { thread: side } = await client.request('thread/fork', sideChat(parent.id, { attachToSource: true }));
  assert.equal(await error({ threadId: side.id }), 'A Side Chat cannot be forked; fork its source thread instead.');
  // One whose settings fail leaves nothing behind.
  const before = Object.keys(protocol.meta.attached);
  assert.ok(await error(sideChat(parent.id, { attachToSource: true, model: 'fixture/missing' })));
  assert.deepEqual(Object.keys(protocol.meta.attached), before);
  assert.deepEqual(readdirSync(join(protocol.stateDir, 'attached-sessions'), { recursive: true }).filter(name => name.endsWith('.jsonl')).length, 1);
  // A thread without a message yet has nothing to talk about aside.
  const fresh = (await client.request('thread/start', { cwd: f.cwd })).thread;
  assert.equal(await error(sideChat(fresh.id, { attachToSource: true })), 'Send a message in this thread before opening a Side Chat.');
  assert.equal(await error(sideChat(side.id, { ephemeral: true })), 'A Side Chat cannot be forked; fork its source thread instead.');
  // Only text message items go in.
  const inject = async items => (await client.raw('thread/inject_items', { threadId: side.id, items })).error?.message;
  assert.equal(await inject([{ type: 'function_call', name: 'x', arguments: '{}', call_id: 'c' }]), 'Codex Remote adds only user message items with input_text content, and what a visualization sends.');
  // A plain fork still takes no instructions.
  assert.equal(await error({ threadId: parent.id, developerInstructions: 'x' }), 'developerInstructions overrides are not supported by Codex Remote.');
});

test('opening a Side Chat holds no lock on its source, and one whose source goes meanwhile goes too', { timeout: 120000 }, async t => {
  // The source is deleted once its Side Chat's Pi has started, and once that Pi has copied it.
  for (const when of ['started', 'copied']) {
    const f = await setup(t);
    const { protocol, client } = f.start();
    const parent = (await client.request('thread/start', { cwd: f.cwd })).thread;
    await client.turn(parent.id, 'first');
    const open = protocol.sessions.open.bind(protocol.sessions);
    protocol.sessions.open = async options => {
      if (!options.plain) return open(options);
      protocol.sessions.open = open;
      const rpc = await open(options);
      if (when === 'started') await client.request('thread/delete', { threadId: parent.id });
      else {
        const request = rpc.request.bind(rpc);
        rpc.request = async (type, params) => {
          const result = await request(type, params);
          if (type === 'prompt') { rpc.request = request; await client.request('thread/delete', { threadId: parent.id }); }
          return result;
        };
      }
      return rpc;
    };
    const forked = await client.raw('thread/fork', sideChat(parent.id, { attachToSource: true }));
    assert.equal(forked.error?.message, 'Thread not found.', when);
    assert.deepEqual(protocol.meta.attached ?? {}, {}, when);
    assert.deepEqual(existsSync(protocol.attachedDir) ? readdirSync(protocol.attachedDir, { recursive: true }).filter(name => name.endsWith('.jsonl')) : [], [], when);
    await protocol.close();
  }
});

test('a Side Chat whose Pi lacks the copy command, or does not take it, sends it nothing more and leaves nothing behind', { timeout: 60000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const parent = (await client.request('thread/start', { cwd: f.cwd })).thread;
  await client.turn(parent.id, 'first');
  const open = protocol.sessions.open.bind(protocol.sessions);
  // The next Side Chat's Pi: without the command, or one that does not handle it.
  const opened = [];
  const lacking = (how, sent) => {
    protocol.sessions.open = async options => {
      if (!options.plain) return open(options);
      protocol.sessions.open = open;
      const rpc = await open(options), request = rpc.request.bind(rpc);
      opened.push(rpc);
      rpc.request = async (type, params) => {
        sent.push(type);
        if (type === 'get_commands') return how === 'missing' ? { commands: [] } : request(type, params);
        return type === 'prompt' ? { disposition: 'queued' } : request(type, params);
      };
      return rpc;
    };
  };
  for (const [i, [how, code, expected]] of [
    ['missing', undefined, 'Side Chat could not start in Pi. Try again.'],
    ['missing', { running: 'a', current: async () => 'a' }, 'Side Chat could not start in Pi. Try again.'],
    ['unhandled', undefined, 'Side Chat could not start in Pi. Try again.'],
    // A daemon behind the code on disk hands over once idle; the Side Chat's Pi, new, loads what is on disk.
    ['missing', { running: 'a', current: async () => 'b' }, 'Codex Remote is updating. Try again shortly.'],
    ['unhandled', { running: 'a', current: async () => 'b' }, 'Codex Remote is updating. Try again shortly.'],
  ].entries()) {
    const sent = [];
    protocol.code = code;
    lacking(how, sent);
    const forked = await client.raw('thread/fork', sideChat(parent.id, { attachToSource: true }));
    assert.equal(forked.error?.message, expected, `case ${i}`);
    assert.equal(forked.error?.code, -32000);
    // Its Pi goes with it.
    assert.ok(opened.at(-1).closing);
    assert.equal(sent.filter(type => type === 'prompt').length, how === 'missing' ? 0 : 1);
    assert.deepEqual(protocol.meta.attached ?? {}, {});
  }
});
