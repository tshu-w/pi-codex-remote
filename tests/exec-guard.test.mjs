import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setup } from './harness.mjs';

// Synthetic secrets only, in the test's own folders.
async function fixture(t) {
  const f = await setup(t);
  await writeFile(join(f.cwd, '.env'), 'ENV-SECRET\n');
  await mkdir(join(f.cwd, '.aws'), { recursive: true });
  await writeFile(join(f.cwd, '.aws', 'credentials'), 'AWS-SECRET\n');
  const { protocol, client } = f.start();
  await mkdir(protocol.stateDir, { recursive: true, mode: 0o700 });
  await writeFile(join(protocol.stateDir, 'remote-secret.json'), 'STATE-SECRET');
  const run = (command, extra = {}) => client.raw('command/exec', { command, cwd: f.cwd, ...extra });
  return { f, protocol, client, run };
}

const policies = [{ sandboxPolicy: { type: 'readOnly' } }, { sandboxPolicy: { type: 'workspaceWrite' } }, {}];

test('command/exec reads no credential file nor Codex Remote\'s state, in either sandbox', { timeout: 120000 }, async t => {
  const { f, protocol, run } = await fixture(t);
  for (const policy of policies) for (const path of [join(f.cwd, '.env'), join(f.cwd, '.aws', 'credentials'), join(protocol.stateDir, 'remote-secret.json')]) {
    const r = await run(['/bin/cat', path], policy);
    assert.ok(r.result, JSON.stringify(r.error));
    assert.notEqual(r.result.exitCode, 0, `${JSON.stringify(policy)} ${path}`);
    assert.doesNotMatch(r.result.stdout, /SECRET/);
  }
});

test('command/exec with workspaceWrite writes in its folder, but not where credentials are kept nor in Codex Remote\'s state', { timeout: 120000 }, async t => {
  const { f, protocol, run } = await fixture(t);
  const write = { sandboxPolicy: { type: 'workspaceWrite' } };
  assert.equal((await run(['/bin/sh', '-c', 'echo ok > written.txt'], write)).result.exitCode, 0);
  assert.equal(await readFile(join(f.cwd, 'written.txt'), 'utf8'), 'ok\n');
  for (const path of [join(f.cwd, '.env'), join(f.cwd, '.env.local'), join(f.cwd, '.aws', 'config'), join(protocol.stateDir, 'planted.txt')]) {
    const r = await run(['/bin/sh', '-c', 'echo planted > "$1"', 'sh', path], write);
    assert.notEqual(r.result.exitCode, 0, path);
  }
  assert.equal(await readFile(join(f.cwd, '.env'), 'utf8'), 'ENV-SECRET\n');
  assert.ok(!(await readdir(protocol.stateDir)).includes('planted.txt'));
});

test('command/exec runs only in a folder the file layer answers for, outside Codex Remote\'s state and credential folders', { timeout: 120000 }, async t => {
  const { f, protocol, run } = await fixture(t);
  for (const policy of policies) for (const cwd of [protocol.stateDir, join(f.cwd, '.aws'), join(f.cwd, 'missing'), join(f.cwd, '.env')]) {
    const r = await run(['/bin/sh', '-c', 'echo ran > here.txt'], { ...policy, cwd });
    assert.equal(r.error?.code, -32600, `${JSON.stringify(policy)} ${cwd}`);
  }
  assert.ok(!(await readdir(protocol.stateDir)).includes('here.txt'));
  assert.ok(!(await readdir(join(f.cwd, '.aws'))).includes('here.txt'));
});

test('the App\'s environment reaches the command alone, inside the sandbox, never the launcher', { timeout: 120000 }, async t => {
  const { f, run } = await fixture(t);
  const r = await run(['/bin/sh', '-c', 'printf "%s|%s" "$FOO" "$CODEX_HOME"; cat .env'], { env: { FOO: 'bar', CODEX_HOME: join(f.cwd, 'elsewhere'), DYLD_INSERT_LIBRARIES: '/nonexistent.dylib' } });
  assert.equal(r.result.stdout, `bar|${join(f.cwd, 'elsewhere')}`);
  assert.match(r.result.stderr, /Operation not permitted/);
  // Of the daemon's own environment, only where and how a shell runs.
  Object.assign(process.env, { CODEX_REMOTE_TEST_TOKEN: 'DAEMON-SECRET', CODEX_REMOTE_TEST_PASSWORD: 'DAEMON-SECRET', DATABASE_URL: 'postgres://u:DAEMON-SECRET@h/d' });
  t.after(() => { for (const k of ['CODEX_REMOTE_TEST_TOKEN', 'CODEX_REMOTE_TEST_PASSWORD', 'DATABASE_URL']) delete process.env[k]; });
  const shown = (await run(['/usr/bin/env'])).result.stdout;
  assert.doesNotMatch(shown, /DAEMON-SECRET/);
  assert.match(shown, /^HOME=/m);
});

