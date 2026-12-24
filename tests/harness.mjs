// End-to-end fixture: the installed Pi CLI in RPC mode with the production extension,
// an offline scripted provider, and a phone client speaking app-server JSON-RPC.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Protocol } from '../src/protocol.mjs';
import { Sessions } from '../src/sessions.mjs';
import * as trash from '../src/trash.mjs';

export const model = 'fixture/scripted';
const remoteExtension = fileURLToPath(new URL('../index.ts', import.meta.url));

// Replies depend on the latest user prompt:
//   "read <file>" / "write <file>" / "bash <command>" call that Pi tool, then answer "done:<tool>"
//   "hold" streams "held" and waits for `/fixture-release` before finishing with "held:released"
//   anything else answers "echo:" plus every user text in context, joined by "|"
const providerFixture = new URL('./fixtures/provider.ts', import.meta.url);
export async function waitFor(predicate, description, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(10);
  }
  assert.fail(`Timed out: ${description}`);
}

export async function tempDir(t, prefix = 'codex-remote-', { real = false } = {}) {
  const created = await mkdtemp(join(tmpdir(), prefix));
  const dir = real ? await realpath(created) : created;
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function restoreEnv(t, overrides) {
  const saved = Object.keys(overrides).map(key => [key, process.env[key]]);
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

export function phone(protocol) {
  const records = [];
  const emit = record => records.push(structuredClone(record));
  let nextId = 0;
  const raw = async (method, params) => {
    const id = ++nextId;
    await protocol.handle({ id, method, ...(params === undefined ? {} : { params }) }, emit);
    const matches = records.filter(record => record.id === id);
    assert.equal(matches.length, 1, `${method}: expected 1 response for id ${id}, got ${matches.length}`);
    return matches[0];
  };
  return {
    records, raw,
    disconnect: () => protocol.disconnect(emit),
    async request(method, params) {
      const response = await raw(method, params);
      assert.equal(response.error, undefined, `${method}: ${JSON.stringify(response.error)}`);
      assert.deepEqual(Object.keys(response).sort(), ['id', 'result'], `${method}: unexpected response envelope`);
      return response.result;
    },
    notification: (method, predicate = () => true) => waitFor(() => records.find(record => record.method === method && predicate(record.params)), method),
    completedItems(turnId) {
      return records.filter(record => record.method === 'item/completed' && (turnId === undefined || record.params.turnId === turnId)).map(record => record.params.item);
    },
    async turns(threadId, extra = {}) {
      return (await this.request('thread/turns/list', { threadId, itemsView: 'full', ...extra })).data;
    },
    async turn(threadId, text, extra = {}) {
      const { turn } = await this.request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }], ...extra });
      const completed = await this.notification('turn/completed', params => params.turn.id === turn.id);
      return completed.params.turn;
    },
  };
}

export async function stubProtocol(t, { prefix = 'codex-remote-proto-', real = false, dir, stateDir, cwd, sessions, history, ...rest } = {}) {
  dir ??= await tempDir(t, prefix, { real });
  const unavailable = async () => { throw new Error('unused'); };
  const protocol = new Protocol({
    stateDir: stateDir ?? dir, cwd: cwd ?? dir,
    sessions: { persistedPaths: new Map(), open: unavailable, close: async () => {}, ...sessions },
    history: { listSessions: async () => [], loadSession: unavailable, readHistory: unavailable, projectTurns: () => [], projectHistory: () => ({ turns: [] }), watchSessions: () => null, ...history },
    ...rest,
  });
  t.after(() => protocol.close());
  return { dir, protocol, client: phone(protocol) };
}

