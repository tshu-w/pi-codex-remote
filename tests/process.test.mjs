import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stubProtocol } from './harness.mjs';
import { responseLine } from '../src/daemon.mjs';
import { dateOf } from '../src/handlers/files.mjs';

const id = '019b5c2a-0000-7000-8000-000000000000';

async function fixture(t) {
  const { dir, protocol, client } = await stubProtocol(t, { prefix: 'codex-remote-spawn-', real: true });
  protocol.catalog.set(id, { id });
  const vis = join(dir, 'visualizations', ...dateOf(id), id);
  await mkdir(vis, { recursive: true, mode: 0o700 });
  await writeFile(join(vis, 'chart.html'), '<div>chart</div>');
  const outside = join(dir, '..', `${dir.split('/').at(-1)}-outside`);
  await mkdir(outside, { recursive: true });
  t.after(async () => { const { rm } = await import('node:fs/promises'); await rm(outside, { recursive: true, force: true }); });
  await writeFile(join(outside, 'plain.txt'), 'plain words');
  await writeFile(join(dir, 'remote.json'), 'state secret');
  await mkdir(join(outside, '.ssh'), { recursive: true });
  await writeFile(join(outside, '.ssh', 'id_ed25519'), 'key secret');
  await symlink(join(vis, 'chart.html'), join(outside, 'link.html'));
  let n = 0;
  // A spawn as the App sends it, and what the process reports.
  const spawn = async (command, extra = {}) => {
    const processHandle = `process:${++n}`;
    const response = await client.raw('process/spawn', extra.streamStdin ? { ...extra, processHandle } : { command, cwd: '/', env: { PATH: '/usr/bin:/bin' }, processHandle, outputBytesCap: null, ...extra });
    await delay(20);
    const notes = client.records.filter(r => r.params?.processHandle === processHandle);
    // The response comes first, then what the process wrote, then its exit.
    const at = client.records.indexOf(client.records.find(r => r.id !== undefined && (r.result === response.result && r.error === response.error) && r.result !== undefined)), order = notes.map(r => client.records.indexOf(r));
    if (response.result) assert.ok(order.every((i, k) => i > at && (k === 0 || i > order[k - 1])) && notes.at(-1)?.method === 'process/exited', JSON.stringify(notes.map(r => r.method)));
    return { response, deltas: notes.filter(r => r.method === 'process/outputDelta').map(r => r.params), exited: notes.find(r => r.method === 'process/exited')?.params };
  };
  spawn.client = client;
  return { dir, vis, outside, spawn, protocol };
}

test('process/spawn answers `cat <file>` as fs/readFile reads the file, without a process', async t => {
  const { vis, outside, spawn } = await fixture(t);
  const buffered = await spawn(['cat', join(vis, 'chart.html')]);
  assert.deepEqual(buffered.response.result, {});
  assert.deepEqual(buffered.exited, { processHandle: 'process:1', exitCode: 0, stdout: '<div>chart</div>', stderr: '', stdoutCapReached: false, stderrCapReached: false });
  const streamed = await spawn(['cat', join(outside, 'plain.txt')], { streamStdoutStderr: true, outputBytesCap: 5 });
  assert.deepEqual(streamed.deltas.map(d => [d.stream, Buffer.from(d.deltaBase64, 'base64').toString(), d.capReached]), [['stdout', 'plain', true]]);
  assert.deepEqual([streamed.exited.exitCode, streamed.exited.stdout, streamed.exited.stdoutCapReached], [0, '', true]);
  // A cap of nothing still says it was reached; stderr is capped as stdout is.
  const none = await spawn(['cat', join(outside, 'plain.txt')], { streamStdoutStderr: true, outputBytesCap: 0 });
  assert.deepEqual(none.deltas.map(d => [d.stream, d.deltaBase64, d.capReached]), [['stdout', '', true]]);
  const err = await spawn(['cat', join(outside, 'none.txt')], { outputBytesCap: 4 });
  assert.deepEqual([err.exited.stderr, err.exited.stderrCapReached], ['cat:', true]);
});

