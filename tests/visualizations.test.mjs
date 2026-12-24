import "./isolated.mjs";
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { responseLine } from '../src/daemon.mjs';
import { model, setup } from './harness.mjs';

test('desktop can skip denied optional visualization setup without gaining filesystem access', async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  const root = join(protocol.stateDir, 'visualizations');
  const path = join(root, '2026', '11', '07', thread.id);
  const denied = await client.raw('fs/createDirectory', { path, recursive: true });
  assert.equal(denied.error.code, -32000);
  // The desktop treats this OS error prefix as recoverable for optional writable roots.
  assert.match(denied.error.message, /^EACCES:/);
  // An expected refusal, logged as such rather than as an error.
  const responses = [];
  protocol.onResponse = (req, err) => responses.push(responseLine(req, err));
  await protocol.handle({ id: 1, method: 'fs/createDirectory', params: { path, recursive: true } }, () => {});
  assert.match(responses[0], /^\S+ fs\/createDirectory refused$/);
  await assert.rejects(stat(root), { code: 'ENOENT' });
  const turn = await client.turn(thread.id, 'plain text');
  assert.equal(turn.status, 'completed');
  assert.equal(turn.items.at(-1).text, 'echo:plain text');

  for (const invalidPath of [join(root, '2026', '11', '07', '00000000-0000-0000-0000-000000000000'),
    join(root, '2026', '11', '07'), `${root}/../outside`, `${root}//2026/11/07/${thread.id}`,
    `${root}/2026/11/07/${thread.id}/child`, `${root}/%2e%2e/outside`, `${root}-other/2026/11/07/${thread.id}`,
    join(f.cwd, 'outside')]) {
    const result = await client.raw('fs/createDirectory', { path: invalidPath, recursive: true });
    assert.equal(result.error?.code, -32602, 'unrecognized paths retain the attachment-only rejection');
  }

  const outside = join(f.root, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'sentinel'), 'unchanged');
  await symlink(outside, root);
  const throughSymlink = await client.raw('fs/createDirectory', { path, recursive: true });
  assert.equal(throughSymlink.error?.code, -32000);
  for (const method of ['fs/readFile', 'fs/writeFile', 'fs/readDirectory', 'fs/getMetadata', 'fs/remove']) {
    const result = await client.raw(method, { path, dataBase64: Buffer.from('not an image').toString('base64') });
    assert.equal(result.error?.code, -32602, `${method} must not gain visualization filesystem access`);
  }
  assert.deepEqual(await readdir(outside), ['sentinel']);
  assert.equal(await readFile(join(outside, 'sentinel'), 'utf8'), 'unchanged');
});

