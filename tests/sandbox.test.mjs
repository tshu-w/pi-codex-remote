import "./isolated.mjs";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { phone, stubProtocol } from './harness.mjs';
import { filesHandlers } from '../src/handlers/files.mjs';
import { processControl, spawnRuns } from '../src/handlers/process.mjs';
import { sandboxConfig } from '../src/handlers/sandbox.mjs';

// As ChatGPT.app spawns (app-server-host.js `spawn`): streaming both ways.
const appEnv = { LC_MESSAGES: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
const git = ['git', '-c', 'safe.bareRepository=explicit', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor='];

// Stops are recorded, never sent, for as long as this file runs, cleanups included; commands end by themselves.
let kills = [], at = Date.now();
processControl.kill = (pid, signal) => { kills.push({ pid, signal, ms: Date.now() - at }); };
function recordKills() {
  kills = []; at = Date.now();
  return kills;
}

async function fixture(t) {
  const kills = recordKills();
  const { dir, protocol, client } = await stubProtocol(t, { prefix: 'codex-remote-sandbox-', real: true });
  const base = join(dir, '..', `${dir.split('/').at(-1)}-work`), repo = join(base, 'repo');
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, 'home', '.aws'), { recursive: true });
  await writeFile(join(base, 'home', '.aws', 'credentials'), 'AWS-SECRET');
  await mkdir(repo, { recursive: true });
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'f.txt'), 'one\n');
  await writeFile(join(repo, '.env'), 'ENV-SECRET\n');
  g('add', 'f.txt');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'first');
  await writeFile(join(repo, 'f.txt'), 'one\ntwo\n');
  await symlink(join(repo, '.env'), join(repo, 'env-link'));
  await writeFile(join(dir, 'remote.json'), 'STATE-SECRET');
  let n = 0;
  const run = async (command, extra = {}) => {
    const processHandle = `process:${++n}`;
    const response = await client.raw('process/spawn', { command, cwd: repo, streamStdoutStderr: true, streamStdin: true, timeoutMs: null, env: appEnv, outputBytesCap: null, processHandle, ...extra });
    for (let i = 0; i < 600 && response.result && !client.records.some(r => r.method === 'process/exited' && r.params.processHandle === processHandle); i++) await delay(25);
    const notes = client.records.filter(r => r.params?.processHandle === processHandle);
    const text = name => notes.filter(r => r.method === 'process/outputDelta' && r.params.stream === name).map(r => Buffer.from(r.params.deltaBase64, 'base64').toString()).join('');
    const exit = notes.find(r => r.method === 'process/exited')?.params.exitCode;
    // A refusal counts only from a command that started and ended.
    assert.ok(response.result && Number.isInteger(exit), JSON.stringify({ command, response, exit }));
    return { response, stdout: text('stdout'), stderr: text('stderr'), exit, processHandle, exited: notes.find(r => r.method === 'process/exited').params };
  };
  return { dir, base, repo, run, protocol, client, kills };
}

// What the App adds for diffs and conversions (worker.js i5, gitDiff, ag, a_), and its diff environment (i7).
const diffSettings = ['-c', 'diff.mnemonicPrefix=false', '-c', 'diff.noprefix=false', '-c', 'core.quotePath=false', '-c', 'diff.autoRefreshIndex=false', '-c', 'attr.tree=', '-c', 'core.attributesFile='];
const diffEnv = { ...appEnv, GIT_DIFF_OPTS: '--unified=3', GIT_LITERAL_PATHSPECS: '0', GIT_ICASE_PATHSPECS: '0' };
const diffHead = ['diff', '--no-ext-diff', '--no-textconv', '--color=never', '--src-prefix=a/', '--dst-prefix=b/'];

