import "./isolated.mjs";
import assert from 'node:assert/strict';
import { access, chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { model, setup, waitFor } from './harness.mjs';
import { dateOf } from '../src/handlers/files.mjs';
import { saveVisualization, VISUALIZE_DESCRIPTION, VISUALIZE_PARAMETERS } from '../src/visualize.mjs';

// The items of a turn as the App ends up with them: an item completed again, as an answer that grows, counts once.
const itemsOf = (client, turn) => [...new Map(client.records.filter(r => r.method === 'item/completed' && r.params.turnId === turn.id).map(r => [r.params.item.id, r.params.item])).values()];
const shown = items => items.flatMap(i => i.type === 'agentMessage' ? [[i.text, i.phase]] : i.type === 'userMessage' ? [] : [[i.type]]);

test('a visualization is saved in the thread\'s folder and shown where it was made, live and from history, and replaced by name', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const dir = join(f.state, 'pi/codex-remote/visualizations', ...dateOf(thread.id), thread.id);
  const expected = [['Working on it.', 'commentary'], ['::codex-inline-vis{file="chart-one.html"}', 'final_answer'], ['done:visualize', 'final_answer']];
  const first = await client.turn(thread.id, 'visualize chart-one <div>one</div>');
  assert.deepEqual(shown(itemsOf(client, first)), expected);
  assert.equal(await readFile(join(dir, 'chart-one.html'), 'utf8'), '<div>one</div>');
  // The same name replaces the file, and nothing else is left in the folder.
  await client.turn(thread.id, 'visualize chart-one <div>two</div>');
  assert.equal(await readFile(join(dir, 'chart-one.html'), 'utf8'), '<div>two</div>');
  assert.deepEqual(await readdir(dir), ['chart-one.html']);
  for (const p of ['pi/codex-remote/visualizations', join('pi/codex-remote/visualizations', ...dateOf(thread.id), thread.id)]) {
    assert.equal((await lstat(join(f.state, p))).mode & 0o777, 0o700, p);
  }
  // A name outside the rule fails, and nothing is shown.
  const bad = await client.turn(thread.id, 'visualize Chart <div>x</div>');
  assert.deepEqual(shown(itemsOf(client, bad)).map(([kind]) => kind), ['Working on it.', 'dynamicToolCall', 'done:visualize']);
  // History shows them as the live turns did.
  const reopened = f.start().client;
  const { thread: read } = await reopened.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.deepEqual(shown(read.turns[0].items), expected);
  assert.deepEqual(shown(read.turns[2].items).map(([kind]) => kind), ['Working on it.', 'dynamicToolCall', 'done:visualize']);
});

test('a visualization made beside a message or a file change shows in the same order live and from history', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true, messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const live = [];
  for (const calls of [[['message_user', { text: 'look' }], ['visualize', { name: 'pic', html: '<b>x</b>' }]],
    [['visualize', { name: 'pic-two', html: '<b>y</b>' }], ['write', { path: 'out.txt', content: 'z' }], ['message_user', { text: 'after' }]]]) {
    const turn = await client.turn(thread.id, `calls ${JSON.stringify(calls)}`);
    live.push(shown(itemsOf(client, turn)));
  }
  assert.ok(live.every(items => items.some(([text]) => text?.includes?.('::codex-inline-vis'))), JSON.stringify(live));
  const { thread: read } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.deepEqual(read.turns.map(turn => shown(turn.items)), live);
});

test('a Side Chat shows the visualizations it copied from its own folder, which goes when it ends', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true });
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, 'visualize chart-one <div>one</div>');
  const { thread: side } = await client.request('thread/fork', { threadId: thread.id, path: null, threadSource: 'user', developerInstructions: 'SIDE', excludeTurns: true, ephemeral: true });
  const dirOf = id => join(f.state, 'pi/codex-remote/visualizations', ...dateOf(id), id);
  assert.equal(await readFile(join(dirOf(side.id), 'chart-one.html'), 'utf8'), '<div>one</div>');
  // Its own visual of the same name leaves the source's as it was.
  await client.turn(side.id, 'visualize chart-one <div>side</div>');
  assert.equal(await readFile(join(dirOf(thread.id), 'chart-one.html'), 'utf8'), '<div>one</div>');
  await protocol.loaded.get(side.id).close();
  await waitFor(() => access(dirOf(side.id)).then(() => false, () => true), "the Side Chat's visualizations removed");
  assert.equal(await readFile(join(dirOf(thread.id), 'chart-one.html'), 'utf8'), '<div>one</div>');
});

