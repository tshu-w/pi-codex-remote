import "./isolated.mjs";
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { responseLine } from '../src/daemon.mjs';
import { count } from '../scripts/user-errors.mjs';
import { tempDir } from './harness.mjs';

const script = fileURLToPath(new URL('../scripts/user-errors.mjs', import.meta.url));
const now = new Date(2026, 11, 25, 12);
const tid = '01a1a514-c53a-75ff-9e6d-9962d45e18c1';
const places = { stateDir: '/state', home: '/home' };
// Synthetic lines as responseLine() writes them, at the local time given.
const line = (time, method, err, params = { threadId: tid }) => responseLine({ method, params }, err, undefined, places).replace(/^\S+/, time.toISOString());
const at = (d, h, m = 0) => new Date(2026, 11, d, h, m);
const busy = { code: -32602, message: 'Thread is already running. Use turn/steer.' };

test('the log keeps of an error\'s message only the fixed text of the Codex Remote or Pi error it is, and nothing of one it does not know', () => {
  const said = (code, message) => line(at(25, 10), 'turn/start', { code, message }).replace(/^\S+ /, '');
  // A fixed message of Pi's, whole.
  assert.equal(said(-32000, "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message."),
    `turn/start error:-32000 Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message. thread:${tid}`);
  // One with a value: its fixed text alone, not the path, ID or text it names.
  const valued = said(-32000, 'Pi session history is no longer on disk: /Users/me/private/notes.jsonl. Refresh the history list; restore the file locally before retrying if needed.');
  assert.equal(valued, `turn/start error:-32000 Pi session history is no longer on disk:… thread:${tid}`);
  assert.ok(!valued.includes('private'));
  assert.equal(said(-32600, 'cannot steer a compact turn'), `turn/start error:-32600 cannot steer a compact turn thread:${tid}`);
  // One with a user's words, or that no source gives: nothing of it.
  // Nor text the source keeps outside its errors, as a notice, nor a word that only starts as a template's does.
  for (const message of ['my private words', 'Please summarize my private notes', `${'Agent is already processing'} my private words`, 'Full-history reads of paginated threads are deprecated.', 'ProviderPrivateSynthetic']) {
    assert.equal(said(-32000, message), `turn/start error:-32000 thread:${tid}`, message);
  }
  // As counted from the log.
  assert.deepEqual(count([line(at(25, 10), 'turn/start', { code: -32000, message: 'Pi session history is no longer on disk: /Users/me/x.jsonl' })], { now }),
    ['2026-12-25\tturn/start\t-32000\tPi session history is no longer on disk:…\t1']);
  // Whatever its code: Codex Remote's own refusals keep no value they name either.
  assert.equal(said(-32602, `Thread not found: ${tid}`), `turn/start error:-32602 Thread not found:… thread:${tid}`);
  assert.equal(said(-32602, 'Unsupported config override: my-secret-key'), `turn/start error:-32602 Unsupported config override:… thread:${tid}`);
  assert.equal(said(-32602, 'words no source gives'), `turn/start error:-32602 thread:${tid}`);
});

