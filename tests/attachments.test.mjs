import "./isolated.mjs";
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { projectTurns } from '../src/history.mjs';
import { ImagePreviews } from '../src/image-previews.mjs';
import test from 'node:test';
import { responseLine } from '../src/daemon.mjs';
import { model, setup, stubProtocol, tempDir } from './harness.mjs';

// A valid 2x2 RGBA PNG.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP4z8DwHwyBNBgAAEnICff5q7YNAAAAAElFTkSuQmCC', 'base64');

function imageFileEntries(text) {
  const boundary = text.indexOf('\n## My request:\n');
  if (!text.startsWith('# Files mentioned by the user:\n') || boundary === -1) return [];
  return text.slice(0, boundary).match(/^## .+: .+\.(?:jpe?g|png|gif|webp)$/gmi) || [];
}

test('duplicate image entries are removed only from generated upload headers', () => {
  const path = `/tmp/codex-remote-attachments/${randomUUID()}/${randomUUID()}/Photo 1.jpg`;
  const header = `# Files mentioned by the user:\n\n## Photo 1.jpg: ${path}`;
  const body = `\n\n## My request:\n用户正文\n## Photo 1.jpg: ${path}\n`;
  const text = header + body;
  const marked = `${header}\nImage attachment: true${body}`;
  const request = body.slice('\n\n## My request:\n'.length);
  const otherImage = `## Other.PNG: ${path.replace('Photo 1.jpg', 'Other.PNG')}`;
  const file = '## Notes.txt: /tmp/notes.txt';
  for (const [label, input, hasImage, expected] of [
    ['generated upload', text, true, request],
    ['multiple images', `${header}\n\n${otherImage}${body}`, true, request],
    ['mixed files', `${header}\n\n${file}${body}`, true, `# Files mentioned by the user:\n\n\n${file}${body}`],
    ['already removed', request, true, request],
    ['no image', text, false, text],
    ['already marked', marked, true, request],
    ['marker after blank line', `${header}\n\nImage attachment: true${body}`, true, request],
    ['multiple marked images', `${header}\nImage attachment: true\n\n${otherImage}\nImage attachment: true${body}`, true, request],
    ['ordinary markdown', `User wrote:\n${text}`, true, `User wrote:\n${text}`],
    ['no request boundary', header, true, header],
    ['other namespace', text.replaceAll('/tmp/codex-remote-attachments/', '/tmp/uploads/'), true, text.replaceAll('/tmp/codex-remote-attachments/', '/tmp/uploads/')],
    ['invalid upload shape', text.replaceAll(path, '/tmp/codex-remote-attachments/thread/upload/photo.jpg'), true, text.replaceAll(path, '/tmp/codex-remote-attachments/thread/upload/photo.jpg')],
    ['ordinary file', text.replaceAll('.jpg', '.txt'), true, text.replaceAll('.jpg', '.txt')],
  ]) {
    const content = [{ type: 'text', text: input }, ...(hasImage ? [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }] : [])];
    const entries = [{ type: 'message', id: 'user', parentId: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content } }];
    const original = structuredClone(entries);
    const projected = projectTurns(entries)[0].items[0].content[0].text;
    assert.equal(projected, expected, label);
    if (input !== expected) assert.deepEqual(imageFileEntries(projected), [], `${label}: no parseable image file entries`);
    assert.deepEqual(entries, original, `${label}: projection does not mutate history`);
    const again = structuredClone(entries);
    again[0].message.content[0].text = projected;
    assert.equal(projectTurns(again)[0].items[0].content[0].text, projected, `${label}: idempotent`);
  }
});