test('desktop reads a visualization filed under its thread, and nothing else in the state directory', async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
  await client.turn(thread.id, 'first');
  const time = new Date(Number.parseInt(`${thread.id.slice(0, 8)}${thread.id.slice(9, 13)}`, 16));
  const date = [String(time.getUTCFullYear()), String(time.getUTCMonth() + 1).padStart(2, '0'), String(time.getUTCDate()).padStart(2, '0')];
  const root = protocol.stateDir, dir = join(root, 'visualizations', ...date, thread.id), file = join(dir, 'chart-one.html');
  await mkdir(dir, { recursive: true });
  await writeFile(file, '<div id="c">chart</div>');
  // As the App checks each folder from its codexHome down, then reads the file.
  for (const p of [root, join(root, 'visualizations'), join(root, 'visualizations', date[0]), join(root, 'visualizations', ...date.slice(0, 2)), join(root, 'visualizations', ...date), dir]) {
    const meta = await client.request('fs/getMetadata', { path: p });
    assert.deepEqual([meta.isDirectory, meta.isFile, meta.isSymlink], [true, false, false], p);
  }
  assert.deepEqual([(await client.request('fs/getMetadata', { path: file })).isFile], [true]);
  assert.equal(Buffer.from((await client.request('fs/readFile', { path: file })).dataBase64, 'base64').toString(), '<div id="c">chart</div>');

  // A state directory configured through a link is no codexHome the App accepts.
  const linkedRoot = join(f.root, 'linked-state'), realRoot = protocol.stateDir;
  await symlink(realRoot, linkedRoot);
  protocol.stateDir = linkedRoot;
  try {
    assert.ok((await client.raw('fs/getMetadata', { path: linkedRoot })).error);
    assert.ok((await client.raw('fs/readFile', { path: join(linkedRoot, 'visualizations', ...date, thread.id, 'chart-one.html') })).error);
  } finally { protocol.stateDir = realRoot; }
  // A state directory under a folder others may change is not trusted; the same tree under a private one is.
  const { chmod } = await import('node:fs/promises');
  for (const [mode, readable] of [[0o777, false], [0o700, true]]) {
    const parent = join(f.root, `parent-${mode.toString(8)}`), state = join(parent, 'state'), copy = join(state, 'visualizations', ...date, thread.id);
    await mkdir(copy, { recursive: true }); await writeFile(join(copy, 'chart-one.html'), 'copy');
    await chmod(state, 0o700); await chmod(parent, mode);
    protocol.stateDir = state;
    try { assert.equal(!(await client.raw('fs/readFile', { path: join(copy, 'chart-one.html') })).error, readable, mode.toString(8)); }
    finally { protocol.stateDir = realRoot; await chmod(parent, 0o700); }
  }
  // Nothing else: other names, other dates, unknown threads, the rest of the state directory, links.
  await writeFile(join(dir, 'Chart.html'), 'x'); await writeFile(join(dir, 'notes.txt'), 'x');
  const other = join(root, 'visualizations', '2001', '01', '01', thread.id);
  await mkdir(other, { recursive: true }); await writeFile(join(other, 'chart-one.html'), 'x');
  // Same time, so same date folder, but no thread of ours.
  const stranger = join(root, 'visualizations', ...date, `${thread.id.slice(0, 19)}8000-000000000000`);
  await mkdir(stranger, { recursive: true }); await writeFile(join(stranger, 'chart-one.html'), 'x');
  await writeFile(join(root, 'secret.json'), '{}');
  await symlink(join(root, 'secret.json'), join(dir, 'linked.html'));
  const { link } = await import('node:fs/promises');
  await link(join(root, 'secret.json'), join(dir, 'second-name.html'));
  for (const p of [join(dir, 'Chart.html'), join(dir, 'notes.txt'), join(other, 'chart-one.html'), join(stranger, 'chart-one.html'), join(root, 'secret.json'), join(dir, 'linked.html'), join(dir, 'second-name.html')]) {
    for (const method of ['fs/readFile', 'fs/getMetadata']) assert.ok((await client.raw(method, { path: p })).error, `${method} ${p}`);
  }
  for (const p of [join(root, 'attached-sessions'), join(dir, 'missing.html')]) assert.ok((await client.raw('fs/getMetadata', { path: p })).error, p);
  assert.ok((await client.raw('fs/readFile', { path: dir })).error, 'a folder is not read');
  // A linked folder on the way gives nothing.
  const elsewhere = join(f.root, 'elsewhere');
  await mkdir(elsewhere); await writeFile(join(elsewhere, 'chart-one.html'), 'x');
  const linkedDay = join(root, 'visualizations', '2002', '02', '02');
  await mkdir(join(root, 'visualizations', '2002', '02'), { recursive: true }); await symlink(elsewhere, linkedDay);
  assert.ok((await client.raw('fs/getMetadata', { path: linkedDay })).error);
  // A linked folder on the way to a thread of ours: nothing under it answers.
  const realDir = join(f.root, 'real-thread');
  await mkdir(realDir); await writeFile(join(realDir, 'chart-one.html'), 'x');
  await rm(dir, { recursive: true }); await symlink(realDir, dir);
  for (const method of ['fs/readFile', 'fs/getMetadata']) assert.ok((await client.raw(method, { path: join(dir, 'chart-one.html') })).error, method);
  assert.ok((await client.raw('fs/getMetadata', { path: dir })).error);
  // A file over the App's 5 MB is not one of them.
  await rm(dir); await mkdir(dir); await writeFile(join(dir, 'big-one.html'), Buffer.alloc(5 * 1000 * 1000 + 1));
  for (const method of ['fs/readFile', 'fs/getMetadata']) assert.ok((await client.raw(method, { path: join(dir, 'big-one.html') })).error, method);
  // Deleting the thread deletes its visualizations.
  await writeFile(join(dir, 'chart-one.html'), 'x');
  await client.request('thread/delete', { threadId: thread.id });
  await assert.rejects(stat(dir), { code: 'ENOENT' });
  // Folders answer no times.
  const meta = await client.request('fs/getMetadata', { path: root });
  assert.deepEqual([meta.createdAtMs, meta.modifiedAtMs], [0, 0]);
});

