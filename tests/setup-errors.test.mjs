import "./isolated.mjs";
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadAuth } from '../src/remote.mjs';
import { sessionPids } from '../src/trash.mjs';

const temporary = async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-remote-setup-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test('a missing Codex login says where it was looked for and what to do, as no ENOENT', async t => {
  const path = join(await temporary(t), 'auth.json');
  const e = await loadAuth(path).then(() => assert.fail('loaded'), e => e);
  assert.equal(e.message, `No Codex login found at ${path}. Sign in to Codex on this machine, then run /codex-remote start.`);
  // ENOENT stands for a stopped daemon elsewhere.
  assert.equal(e.code, undefined);
});

test('the records of open Pi sessions, unreadable or invalid, say which and what to do', async t => {
  const state = await temporary(t), dir = join(state, 'pi/codex-remote/live-sessions');
  const saved = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = state;
  t.after(() => { if (saved === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved; });
  const session = join(state, 'session.jsonl');
  await writeFile(session, '');
  await mkdir(dir, { recursive: true });
  const record = join(dir, 'a.json');
  await writeFile(record, JSON.stringify({ pid: -1, sessionFile: null }));
  await assert.rejects(sessionPids(session), { message: `Invalid record of an open Pi session: ${record}. Remove it, then retry.` });
  await writeFile(record, '{');
  await assert.rejects(sessionPids(session), { message: `Invalid record of an open Pi session: ${record}. Remove it, then retry.` });
  await rm(record);
  await chmod(dir, 0o000);
  try { await assert.rejects(sessionPids(session), { message: `Cannot read the records of open Pi sessions in ${dir}. Fix the folder's permissions, then retry.` }); }
  finally { await chmod(dir, 0o700); }
});