test('loaded images avoid session reads and evicted images are recovered from their source session', async () => {
  const first = randomUUID();
  const second = randomUUID();
  const image = { type: 'image', mimeType: 'image/png', data: png.toString('base64') };
  const loads = [];
  const previews = new ImagePreviews({ stateDir: '/virtual', maxBytes: image.data.length * 2, loadEntries: async threadId => {
    loads.push(threadId);
    return threadId === first || threadId === second ? [{ message: { role: 'user', content: [image] } }] : [];
  } });
  const a = previews.image(image, first);
  assert.deepEqual(await previews.readFile(a), { dataBase64: image.data });
  assert.deepEqual(loads, [], 'already loaded image data is directly readable');
  previews.image(image, second);
  assert.deepEqual(await previews.readFile(a), { dataBase64: image.data });
  assert.deepEqual(loads, [first], 'eviction reloads only the source session');
  await previews.getMetadata(a);
  assert.deepEqual(loads, [first], 'recovered data is cached');
  await assert.rejects(previews.readFile({ path: a.path.replace(first, randomUUID()) }), /Image not found/);
});

test('a phone image upload reaches the Pi model, persists as image data and bad images are rejected', { timeout: 120000 }, async t => {
  const f = await setup(t);
  const first = f.start();
  const phone = first.client;
  const { thread } = await phone.request('thread/start', { cwd: f.cwd, model });
  assert.deepEqual(await phone.request('thread/attachment/list', { threadId: thread.id }), { data: [], nextCursor: null });
  for (const threadId of [randomUUID(), { toString: null }]) {
    assert.equal((await phone.raw('thread/attachment/list', { threadId })).error.code, -32602);
  }
  const upload = async (name, bytes) => {
    const path = `/tmp/codex-remote-attachments/${thread.id}/${randomUUID()}/${name}.png`;
    await phone.request('fs/createDirectory', { path: join(path, '..'), recursive: true });
    await phone.request('fs/writeFile', { path, dataBase64: bytes.toString('base64') });
    await assert.rejects(readFile(path), { code: 'ENOENT' }, 'uploads stay in the private cache');
    return path;
  };

  const path = await upload('good', png);
  for (const method of ['fs/readFile', 'fs/getMetadata']) {
    assert.deepEqual((await phone.raw(method, { path: join(dirname(path), 'missing.png') })).error, { code: -32602, message: 'Attachment is unavailable. Select and upload the image again.' }, `${method} keeps the re-upload hint`);
  }
  const text = `# Files mentioned by the user:\n\n## Photo 1.png: ${path}\n\n## Notes.txt: /tmp/notes.txt\n\n## My request:\nlook\n## Photo 1.png: ${path}\n`;
  const displayText = text.replace(`## Photo 1.png: ${path}\n`, '');
  const { turn } = await phone.request('turn/start', { threadId: thread.id, input: [{ type: 'text', text }, { type: 'localImage', path }] });
  await phone.notification('turn/completed', params => params.turn.id === turn.id);
  const live = (await phone.notification('item/started', params => params.turnId === turn.id && params.item.type === 'userMessage')).params.item;
  assert.equal(live.content.find(part => part.type === 'text').text, displayText);
  assert.deepEqual(imageFileEntries(displayText), [], 'live projection has no image file entries');
  const preview = live.content.find(part => part.type === 'localImage');
  assert.ok(preview, 'live user images use a local preview path');
  assert.ok(preview.path.includes(thread.id), 'the virtual path identifies its source session');
  await assert.rejects(readFile(preview.path), { code: 'ENOENT' }, 'previews do not create a second disk copy');
  assert.deepEqual(await phone.request('fs/readFile', { path: preview.path }), { dataBase64: png.toString('base64') });
  assert.equal((await phone.request('fs/getMetadata', { path: preview.path })).isFile, true);
  assert.deepEqual((await f.calls()).at(-1).images, [png.toString('base64')]);
  const history = await readFile(thread.path, 'utf8');
  assert.equal((await f.calls()).at(-1).prompt, text, 'display metadata never changes the model prompt');
  const savedUser = history.split('\n').filter(Boolean).map(JSON.parse).find(entry => entry.message?.role === 'user');
  assert.equal(savedUser.message.content.find(part => part.type === 'text').text, text);
  assert.ok(history.includes(png.toString('base64')), 'history stores image bytes');
  assert.ok(!history.includes('Image attachment: true'), 'display metadata is not persisted');

  const damaged = await upload('damaged', png.subarray(0, 16));
  const callsBefore = (await f.calls()).length;
  const rejected = await phone.raw('turn/start', { threadId: thread.id, input: [{ type: 'localImage', path: damaged }] });
  assert.match(rejected.error?.message, /could not be decoded/);
  assert.equal((await f.calls()).length, callsBefore, 'a rejected image never reaches the model');
  await first.protocol.close();

  const restarted = f.start();
  assert.deepEqual(await restarted.client.request('fs/readFile', { path: preview.path }), { dataBase64: png.toString('base64') });
  assert.equal((await restarted.client.request('fs/getMetadata', { path: preview.path })).isFile, true);
  const restored = await restarted.client.request('thread/read', { threadId: thread.id, includeTurns: true });
  const user = restored.thread.turns[0].items.find(item => item.type === 'userMessage');
  assert.equal(user.content.find(part => part.type === 'text').text, displayText);
  assert.deepEqual(imageFileEntries(user.content.find(part => part.type === 'text').text), [], 'history projection has no image file entries');
  assert.deepEqual(user.content.filter(part => part.type === 'localImage'), [preview]);
  assert.deepEqual(await restarted.client.request('fs/readFile', { path: preview.path }), { dataBase64: png.toString('base64') });
  await assert.rejects(readFile(preview.path), { code: 'ENOENT' });
  assert.ok(!(await readdir(join(f.root, 'remote-state'))).some(name => /image|preview/.test(name)), 'no image cache directory is created');
  const privatePath = join(f.root, 'remote-state', 'private.txt');
  await writeFile(privatePath, 'private');
  for (const denied of [privatePath, `${preview.path}/../../private.txt`, `${preview.path}.other`, preview.path.replace(thread.id, randomUUID()), preview.path.replace(/[^/]+$/, `${'0'.repeat(64)}.png`)]) {
    for (const method of ['fs/readFile', 'fs/getMetadata']) assert.ok((await restarted.client.raw(method, { path: denied })).error, `${method} rejects ${denied}`);
  }
});