test('anything but the fixed commands fails as a spawn that did not start (never -32601, which the App takes for no spawn at all), and what fs/readFile refuses is not read', async t => {
  const { dir, vis, outside, spawn } = await fixture(t);
  const file = join(vis, 'chart.html');
  for (const [command, extra] of [
    [['cat', `${vis}/../${id}/chart.html`]], [['cat', 'chart.html']], [['cat', file, file]], [['cat']], [['/bin/cat', file]],
    [['cat', file], { cwd: vis }], [['cat', file], { tty: true }], [['cat', file], { env: { PATH: '/bin', X: '1' } }],
    [['/bin/sh', '-c', 'printf "%s" "$HOME"; id']], [['/bin/sh', '-c', 'printf "%s" "$HOME"'], { cwd: vis }], [['pwd']], [['pwd', '-P'], { cwd: 'relative' }], [['pwd', '-P'], { cwd: `${vis}/` }], [['cat', file], { threadId: id }], [['cat', file], { outputBytesCap: -1 }], [['cat', file], { timeoutMs: 1000 }], [['cat', `/${'a'.repeat(4096)}`]], [['cat', file], { processHandle: 'p'.repeat(257) }],
  ]) {
    const { response, deltas, exited } = await spawn(command, extra);
    assert.deepEqual(response.error && { code: response.error.code, message: response.error.message }, { code: -32000, message: 'Codex Remote does not run this command.' }, JSON.stringify([command, extra]));
    assert.deepEqual([deltas, exited], [[], undefined]);
  }
  // A link, a credential file, and a file of the state directory other than a visualization: refused as by fs/readFile.
  for (const path of [join(outside, 'link.html'), join(outside, '.ssh', 'id_ed25519'), join(dir, 'remote.json')]) {
    const { response, exited } = await spawn(['cat', path], { streamStdoutStderr: true });
    assert.deepEqual(response.result, {}, path);
    assert.equal(exited.exitCode, 1, path);
    const { deltas } = await spawn(['cat', path], { streamStdoutStderr: true });
    assert.deepEqual(deltas.map(d => [d.stream, Buffer.from(d.deltaBase64, 'base64').toString()]), [['stderr', `cat: ${path}: Permission denied\n`]], path);
  }
  const missing = await spawn(['cat', join(outside, 'none.txt')]);
  assert.deepEqual([missing.exited.exitCode, missing.exited.stdout, missing.exited.stderr], [1, '', `cat: ${join(outside, 'none.txt')}: No such file or directory\n`]);
});

test('a cat spawn is logged with the kind of path it read', () => {
  const at = { stateDir: '/s/codex-remote', home: '/h' };
  assert.match(responseLine({ method: 'process/spawn', params: { command: ['cat', `/s/codex-remote/visualizations/2026/11/04/${id}/a.html`] } }, null, {}, at), / process\/spawn ok path:vis\/6$/);
  assert.match(responseLine({ method: 'process/spawn', params: { command: ['/bin/sh', '-c', 'x'] } }, { code: -32601 }, undefined, at), /error:-32601[^]*$/);
});

test('a processHandle in use is refused until its process has reported its exit', async t => {
  const { vis, protocol } = await fixture(t);
  const out = [], emit = m => out.push(m), params = { command: ['cat', join(vis, 'chart.html')], cwd: '/', processHandle: 'same' };
  await Promise.all([protocol.handle({ id: 1, method: 'process/spawn', params }, emit), protocol.handle({ id: 2, method: 'process/spawn', params }, emit)]);
  await delay(20);
  assert.deepEqual(out.filter(m => m.id !== undefined).map(m => m.error?.message ?? 'ok').sort(), ['ok', 'processHandle is already in use.']);
  assert.equal(out.filter(m => m.method === 'process/exited').length, 1);
  await protocol.handle({ id: 3, method: 'process/spawn', params }, emit);
  assert.equal(out.find(m => m.id === 3).error, undefined);
});

test('output held for the exit stops at 10 MiB; streamed output is whole, as fs/readFile reads an attachment', { timeout: 60000 }, async t => {
  const { spawn, protocol } = await fixture(t);
  const { randomUUID } = await import('node:crypto');
  const path = `/tmp/codex-remote-attachments/${id}/${randomUUID()}/big.png`;
  const bytes = Buffer.alloc(11 * 1024 * 1024, 0x41);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  await spawn.client.request('fs/createDirectory', { path: join(path, '..'), recursive: true });
  await spawn.client.request('fs/writeFile', { path, dataBase64: bytes.toString('base64') });
  const held = await spawn(['cat', path]);
  assert.deepEqual([held.exited.exitCode, held.exited.stdout.length, held.exited.stdoutCapReached], [0, 10 * 1024 * 1024, true]);
  const streamed = await spawn(['cat', path], { streamStdoutStderr: true });
  assert.deepEqual([streamed.deltas.reduce((n, d) => n + Buffer.from(d.deltaBase64, 'base64').length, 0), streamed.exited.stdoutCapReached], [bytes.length, false]);
});

