import "./isolated.mjs";
import assert from 'node:assert/strict';
import test from 'node:test';
import { model, setup, stubProtocol } from './harness.mjs';
import { historyCursor, historyPage } from '../src/pages.mjs';
import { searchableText } from '../src/history.mjs';
import { matches } from '../src/handlers/history.mjs';
import { threadsHandlers } from '../src/handlers/threads.mjs';

test('filtered history pages preserve anchors and stop after finding the next page', () => {
  const values = Array.from({ length: 100 }, (_, id) => ({ id: String(id), visible: id % 3 === 0 }));
  const context = { threadId: 'thread', scope: 'items' };
  const getId = value => value.id;
  let visited = 0;
  const filter = value => { visited++; return value.visible; };
  const first = historyPage(values, { limit: 2 }, getId, context, filter);
  assert.deepEqual(first, {
    data: [values[0], values[3]], nextCursor: historyCursor('3', false, context),
    backwardsCursor: historyCursor('0', true, context),
  });
  assert.equal(visited, 7);
  const next = historyPage(values, { limit: 2, cursor: first.nextCursor }, getId, context, filter);
  assert.deepEqual(next.data, [values[6], values[9]]);
  assert.deepEqual(historyPage(values, { limit: 2, cursor: next.backwardsCursor }, getId, context, filter), next);
  const tail = historyPage(values, { limit: 2, cursor: historyCursor('95', true, context) }, getId, context, filter);
  assert.deepEqual(tail.data, [values[96], values[99]]);
  assert.equal(tail.nextCursor, null);
  assert.deepEqual(historyPage(values, { cursor: historyCursor('99', false, context) }, getId, context, filter), {
    data: [], nextCursor: null, backwardsCursor: null,
  });
});