test('fs/readFile and fs/getMetadata expose read-only regular files at any path except credentials', async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  await client.request('thread/start', { cwd: f.cwd, model });

  const file = join(f.cwd, 'notes.txt');
  await writeFile(file, 'hello workspace\n');
  assert.deepEqual(await client.request('fs/readFile', { path: file }), { dataBase64: Buffer.from('hello workspace\n').toString('base64') });
  const meta = await client.request('fs/getMetadata', { path: file });
  assert.equal(meta.isFile, true);
  assert.equal(meta.isDirectory, false);
  assert.equal(meta.isSymlink, false);

  const inWorkspaceLink = join(f.cwd, 'notes-link.txt');
  await symlink(file, inWorkspaceLink);
  assert.equal((await client.request('fs/getMetadata', { path: inWorkspaceLink })).isSymlink, true);
  assert.deepEqual(await client.request('fs/readFile', { path: inWorkspaceLink }), { dataBase64: Buffer.from('hello workspace\n').toString('base64') });

  // Files outside any thread workspace, such as screenshots under ~/.local/state, are readable too.
  const shot = join(homedir(), '.local', 'state', randomUUID(), 'shot.png');
  await mkdir(dirname(shot), { recursive: true });
  await writeFile(shot, png);
  const outside = join(f.root, 'outside.txt');
  await writeFile(outside, 'outside');
  const escapingLink = join(f.cwd, 'escape.txt');
  await symlink(outside, escapingLink);
  for (const [path, data] of [[shot, png], [outside, 'outside'], [escapingLink, 'outside']]) {
    assert.deepEqual(await client.request('fs/readFile', { path }), { dataBase64: Buffer.from(data).toString('base64') }, path);
    assert.equal((await client.request('fs/getMetadata', { path })).isFile, true, path);
  }
  assert.deepEqual((await client.raw('fs/readFile', { path: join(dirname(shot), 'missing.png') })).error, { code: -32600, message: 'No such file or directory (os error 2)' });

  const envFile = join(f.cwd, '.env');
  const envrcFile = join(f.cwd, '.envrc');
  const keyFile = join(f.cwd, 'cert.key');
  const sshDir = join(f.cwd, '.ssh');
  const sshKey = join(sshDir, 'id_ed25519');
  const rsaBackup = join(f.cwd, 'id_rsa_backup');
  const envLink = join(f.cwd, 'safe-looking.txt');
  const gitCredentials = join(f.root, '.git-credentials');
  const ghHosts = join(f.root, 'config', 'gh', 'hosts.yml');
  await mkdir(dirname(ghHosts), { recursive: true });
  await writeFile(gitCredentials, 'https://token@example.com');
  await writeFile(ghHosts, 'oauth_token: x');
  const authJson = join(f.root, 'config', 'codex', 'auth.json');
  await mkdir(dirname(authJson), { recursive: true });
  await writeFile(authJson, '{}');
  const stateFile = join(protocol.stateDir, 'private.txt');
  const stateLink = join(f.cwd, 'state-link.txt');
  await writeFile(stateFile, 'private');
  await symlink(stateFile, stateLink);
  await mkdir(sshDir);
  await writeFile(envFile, 'SECRET=1');
  await writeFile(envrcFile, 'export SECRET=1');
  await writeFile(keyFile, 'KEY');
  await writeFile(sshKey, 'SSH');
  await writeFile(rsaBackup, 'RSA');
  await symlink(envFile, envLink);

  const subdir = join(f.cwd, 'subdir');
  await mkdir(subdir);
  const fifo = join(f.cwd, 'pipe.fifo');
  execFileSync('mkfifo', [fifo]);
  const huge = join(f.cwd, 'huge.bin');
  await writeFile(huge, Buffer.alloc(10 * 1024 * 1024 + 1));

  // Missing file or missing nested directory inside workspace reports -32600.
  assert.deepEqual((await client.raw('fs/readFile', { path: join(f.cwd, 'missing.txt') })).error, { code: -32600, message: 'No such file or directory (os error 2)' });
  assert.deepEqual((await client.raw('fs/readFile', { path: join(f.cwd, 'no-such-dir', 'missing.txt') })).error, { code: -32600, message: 'No such file or directory (os error 2)' });

  for (const denied of [`${f.cwd}/../outside.txt`, gitCredentials, ghHosts, authJson, stateFile, stateLink, envFile, envrcFile, keyFile, sshKey, rsaBackup, envLink, subdir, fifo, sshDir]) {
    for (const method of ['fs/readFile', 'fs/getMetadata']) {
      // A folder answers its metadata, as the native server does; it is never read.
      if (method === 'fs/getMetadata' && denied === subdir) continue;
      const response = await Promise.race([
        client.raw(method, { path: denied }),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${method} hung on ${denied}`)), 1000)),
      ]);
      assert.ok(response.error, `${method} rejects ${denied}`);
    }
  }
  assert.match((await client.raw('fs/readFile', { path: huge })).error?.message, /10 MiB/);

  // Protected paths answer the same whether or not they exist.
  for (const [present, missing] of [[gitCredentials, join(f.root, 'missing', '.git-credentials')], [stateFile, join(protocol.stateDir, 'missing.txt')]]) {
    const errors = await Promise.all([present, missing].map(async path => (await client.raw('fs/readFile', { path })).error));
    assert.equal(errors[0].code, -32602, present);
    assert.deepEqual(errors[1], errors[0], missing);
  }

  // Write/delete operations never mutate workspace files on disk.
  await client.raw('fs/writeFile', { path: file, dataBase64: png.toString('base64') });
  await client.raw('fs/remove', { path: file });
  await client.raw('fs/createDirectory', { path: join(f.cwd, 'new-dir') });
  assert.equal(await readFile(file, 'utf8'), 'hello workspace\n');
  await assert.rejects(stat(join(f.cwd, 'new-dir')), { code: 'ENOENT' });
});

test('a refused file read is logged with its kind of path, never the path', async t => {
  const { protocol, client } = await stubProtocol(t, { real: true });
  const dir = await tempDir(t, 'files-', { real: true });
  const lines = [];
  protocol.onResponse = (req, err, res) => lines.push(responseLine(req, err, res));
  await mkdir(join(dir, 'folder'));
  await writeFile(join(dir, 'id_rsa'), 'secret');
  const cases = [['folder', 'relative'], [`${dir}/folder/`, 'trailing-slash'], [`${dir}/./folder`, 'not-normalized'], [join(dir, 'folder'), 'not-file'],
    [join(dir, 'id_rsa'), 'sensitive'], [join(dir, 'missing'), 'missing'], [join(dir, 'id_rsa', 'x'), 'stat-ENOTDIR'], [join(protocol.stateDir, 'threads.json'), 'state-dir']];
  for (const method of ['fs/getMetadata', 'fs/readFile']) {
    // Metadata answers for a folder, with or without a trailing slash.
    for (const [path, reason] of cases.filter(([, r]) => method === 'fs/readFile' || (r !== 'not-file' && r !== 'trailing-slash'))) {
      const { error } = await client.raw(method, { path });
      // The App gets the error it got before; the log line has only the error and the kind of path.
      assert.equal(lines.at(-1).replace(/^\S+ /, ''), `${method} error:${error.code} reason:${reason}`, path);
    }
  }
});

test('fs/getMetadata answers for folders and sizes files as the native server does, and keeps the state directory and credentials out', async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  await client.request('thread/start', { cwd: f.cwd, model });
  const folder = join(f.cwd, 'docs'), file = join(folder, 'a.txt'), linked = join(f.cwd, 'docs-link');
  await mkdir(folder); await writeFile(file, '12345'); await symlink(folder, linked);
  const meta = await client.request('fs/getMetadata', { path: folder });
  assert.deepEqual([meta.isDirectory, meta.isFile, meta.isSymlink, meta.sizeBytes], [true, false, false, null]);
  assert.ok(meta.modifiedAtMs > 0);
  assert.deepEqual(await client.request('fs/getMetadata', { path: `${folder}/` }), meta, 'a single trailing slash names the same folder');
  assert.deepEqual([(await client.request('fs/getMetadata', { path: linked })).isSymlink, (await client.request('fs/getMetadata', { path: linked })).isDirectory], [true, true]);
  assert.equal((await client.request('fs/getMetadata', { path: file })).sizeBytes, 5);
  assert.equal((await client.request('fs/getMetadata', { path: '/' })).isDirectory, true);
  assert.ok((await client.raw('fs/getMetadata', { path: '//' })).error);
  // Only metadata: a folder is neither read nor listed.
  assert.ok((await client.raw('fs/readFile', { path: folder })).error);
  assert.ok((await client.raw('fs/readDirectory', { path: folder })).error);
  // Credentials, also as a folder or through a link, relative paths, and the state directory stay out.
  const ssh = join(f.cwd, '.ssh'), sshLink = join(f.cwd, 'keys');
  await mkdir(ssh); await symlink(ssh, sshLink);
  for (const path of [ssh, sshLink, 'docs', `${folder}//`]) assert.ok((await client.raw('fs/getMetadata', { path })).error, path);
  // The state directory itself answers only as the top of where visualizations are filed (visualizations.test.mjs).
  await mkdir(join(protocol.stateDir, 'attached-sessions'), { recursive: true });
  for (const path of [join(protocol.stateDir, 'attached-sessions'), join(protocol.stateDir, 'threads.json'), join(protocol.stateDir, 'missing')]) {
    assert.equal((await client.raw('fs/getMetadata', { path })).error?.message, 'Codex Remote reads metadata only for normalized absolute paths outside its own state directory.', path);
  }
});

test('the state directory stays private under another name of the same folder', { skip: process.platform !== 'darwin' }, async t => {
  const f = await setup(t);
  const { protocol, client } = f.start();
  await client.request('thread/start', { cwd: f.cwd, model });
  await writeFile(join(protocol.stateDir, 'private-state.json'), '{}');
  // macOS reaches the data volume under /System/Volumes/Data too: the same folders, by another real path.
  const alias = join('/System/Volumes/Data', realpathSync(protocol.stateDir));
  assert.equal(statSync(alias).ino, statSync(protocol.stateDir).ino);
  for (const method of ['fs/readFile', 'fs/getMetadata']) {
    for (const path of [join(alias, 'private-state.json'), alias]) assert.ok((await client.raw(method, { path })).error, `${method} ${path}`);
  }
});