test('the App\'s git runs in the sandbox as it sends it: its probe, status, diffs, and the reads around them', { timeout: 120000 }, async t => {
  const { repo, run } = await fixture(t);
  const probe = await run(['/bin/sh', '-c', 'git="$(command -v git)" || exit 127; exec "$git" --version'], { cwd: '/', timeoutMs: 10000 });
  assert.match(probe.stdout, /^git version /, probe.stderr);
  const status = await run([...git, 'status', '--renames', '--porcelain=v1', '-z', '--untracked-files=all']);
  assert.equal(status.exit, 0, status.stderr);
  assert.match(status.stdout, / M f\.txt/);
  const diff = await run([...git, ...diffSettings, ...diffHead, 'HEAD', '--full-index', '--find-renames', '--', ':(literal)f.txt'], { env: diffEnv });
  assert.match(diff.stdout, /^diff --git a\/f\.txt b\/f\.txt[\s\S]*\+two/);
  await writeFile(join(repo, 'new.txt'), 'fresh\n');
  const untracked = await run([...git, ...diffSettings, ...diffHead, '--no-index', '--patch', '--full-index', '--text', '--no-renames', '--no-color', '--', '/dev/null', 'new.txt'], { env: diffEnv });
  assert.equal(untracked.exit, 1, untracked.stderr);
  assert.match(untracked.stdout, /\+fresh/);
  for (const [shape, code] of [
    [['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], 1],
    [['config', '-z', '--get-regexp', '^(core\\.(autocrlf|eol|attributesfile|ignorecase|symlinks)|attr\\.tree|filter\\.)'], 0],
    [['config', '--type=bool', '--default=false', '--get', 'core.sparseCheckout'], 0],
    [['ls-files', '-cdtz', '--', ':(glob)**/.gitattributes'], 0],
    [['ls-files', '--others', '--exclude-standard', '-z', '--directory', '--no-empty-directory', '--'], 0],
    [['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], 0],
    [['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir', '--is-inside-work-tree'], 0],
  ]) {
    const r = await run([...git, ...shape]);
    assert.equal(r.exit, code, `${shape.join(' ')}: ${r.stderr}`);
  }
});

test('in the sandbox no credential file, nor Codex Remote\'s state, can be read, also through a link, and no link can be made', { timeout: 120000 }, async t => {
  const { dir, base, repo, run } = await fixture(t);
  for (const path of [join(repo, '.env'), join(repo, 'env-link'), join(base, 'home', '.aws', 'credentials'), join(dir, 'remote.json')]) {
    const r = await run(['/bin/cat', path]);
    assert.notEqual(r.exit, 0, path);
    assert.match(r.stderr, /Operation not permitted/, path);
    assert.doesNotMatch(r.stdout, /SECRET/, path);
  }
  for (const to of [join(repo, 'hl'), join(tmpdir(), `hl-${process.pid}`)]) {
    const link = await run(['/bin/sh', '-c', 'ln "$1" "$2" && cat "$2"', 'sh', join(repo, '.env'), to]);
    assert.notEqual(link.exit, 0);
    assert.doesNotMatch(link.stdout, /SECRET/);
  }
});

test('in the sandbox nothing reaches the network or writes, and no program starts outside it', { timeout: 120000 }, async t => {
  const { repo, run } = await fixture(t);
  // A server on this machine, which this process reaches.
  let reached = 0;
  const server = createServer(socket => { reached++; socket.end(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  assert.notEqual((await run(['/usr/bin/curl', '-sS', '-m', '5', `http://127.0.0.1:${server.address().port}/`, '-o', '/dev/null'])).exit, 0);
  assert.equal(reached, 0);
  const scratch = join(tmpdir(), `codex-remote-written-${process.pid}`);
  for (const target of ['written', scratch, '/tmp/codex-remote-written', join(repo, '.git', 'written')]) {
    const r = await run(['/bin/sh', '-c', 'echo x > "$1"', 'sh', target]);
    assert.notEqual(r.exit, 0, target);
  }
  assert.notEqual((await run([...git, 'add', 'f.txt'])).exit, 0);
  assert.deepEqual((await readdir(repo)).sort(), ['.env', '.git', 'env-link', 'f.txt']);
  // Asks that only read, or would start a program that does nothing, as they would if the sandbox let them through.
  for (const command of [['/usr/bin/security', 'list-keychains'], ['/usr/bin/osascript', '-e', 'tell application "System Events" to get name of every process']]) {
    assert.notEqual((await run(command, { timeoutMs: 15000 })).exit, 0, command[0]);
  }
  const label = `com.tshu.codex-remote-test-${process.pid}-${Date.now()}`;
  await run(['/bin/launchctl', 'submit', '-l', label, '--', '/usr/bin/true'], { timeoutMs: 15000 });
  let submitted = true;
  try { execFileSync('/bin/launchctl', ['list', label], { stdio: 'ignore' }); } catch { submitted = false; }
  if (submitted) execFileSync('/bin/launchctl', ['remove', label]);
  assert.equal(submitted, false);
});

test('a command that outlasts its time is stopped with its whole process group, which also ends when the command does', { timeout: 60000 }, async t => {
  const { run, kills } = await fixture(t);
  await run(['/bin/sleep', '2'], { timeoutMs: 200 });
  assert.ok(kills.length === 2 && kills.every(k => k.pid < -1 && k.pid === kills[0].pid && k.signal === 'SIGKILL'), JSON.stringify(kills));
  assert.ok(kills[0].ms < 1500, JSON.stringify(kills));
});

test('a connection that goes away stops the process groups it started, and one gone while a spawn is checked takes no process', { timeout: 60000 }, async t => {
  const { repo, client, kills, protocol } = await fixture(t);
  await client.raw('process/spawn', { command: ['/bin/sleep', '1'], cwd: repo, processHandle: 'p', streamStdoutStderr: true, env: {} });
  client.disconnect();
  assert.ok(kills.length === 1 && kills[0].pid < -1 && kills[0].signal === 'SIGKILL', JSON.stringify(kills));
  await delay(1500);
  const other = phone(protocol), getMetadata = filesHandlers['fs/getMetadata'];
  t.after(() => { filesHandlers['fs/getMetadata'] = getMetadata; });
  filesHandlers['fs/getMetadata'] = async function (...a) { const r = await getMetadata.apply(this, a); other.disconnect(); return r; };
  const refused = await other.raw('process/spawn', { command: ['/bin/sh', '-c', 'echo started'], cwd: repo, processHandle: 'q', streamStdoutStderr: true, env: {} });
  filesHandlers['fs/getMetadata'] = getMetadata;
  assert.equal(refused.error?.code, -32000);
  await delay(500);
  assert.ok(!other.records.some(r => r.method), JSON.stringify(other.records));
  assert.equal(spawnRuns(), 0);
});

test('process/kill and the daemon closing stop the process group; a handover waits for running commands', { timeout: 60000 }, async t => {
  const { repo, client, kills, protocol } = await fixture(t);
  await client.raw('process/spawn', { command: ['/bin/sleep', '1'], cwd: repo, processHandle: 'k', streamStdoutStderr: true, env: {} });
  assert.equal(spawnRuns(), 1);
  assert.ok((await client.raw('process/kill', { processHandle: 'k' })).result);
  assert.equal(kills.length, 1);
  const killed = kills[0].pid;
  await client.raw('process/spawn', { command: ['/bin/sleep', '1'], cwd: repo, processHandle: 'c', streamStdoutStderr: true, env: {} });
  await protocol.close();
  assert.equal(kills.slice(1).filter(k => k.pid !== killed).length, 1, JSON.stringify(kills));
  for (let i = 0; i < 200 && spawnRuns(); i++) await delay(25);
  assert.equal(spawnRuns(), 0);
});

test('a state folder whose path Codex would read as a pattern runs nothing', () => {
  assert.throws(() => sandboxConfig({ stateDir: '/x/[a]' }), /pattern/);
  assert.match(sandboxConfig({ stateDir: '/x/a' }), /":root" = "read"\n"\/x\/a" = "deny"/);
  assert.doesNotMatch(sandboxConfig({ stateDir: '/x/a' }), /"write"/);
});

test('the App\'s environment reaches the command alone, inside the sandbox, and stdin only when it is streamed', { timeout: 60000 }, async t => {
  const { repo, run, client } = await fixture(t);
  const env = await run(['/bin/sh', '-c', 'printf "%s|%s|%s" "$FOO" "$CODEX_HOME" "$PATH"; cat .env'], { env: { ...appEnv, FOO: 'bar', CODEX_HOME: repo, DYLD_INSERT_LIBRARIES: '/nonexistent.dylib', PATH: '/app/bin:/usr/bin:/bin' } });
  assert.equal(env.stdout, `bar|${repo}|/app/bin:/usr/bin:/bin`);
  assert.match(env.stderr, /Operation not permitted/);
  const quiet = await run(['/bin/cat'], { streamStdin: false, timeoutMs: 10000 });
  assert.equal(quiet.exit, 0);
  await client.raw('process/spawn', { command: ['/bin/cat'], cwd: repo, processHandle: 'in', streamStdoutStderr: true, streamStdin: true, env: {} });
  assert.ok((await client.raw('process/writeStdin', { processHandle: 'in', deltaBase64: Buffer.from('hi').toString('base64'), closeStdin: true })).result);
  for (let i = 0; i < 200 && !client.records.some(r => r.method === 'process/exited' && r.params.processHandle === 'in'); i++) await delay(25);
  assert.equal(client.records.filter(r => r.method === 'process/outputDelta' && r.params.processHandle === 'in').map(r => Buffer.from(r.params.deltaBase64, 'base64').toString()).join(''), 'hi');
  await client.raw('process/spawn', { command: ['/bin/sleep', '1'], cwd: repo, processHandle: 'no-in', streamStdoutStderr: true, streamStdin: false, env: {} });
  assert.ok((await client.raw('process/writeStdin', { processHandle: 'no-in', deltaBase64: 'aGk=' })).error);
  await client.raw('process/spawn', { command: ['/bin/sleep', '1'], cwd: repo, processHandle: 'full', streamStdoutStderr: true, streamStdin: true, env: {} });
  const write = mib => client.raw('process/writeStdin', { processHandle: 'full', deltaBase64: Buffer.alloc(mib * 1024 * 1024).toString('base64') });
  assert.match((await write(9)).error?.message ?? '', /full/);
  await delay(1500);
});

test('at most 16 commands run at once; another is refused until one ends', { timeout: 60000 }, async t => {
  const { repo, client } = await fixture(t);
  const spawn = handle => client.raw('process/spawn', { command: ['/bin/sleep', '1'], cwd: repo, processHandle: handle, streamStdoutStderr: true, env: {} });
  const first = await Promise.all(Array.from({ length: 16 }, (_, i) => spawn(`many-${i}`)));
  assert.ok(first.every(r => r.result), JSON.stringify(first.filter(r => r.error)));
  assert.equal((await spawn('one-more')).error?.code, -32000);
  for (let i = 0; i < 200 && spawnRuns(); i++) await delay(25);
  assert.ok((await spawn('after')).result);
  await delay(1500);
});

test('output held for the exit stops at 1 MiB a stream; a stream at its cap left open cuts nothing', { timeout: 60000 }, async t => {
  const { repo, client, run } = await fixture(t);
  await client.raw('process/spawn', { command: ['/bin/sh', '-c', 'head -c 2000000 /dev/zero'], cwd: repo, processHandle: 'held', streamStdoutStderr: false, env: {} });
  for (let i = 0; i < 200 && !client.records.some(r => r.method === 'process/exited' && r.params.processHandle === 'held'); i++) await delay(25);
  const held = client.records.find(r => r.method === 'process/exited' && r.params.processHandle === 'held').params;
  assert.deepEqual([held.stdout.length, held.stdoutCapReached], [1024 * 1024, true]);
  const capped = await run(['/bin/sh', '-c', 'head -c 100 /dev/zero; sleep 3 2>/dev/null &'], { outputBytesCap: 10 });
  assert.deepEqual([capped.exited.stdoutCapReached, capped.exited.outputDrainTimedOut], [true, false]);
  const cut = await run(['/bin/sh', '-c', 'sleep 3 &']);
  assert.equal(cut.exited.outputDrainTimedOut, true);
  await delay(3000);
});