test('pwd -P answers the real place of a folder fs/getMetadata answers for, and printf $HOME the home folder', async t => {
  const { outside, spawn } = await fixture(t);
  const { realpath } = await import('node:fs/promises');
  const pwd = await spawn(['pwd', '-P'], { cwd: outside, timeoutMs: 5000, outputBytesCap: 16384 });
  assert.deepEqual([pwd.exited.exitCode, pwd.exited.stdout], [0, `${await realpath(outside)}\n`]);
  const ssh = await spawn(['pwd', '-P'], { cwd: join(outside, '.ssh') });
  assert.deepEqual([ssh.exited.exitCode, ssh.exited.stdout], [1, '']);
  // A folder of the attachment cache, which exists only for the App, has no real place.
  const { randomUUID } = await import('node:crypto');
  const virtual = `/tmp/codex-remote-attachments/${id}/${randomUUID()}`;
  await spawn.client.request('fs/createDirectory', { path: virtual, recursive: true });
  assert.equal((await spawn.client.request('fs/getMetadata', { path: virtual })).isDirectory, true);
  const cached = await spawn(['pwd', '-P'], { cwd: virtual });
  assert.deepEqual([cached.response.result, cached.exited.exitCode, cached.exited.stdout], [{}, 1, '']);
  const home = await spawn(['/bin/sh', '-c', 'printf "%s" "$HOME"'], { timeoutMs: 10000 });
  assert.deepEqual([home.exited.exitCode, home.exited.stdout], [0, process.env.HOME]);
});

test('rollout/compress is acknowledged and threadSection/list is unknown, as the App then shows no sections', async t => {
  const { client } = await stubProtocol(t, { prefix: 'codex-remote-misc-' });
  assert.deepEqual((await client.raw('rollout/compress')).result, {});
  assert.equal((await client.raw('threadSection/list', {})).error.code, -32601);
});

// As ChatGPT.app builds them (app-server-host.js `spawn`): every field, streaming both ways.
const appParams = (command, cwd, { timeoutMs = null, outputBytesCap = null, env } = {}) => ({ command, cwd, streamStdoutStderr: true, streamStdin: true, timeoutMs, env, outputBytesCap });

test('the App\'s own spawn requests are answered: cat of a visualization, pwd -P, printf $HOME', async t => {
  const { vis, outside, spawn } = await fixture(t);
  const text = r => r.deltas.filter(d => d.stream === 'stdout').map(d => Buffer.from(d.deltaBase64, 'base64').toString()).join('');
  const cat = await spawn(['cat', join(vis, 'chart.html')], appParams(['cat', join(vis, 'chart.html')], '/', { env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }));
  assert.deepEqual([cat.response.result, text(cat), cat.exited.exitCode], [{}, '<div>chart</div>', 0]);
  const pwd = await spawn(['pwd', '-P'], appParams(['pwd', '-P'], outside, { timeoutMs: 5000, outputBytesCap: 16384 }));
  assert.equal(pwd.exited.exitCode, 0);
  const home = await spawn(['/bin/sh', '-c', 'printf "%s" "$HOME"'], appParams(['/bin/sh', '-c', 'printf "%s" "$HOME"'], '/', { timeoutMs: 10000, outputBytesCap: 16384 }));
  assert.deepEqual([text(home), home.exited.exitCode], [process.env.HOME, 0]);
});

test('a refused spawn is logged with the field that did not fit, never its value', async t => {
  const { protocol } = await fixture(t);
  const lines = [], at = { stateDir: protocol.stateDir, home: '/h' };
  protocol.onResponse = (req, err, res) => lines.push(responseLine(req, err, res, at).replace(/^\S+ /, ''));
  const send = params => protocol.handle({ id: 1, method: 'process/spawn', params: { processHandle: 'p', ...params } }, () => {});
  await send({ command: ['rm', '-rf', '/work/secret'], cwd: '/work/secret' });
  await send({ command: ['git', 'commit', '-m', 'secret'], cwd: '/work/secret' });
  await send({ command: ['cat', '/x/secret.html'], cwd: '/elsewhere' });
  await send({ command: ['cat', '/x/secret.html'], cwd: '/', mystery: 1 });
  assert.deepEqual(lines, ['process/spawn error:-32000 reason:spawn-command:other', 'process/spawn error:-32000 reason:spawn-git-subcommand git:commit', 'process/spawn error:-32000 reason:spawn-cwd path:other', 'process/spawn error:-32000 reason:spawn-key:mystery path:other']);
});

test('a visualization folder lists what a read there answers, and a missing file is not found as the App tells it', async t => {
  const { dir, vis, spawn } = await fixture(t);
  const { writeFile: write } = await import('node:fs/promises');
  await write(join(vis, 'notes.txt'), 'x');
  await write(join(vis, '.chart.tmp'), 'x');
  // Root opens it anyway.
  if (process.getuid?.() !== 0) await write(join(vis, 'unreadable.html'), 'x', { mode: 0o000 });
  const list = async path => (await spawn.client.raw('fs/readDirectory', { path })).result?.entries;
  assert.deepEqual(await list(vis), [{ fileName: 'chart.html', isDirectory: false, isFile: true }]);
  assert.deepEqual(await list(join(dir, 'visualizations')), [{ fileName: dateOf(id)[0], isDirectory: true, isFile: false }]);
  // As the App\'s check for a missing file reads it (ENOENT, "No such file or directory"), so that it tries the next place.
  const gone = (await spawn.client.raw('fs/readFile', { path: join(dir, '..', `${dir.split('/').at(-1)}-outside`, 'none.html') })).error;
  assert.match(gone.message, /No such file or directory/);
});
