import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalSessionFile, liveSessionsDir } from './live-sessions.mjs';

// Where a user message came from, kept on the message as Pi stores it, and shown only to the model.
export const VIA = 'codex-remote';
// Carries that mark from the daemon to the session's extension, inside the text it sends, which takes it out before Pi
// stores or shows the message. Invisible; a message that holds it of its own is taken as marked.
export const SENTINEL = '\u2063\u200b\u2063\u200b\u2063';
// With what came in before it: the space the daemon put there, or what a skill puts before arguments that were only it.
const carried = / \u2063\u200b\u2063\u200b\u2063|\n\n\u2063\u200b\u2063\u200b\u2063(?=\n|$)|\u2063\u200b\u2063\u200b\u2063/g;

/**
 * The text the daemon sends for a user message from the App: marked, unless Pi takes it as an extension command, whose
 * arguments would hold the mark. A skill keeps it, as Pi puts the arguments at the end of what it expands to.
 */
export const markRemote = text => text.startsWith('/') && !text.startsWith('/skill:') ? text : `${text} ${SENTINEL}`;

/** Takes the mark out of a user message in place, before Pi stores or shows it, and says so on the message. */
export function takeMark(message) {
  if (message?.role !== 'user') return;
  let found = false;
  const clean = text => text.replace(carried, () => { found = true; return ''; });
  if (typeof message.content === 'string') message.content = clean(message.content);
  else if (Array.isArray(message.content)) for (const part of message.content) if (part?.type === 'text' && typeof part.text === 'string') part.text = clean(part.text);
  if (found) message.via = VIA;
}

/** Input not from the daemon, as an App message the terminal took back from the queue and sends as its own: unmarked. */
export const unmarked = text => typeof text === 'string' && text.includes(SENTINEL) ? text.replace(carried, '') : undefined;

const escape = text => text.replace(/<(\/?)user-message/g, '&lt;$1user-message');

/** A marked user message as the model sees it: its words in a <user-message> tag. The stored message stays as it is. */
export function wrapForModel(message) {
  if (message?.role !== 'user' || message.via !== VIA) return message;
  const open = `<user-message via="${VIA}">\n`, close = '\n</user-message>';
  if (typeof message.content === 'string') return { ...message, content: `${open}${escape(message.content)}${close}` };
  if (!Array.isArray(message.content)) return message;
  const parts = message.content.map(p => p?.type === 'text' && typeof p.text === 'string' ? { ...p, text: escape(p.text) } : p);
  const first = parts.findIndex(p => p?.type === 'text'), last = parts.findLastIndex(p => p?.type === 'text');
  if (first < 0) return { ...message, content: [{ type: 'text', text: open }, ...parts, { type: 'text', text: close }] };
  parts[first] = { ...parts[first], text: `${open}${parts[first].text}` };
  parts[last] = { ...parts[last], text: `${parts[last].text}${close}` };
  return { ...message, content: parts };
}

/**
 * Whether the Pi that has this session takes the mark out: the session's newest record in the live-session registry,
 * which its extension writes when the session starts, says so, and the Pi that wrote it still runs. A record left by a
 * Pi that is gone says nothing of the one that has the session now.
 */
export function acceptsMark({ sessionFile, sessionId }, options) {
  const dir = liveSessionsDir(options);
  let key;
  try { key = createHash('sha256').update(sessionFile ? canonicalSessionFile(sessionFile) : `ephemeral:${sessionId}`).digest('hex'); }
  catch { return false; }
  let newest;
  for (const name of (() => { try { return readdirSync(dir); } catch { return []; } })()) {
    if (!name.endsWith(`-${key}.json`)) continue;
    try { const at = statSync(join(dir, name)).mtimeMs; if (!newest || at > newest.at) newest = { at, name }; } catch {}
  }
  if (!newest) return false;
  let record;
  try { record = JSON.parse(readFileSync(join(dir, newest.name), 'utf8')); } catch { return false; }
  if (record.via !== 1 || !Number.isSafeInteger(record.pid) || record.pid <= 1) return false;
  // As the registry names a process: its PID and when it started, read with ps.
  try { return execFileSync('/bin/ps', ['-p', String(record.pid), '-o', 'lstart='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }).trim().replace(/\s+/g, ' ') === record.processStart; }
  catch { return false; }
}

/** A prompt from the App as the daemon sends it: marked for a Pi that takes the mark out. */
export const remotePrompt = (rpc, prompt, options) => typeof prompt.message === 'string' && acceptsMark({ sessionFile: rpc.sessionFile, sessionId: rpc.id }, options) ? { ...prompt, message: markRemote(prompt.message) } : prompt;