test('real Pi search occurrences and timeline preserve Unicode ranges, pagination and restart anchors', async t => {
  const env = await setup(t);
  const first = env.start();
  const { client } = first;
  const { thread } = await client.request('thread/start', { model });
  const threadId = thread.id;
  const search = params => client.request('thread/searchOccurrences', { threadId, ...params });
  const timeline = params => client.request('thread/timeline/list', { threadId, ...params });
  const completed = await client.turn(threadId, '😀 Needle needle İ &amp; **visible** [label](https://hidden.example)');
  const occurrences = await search({ searchTerm: 'needle' });
  assert.equal(occurrences.data.length, 4);
  assert.ok(occurrences.data.every(hit => hit.turnId === completed.id));
  assert.deepEqual(occurrences.data[0].snippetMatchRange, { start: 3, end: 9 });
  const anchored = await client.request('thread/turns/list', { threadId, cursor: occurrences.data[0].turnCursor, itemsView: 'full' });
  assert.equal(anchored.data[0].id, completed.id);
  const userId = anchored.data[0].items.find(item => item.type === 'userMessage').id;
  const assistantId = anchored.data[0].items.findLast(item => item.type === 'agentMessage').id;
  assert.deepEqual(occurrences.data.map(hit => hit.itemId), [userId, userId, assistantId, assistantId]);
  const firstOccurrence = await search({ searchTerm: 'needle', limit: 1 });
  const remaining = await search({ searchTerm: 'needle', cursor: firstOccurrence.nextCursor });
  assert.deepEqual([firstOccurrence.data[0], ...remaining.data], occurrences.data);
  assert.equal(remaining.nextCursor, null);
  for (const searchTerm of ['', ' \n ', 'NEEDLE']) {
    const response = await client.raw('thread/searchOccurrences', { threadId, searchTerm, cursor: firstOccurrence.nextCursor });
    assert.equal(response.error.code, -32602);
  }
  const { thread: other } = await client.request('thread/start', { model });
  assert.equal((await client.raw('thread/searchOccurrences', { threadId: other.id, searchTerm: 'needle', cursor: firstOccurrence.nextCursor })).error.code, -32602);
  assert.deepEqual((await search({ searchTerm: 'hidden.example' })).data.map(hit => hit.itemId), [userId]);
  const entity = (await search({ searchTerm: '&' })).data.find(hit => hit.itemId === assistantId);
  assert.ok(entity.snippet.includes('İ & visible label'));
  assert.equal(entity.snippet.slice(entity.snippetMatchRange.start, entity.snippetMatchRange.end), '&');
  const expanded = (await search({ searchTerm: 'i' })).data.filter(hit => hit.snippet.slice(hit.snippetMatchRange.start, hit.snippetMatchRange.end) === 'İ');
  assert.equal(expanded.length, 2);
  assert.ok(expanded.every(hit => hit.snippetMatchRange.end - hit.snippetMatchRange.start === 1));

  const page = await timeline({ limit: 3 });
  assert.deepEqual(page.data.map(entry => entry.type), ['item', 'item', 'turnCompleted']);
  assert.deepEqual(page.data.map(entry => entry.position), [1, 2, 3]);
  assert.equal(page.activeRealtimeSessionAtPageStart, null);
  assert.equal(page.data[2].started_at, anchored.data[0].startedAt);
  assert.equal(page.data[2].completed_at, anchored.data[0].completedAt);
  const older = await timeline({ cursor: page.nextCursor });
  assert.deepEqual(older.data.map(entry => entry.type), ['turnStarted']);
  assert.equal(older.nextCursor, null);
  assert.equal((await client.raw('thread/timeline/list', { threadId: other.id, cursor: page.nextCursor })).error.code, -32602);

  await client.turn(threadId, '😀'.repeat(60) + 'MATCH' + '😀'.repeat(110));
  const full = await timeline({});
  const tail = await timeline({ limit: 1 });
  const beforeTail = await timeline({ cursor: tail.nextCursor });
  assert.deepEqual(tail.data, full.data.slice(-1));
  assert.deepEqual(beforeTail.data, full.data.slice(0, -1));

  const long = (await search({ searchTerm: 'match' })).data[0];
  assert.ok(long.snippet.startsWith('... '));
  assert.ok(long.snippet.endsWith(' ...'));
  assert.equal(long.snippetMatchRange.start, 4 + 49 * 2);
  assert.equal(long.snippet.slice(long.snippetMatchRange.start, long.snippetMatchRange.end), 'MATCH');
  assert.deepEqual(await timeline({ cursor: page.nextCursor }), older);
  assert.deepEqual((await search({ searchTerm: 'needle', cursor: firstOccurrence.nextCursor })).data.slice(0, 3), remaining.data);

  const { turn: active } = await client.request('turn/start', { threadId, input: [{ type: 'text', text: 'hold', text_elements: [] }] });
  await client.notification('item/agentMessage/delta', params => params.turnId === active.id);
  const live = await timeline({});
  assert.ok(live.data.some(entry => entry.type === 'turnStarted' && entry.turn_id === active.id));
  assert.ok(!live.data.some(entry => entry.type === 'turnCompleted' && entry.turn_id === active.id));
  const liveTail = await timeline({ limit: 1 });
  assert.deepEqual(liveTail.data, live.data.slice(-1));
  assert.deepEqual((await timeline({ cursor: liveTail.nextCursor })).data, live.data.slice(0, -1));
  await client.request('turn/interrupt', { threadId, turnId: active.id });
  await client.notification('turn/completed', params => params.turn.id === active.id);

  const savedSearch = await search({ searchTerm: 'needle' });
  const savedTimeline = await timeline({});
  await first.protocol.close();
  const second = env.start();
  assert.deepEqual(await second.client.request('thread/searchOccurrences', { threadId, searchTerm: 'needle' }), savedSearch);
  const restored = await second.client.request('thread/timeline/list', { threadId });
  assert.deepEqual(restored.data.filter(entry => entry.type === 'item').map(entry => entry.item.id), savedTimeline.data.filter(entry => entry.type === 'item').map(entry => entry.item.id));
});