test("a visualization read finds a thread the catalog has not listed yet, and a refusal there says which check failed", async t => {
	const f = await setup(t);
	const { protocol, client } = f.start();
	const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
	await client.turn(thread.id, 'first');
	const time = new Date(Number.parseInt(`${thread.id.slice(0, 8)}${thread.id.slice(9, 13)}`, 16));
	const date = [String(time.getUTCFullYear()), String(time.getUTCMonth() + 1).padStart(2, '0'), String(time.getUTCDate()).padStart(2, '0')];
	const dir = join(protocol.stateDir, 'visualizations', ...date, thread.id);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'chart-one.html'), 'x');
	// A daemon started again, whose first request reads the visualization.
	await protocol.close();
	const restarted = f.start();
	// Its first requests come together, as the App sends them; both find the thread.
	const [folder, file] = await Promise.all([dir, join(dir, 'chart-one.html')].map(path => restarted.client.request('fs/getMetadata', { path })));
	assert.deepEqual([folder.isDirectory, file.isFile], [true, true]);
	const lines = [];
	restarted.protocol.onResponse = (req, err, res) => lines.push(responseLine(req, err, res));
	const stranger = join(protocol.stateDir, 'visualizations', ...date, `${thread.id.slice(0, 19)}8000-000000000000`);
	for (const [path, reason] of [[stranger, 'vis-thread-unknown'], [join(dir, 'Chart.html'), 'vis-name'], [join(dir, 'missing.html'), 'vis-missing']]) {
		const { error } = await restarted.client.raw('fs/getMetadata', { path });
		assert.equal(lines.at(-1).replace(/^\S+ /, ''), `fs/getMetadata error:${error.code} reason:${reason}`, reason);
	}
});

test("a lookup the watched catalog answers spends no rescan, so one after the catalog goes stale still rescans", async t => {
	const f = await setup(t);
	const { protocol, client } = f.start();
	const { thread } = await client.request('thread/start', { cwd: f.cwd, model });
	await client.turn(thread.id, 'first');
	await client.request('thread/list', {});
	// A watcher of its own, so that no late file event marks the catalog stale meanwhile.
	protocol.catalogWatcher?.close(); protocol.catalogWatcher = { close() {} }; protocol.catalogStale = false;
	const time = new Date(Number.parseInt(`${thread.id.slice(0, 8)}${thread.id.slice(9, 13)}`, 16));
	const date = [String(time.getUTCFullYear()), String(time.getUTCMonth() + 1).padStart(2, '0'), String(time.getUTCDate()).padStart(2, '0')];
	const dir = join(protocol.stateDir, 'visualizations', ...date, thread.id);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, 'chart-one.html'), 'x');
	// An unknown thread while the catalog is current: no rescan.
	const stranger = join(protocol.stateDir, 'visualizations', ...date, `${thread.id.slice(0, 19)}8000-000000000000`);
	assert.ok((await client.raw('fs/getMetadata', { path: stranger })).error);
	// The catalog then misses the thread and goes stale, as the watcher marks it.
	protocol.catalog.delete(thread.id); protocol.catalogStale = true;
	assert.equal((await client.request('fs/getMetadata', { path: join(dir, 'chart-one.html') })).isFile, true);
});

test('a file request is logged with the kind of path it named, never the path', () => {
  const at = { stateDir: '/s/codex-remote', home: '/h' };
  const line = path => responseLine({ method: 'fs/getMetadata', params: { path } }, null, {}, at).replace(/^\S+ /, '');
  const id = '01a1a514-c53a-75ff-9e6d-9962d45e18c1';
  assert.deepEqual([
    '/s/codex-remote', '/s/codex-remote/visualizations/2026/11/04', `/s/codex-remote/visualizations/2026/11/04/${id}/`,
    `/s/codex-remote/visualizations/2026/11/04/${id}/a.html`, '/s/codex-remote/plugins/x', '/s/codex-remote/Some Name/x',
    '/h/.codex-workspaces/instances/abc/visualizations', '/h/.codex/config.toml', '/h/project/a.txt', 'relative', undefined, '/s/codex-remote/visualizations/../../x', '/s//codex-remote', '/s/codex-remote2/x', '//', '/s/codex-remote//',
  ].map(line), [
    'fs/getMetadata ok path:state', 'fs/getMetadata ok path:vis/4', 'fs/getMetadata ok path:vis/5/', 'fs/getMetadata ok path:vis/6',
    'fs/getMetadata ok path:state/plugins', 'fs/getMetadata ok path:state/other', 'fs/getMetadata ok path:workspaces/3',
    'fs/getMetadata ok path:dot-codex', 'fs/getMetadata ok path:other', 'fs/getMetadata ok path:relative', 'fs/getMetadata ok',
    'fs/getMetadata ok path:unnormalized', 'fs/getMetadata ok path:unnormalized', 'fs/getMetadata ok path:other',
    'fs/getMetadata ok path:unnormalized', 'fs/getMetadata ok path:unnormalized',
  ]);
  assert.match(responseLine({ method: 'fs/copy', params: { sourcePath: '/s/codex-remote/x', destinationPath: '/h/y', path: '/h/z' } }, null, {}, at), / path:state\/x$/);
  // Without the places, as before.
  assert.equal(responseLine({ method: 'fs/getMetadata', params: { path: '/h/x' } }, null, {}).replace(/^\S+ /, ''), 'fs/getMetadata ok');
});
