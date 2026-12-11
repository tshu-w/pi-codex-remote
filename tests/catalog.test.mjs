import "./isolated.mjs";
// The catalog of saved sessions: read once, refreshed when a watcher sees the session directory change.
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import * as history from '../src/history.mjs';
import { Protocol } from '../src/protocol.mjs';
import { model, phone, setup, waitFor } from './harness.mjs';

test('reads use the catalog until a session is added, renamed or removed', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-remote-catalog-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.PI_CODING_AGENT_SESSION_DIR = root;
  const session = (id, ...entries) => [{ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: root }, ...entries].map(entry => `${JSON.stringify(entry)}\n`).join('');
  const user = { type: 'message', id: 'u1', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello', timestamp: Date.now() } };
  const a = '01a1a514-0000-7000-8000-00000000000a';
  const b = '01a1a514-0000-7000-8000-00000000000b';
  await writeFile(join(root, 'a.jsonl'), session(a, user));
  let lists = 0;
  const protocol = new Protocol({
    sessions: { persistedPaths: new Map(), open: async () => { throw new Error('no Pi'); }, close: async () => {} },
    history: { ...history, listSessions: options => { lists++; return history.listSessions(options); } },
    cwd: root, stateDir: join(root, '.state'),
  });
  t.after(() => protocol.close());
  await protocol.ready;
  const client = phone(protocol);
  const names = async () => (await client.request('thread/list', {})).data.map(thread => [thread.id, thread.name]);
  assert.deepEqual(await names(), [[a, null]]);
  // The watcher may still report writing the session it was started after.
  await new Promise(resolve => setTimeout(resolve, 300));
  await names();
  const read = lists;
  await client.request('thread/read', { threadId: a, includeTurns: true });
  await names();
  assert.equal(lists, read, 'a known thread and an unchanged directory need no refresh');
  let refreshes = 0;
  const loaded = { id: a, sessionFile: join(root, 'a.jsonl'), cwd: root, state: {}, refresh: async () => { refreshes++; }, close: async () => {} };
  protocol.loaded.set(a, loaded);
  assert.equal(await protocol.rpc(a), loaded);
  assert.equal(await protocol.rpc(a), loaded);
  assert.equal(refreshes, 2);
  assert.equal(lists, read, 'a loaded thread needs no refresh');
  protocol.loaded.delete(a);
  await writeFile(join(root, 'b.jsonl'), session(b, user));
  await waitFor(async () => (await names()).length === 2, 'added session listed');
  await appendFile(join(root, 'a.jsonl'), `${JSON.stringify({ type: 'session_info', id: 'n1', parentId: 'u1', timestamp: new Date().toISOString(), name: 'renamed' })}\n`);
  await waitFor(async () => (await names()).some(([id, name]) => id === a && name === 'renamed'), 'renamed session listed');
  await rm(join(root, 'b.jsonl'));
  await waitFor(async () => (await names()).length === 1, 'removed session unlisted');
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'codex-remote-project-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(join(outside, '--Users-me-.config--'));
  await writeFile(join(outside, '--Users-me-.config--', 'b.jsonl'), session(b, user));
  await rename(join(outside, '--Users-me-.config--'), join(root, '--Users-me-.config--'));
  await waitFor(async () => (await names()).length === 2, 'moved-in dotted directory listed');
});

test('a cached catalog the watcher has not refreshed is reread for moved and new sessions', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-remote-catalog-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  process.env.PI_CODING_AGENT_SESSION_DIR = root;
  const session = id => `${JSON.stringify({ type: 'session', version: 3, id, timestamp: new Date().toISOString(), cwd: root })}\n`;
  const a = '01a1a514-0000-7000-8000-00000000000a';
  const agent = '01a1a514-0000-7000-8000-00000000000c';
  await writeFile(join(root, 'a.jsonl'), session(a));
  const checked = [];
  const protocol = new Protocol({
    sessions: { persistedPaths: new Map(), open: async () => { throw new Error('no Pi'); }, close: async () => {} },
    history: { ...history, watchSessions: () => ({ close() {} }) },
    trash: { assertSessionNotOpen: async path => { checked.push(path); throw new Error('checked'); } },
    cwd: root, stateDir: join(root, '.state'),
  });
  t.after(() => protocol.close());
  await protocol.ready;
  await protocol.discover();
  const moved = join(root, '--Users-me-.config--', 'a.jsonl');
  await mkdir(dirname(moved));
  await rename(join(root, 'a.jsonl'), moved);
  await assert.rejects(protocol.rpc(a), /checked/);
  assert.equal(checked.at(-1), moved, 'resume reads the moved session');
  await rename(moved, join(root, 'a.jsonl'));
  await assert.rejects(protocol.takeover({ threadId: a }, null, {}), /checked/);
  assert.equal(checked.at(-1), join(root, 'a.jsonl'), 'takeover reads the moved session');
  await mkdir(join(root, 'subagents'));
  await writeFile(join(root, 'subagents', 'agent.jsonl'), session(agent));
  await assert.rejects(protocol.rpc(agent), /Sub-agent threads are read-only/);
  assert.equal(checked.length, 2);
});

test('catalog refresh during an owned fork identity switch keeps the fork RPC alive and records ownership', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, 'first');

  // Pause fork right after Pi switches RPC state to the child session, before the handler rebinds `loaded`.
  let rpc, paused, resume;
  const atSwitch = new Promise(resolve => { paused = resolve; });
  const gate = new Promise(resolve => { resume = resolve; });
  const origRpc = protocol.rpc.bind(protocol);
  protocol.rpc = async id => {
    const session = await origRpc(id);
    if (id === thread.id && !rpc) {
      rpc = session;
      const origRefresh = session.refresh.bind(session);
      session.refresh = async () => {
        if (session.id !== thread.id && paused) {
          const done = paused;
          paused = null;
          done();
          await gate;
        }
        return origRefresh();
      };
    }
    return session;
  };

  const forking = client.raw('thread/fork', { threadId: thread.id });
  await atSwitch;
  await protocol.discover();
  assert.equal(rpc.failure, undefined, 'catalog refresh must not close the switching fork RPC');
  assert.equal(rpc.closing, undefined, 'catalog refresh must not start closing the switching fork RPC');
  assert.equal(protocol.catalog.get(thread.id)?.path, thread.path, 'parent catalog path stays intact during fork');
  resume();

  const response = await forking;
  assert.equal(response.error, undefined, `thread/fork: ${JSON.stringify(response.error)}`);
  const { thread: forked } = response.result;
  assert.notEqual(forked.id, thread.id);
  assert.equal(forked.forkedFromId, thread.id);
  assert.equal(forked.canAcceptDirectInput, true);
  assert.equal(protocol.meta.owned?.[forked.id], true);
  assert.equal(protocol.meta.parents?.[forked.id], thread.id);
  assert.equal(protocol.catalog.get(thread.id)?.path, thread.path);
  const turn = await client.turn(forked.id, 'after-fork');
  assert.equal(turn.items.at(-1).text, 'echo:first|after-fork');
});