test('thread/items/read returns canonical stored items, deduplicates, omits missing IDs and validates bounds', async t => {
  const threadId = 'thread-1';
  const turn = {
    id: 'turn-1', status: 'completed', error: null, startedAt: 1, completedAt: 2, durationMs: 1000, itemsView: 'full',
    items: [
      { type: 'userMessage', id: 'i1', content: [{ type: 'text', text: 'hi', text_elements: [] }] },
      { type: 'agentMessage', id: 'i2', text: 'first', phase: 'commentary', delivery: null, memoryCitation: null },
      { type: 'agentMessage', id: 'i3', text: 'done', phase: 'final_answer', delivery: null, memoryCitation: null },
    ],
  };
  let stateDir;
  const { dir, client } = await stubProtocol(t, {
    prefix: 'remote-items-read-',
    history: {
      listSessions: async () => [{ id: threadId, path: '/tmp/t1.jsonl', cwd: stateDir, created: new Date(1000), modified: new Date(2000), name: 't1', firstMessage: 'hi' }],
      loadSession: async () => ({ header: { version: 3, id: threadId }, entries: [], leafId: null }),
      projectTurns: () => [turn],
      projectHistory: () => ({ turns: [turn] }),
    },
  });
  stateDir = dir;

  const res = await client.request('thread/items/read', { threadId, turnId: 'turn-1', itemIds: ['i3', 'missing', '', 'i1', 'i3'] });
  assert.deepEqual(res.data.map(entry => [entry.turnId, entry.item.id]), [['turn-1', 'i1'], ['turn-1', 'i3']]);

  for (const params of [
    { threadId, turnId: 'turn-1', itemIds: [] },
    { threadId, turnId: 'turn-1', itemIds: Array.from({ length: 101 }, (_, i) => `i${i}`) },
    { threadId, turnId: 'turn-1', itemIds: [123] },
    { threadId, turnId: 'missing-turn', itemIds: ['i1'] },
    { threadId: 'missing-thread', turnId: 'turn-1', itemIds: ['i1'] },
  ]) {
    assert.equal((await client.raw('thread/items/read', params)).error?.code, -32602, JSON.stringify(params));
  }
});

test('thread/search/stream emits per-connection partials and honors cross-kind isolated cancellation', async t => {
  let stateDir;
  let gate;
  let gateEntered;
  const { dir, protocol } = await stubProtocol(t, {
    prefix: 'remote-search-stream-',
    history: {
      listSessions: async () => Array.from({ length: 10 }, (_, i) => ({
        id: `t-${i}`, path: `/tmp/t-${i}.jsonl`, cwd: stateDir,
        created: new Date(1000 + i * 1000), modified: new Date(1000 + i * 1000), name: `thread ${i}`, firstMessage: `needle ${i}`,
      })),
      readSearchText: async path => {
        if (gate && path.endsWith('t-1.jsonl')) { gateEntered?.(); await gate; }
        return `matched needle in ${path}`;
      },
    },
  });
  stateDir = dir;

  const clientA = [];
  const clientB = [];
  const emitA = message => clientA.push(message);
  const emitB = message => clientB.push(message);
  await protocol.handle({ id: 0, method: 'initialize', params: { clientInfo: { name: 'a', version: '1' } } }, emitA);
  await protocol.handle({ id: 0, method: 'initialize', params: { clientInfo: { name: 'b', version: '1' } } }, emitB);

  await protocol.handle({ id: 's-1', method: 'thread/search/stream', params: { searchTerm: ' needle ', limit: 3 } }, emitA);
  const partials = clientA.filter(m => m.method === 'thread/search/partial');
  const finalIndex = clientA.findIndex(m => m.id === 's-1');
  assert.equal(partials.reduce((sum, m) => sum + m.params.data.length, 0), 3, 'provisional rows are capped at page limit');
  assert.ok(partials.every(m => m.params.requestId === 's-1' && clientA.indexOf(m) < finalIndex));
  assert.equal(clientA[finalIndex].result.data.length, 3);
  assert.equal(clientB.filter(m => m.method === 'thread/search/partial').length, 0, 'partials stay on requesting connection');

  const oversized = [];
  await protocol.handle({ id: 2, method: 'thread/search/stream', params: { searchTerm: 'a'.repeat(65_537) } }, m => oversized.push(m));
  assert.equal(oversized.at(-1).error?.code, -32602);

  // In-flight stream search: duplicate ID rejected; wrong cancel kind & wrong connection do not cancel; matching cancel aborts cleanly.
  let release;
  gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { gateEntered = resolve; });
  clientA.length = 0;
  const inflight = protocol.handle({ id: 42, method: 'thread/search/stream', params: { searchTerm: 'needle' } }, emitA);
  await entered;
  await protocol.handle({ id: 42, method: 'thread/search', params: { searchTerm: 'needle' } }, emitA);
  assert.equal(clientA.find(m => m.id === 42)?.error?.code, -32602, 'duplicate in-flight requestId rejected');
  clientA.length = 0;
  await protocol.handle({ id: 43, method: 'thread/search/cancel', params: { requestId: 42 } }, emitA);
  await protocol.handle({ id: 44, method: 'thread/search/stream/cancel', params: { requestId: 42 } }, emitB);
  assert.equal(clientA.find(m => m.id === 43).error, undefined);
  assert.equal(protocol.searches.get(emitA)?.get(42)?.controller.signal.aborted, false, 'wrong kind and wrong connection must not cancel');
  await protocol.handle({ id: 45, method: 'thread/search/stream/cancel', params: { requestId: 42 } }, emitA);
  await protocol.handle({ id: 46, method: 'thread/search/stream/cancel', params: { requestId: 42 } }, emitA);
  release();
  await inflight;
  const aborted = clientA.find(m => m.id === 42);
  assert.equal(aborted.error?.code, -32000);
  assert.equal(aborted.error?.message, 'Search cancelled.');
  assert.equal(clientA.filter(m => m.method === 'thread/search/partial').length, 0);

  // In-flight non-stream search cancelled by thread/search/cancel.
  gate = new Promise(resolve => { release = resolve; });
  const enteredPlain = new Promise(resolve => { gateEntered = resolve; });
  clientA.length = 0;
  const plain = protocol.handle({ id: 7, method: 'thread/search', params: { searchTerm: 'needle' } }, emitA);
  await enteredPlain;
  await protocol.handle({ id: 8, method: 'thread/search/cancel', params: { requestId: 7 } }, emitA);
  release();
  await plain;
  assert.equal(clientA.find(m => m.id === 7).error?.message, 'Search cancelled.');
});