test('saving writes only into the thread\'s own private folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-remote-vis-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state'), id = '019b5c2a-0000-7000-8000-000000000000';
  await mkdir(state, { mode: 0o700 });
  // A state directory reached through a linked folder is refused, as a read of it is, and nothing is written there.
  await mkdir(join(root, 'real/state'), { recursive: true, mode: 0o700 });
  await symlink(join(root, 'real'), join(root, 'alias'));
  await assert.rejects(saveVisualization(join(root, 'alias/state'), id, 'a', 'x'), /not a private folder/);
  assert.deepEqual(await readdir(join(root, 'real/state')), []);
  const dir = join(state, 'visualizations', ...dateOf(id), id);
  assert.equal(await saveVisualization(state, id, 'a-1', 'x'), join(dir, 'a-1.html'));
  await assert.rejects(saveVisualization(state, '6f9619ff-8b86-4011-b42d-00c04fc964ff', 'a', 'x'), { message: 'This conversation has no visualization folder.' });
  // A name as long as a file name may be still fits beside its temporary file.
  assert.ok(await saveVisualization(state, id, 'a'.repeat(250), 'x'));
  for (const name of ['A', 'a_b', '../a', 'a/b', '', 'a.html']) await assert.rejects(saveVisualization(state, id, name, 'x'), /lowercase letters/, name);
  await assert.rejects(saveVisualization(state, id, 'big', 'x'.repeat(5_000_001)), /over 5 MB/);
  assert.ok(await saveVisualization(state, id, 'edge', 'x'.repeat(5_000_000)));
  // A link in place of the file is replaced, not followed.
  const outside = join(root, 'outside.html');
  await writeFile(outside, 'kept');
  await symlink(outside, join(dir, 'linked.html'));
  await saveVisualization(state, id, 'linked', 'new');
  assert.equal(await readFile(outside, 'utf8'), 'kept');
  assert.equal((await lstat(join(dir, 'linked.html'))).isFile(), true);
  // A folder on the way that is a link, or that others may write, is refused before anything is written.
  const other = join(root, 'other'), id2 = '019b5c2a-0000-7000-8000-000000000001';
  await mkdir(other);
  await rm(join(state, 'visualizations'), { recursive: true });
  await symlink(other, join(state, 'visualizations'));
  await assert.rejects(saveVisualization(state, id2, 'a', 'x'), /not a private folder/);
  assert.deepEqual(await readdir(other), []);
  await rm(join(state, 'visualizations'));
  await mkdir(join(state, 'visualizations'), { mode: 0o777 });
  await chmod(join(state, 'visualizations'), 0o777);
  await assert.rejects(saveVisualization(state, id2, 'a', 'x'), /not a private folder/);
});

test('a visualization shows in the answer, which the App shows unfolded: with message_user, in the same item as what it says', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true, messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const turn = await client.turn(thread.id, `calls ${JSON.stringify([['message_user', { text: 'look' }], ['visualize', { name: 'pic', html: '<b>x</b>' }]])}`);
  const answers = itemsOf(client, turn).filter(i => i.type === 'agentMessage' && i.phase === 'final_answer');
  assert.deepEqual(answers.map(i => i.text), ['look\n\n::codex-inline-vis{file="pic.html"}']);
  const { thread: read } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.deepEqual(read.turns[0].items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer').map(i => i.text), ['look\n\n::codex-inline-vis{file="pic.html"}']);
});

test('search reads an answer without the lines that show its visualizations', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true, messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, `calls ${JSON.stringify([['message_user', { text: 'look' }], ['visualize', { name: 'pic', html: '<b>x</b>' }], ['message_user', { text: 'here' }], ['message_user', { text: '```\n::codex-inline-vis{file="example.html"}\n```' }], ['message_user', { text: 'a\r\n::codex-inline-vis{file="crlf.html"}\r\nb ::codex-inline-vis{plain.html}' }]])}`);
  // In the answer, not in the prompt that asked for it.
  const found = async searchTerm => (await client.request('thread/searchOccurrences', { threadId: thread.id, searchTerm, limit: 10 })).data.filter(o => o.itemId.startsWith('fixture-'));
  assert.equal((await found('look here')).length, 1);
  assert.equal((await found('pic.html')).length, 0);
  // One written out in a code block is text.
  assert.equal((await found('example.html')).length, 1);
  // Lines read as the App reads them: one ending in CR shows a visual; one without `file=` is text.
  assert.equal((await found('crlf.html')).length, 0);
  assert.equal((await found('plain.html')).length, 1);
});

