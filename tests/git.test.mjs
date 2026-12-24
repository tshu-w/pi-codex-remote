import "./isolated.mjs";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stubProtocol } from './harness.mjs';
import { GIT_PROBE, locateGit } from '../src/handlers/git.mjs';

// The settings the App puts before every subcommand (worker.js `nb`).
const app = ['git', '-c', 'safe.bareRepository=explicit', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor='];
const appEnv = { LC_MESSAGES: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };

async function fixture(t) {
  const { dir, protocol, client } = await stubProtocol(t, { prefix: 'codex-remote-git-', real: true });
  const base = join(dir, '..', `${dir.split('/').at(-1)}-repo`), repo = join(base, 'repo'), marks = join(base, 'marks');
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(marks, { recursive: true });
  // The test's own git, which leaves the fixture's filter without a program.
  const git = (...a) => execFileSync('git', ['-c', 'core.fsmonitor=', '-c', 'filter.x.clean=', '-c', 'filter.x.smudge=', '-c', 'filter.x.process=', ...a], { cwd: repo, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
  await mkdir(repo, { recursive: true });
  git('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'f.txt'), 'one\n');
  git('add', 'f.txt');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'first');
  // The repository's own config asks for programs to run; none may.
  const script = join(base, 'mark.sh');
  await writeFile(script, `#!/bin/sh\ntouch "${marks}/$1"\ncat\n`);
  await chmod(script, 0o755);
  for (const [k, v] of [['diff.external', `${script} external`], ['diff.x.textconv', `${script} textconv`], ['diff.x.command', `${script} command`],
    ['core.fsmonitor', `${script} fsmonitor`], ['core.pager', `${script} pager`], ['filter.x.clean', `${script} clean`], ['filter.x.process', `${script} process`],
    ['alias.st', `!${script} alias`], ['log.showSignature', 'true'], ['gpg.program', `${script} gpg`]]) git('config', k, v);
  await writeFile(join(repo, '.gitattributes'), '* diff=x filter=x\n');
  await writeFile(join(repo, 'f.txt'), 'one\ntwo\n');
  let n = 0;
  const spawn = async (command, extra = {}) => {
    const processHandle = `process:${++n}`;
    const response = await client.raw('process/spawn', { command, cwd: repo, streamStdoutStderr: true, streamStdin: true, timeoutMs: null, env: appEnv, outputBytesCap: null, processHandle, ...extra });
    for (let i = 0; i < 200 && response.result && !client.records.some(r => r.method === 'process/exited' && r.params.processHandle === processHandle); i++) await delay(25);
    const notes = client.records.filter(r => r.params?.processHandle === processHandle);
    const text = name => notes.filter(r => r.method === 'process/outputDelta' && r.params.stream === name).map(r => Buffer.from(r.params.deltaBase64, 'base64').toString()).join('');
    return { response, stdout: text('stdout'), stderr: text('stderr'), exited: notes.find(r => r.method === 'process/exited')?.params };
  };
  return { dir, base, repo, marks, git, spawn, protocol, client };
}

test('read-only git runs as the App asks for it, and the probe finds git', async t => {
  const { marks, spawn } = await fixture(t);
  const status = await spawn([...app, 'status', '--porcelain=v1', '-z', '--untracked-files=normal']);
  assert.deepEqual([status.response.result, status.exited.exitCode], [{}, 0]);
  assert.match(status.stdout, /M f\.txt/);
  assert.equal((await spawn([...app, 'rev-parse', '--show-toplevel'])).stdout.trim().endsWith('/repo'), true);
  const diff = await spawn([...app, 'diff', '--no-ext-diff', '--no-textconv', '--color=never', '--src-prefix=a/', '--dst-prefix=b/']);
  assert.match(diff.stdout, /\+two/);
  const log = await spawn([...app, 'log', '--no-show-signature', '--max-count=100', '--format=%H%x00%cI%x00%s%x00%B%x1e']);
  assert.match(log.stdout, /first/);
  assert.match((await spawn([...app, 'show', 'HEAD:f.txt'])).stdout, /^one\n$/);
  assert.match((await spawn([...app, 'blame', '--incremental', '--no-textconv', '--', 'f.txt'])).stdout, /filename f\.txt/);
  assert.equal((await spawn([...app, 'config', '--null', '--get', 'core.fsmonitor'])).exited.exitCode, 0);
  const probe = await spawn(['/bin/sh', '-c', GIT_PROBE], { cwd: '/', env: undefined, timeoutMs: 10000 });
  assert.match(probe.stdout, /^git version /);
  // None of the programs the repository's config names ran.
  assert.deepEqual(await readdir(marks), []);
});

test('cat-file --batch takes its input over writeStdin, and process/kill stops a git process', async t => {
  const { client, git, repo } = await fixture(t);
  const head = git('rev-parse', 'HEAD').trim();
  await client.request('process/spawn', { command: [...app, 'cat-file', '--batch-check=%(objectname) %(objecttype)', '-z'], cwd: repo, streamStdoutStderr: true, streamStdin: true, timeoutMs: null, env: appEnv, outputBytesCap: null, processHandle: 'b' });
  await client.request('process/writeStdin', { processHandle: 'b', deltaBase64: Buffer.from(`${head}\0`).toString('base64'), closeStdin: true });
  for (let i = 0; i < 200 && !client.records.some(r => r.method === 'process/exited' && r.params.processHandle === 'b'); i++) await delay(25);
  const out = client.records.filter(r => r.method === 'process/outputDelta' && r.params.processHandle === 'b' && r.params.stream === 'stdout').map(r => Buffer.from(r.params.deltaBase64, 'base64').toString()).join('');
  assert.match(out, new RegExp(`^${head} commit`));
  await client.request('process/spawn', { command: [...app, 'cat-file', '--batch'], cwd: repo, streamStdoutStderr: true, streamStdin: true, timeoutMs: null, env: appEnv, outputBytesCap: null, processHandle: 'k' });
  assert.deepEqual(await client.request('process/kill', { processHandle: 'k' }), {});
  for (let i = 0; i < 200 && !client.records.some(r => r.method === 'process/exited' && r.params.processHandle === 'k'); i++) await delay(25);
  assert.notEqual(client.records.find(r => r.method === 'process/exited' && r.params.processHandle === 'k').params.exitCode, 0);
  assert.equal((await client.raw('process/kill', { processHandle: 'none' })).error.code, -32602);
});

test('git that would write, run a program, reach a remote, or read outside the repository is refused before it starts', async t => {
  const { dir, base, repo, marks, git, spawn } = await fixture(t);
  const head = git('rev-parse', 'HEAD').trim();
  await mkdir(join(base, '.ssh'), { recursive: true });
  await symlink(repo, join(base, 'link'));
  const refused = [
    [[...app, 'commit', '-m', 'x']], [[...app, 'add', 'f.txt']], [[...app, 'checkout', '--', 'f.txt']], [[...app, 'branch', '-D', 'main']],
    [[...app, 'push']], [[...app, 'fetch']], [[...app, 'stash']], [[...app, 'reset', '--hard']], [[...app, 'config', 'user.name', 'x']],
    [[...app, 'config', '--add', 'x.y', 'z']], [[...app, 'config', '--file', '/etc/hosts', '--list']], [[...app, 'worktree', 'add', '../w']],
    [[...app, 'symbolic-ref', 'HEAD', 'refs/heads/x']], [[...app, 'remote', 'show', 'origin']], [[...app, 'st']],
    [[...app, '-c', 'core.pager=sh', 'status']], [[...app, '-c', 'alias.status=!sh', 'status']], [['git', '--exec-path=/tmp', 'status']],
    [['git', '-C', '/', 'status']], [['git', '--git-dir=/tmp/x', 'status']], [['/usr/bin/git', 'status']],
    [[...app, 'diff', '--output=/tmp/codex-remote-git-out']], [[...app, 'diff', '--no-index', '/etc/hosts', 'f.txt']], [[...app, 'diff', '--ext-diff']],
    [[...app, 'log', '--textconv']], [[...app, 'log', '--show-signature']], [[...app, 'cat-file', '--filters', `${head}:f.txt`]],
    [[...app, 'blame', '--contents', '/etc/hosts', 'f.txt']], [[...app, 'ls-remote', '--upload-pack=sh', '.']], [[...app, 'fetch', '--upload-pack=touch x']],
    [[...app, 'status'], { env: { ...appEnv, GIT_DIR: '/tmp' } }], [[...app, 'status'], { env: { ...appEnv, GIT_INDEX_FILE: '/tmp/i' } }],
    [[...app, 'status'], { env: { ...appEnv, GIT_EXTERNAL_DIFF: 'sh' } }], [[...app, 'status'], { env: { ...appEnv, GIT_CONFIG_PARAMETERS: "'core.pager=sh'" } }],
    [[...app, 'status'], { env: { ...appEnv, GIT_TRACE2_EVENT: '/tmp/trace' } }],
    [[...app, 'status'], { cwd: 'repo' }], [[...app, 'status'], { cwd: `${repo}/` }], [[...app, 'status'], { cwd: dir }], [[...app, 'status'], { cwd: join(base, '.ssh') }],
    [[...app, 'status'], { tty: true }],
    // Abbreviations git would take for the options above, and other ways to run or read something.
    [[...app, 'diff', '--out=/tmp/codex-remote-git-out']], [[...app, 'diff', '--ext']], [[...app, 'diff', '--no-ind', '/etc/hosts', 'f.txt']],
    [[...app, 'blame', '--cont', '/etc/hosts', '--', 'f.txt']], [[...app, 'log', '--format=%G?']], [[...app, 'log', '--pretty=%GS']],
    [[...app, 'rev-parse', '--parseopt']], [[...app, 'config', '--get-urlmatch', 'http', 'https://x']], [[...app, 'config', '--includes', '--get', 'x.y']],
    [[...app, 'cat-file', '--batch-command']], [[...app, 'show', 'HEAD']], [[...app, 'diff', '-c', 'HEAD']], [[...app, 'status', '--', '/etc']],
    [[...app, 'diff', '../outside.txt', 'f.txt']], [[...app, 'diff', '/etc/hosts', 'f.txt']], [[...app, 'diff', '~/x', 'f.txt']],
  ];
  for (const [command, extra] of refused) {
    const { response, exited } = await spawn(command, extra);
    assert.equal(response.error?.code, -32000, JSON.stringify([command.slice(7), extra]));
    assert.equal(exited, undefined);
  }
  // The sandbox reads no credential file, even one git is pointed at by an allowed form.
  await writeFile(join(repo, '.env'), 'KEPT=1\n');
  git('add', '-f', '.env');
  await writeFile(join(repo, '.env'), 'SECRET=1\n');
  const env = await spawn([...app, 'diff', '--no-ext-diff', '--no-textconv', '--', '.env']);
  assert.doesNotMatch(env.stdout + env.stderr, /SECRET/);
  git('rm', '-q', '-f', '--cached', '.env');
  // A folder reached through a link runs at its real place.
  assert.equal((await spawn([...app, 'rev-parse', '--show-toplevel'], { cwd: join(base, 'link') })).exited.exitCode, 0);
  assert.deepEqual(await readdir(marks), []);
  assert.equal(git('status', '--porcelain'), ' M f.txt\n?? .env\n?? .gitattributes\n');
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
});

test('git is taken only from an install no one else can change', async t => {
  const { base } = await fixture(t);
  const shared = join(base, 'shared'), own = join(base, 'own');
  for (const d of [shared, own]) { await mkdir(d, { recursive: true }); await writeFile(join(d, 'git'), ''); await chmod(join(d, 'git'), 0o755); }
  await chmod(shared, 0o777);
  t.after(() => chmod(shared, 0o755).catch(() => {}));
  assert.equal(locateGit([join(shared, 'git')]), undefined);
  assert.equal(locateGit([join(shared, 'git'), join(own, 'git')])?.git.endsWith('/own/git'), true);
});

test('a linked worktree reads its git folders only when they name each other back', async t => {
  const { base, repo, git, spawn } = await fixture(t);
  const wt = join(base, 'wt');
  git('worktree', 'add', '-q', '--detach', wt);
  const status = await spawn([...app, 'rev-parse', '--show-toplevel'], { cwd: wt });
  assert.deepEqual([status.exited.exitCode, status.stdout.trim().endsWith('/wt')], [0, true]);
  // A .git file that names a folder that does not name it back gives no access: no git runs, and the answer is git's
  // outside a repository.
  const other = join(base, 'other');
  await mkdir(other);
  await writeFile(join(other, '.git'), `gitdir: ${join(repo, '.git', 'worktrees', 'wt')}\n`);
  const refusedLink = await spawn([...app, 'rev-parse', '--show-toplevel'], { cwd: other });
  assert.deepEqual([refusedLink.response.result, refusedLink.exited.exitCode, refusedLink.stdout], [{}, 128, '']);
});

test('the App finds a repository from any folder, as git does, and a folder of none gets git\'s own answer', async t => {
  const { repo, marks, spawn } = await fixture(t);
  await mkdir(join(repo, 'sub', 'deep'), { recursive: true });
  // The App's discovery (worker.js `aN`), in a folder below the top and in one of no repository.
  const discovery = [...app, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir', '--is-inside-work-tree'];
  const below = await spawn(discovery, { cwd: join(repo, 'sub', 'deep'), timeoutMs: 5000 });
  assert.equal(below.exited.exitCode, 0);
  assert.match(below.stdout, /\/repo\n.*\/repo\/\.git\n.*\/repo\/\.git\ntrue\n$/s);
  assert.equal((await spawn([...app, 'worktree', 'list', '--porcelain', '-z'], { cwd: join(repo, 'sub') })).exited.exitCode, 0);
  for (const command of [discovery, [...app, 'worktree', 'list', '--porcelain', '-z'], [...app, 'status'], [...app, 'diff', '--stat']]) {
    const none = await spawn(command, { cwd: marks, timeoutMs: 5000 });
    assert.deepEqual([none.response.result, none.exited.exitCode, none.stdout], [{}, 128, ''], JSON.stringify(command.slice(7)));
  }
});

test('git works on the repository checked for it, also under a folder whose name has a colon', async t => {
  const { base, spawn } = await fixture(t);
  const odd = join(base, 'a:b', 'r');
  await mkdir(odd, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: odd });
  await mkdir(join(odd, 'sub'));
  const top = await spawn([...app, 'rev-parse', '--show-toplevel', '--absolute-git-dir'], { cwd: join(odd, 'sub') });
  assert.equal(top.exited.exitCode, 0);
  assert.match(top.stdout, /\/a:b\/r\n.*\/a:b\/r\/\.git\n$/s);
});
