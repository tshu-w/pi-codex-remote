// Counts the errors the user met in the App over the last days, from the daemon's log (it and the file it rotated to),
// one line per day, method, code and message template. It reads only the response lines' method, code, our message
// and reason, and prints no thread ID, path, value a request named, or text of a conversation.
//
//   node scripts/user-errors.mjs [days] [--log <file>]...
//
// days: 1 to 366, 1 by default: today in local time and the days before it. Prints nothing when there were none; exits
// 0 either way.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { remotePaths } from '../src/remote.mjs';
import { protocolMethods } from '../src/schema.mjs';

// Methods the App probes, which Codex Remote lacks and the App does without.
const PROBES = ['fs/watch', 'threadSection/list', 'experimentalFeature/enablement/set', 'rollout/compress', 'remoteControl/status/read'];

// Errors the user does not meet: the App's own probing, or failures it recovers from without showing anything.
export const IGNORED = [
  { why: 'the App probes these methods and does without them', test: e => e.code === '-32601' && PROBES.includes(e.method) },
  { why: 'the App checks whether paths exist and may be used before using them', test: e => e.method === 'fs/getMetadata' },
  { why: 'the App browses folders outside the ones it may read, and shows nothing for them', test: e => e.method === 'fs/readDirectory' && e.message.startsWith('Attachment paths must be normalized') },
  // The log keeps no message for -32600: a mismatch on the App's retry has a reason of its own.
  { why: 'on no active turn to steer the App starts a turn, on a mismatch it steers the turn named, and a compact turn it queues for', test: e => e.method === 'turn/steer' && e.code === '-32600' && e.reason !== 'turn-mismatch-retry' },
  { why: 'the App stops a process that already ended', test: e => e.method === 'process/kill' && e.message === 'Unknown processHandle.' },
];

// `<time> <method> error:<code>[ <message>][ thread:…][ reason:…][ path:…][ git:…]`, as responseLine() writes it.
const LINE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (\S+) error:(\S+)(?: (.*?))??(?: thread:\S+)?(?: reason:(\S+))?(?: path:\S+)?(?: git:\S+)?$/;

export function parse(line) {
  const m = LINE.exec(line);
  const time = m && new Date(m[1]);
  if (!m || Number.isNaN(time.getTime())) return;
  return { time, method: m[2], code: m[3], message: m[4] ?? '', reason: m[5] };
}

// The messages Codex Remote's source gives its errors, each up to the first value it puts in: a message shows only as
// one of these, so that nothing a request or a forged log line carries can.
const src = fileURLToPath(new URL('../src/', import.meta.url));
export const MESSAGES = [...new Set(readdirSync(src, { recursive: true }).filter(f => f.endsWith('.mjs')).flatMap(f => {
  const code = readFileSync(join(src, f), 'utf8'), found = [];
  for (const m of code.matchAll(/\b(?:invalid(?:Request)?|Error)\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`)/g)) {
    const text = (m[1] ?? m[2] ?? m[3]).replace(/\\(.)/g, '$1'), fixed = m[3] !== undefined ? text.split('${')[0] : text;
    if (fixed.trim().length >= 8) found.push(fixed.length < text.length ? `${fixed.trimEnd()}…` : text);
  }
  // And sentences the source keeps elsewhere, as in tables of checks.
  for (const m of code.matchAll(/(['"])([A-Z][^'"\\\n]{10,}\.)\1/g)) found.push(m[2]);
  return found;
}))].sort((a, b) => b.length - a.length);

// The codes and reasons a line may show; any other shows as `other`.
const ERRNO = ['ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'ENOTDIR', 'EISDIR', 'ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'];
const CODES = ['-32000', '-32600', '-32601', '-32602', '-32603', '-32700', ...ERRNO];
const REASONS = ['missing', 'state-dir', 'changed', 'not-file', 'sensitive', 'too-large',
  ...['busy', 'cwd', 'start', 'env', 'command', 'git-config', 'git-option'].map(r => `spawn-${r}`), ...ERRNO.map(c => `stat-${c}`),
  'turn-mismatch', 'turn-mismatch-retry'];

// What may show of a line: a method the protocol names, one of CODES, one of MESSAGES, and one of REASONS.
export function row(e) {
  const method = Object.hasOwn(protocolMethods.requests, e.method) ? e.method : 'other method';
  const code = CODES.includes(e.code) ? e.code : 'other';
  const known = e.message && MESSAGES.find(m => m.endsWith('…') ? e.message.startsWith(m.slice(0, -1).trimEnd()) : e.message === m);
  const reason = e.reason && (REASONS.find(r => e.reason === r || e.reason.startsWith(`${r}:`)) ?? 'other');
  const text = e.message ? known ?? 'other message' : reason ? `reason:${reason}` : '';
  return [method, code, text];
}

const day = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function count(lines, { days = 1, now = new Date() } = {}) {
  if (!Number.isInteger(days) || days < 1 || days > 366) throw new RangeError('days must be 1 to 366');
  const since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  const counts = new Map();
  for (const line of lines) {
    const e = parse(line);
    if (!e || e.time < since || e.time > now || IGNORED.some(i => i.test(e))) continue;
    const key = [day(e.time), ...row(e)].join('\t');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, n]) => `${key}\t${n}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), logs = [];
  let days = 1;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--log' && args[i + 1]) logs.push(args[++i]);
    else if (/^\d+$/.test(args[i]) && Number(args[i]) >= 1 && Number(args[i]) <= 366) days = Number(args[i]);
    else { console.error('usage: node scripts/user-errors.mjs [days 1-366] [--log <file>]...'); process.exit(2); }
  }
  if (!logs.length) { const log = join(remotePaths().state, 'daemon.log'); logs.push(`${log}.1`, log); }
  const lines = logs.filter(f => existsSync(f)).flatMap(f => readFileSync(f, 'utf8').split('\n'));
  for (const r of count(lines, { days })) console.log(r);
}