test('a tool result shows a visual by its details.mcpApp, whichever tool gave it, live and from history', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true, messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const answer = turn => itemsOf(client, turn).filter(i => i.type === 'agentMessage' && i.phase === 'final_answer').map(i => i.text);
  const shownTurn = await client.turn(thread.id, `calls ${JSON.stringify([['message_user', { text: 'look' }], ['board', { name: 'tasks' }]])}`);
  assert.deepEqual(answer(shownTurn), ['look\n\n::codex-inline-vis{file="tasks.html"}']);
  // A version it does not know shows nothing.
  const unknown = await client.turn(thread.id, `calls ${JSON.stringify([['message_user', { text: 'again' }], ['board', { name: 'later', bad: true }]])}`);
  assert.deepEqual(answer(unknown), ['again']);
  // visualize says what it saved in the same field.
  await client.turn(thread.id, 'visualize chart-one <div>one</div>');
  const { thread: read } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.deepEqual(read.turns.slice(0, 2).map(turn => turn.items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer').map(i => i.text)), [['look\n\n::codex-inline-vis{file="tasks.html"}'], ['again']]);
  const { readFile: rf, readdir: rd } = await import('node:fs/promises');
  const file = (await rd(f.sessions, { recursive: true })).find(p => p.endsWith('.jsonl'));
  const results = (await rf(join(f.sessions, file), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.message?.role === 'toolResult' && e.message.toolName === 'visualize');
  const dir = join(f.state, 'pi/codex-remote/visualizations', ...dateOf(thread.id), thread.id);
  assert.deepEqual(results.at(-1).message.details.mcpApp, { v: 1, uri: 'ui://pi/visualize/chart-one', format: 'fragment', path: join(dir, 'chart-one.html') });
});

test('a visual of a tool whose item shows joins the answer under an ID of its own, and the tool\'s item completes, live and from history', { timeout: 120000 }, async t => {
  const f = await setup(t, { visualize: true, messageUser: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const turn = await client.turn(thread.id, `calls ${JSON.stringify([['board', { name: 'first' }], ['message_user', { text: 'said', visual: 'also' }]])}`);
  const done = client.records.filter(r => r.method === 'item/completed' && r.params.turnId === turn.id).map(r => r.params.item);
  const board = done.filter(i => i.type !== 'agentMessage' && i.type !== 'userMessage');
  assert.equal(board.length, 1);
  assert.equal(board[0].status, 'completed');
  const answers = [...new Map(done.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer').map(i => [i.id, i])).values()];
  assert.deepEqual(answers.map(i => [i.id.endsWith(':visual'), i.text]), [[true, '::codex-inline-vis{file="first.html"}\n\nsaid\n\n::codex-inline-vis{file="also.html"}']]);
  assert.notEqual(answers[0].id, board[0].id);
  const { thread: read } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  const items = read.turns[0].items;
  assert.equal(new Set(items.map(i => i.id)).size, items.length);
  assert.deepEqual(items.filter(i => i.id === board[0].id).map(i => [i.type, i.status]), [[board[0].type, 'completed']]);
  assert.deepEqual(items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer').map(i => i.text), [answers[0].text]);
});

test('visualize takes the fragment from a file at an absolute path instead, as it takes html, and no other file', { timeout: 180000 }, async t => {
  const f = await setup(t, { visualize: true });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const { mkdir: md, writeFile: wf, symlink: ln, readdir: rd, readFile: rf, rm } = await import('node:fs/promises');
  const dir = join(f.state, 'pi/codex-remote/visualizations', ...dateOf(thread.id), thread.id);
  const fragment = join(f.cwd, 'board.html');
  await wf(fragment, '<div id="board">from a file</div>');
  // The result of the last visualize call, from the session file.
  const lastResult = async () => {
    const file = (await rd(f.sessions, { recursive: true })).find(p => p.endsWith('.jsonl'));
    return (await rf(join(f.sessions, file), 'utf8')).split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.message?.role === 'toolResult' && e.message.toolName === 'visualize').at(-1).message;
  };
  const call = async args => { await client.turn(thread.id, `calls ${JSON.stringify([['visualize', args]])}`); return lastResult(); };
  const ok = await call({ name: 'board', path: fragment });
  assert.equal(ok.isError, false, JSON.stringify(ok.content));
  assert.equal(await rf(join(dir, 'board.html'), 'utf8'), '<div id="board">from a file</div>');
  assert.equal(ok.details.mcpApp.uri, 'ui://pi/visualize/board');
  // Refused: both or neither, a relative path, a link, where credentials are kept, the bridge's state, over 5 MB, no file.
  await md(join(f.cwd, '.ssh'));
  await wf(join(f.cwd, '.ssh', 'board.html'), '<b>key</b>');
  await wf(join(f.cwd, '.env.html'), '<b>env</b>');
  await ln(fragment, join(f.cwd, 'link.html'));
  await wf(join(f.state, 'pi/codex-remote', 'inner.html'), '<b>state</b>');
  await wf(join(f.cwd, 'huge.html'), 'x'.repeat(5 * 1000 * 1000 + 1));
  await md(join(f.cwd, 'folder.html'));
  // Folders that are links lead nowhere, also to the workspace; a key folder or the state is refused for what it is.
  const { link: hard } = await import('node:fs/promises');
  await ln(f.cwd, join(f.root, 'alias'));
  await ln(join(f.cwd, '.ssh'), join(f.cwd, 'keys'));
  await ln(join(f.state, 'pi/codex-remote'), join(f.cwd, 'remote'));
  await hard(fragment, join(f.cwd, 'second-name.html'));
  assert.match((await call({ name: 'hard', path: fragment })).content[0].text, /one name/);
  await rm(join(f.cwd, 'second-name.html'));
  assert.match((await call({ name: 'alias', path: join(f.root, 'alias', 'board.html') })).content[0].text, /without links/);
  // A folder others may change is not one to read through.
  const { chmod: cm } = await import('node:fs/promises');
  await md(join(f.cwd, 'open'));
  await wf(join(f.cwd, 'open', 'x.html'), '<b>x</b>');
  await cm(join(f.cwd, 'open'), 0o777);
  assert.match((await call({ name: 'open', path: join(f.cwd, 'open', 'x.html') })).content[0].text, /folders of yours/);
  const kept = /where credentials or Codex Remote's state are kept/;
  for (const [args, error] of [
    [{ name: 'x', html: '<b>a</b>', path: fragment }, /exactly one/], [{ name: 'x' }, /exactly one/], [{ name: 'x', path: 'board.html' }, /absolute path/],
    [{ name: 'x', path: join(f.cwd, 'link.html') }, /not a link/], [{ name: 'x', path: join(f.cwd, '.ssh', 'board.html') }, kept], [{ name: 'x', path: join(f.cwd, '.env.html') }, kept],
    [{ name: 'x', path: join(f.state, 'pi/codex-remote', 'inner.html') }, kept], [{ name: 'x', path: join(f.cwd, 'keys', 'board.html') }, /without links/], [{ name: 'x', path: join(f.cwd, 'remote', 'inner.html') }, /without links/],
    [{ name: 'x', path: join(f.state, 'PI/codex-remote', 'inner.html') }, kept],
    [{ name: 'x', path: join(f.cwd, 'huge.html') }, /over 5 MB/], [{ name: 'x', path: join(f.cwd, 'folder.html') }, /must name a file/], [{ name: 'x', path: join(f.cwd, 'missing.html') }, /No file/],
    [{ name: 'X', path: fragment }, /lowercase/], [{ name: 'x', path: join(f.cwd, 'line\nbreak.html') }, /absolute path/],
  ]) {
    const r = await call(args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.match(r.content[0].text, error, JSON.stringify(args));
  }
  assert.deepEqual((await rd(dir)).sort(), ['board.html']);
});

test('visualize tells the model what to do, and what the name and path take', () => {
  assert.match(VISUALIZE_DESCRIPTION, /^Show an HTML fragment/);
  for (const name of ['name', 'path']) assert.equal(typeof VISUALIZE_PARAMETERS.properties[name].description, 'string', name);
  assert.equal(VISUALIZE_PARAMETERS.properties.html.description, undefined);
  assert.deepEqual(VISUALIZE_PARAMETERS.required, ['name']);
});
