import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { model, setup, waitFor } from './harness.mjs';
import { createLiveSessionRegistry } from '../src/live-sessions.mjs';
import { markRemote, remotePrompt, SENTINEL, takeMark, wrapForModel } from '../src/via.mjs';

const users = path => readFileSync(path, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.type === 'message' && e.message.role === 'user').map(e => e.message);
const words = m => typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text).join('');
const wrapped = text => `<user-message via="codex-remote">\n${text}\n</user-message>`;
const skill = fileURLToPath(new URL('./fixtures/skills/fixture-skill', import.meta.url));

test('a message from the App is stored as written and marked, and the model sees it in a tag, the same in every request', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const said = 'look at <user-message>this</user-message>\n';
  await client.turn(thread.id, said);
  await client.turn(thread.id, 'again');
  const [first, second] = users(thread.path);
  assert.deepEqual([words(first), first.via, words(second), second.via], [said, 'codex-remote', 'again', 'codex-remote']);
  assert.ok(!readFileSync(thread.path, 'utf8').includes(SENTINEL));
  const calls = (await f.calls()).filter(c => c.users);
  const escaped = wrapped('look at &lt;user-message>this&lt;/user-message>\n');
  // The second request starts as the first did.
  assert.deepEqual(calls.map(c => c.users), [[escaped], [escaped, wrapped('again')]]);
  // History and the App show the words as written.
  const { thread: read } = await f.start().client.request('thread/read', { threadId: thread.id, includeTurns: true });
  assert.deepEqual(read.turns.map(turn => turn.items.find(i => i.type === 'userMessage').content[0].text), [said, 'again']);
});

test('a Pi that has not said it takes the mark out gets the words alone', t => {
  const home = mkdtempSync(join(tmpdir(), 'via-')), env = { XDG_STATE_HOME: home }, dir = join(home, 'pi/codex-remote/live-sessions');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const session = join(home, 's.jsonl');
  writeFileSync(session, '');
  const rpc = { sessionFile: session, id: 'x' }, prompt = { message: 'plain' };
  assert.deepEqual(remotePrompt(rpc, prompt, { env }), prompt);
  // Its newest record says whether this Pi does; an older Pi's says nothing.
  const reg = createLiveSessionRegistry({ env });
  assert.equal(JSON.parse(readFileSync(reg.register({ sessionFile: session, sessionId: 'x' }), 'utf8')).via, undefined, 'a caller that does not take the mark out does not say so');
  assert.deepEqual(remotePrompt(rpc, prompt, { env }), prompt);
  const marker = reg.register({ sessionFile: session, sessionId: 'x', via: 1 });
  assert.equal(remotePrompt(rpc, prompt, { env }).message, `plain ${SENTINEL}`);
  // A record of a process that is gone, as a Pi that stopped leaves it, says nothing of the Pi now.
  const r = JSON.parse(readFileSync(marker, 'utf8'));
  writeFileSync(marker, JSON.stringify({ ...r, processStart: 'Thu Jan  1 00:00:00 1970' }));
  assert.deepEqual(remotePrompt(rpc, prompt, { env }), prompt);
  assert.equal(readdirSync(dir).length, 1);
});

test('an extension command gets its arguments as written; a skill, with arguments or without, is marked', { timeout: 120000 }, async t => {
  const f = await setup(t, { skill });
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: '/fixture-args a b' }] });
  await waitFor(async () => (await f.calls()).some(c => c.command === 'fixture-args'), 'the command ran');
  assert.deepEqual((await f.calls()).filter(c => c.command).map(c => c.args), ['a b']);
  await client.turn(thread.id, '/skill:fixture-skill do it');
  await client.turn(thread.id, '/skill:fixture-skill');
  const [withArgs, without] = users(thread.path).slice(-2);
  assert.deepEqual([withArgs.via, without.via], ['codex-remote', 'codex-remote']);
  assert.ok(words(withArgs).startsWith('<skill name="fixture-skill"') && words(withArgs).endsWith('\n\ndo it'), words(withArgs));
  assert.ok(words(without).endsWith('</skill>'), words(without));
  assert.ok(!readFileSync(thread.path, 'utf8').includes(SENTINEL));
});

test('a steer and a follow-up keep the mark through the queue', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const { sessions, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const rpc = await sessions.open({ cwd: f.cwd, sessionFile: thread.path });
  const { turn } = await client.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'hold' }] });
  await client.notification('item/agentMessage/delta', params => params.turnId === turn.id);
  await client.request('turn/steer', { threadId: thread.id, expectedTurnId: turn.id, input: [{ type: 'text', text: 'also this' }] });
  // As the daemon would send a follow-up from the App.
  await rpc.request('follow_up', { message: markRemote('and then') });
  await rpc.request('prompt', { message: '/fixture-release' });
  await waitFor(() => users(thread.path).length === 3, 'all three in the session');
  assert.deepEqual(users(thread.path).map(m => [words(m), m.via]), [['hold', 'codex-remote'], ['also this', 'codex-remote'], ['and then', 'codex-remote']]);
});

test('a fork and a Side Chat copy keep the mark', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const { client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, 'first');
  const { thread: fork } = await client.request('thread/fork', { threadId: thread.id });
  const { thread: side } = await client.request('thread/fork', { threadId: thread.id, path: null, threadSource: 'user', developerInstructions: 'SIDE', excludeTurns: true, attachToSource: true });
  for (const copy of [fork, side]) assert.deepEqual(users(copy.path).map(m => [words(m), m.via]), [['first', 'codex-remote']], copy.id);
});

test('the mark comes out with what came in before it, and leaves the words as they were', () => {
  const out = text => { const m = { role: 'user', content: [{ type: 'text', text }] }; takeMark(m); return [m.content[0].text, m.via]; };
  assert.deepEqual(out(`a\n ${SENTINEL}`), ['a\n', 'codex-remote']);
  // A skill without arguments, and after it a note Pi adds for an image.
  assert.deepEqual(out(`<skill>x</skill>\n\n${SENTINEL}\n\n[image 1]`), ['<skill>x</skill>\n\n[image 1]', 'codex-remote']);
  assert.deepEqual(out(`<skill>x</skill>\n\n${SENTINEL}`), ['<skill>x</skill>', 'codex-remote']);
  assert.deepEqual(out('plain'), ['plain', undefined]);
});

test('the model sees a marked message with images in a tag around its words', () => {
  const m = { role: 'user', via: 'codex-remote', content: [{ type: 'text', text: 'a' }, { type: 'image', data: 'x', mimeType: 'image/png' }, { type: 'text', text: 'b' }] };
  assert.deepEqual(wrapForModel(m).content, [{ type: 'text', text: '<user-message via="codex-remote">\na' }, { type: 'image', data: 'x', mimeType: 'image/png' }, { type: 'text', text: 'b\n</user-message>' }]);
  assert.equal(wrapForModel({ role: 'user', content: 'x' }).content, 'x');
});