async function setupUnicodeSearch(t, text = `${'İ'.repeat(100)} needle ${'x'.repeat(200)}`) {
  let stateDir;
  const { dir, client } = await stubProtocol(t, {
    prefix: 'remote-search-unicode-',
    history: {
      listSessions: async () => [{ id: 't-u', path: '/tmp/t-u.jsonl', cwd: stateDir, created: new Date(1000), modified: new Date(1000), name: 'unicode', firstMessage: 'hi' }],
      readSearchText: async () => text,
    },
  });
  stateDir = dir;
  return client;
}

test('thread/search snippet maps match offset after case-expanding characters', async t => {
  const client = await setupUnicodeSearch(t, `${'İ'.repeat(100)} 😀 needle ${'😀'.repeat(80)}`);
  const res = await client.request('thread/search', { searchTerm: 'needle' });
  assert.equal(res.data.length, 1);
  assert.equal(res.data[0].snippet, `${'İ'.repeat(57)} 😀 needle ${'😀'.repeat(59)}`);
  assert.equal(res.data[0].snippet.isWellFormed(), true);
});

test('thread/search/stream snippet maps match offset in partial and final results', async t => {
  const client = await setupUnicodeSearch(t, `${'İ'.repeat(100)} needle ${'x'.repeat(200)}`);
  const res = await client.request('thread/search/stream', { searchTerm: 'needle' });
  const partial = client.records.find(m => m.method === 'thread/search/partial');
  const expected = `${'İ'.repeat(59)} needle ${'x'.repeat(59)}`;
  assert.equal(partial.params.data[0].snippet, expected);
  assert.equal(res.data[0].snippet, expected);
});