test('user-errors counts what the user met, by day, method, code and message template, and shows nothing a request named', () => {
  const log = [
    line(at(25, 0), 'turn/start', busy),
    line(at(25, 10), 'turn/start', busy),
    line(at(25, 10), 'model/list', { code: -32602, message: `Thread not found: ${tid}` }),
    line(at(25, 10), 'thread/start', { code: -32602, message: 'Unsupported config override: secret-key reason:fake' }),
    line(at(25, 10), 'model/list', { code: 'ENOENT', message: '/home/me/private' }),
    line(at(25, 10), 'fs/readFile', { code: -32602, message: 'no', reason: 'state-dir' }, { path: '/state/x' }),
    line(at(25, 10), 'process/spawn', { code: -32000, message: 'no', reason: 'spawn-key:MY_TOKEN' }, { command: ['git', 'rev-parse'] }),
    line(at(25, 10), 'mcpServer/resource/read', { code: -32601, message: 'Method not found: mcpServer/resource/read' }),
    line(at(25, 10), 'made/up', { code: -32601, message: 'Method not found: made/up' }),
    line(at(25, 10), 'config/batchWrite', { code: -32602, message: `Unsupported config key: x\n${at(25, 10).toISOString()} turn/start error:-32602 my private words` }),
    line(at(25, 10), 'thread/start', { code: -32602, message: 'words no source gives' }),
    // Pi's, as Codex Remote passes them on: its fixed text, up to the first value it puts in.
    line(at(25, 10), 'turn/start', { code: -32000, message: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message." }),
    `${at(25, 10).toISOString()} thread/read error:EWORDS thread:${tid} reason:private-words`,
    line(at(25, 11), 'turn/start', null),
    line(at(25, 11), 'fs/createDirectory', { expected: true }, { path: '/state/visualizations/a' }),
    `${at(25, 11).toISOString()} thread/tokenUsage/updated 1/2 to 1 client(s)`,
    'continued text of a message across lines thread:x reason:y',
    'not-a-time turn/start error:-32602 Thread is already running.',
    // What the App probes, or recovers from.
    line(at(25, 11), 'threadSection/list', { code: -32601, message: 'Method not found: threadSection/list' }),
    line(at(25, 11), 'fs/getMetadata', { code: -32600, message: 'gone', reason: 'missing' }, { path: '/home/x' }),
    line(at(25, 11), 'turn/steer', { code: -32600, message: 'no active turn to steer' }),
    line(at(25, 11), 'process/kill', { code: -32602, message: 'Unknown processHandle.' }),
    // Before the day asked for, and after now.
    line(at(24, 23, 59), 'turn/start', busy),
    line(at(25, 13), 'turn/start', busy),
  ].flatMap(l => l.split('\n'));
  const rows = count(log, { now });
  assert.deepEqual(rows, [
    '2026-12-25\tconfig/batchWrite\t-32602\tUnsupported config key:…\t1',
    '2026-12-25\tfs/readFile\t-32602\treason:state-dir\t1',
    '2026-12-25\tmcpServer/resource/read\t-32601\tMethod not found:…\t1',
    '2026-12-25\tmodel/list\t-32602\tThread not found:…\t1',
    '2026-12-25\tmodel/list\tENOENT\t\t1',
    '2026-12-25\tother method\t-32601\tMethod not found:…\t1',
    '2026-12-25\tprocess/spawn\t-32000\treason:other\t1',
    '2026-12-25\tthread/read\tother\treason:other\t1',
    '2026-12-25\tthread/start\t-32602\t\t1',
    '2026-12-25\tthread/start\t-32602\tUnsupported config override:…\t1',
    "2026-12-25\tturn/start\t-32000\tAgent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.\t1",
    '2026-12-25\tturn/start\t-32602\tThread is already running. Use turn/steer.\t2',
  ]);
  assert.doesNotMatch(rows.join('\n'), /01a1a514|secret|fake|MY_TOKEN|private|words|WORDS|made|spawn-key|thread:|path:|git:/);
  assert.deepEqual(count(log, { now, days: 2 }).filter(r => r.startsWith('2026-12-24')), ['2026-12-24\tturn/start\t-32602\tThread is already running. Use turn/steer.\t1']);
  assert.throws(() => count(log, { now, days: 10_000 }), RangeError);
});

test('user-errors reads the daemon log and the one it rotated to, and prints nothing and exits 0 when the user met none', async t => {
  const dir = await tempDir(t, 'user-errors-'), state = join(dir, 'pi', 'codex-remote');
  await mkdir(state, { recursive: true });
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, XDG_STATE_HOME: dir } });
  const today = line(new Date(), 'turn/start', busy);
  await writeFile(join(state, 'daemon.log.1'), `${today}\n`);
  await writeFile(join(state, 'daemon.log'), `${today}\n${line(new Date(), 'fs/watch', { code: -32601, message: 'Method not found: fs/watch' })}\n`);
  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^\d{4}-\d\d-\d\d\tturn\/start\t-32602\tThread is already running\. Use turn\/steer\.\t2\n$/);
  await writeFile(join(state, 'daemon.log'), `${line(new Date(), 'turn/start', null)}\n`);
  r = run('--log', join(state, 'daemon.log'), '--log', join(dir, 'gone.log'));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
});

test('user-errors counts a turn mismatch on the App\'s retry, which it shows, and not the turn/steer refusals it recovers from', () => {
  const mismatch = reason => ({ code: -32600, message: 'expected active turn id `a` but found `b`', reason });
  const log = [
    line(at(25, 9), 'turn/steer', { code: -32600, message: 'no active turn to steer' }),
    line(at(25, 9), 'turn/steer', { code: -32600, message: 'cannot steer a compact turn' }),
    line(at(25, 9), 'turn/steer', mismatch('turn-mismatch')),
    line(at(25, 10), 'turn/steer', mismatch('turn-mismatch-retry')),
    `${at(25, 10).toISOString()} turn/steer error:-32600 thread:${tid}`,
  ];
  const rows = count(log, { now });
  assert.deepEqual(rows, ['2026-12-25\tturn/steer\t-32600\treason:turn-mismatch-retry\t1']);
});

test('the daemon log keeps each response on one line, and names only methods as the App names them', () => {
  const l = responseLine({ method: 'config/batchWrite', params: {} }, { code: -32602, message: 'Unsupported config key: x\n2026-12-25T00:00:00.000Z turn/start error:-32602 forged' }, undefined, places);
  assert.doesNotMatch(l, /\n/);
  assert.match(responseLine({ method: 'turn/start\n2026-12-25T00:00:00.000Z x/y error:-32602 forged', params: {} }, { code: -32601, message: 'Method not found: x' }), / other error:-32601 Method not found:…$/);
  // turn/steer's -32600 keeps its message out, and its reason in.
  assert.match(responseLine({ method: 'turn/steer', params: {} }, { code: -32600, message: 'expected active turn id `/home/x` but found `b`', reason: 'turn-mismatch-retry' }), / turn\/steer error:-32600 reason:turn-mismatch-retry$/);
});