// One isolated Pi home per test file. `start()` creates a fresh Protocol, like a daemon restart.
// `hosted` is the pi-agents package directory: saved sessions then run in its hosts.
// `visualize` turns Codex Remote on for Pi, which then has the tool, with the daemon's state where Pi writes it.
// `web` gives Pi the web plugin's tools; `retry` has Pi retry a failed model request at once, twice at most.
export async function setup(t, { hosted, messageUser, visualize, skill, web, retry } = {}) {
  // Host sockets live under the state directory and must fit macOS's socket path limit.
  const root = await realpath(await mkdtemp(join(hosted ? '/tmp' : tmpdir(), 'codex-remote-e2e-')));
  const dirs = { cwd: join(root, 'workspace'), config: join(root, 'config'), sessions: join(root, 'sessions'),
    home: join(root, 'home'), state: join(root, 'xdg-state'), trash: join(root, 'Trash') };
  await Promise.all(Object.values(dirs).map(path => mkdir(path, { recursive: true })));
  if (visualize) { await mkdir(join(dirs.state, 'pi/codex-remote'), { recursive: true, mode: 0o700 }); await writeFile(join(dirs.state, 'pi/codex-remote/enabled'), ''); }
  const extension = join(root, 'provider.ts');
  const calls = join(root, 'calls.jsonl');
  await Promise.all([
    copyFile(providerFixture, extension), writeFile(calls, ''),
    writeFile(join(dirs.config, 'settings.json'), JSON.stringify({
      defaultProvider: 'fixture', defaultModel: 'scripted', defaultThinkingLevel: 'off',
      compaction: { enabled: false, keepRecentTokens: 1, reserveTokens: 512 }, retry: retry ? { enabled: true, maxRetries: 2, baseDelayMs: 1 } : { enabled: false }, cacheWarming: 'off', enableInstallTelemetry: false,
    })),
  ]);
  // History discovery and the live-session guard run in this process; node:test isolates files.
  Object.assign(process.env, { PI_CODING_AGENT_DIR: dirs.config, PI_CODING_AGENT_SESSION_DIR: dirs.sessions, XDG_STATE_HOME: dirs.state });
  const protocols = [];
  t.after(async () => {
    await Promise.allSettled(protocols.map(protocol => protocol.close()));
    // Hosts outlive their clients, and pi-agents' daemon its hosts; a host's socket is named after its PID.
    for (const file of await readdir(join(dirs.state, 'pi/agents/runtime')).catch(() => [])) {
      const pid = Number(/^h-(\d+)\.sock$/.exec(file)?.[1]);
      if (pid) try { process.kill(pid); } catch {}
    }
    if (hosted) spawnSync('/usr/bin/pkill', ['-f', `(daemon\\.mjs|pi-agents-daemon) ${dirs.sessions}`]);
    await rm(root, { recursive: true, force: true });
  });
  // Archive moves files into a fixture directory instead of the user's Trash.
  const fixtureTrash = { ...trash, trashSession: async path => {
    const target = join(dirs.trash, `${Date.now()}-${basename(path)}`);
    await rename(path, target);
    return target;
  } };
  const env = ['-i', `PATH=${process.env.PATH}`, `HOME=${dirs.home}`, `XDG_STATE_HOME=${dirs.state}`,
    `PI_CODING_AGENT_DIR=${dirs.config}`, `PI_CODING_AGENT_SESSION_DIR=${dirs.sessions}`, `FIXTURE_CALLS=${calls}`,
    'PI_OFFLINE=1', 'PI_SKIP_VERSION_CHECK=1', 'PI_TELEMETRY=0',
    // The network gate and its log, which a Pi started with an environment of its own keeps.
    `NODE_OPTIONS=${process.env.NODE_OPTIONS}`, `PI_TEST_NET_LOG=${process.env.PI_TEST_NET_LOG}`];
  const options = ['--tools', 'read,bash,edit,write,grep,find,ls,mcp__fixture__lookup,program,agent' + (messageUser ? ',message_user' : '') + (visualize ? ',visualize,board' : '') + (web ? ',web_search,web_fetch' : ''), '--no-extensions', '-e', remoteExtension, '-e', extension, '--no-skills', ...(skill ? ['--skill', skill] : []), '--no-prompt-templates',
    '--no-themes', '--no-context-files', '--session-dir', dirs.sessions];
  const start = ({ releaseDelayMs } = {}) => {
    const sessions = new Sessions({
      command: '/usr/bin/env',
      args: [...env, 'PI_CODEX_REMOTE_RPC=1', 'pi', ...options],
      hosted: hosted && { command: '/usr/bin/env', args: [...env, 'FIXTURE_HOSTED=1', 'pi-agents', '-e', hosted, ...options] },
      requestTimeoutMs: 30000, shutdownTimeoutMs: 1000,
    });
    const protocol = new Protocol({ sessions, cwd: dirs.cwd, stateDir: visualize ? join(dirs.state, 'pi/codex-remote') : join(root, 'remote-state'), trash: fixtureTrash, releaseDelayMs });
    protocols.push(protocol);
    return { protocol, sessions, client: phone(protocol) };
  };
  return {
    root, ...dirs, start,
    calls: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean).map(JSON.parse),
  };
}