test('thread/search/stream validates pagination before scanning and skips ENOENT files', async t => {
  let stateDir;
  let reads = 0;
  const { dir, client } = await stubProtocol(t, {
    prefix: 'remote-search-enoent-',
    history: {
      listSessions: async () => [
        { id: 't-gone', path: '/tmp/t-gone.jsonl', cwd: stateDir, created: new Date(1000), modified: new Date(1000), name: 'gone', firstMessage: 'needle' },
        { id: 't-ok', path: '/tmp/t-ok.jsonl', cwd: stateDir, created: new Date(2000), modified: new Date(2000), name: 'ok', firstMessage: 'needle' },
      ],
      readSearchText: async path => {
        reads++;
        if (path.endsWith('t-gone.jsonl')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return 'found needle here';
      },
    },
  });
  stateDir = dir;

  const badCursor = await client.raw('thread/search/stream', { searchTerm: 'needle', cursor: 'bad' });
  assert.equal(badCursor.error?.code, -32602);
  assert.equal(client.records.filter(m => m.method === 'thread/search/partial').length, 0);
  assert.equal(reads, 0, 'invalid cursor must reject before scanning files');

  const ok = await client.request('thread/search/stream', { searchTerm: 'needle' });
  assert.deepEqual(ok.data.map(hit => hit.thread.id), ['t-ok']);
  assert.deepEqual(client.records.filter(m => m.method === 'thread/search/partial').flatMap(m => m.params.data.map(hit => hit.thread.id)), ['t-ok']);
});

test('matches preserves Unicode and surrogate boundaries in both modes', () => {
  const cases = [
    ['hello Needle world', 'needle', [[6, 12]]],
    ['中文 😀 Needle 𐐀 ΟΣ ẞ', 'needle', [[6, 12]]],
    ['😀 𐐀 tail', '𐐨', [[3, 5]]],
    ['ΟΣ tail', 'ος', [[0, 2]]],
    ['İ needle', 'needle', [[2, 8]]],
    ['abc İ suffix', 'i', [[4, 5]]],
    ['😀', '\ud83d', [[0, 2]]],
    ['😀', '\ude00', [[0, 2]]],
  ];
  for (const [text, needle, expected] of cases) {
    assert.deepEqual(matches(text, needle, { first: true }), expected);
    assert.deepEqual(matches(text, needle, { first: true }), matches(text, needle).slice(0, 1));
  }
  assert.deepEqual(matches('no hit', 'needle', { first: true }), []);
  assert.deepEqual(matches('😀😀 😀😀', '\ude00\ud83d'), [[0, 4], [5, 9]]);
  assert.deepEqual(matches('İ İ', '\u0307'), [[0, 1], [2, 3]]);
});

test('thread/turns/list accepts uint32 limits, clamping them to a nonempty bounded page', async () => {
  const turns = Array.from({ length: 600 }, (_, index) => ({ id: `turn-${index}`, items: [] }));
  const protocol = { thread: async () => ({}), turns: async () => [...turns], historyContext: threadId => ({ threadId, scope: 'turns' }) };
  const list = limit => threadsHandlers['thread/turns/list'].call(protocol, { threadId: 'thread', limit, itemsView: 'notLoaded' });
  const empty = await list(0);
  assert.deepEqual(empty.data.map(turn => turn.id), ['turn-599']);
  assert.ok(empty.nextCursor);
  assert.equal((await list(501)).data.length, 500);
  for (const limit of [-1, 1.5, '1']) await assert.rejects(list(limit), error => error.code === -32602);
});

test('thread/list sorts section_position by recency', async () => {
  const catalog = new Map([
    ['old', { id: 'old', created: '2026-01-02T00:00:00Z', modified: '2026-01-03T00:00:00Z' }],
    ['new', { id: 'new', created: '2026-01-01T00:00:00Z', modified: '2026-01-04T00:00:00Z' }],
  ]);
  const protocol = { catalog, loaded: new Map(), meta: { archives: {} }, thread: async id => ({ id }) };
  const list = sortKey => threadsHandlers['thread/list'].call(protocol, { useStateDbOnly: true, sortKey });
  assert.deepEqual((await list('section_position')).data.map(thread => thread.id), ['new', 'old']);
  assert.deepEqual((await list('created_at')).data.map(thread => thread.id), ['old', 'new']);
  await assert.rejects(list('position'), error => error.code === -32602 && /section_position/.test(error.message));
});

test('searchOccurrences indexes every final_answer and legacy fallback without folded commentary; global search matches public answers', async t => {
  const threadId = 'thread-search-answers';
  const turns = [
    {
      id: 't1', status: 'completed', error: null, startedAt: 1, completedAt: 2, durationMs: 1000, itemsView: 'full',
      items: [
        { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'ask', text_elements: [] }] },
        { type: 'agentMessage', id: 'm1', text: 'alpha needle', phase: 'final_answer', delivery: null, memoryCitation: null },
        { type: 'agentMessage', id: 'm2', text: 'beta needle', phase: 'final_answer', delivery: null, memoryCitation: null },
        { type: 'agentMessage', id: 'c1', text: 'folded needle commentary', phase: 'commentary', delivery: null, memoryCitation: null },
      ],
    },
    {
      id: 't2', status: 'completed', error: null, startedAt: 3, completedAt: 4, durationMs: 1000, itemsView: 'full',
      items: [
        { type: 'agentMessage', id: 'legacy-1', text: 'legacy needle body', phase: null, delivery: null, memoryCitation: null },
        { type: 'agentMessage', id: 'c2', text: 'background needle commentary', phase: 'commentary', delivery: null, memoryCitation: null },
      ],
    },
  ];
  const entries = [
    { type: 'message', id: 's1', parentId: null, message: { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }] } },
    { type: 'message', id: 'u1', parentId: 's1', message: { role: 'user', content: 'prompt' } },
    { type: 'message', id: 'r1', parentId: 'u1', message: { role: 'toolResult', toolCallId: 'm1', toolName: 'message_user', content: [], details: { toUser: { text: 'public toUser needle' } }, isError: false } },
    { type: 'message', id: 'r2', parentId: 'r1', message: { role: 'toolResult', toolCallId: 'm2', toolName: 'message_user', content: [], details: { toUser: { text: '   ' } }, isError: false } },
    { type: 'message', id: 'r3', parentId: 'r2', message: { role: 'toolResult', toolCallId: 'm3', toolName: 'message_user', content: [], details: { toUser: { text: 'failed needle' } }, isError: true } },
    { type: 'message', id: 'a1', parentId: 'r3', message: { role: 'assistant', content: [{ type: 'text', text: 'hidden closing commentary' }], stopReason: 'stop' } },
  ];
  let stateDir;
  const { dir, client } = await stubProtocol(t, {
    prefix: 'remote-search-answers-',
    history: {
      listSessions: async () => [{ id: threadId, path: '/tmp/t1.jsonl', cwd: stateDir, created: new Date(1000), modified: new Date(2000), name: 't1', firstMessage: 'ask' }],
      loadSession: async () => ({ header: { version: 3, id: threadId }, entries, leafId: 'a1' }),
      readSearchText: async () => searchableText(entries),
      projectTurns: () => turns,
      projectHistory: () => ({ turns }),
    },
  });
  stateDir = dir;

  const occ = await client.request('thread/searchOccurrences', { threadId, searchTerm: 'needle' });
  assert.deepEqual(occ.data.map(hit => [hit.turnId, hit.itemId]), [['t1', 'm1'], ['t1', 'm2'], ['t2', 'legacy-1']]);
  assert.equal((await client.request('thread/search', { searchTerm: 'public toUser needle' })).data.length, 1);
  assert.equal((await client.request('thread/search/stream', { searchTerm: 'public toUser needle' })).data.length, 1);
  assert.equal((await client.request('thread/search', { searchTerm: 'hidden closing commentary' })).data.length, 0);
  assert.equal((await client.request('thread/search', { searchTerm: 'failed needle' })).data.length, 0);
});