// Every place the daemon starts a program: those that run what the App asks run it through the sandbox's one builder.
test('what runs the App\'s commands runs them through the sandbox, and no other module starts programs unlisted', async () => {
  const src = new URL('../src/', import.meta.url);
  const files = (await readdir(src, { recursive: true })).filter(p => p.endsWith('.mjs'));
  const starting = [];
  for (const file of files) if (/from 'node:child_process'/.test(await readFile(new URL(file, src), 'utf8'))) starting.push(file);
  // Each with why it starts programs; a new one needs a reason here, and if it runs the App's commands, the sandbox.
  const known = {
    'daemon.mjs': 'the daemon itself, and git for its version',
    'live-sessions.mjs': 'ps, for whether a Pi still runs',
    'sessions.mjs': 'Pi, for its sessions',
    'trash.mjs': 'the system\'s trash',
    'via.mjs': 'ps, for whether a Pi still runs',
    'handlers/exec.mjs': 'command/exec: the App\'s commands, in the sandbox',
    'handlers/process.mjs': 'process/spawn: the App\'s commands, in the sandbox',
    'handlers/sandbox.mjs': 'the sandbox, for the steps of its own cleanup',
  };
  assert.deepEqual(starting.sort(), Object.keys(known).filter(k => starting.includes(k) || !k.startsWith('handlers/sandbox')).sort());
  for (const file of ['handlers/exec.mjs', 'handlers/process.mjs']) {
    const text = await readFile(new URL(file, src), 'utf8');
    assert.match(text, /sandboxCommand\(/, file);
    assert.doesNotMatch(text, /'sandbox', '-P'|spawn\('codex'/, file);
  }
});

test('command/exec with workspaceWrite writes in a folder that holds where Codex starts from, but not there', { timeout: 120000 }, async t => {
  const { f, run } = await fixture(t);
  // A folder of the daemon's PATH, in the workspace and in the launcher's TMPDIR, as a cache would be.
  const bin = join(f.cwd, 'tools', 'bin'), tmpBin = join(process.env.TMPDIR, `codex-remote-path-${process.pid}`);
  await mkdir(bin, { recursive: true });
  await mkdir(tmpBin, { recursive: true });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${tmpBin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const write = { sandboxPolicy: { type: 'workspaceWrite' } };
  for (const cwd of [f.cwd, join(f.cwd, 'tools')]) {
    const r = await run(['/bin/sh', '-c', 'echo ok > plain.txt && cat plain.txt'], { ...write, cwd });
    assert.equal(r.result?.stdout, 'ok\n', JSON.stringify(r));
  }
  for (const target of [join(bin, 'codex'), join(bin, 'sub'), join(tmpBin, 'codex')]) {
    const r = await run(['/bin/sh', '-c', 'echo planted > "$1"', 'sh', target], write);
    assert.notEqual(r.result.exitCode, 0, target);
  }
  // Nor can the folder be moved aside for another.
  assert.notEqual((await run(['/bin/sh', '-c', 'mv tools/bin tools/old && mkdir tools/bin'], write)).result.exitCode, 0);
  assert.deepEqual(await readdir(bin), []);
  assert.deepEqual(await readdir(tmpBin), []);
  // Reading there is as before.
  assert.equal((await run(['/bin/ls', bin], { sandboxPolicy: { type: 'readOnly' } })).result.exitCode, 0);
});

test('input that comes before a command starts waits for it, and one cancelled while it is set up runs nothing', { timeout: 120000 }, async t => {
  const { f, client, protocol } = await fixture(t);
  const { filesHandlers } = await import('../src/handlers/files.mjs');
  const getMetadata = filesHandlers['fs/getMetadata'];
  t.after(() => { filesHandlers['fs/getMetadata'] = getMetadata; });
  let open; const gate = new Promise(resolve => { open = resolve; });
  filesHandlers['fs/getMetadata'] = async function (...a) { await gate; return getMetadata.apply(this, a); };
  const pending = client.raw('command/exec', { command: ['/bin/cat'], cwd: f.cwd, processId: 'early', streamStdin: true, streamStdoutStderr: true });
  await new Promise(r => setTimeout(r, 50));
  const wrote = client.raw('command/exec/write', { processId: 'early', deltaBase64: Buffer.from('hi').toString('base64'), closeStdin: true });
  filesHandlers['fs/getMetadata'] = getMetadata; open();
  assert.ok((await wrote).result, JSON.stringify(await wrote));
  assert.equal((await pending).result.exitCode, 0);
  assert.equal(client.records.filter(r => r.method === 'command/exec/outputDelta' && r.params.processId === 'early').map(r => Buffer.from(r.params.deltaBase64, 'base64').toString()).join(''), 'hi');
  // Gone while its folder is checked: refused, and no process.
  let open2; const gate2 = new Promise(resolve => { open2 = resolve; });
  filesHandlers['fs/getMetadata'] = async function (...a) { await gate2; return getMetadata.apply(this, a); };
  const cancelled = client.raw('command/exec', { command: ['/bin/sh', '-c', 'echo ran > ran.txt'], cwd: f.cwd, processId: 'gone' });
  await new Promise(r => setTimeout(r, 50));
  client.disconnect();
  filesHandlers['fs/getMetadata'] = getMetadata; open2();
  assert.equal((await cancelled).error?.code, -32600);
  await new Promise(r => setTimeout(r, 300));
  await assert.rejects(readFile(join(f.cwd, 'ran.txt')), { code: 'ENOENT' });
  assert.equal(protocol.execProcesses.size, 0);
});

test('a command that leaves something holding its output still ends', { timeout: 60000 }, async t => {
  const { run } = await fixture(t);
  const started = Date.now();
  const r = await run(['/bin/sh', '-c', 'sleep 5 & echo done'], { timeoutMs: 30000 });
  assert.equal(r.result.stdout, 'done\n');
  assert.ok(Date.now() - started < 4000, String(Date.now() - started));
});

test('a command that ends in time is not taken for one that ran out of it while its output drains', { timeout: 60000 }, async t => {
  const { run } = await fixture(t);
  const r = await run(['/bin/sh', '-c', 'sleep 3 & echo done'], { timeoutMs: 500 });
  assert.equal(r.result.exitCode, 0);
  assert.equal(r.result.stdout, 'done\n');
});

test('a Codex started by a shell script of its own still lets workspaceWrite write in a folder of the user\'s', { timeout: 60000 }, async t => {
  const { f, run } = await fixture(t);
  const { execFileSync } = await import('node:child_process');
  const { chmod, mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const real = execFileSync('/bin/sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).trim();
  // Outside the workspace and the folders :workspace writes besides it, as a launcher is.
  const wrapper = await mkdtemp(join(tmpdir(), '..', 'codex-wrapper-'));
  t.after(() => import('node:fs/promises').then(m => m.rm(wrapper, { recursive: true, force: true })));
  await writeFile(join(wrapper, 'codex'), `#!/bin/sh\nexec '${real}' "$@"\n`);
  await chmod(join(wrapper, 'codex'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${wrapper}:${path}`;
  t.after(() => { process.env.PATH = path; });
  const r = await run(['/bin/sh', '-c', 'echo ok > via-script.txt'], { sandboxPolicy: { type: 'workspaceWrite' } });
  assert.equal(r.result?.exitCode, 0, JSON.stringify(r));
  assert.equal(await readFile(join(f.cwd, 'via-script.txt'), 'utf8'), 'ok\n');
});

test('the Codex login Codex Remote reads is out of reach by whatever name it leads to', { timeout: 120000 }, async t => {
  const { f, run } = await fixture(t);
  const { symlink } = await import('node:fs/promises');
  const codexHome = join(f.root, 'codex-home'), login = join(f.root, 'kept', 'codex-login.data');
  await mkdir(join(f.root, 'kept'), { recursive: true });
  await mkdir(codexHome, { recursive: true });
  await writeFile(login, 'LOGIN-SECRET');
  await symlink(login, join(codexHome, 'auth.json'));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  t.after(() => { if (before === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = before; });
  for (const policy of policies) {
    const r = await run(['/bin/cat', login], policy);
    assert.notEqual(r.result.exitCode, 0, JSON.stringify(policy));
    assert.doesNotMatch(r.result.stdout, /SECRET/);
  }
  // Where an ordinary file is written, the login is not.
  const kept = { sandboxPolicy: { type: 'workspaceWrite' }, cwd: join(f.root, 'kept') };
  assert.equal((await run(['/bin/sh', '-c', 'echo x > beside.txt'], kept)).result?.exitCode, 0);
  const written = await run(['/bin/sh', '-c', 'echo x > "$1"', 'sh', login], kept);
  assert.ok(written.result, JSON.stringify(written.error));
  assert.notEqual(written.result.exitCode, 0);
  assert.equal(await readFile(login, 'utf8'), 'LOGIN-SECRET');
});

test('Homebrew\'s formulas and casks are among the places a command that writes only reads', async t => {
  const { sandboxCommand } = await import('../src/handlers/sandbox.mjs');
  const { mkdtemp, stat } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const state = await mkdtemp(join(tmpdir(), 'codex-remote-brew-'));
  const run = await sandboxCommand(state, { cwd: state, command: ['/usr/bin/true'], env: {}, write: true });
  const config = await readFile(join(run.options.cwd, 'config.toml'), 'utf8');
  const present = [];
  for (const d of ['/opt/homebrew/Cellar', '/opt/homebrew/Caskroom', '/usr/local/Cellar', '/usr/local/Caskroom']) if ((await stat(d).catch(() => undefined))?.isDirectory()) present.push(d);
  if (!present.length) return t.skip('no Homebrew here');
  for (const d of present) {
    assert.ok(config.includes(`"${d}" = "read"`), d);
    assert.ok(config.includes(`"${d}/**" = "read"`), d);
  }
});

test('command/exec with workspaceWrite does not run in a folder Codex starts from, nor inside one; readOnly does', { timeout: 120000 }, async t => {
  const { f, run } = await fixture(t);
  // A folder of the daemon's PATH, with one inside it; the launcher's cache, as XDG_CACHE_HOME names it.
  const bin = join(f.cwd, 'tools', 'bin'), inner = join(bin, 'inner'), cache = join(f.cwd, 'cache');
  await mkdir(inner, { recursive: true });
  await mkdir(cache, { recursive: true });
  const before = { PATH: process.env.PATH, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
  process.env.PATH = `${bin}:${before.PATH}`;
  process.env.XDG_CACHE_HOME = cache;
  t.after(() => { for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v); });
  const write = { sandboxPolicy: { type: 'workspaceWrite' } };
  for (const cwd of [bin, inner, cache]) {
    const r = await run(['/bin/sh', '-c', 'echo planted > planted.txt'], { ...write, cwd });
    assert.equal(r.error?.code, -32600, cwd);
    assert.equal(r.error.message, 'command/exec cwd must be a folder Codex Remote may run commands in.');
    assert.equal((await run(['/bin/ls'], { sandboxPolicy: { type: 'readOnly' }, cwd })).result?.exitCode, 0, cwd);
  }
  for (const dir of [bin, inner, cache]) assert.ok(!(await readdir(dir)).includes('planted.txt'), dir);
  // Their parents, and the workspace, as before: an ordinary file is written, the launch places are not.
  for (const cwd of [f.cwd, join(f.cwd, 'tools')]) {
    const r = await run(['/bin/sh', '-c', 'echo ok > ordinary.txt && cat ordinary.txt'], { ...write, cwd });
    assert.equal(r.result?.stdout, 'ok\n', JSON.stringify(r));
    assert.notEqual((await run(['/bin/sh', '-c', 'echo x > "$1"', 'sh', join(bin, 'planted.txt')], { ...write, cwd })).result.exitCode, 0, cwd);
  }
  assert.deepEqual(await readdir(bin), ['inner']);
});

test('a folder is inside a launch place by its identity too, as one folder may have two names, and one not checked counts as inside', async t => {
  const { insideLaunch } = await import('../src/handlers/sandbox.mjs');
  const { mkdtemp, mkdir: md, rm, symlink } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { basename } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'codex-remote-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const place = join(root, 'bin'), inside = join(place, 'deep');
  await md(inside, { recursive: true });
  // Another name of the same folder, which no string comparison takes for it.
  const other = `${root}/bin/../${basename(place)}`;
  assert.equal(await insideLaunch(inside, [other]), true);
  assert.equal(await insideLaunch(place, [other]), true);
  assert.equal(await insideLaunch(root, [other]), false);
  // A place that is not there is none; one that cannot be checked is.
  assert.equal(await insideLaunch(root, [join(root, 'missing')]), false);
  // Links that lead to each other: stat fails, for anyone, root too, with no such file nor folder to tell.
  await symlink(join(root, 'loop-b'), join(root, 'loop-a'));
  await symlink(join(root, 'loop-a'), join(root, 'loop-b'));
  assert.equal(await insideLaunch(root, [join(root, 'loop-a')]), true);
});