test('global search and searchOccurrences match identical markdown-rendered text for assistant and message_user answers', async t => {
  for (const kind of ['plain', 'toUser']) {
    const threadId = `thread-md-${kind}`;
    const md = '[hello](https://example.com) **world** &amp; tail';
    const entries = kind === 'plain'
      ? [
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: 'ask' } },
        { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: md }], stopReason: 'stop' } },
      ]
      : [
        { type: 'message', id: 's1', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'system', content: '', toolsAdded: [{ name: 'message_user' }] } },
        { type: 'message', id: 'u1', parentId: 's1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'user', content: 'ask' } },
        { type: 'message', id: 'r1', parentId: 'u1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'toolResult', toolCallId: 'm1', toolName: 'message_user', content: [], details: { toUser: { text: md } }, isError: false } },
      ];
    const turns = [{
      id: 't1', status: 'completed', error: null, startedAt: 1, completedAt: 2, durationMs: 1000, itemsView: 'full',
      items: [
        { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: 'ask', text_elements: [] }] },
        { type: 'agentMessage', id: kind === 'plain' ? 'a1:0' : 'm1', text: md, phase: 'final_answer', delivery: null, memoryCitation: null },
      ],
    }];
    let stateDir;
    const { dir, client } = await stubProtocol(t, {
      prefix: `remote-md-search-${kind}-`,
      history: {
        listSessions: async () => [{ id: threadId, path: `/tmp/${threadId}.jsonl`, cwd: stateDir, created: new Date(1000), modified: new Date(2000), name: kind, firstMessage: 'ask' }],
        loadSession: async () => ({ header: { version: 3, id: threadId }, entries, leafId: entries.at(-1).id }),
        readSearchText: async () => searchableText(entries),
        projectTurns: () => turns,
        projectHistory: () => ({ turns }),
      },
    });
    stateDir = dir;

    for (const term of ['hello world & tail', 'example.com']) {
      const occ = (await client.request('thread/searchOccurrences', { threadId, searchTerm: term })).data.length;
      const globalHits = (await client.request('thread/search', { searchTerm: term })).data.length;
      const streamHits = (await client.request('thread/search/stream', { searchTerm: term })).data.length;
      assert.equal(occ > 0, term === 'hello world & tail', `${kind} occurrences for ${term}`);
      assert.equal(globalHits, occ, `${kind} global search for ${term}`);
      assert.equal(streamHits, occ, `${kind} stream search for ${term}`);
    }
  }
});
