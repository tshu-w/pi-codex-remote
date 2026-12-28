import { open, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { readFileSync, realpathSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { basename, dirname, join, resolve } from 'node:path';
import { marked } from 'marked';
import { decodeHTML } from 'entities';
import { noticeItems, toolItem, updateToolItem } from './items.mjs';
import { appItem } from './handlers/mcp-apps.mjs';
import { agentItem, answerId, answerOnly, answerText, appOf, boundedCache, completedTextPhase, messageUserLoadout, toUserText } from './codex.mjs';

const histories = boundedCache(128, 64 * 1024 * 1024);
const summaries = boundedCache(16384, 32 * 1024 * 1024);
const searchTexts = boundedCache(16384, 64 * 1024 * 1024);
const markdownCache = boundedCache(4096, 16 * 1024 * 1024);

export function markdownText(markdown) {
  const cached = markdownCache.get(markdown);
  if (cached !== undefined) return cached;
  const render = tokens => tokens.map(t => t.type === 'space' || t.type === 'hr' || t.type === 'br' ? ' '
    : t.type === 'list' ? t.items.map(i => render(i.tokens)).join(' ') + ' '
    : (t.tokens ? render(t.tokens) : t.type === 'text' ? decodeHTML(t.text) : t.text ?? t.raw) + (['paragraph', 'heading', 'blockquote', 'code', 'list_item'].includes(t.type) ? ' ' : '')).join('');
  const text = render(marked.lexer(markdown.trim(), { gfm: false })).replace(/\s+/gu, ' ').trim();
  markdownCache.set(markdown, undefined, text, (markdown.length + text.length) * 2 + 128);
  return text;
}

const fileVersion = m => `${m.dev}:${m.ino}:${m.size}:${m.mtimeMs}:${m.ctimeMs}`;
const expandHome = p => p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
const agentDir = () => expandHome(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'));
export const textContent = c => typeof c === 'string' ? c : (c || []).filter(b => b.type === 'text').map(b => b.text).join('\n');

export async function historyPath(file) {
  const abs = resolve(file);
  return realpath(abs).catch(async e => {
    if (e.code !== 'ENOENT') throw e;
    return realpath(dirname(abs)).then(d => join(d, basename(abs)), err => { if (err.code === 'ENOENT') return abs; throw err; });
  });
}

export async function loadSession(sessionFile) {
  const p = resolve(sessionFile);
  return (await loadHistory(p, await stat(p))).history;
}

export const readHistory = async sessionFile => structuredClone(await loadSession(sessionFile));

export async function readSearchText(sessionFile) {
  const p = resolve(sessionFile), meta = await stat(p), ver = fileVersion(meta);
  const cached = searchTexts.get(p, ver);
  if (cached !== undefined) return cached;
  const { history, cacheable } = await loadHistory(p, meta);
  const text = searchableText(history.entries);
  if (cacheable) searchTexts.set(p, ver, text, text.length * 2 + 256);
  return text;
}

function parseLines(text, sessionFile, firstLine) {
  const lines = text.split('\n'), records = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    try { records.push(JSON.parse(lines[i])); }
    catch (e) {
      if (i === lines.length - 1 && !text.endsWith('\n')) return { records, complete: false, count: lines.length - 1 };
      throw new Error(`Invalid Pi history at ${sessionFile}:${firstLine + i}: ${e.message}`);
    }
  }
  return { records, complete: !text || text.endsWith('\n'), count: lines.length - 1 };
}

function tail(buf) {
  const slice = buf.subarray(Math.max(0, buf.length - 64)), copy = Buffer.allocUnsafeSlow(slice.length);
  slice.copy(copy);
  return copy;
}

async function loadHistory(sessionFile, meta) {
  const ver = fileVersion(meta), prev = histories.peek(sessionFile), cached = histories.get(sessionFile, ver);
  if (cached) return { history: cached.history, cacheable: true };
  let history, complete, lines, ending, appendedBuf;
  if (prev && prev.dev === meta.dev && prev.ino === meta.ino && meta.size > prev.size) {
    const start = Math.max(0, prev.size - prev.ending.length), fh = await open(sessionFile, 'r');
    try {
      const buf = Buffer.alloc(meta.size - start), { bytesRead } = await fh.read(buf, 0, buf.length, start);
      if (buf.subarray(0, prev.size - start).equals(prev.ending)) {
        appendedBuf = buf.subarray(prev.size - start, bytesRead);
        ending = tail(buf.subarray(0, bytesRead));
      }
    } finally { await fh.close(); }
  }
  if (appendedBuf !== undefined) {
    const parsed = parseLines(appendedBuf.toString('utf8'), sessionFile, prev.lines + 1);
    complete = parsed.complete; lines = prev.lines + parsed.count;
    history = { header: prev.history.header, entries: prev.history.entries.concat(parsed.records) };
  } else {
    const buf = await readFile(sessionFile);
    ending = tail(buf);
    const parsed = parseLines(buf.toString('utf8'), sessionFile, 1);
    ({ complete, count: lines } = parsed);
    const header = parsed.records.shift();
    if (header?.type !== 'session' || !header.id) throw new Error(`Invalid Pi session header: ${sessionFile}`);
    history = { header, entries: parsed.records };
  }
  const cacheable = complete && ver === fileVersion(await stat(sessionFile));
  if (cacheable) histories.set(sessionFile, ver, { history, dev: meta.dev, ino: meta.ino, size: meta.size, lines, ending }, meta.size * 2 + history.entries.length * 256);
  return { history, cacheable };
}

function isLinearTail(entries, from) {
  for (let i = from; i < entries.length; i++) if (entries[i].parentId !== entries[i - 1].id) return false;
  return true;
}

export function activeBranch(entries, leafId = entries.at(-1)?.id) {
  const n = entries.length;
  if (!n) return [];
  if (leafId === entries[n - 1].id && entries[0].parentId == null && isLinearTail(entries, 1)) return entries.slice();
  const byId = new Map(entries.map(e => [e.id, e])), branch = [], seen = new Set();
  for (let e = byId.get(leafId); e && !seen.has(e.id); e = byId.get(e.parentId)) { seen.add(e.id); branch.push(e); }
  return branch.reverse();
}

export function sessionSettings(entries) {
  const branch = activeBranch(entries), model = branch.findLast(e => e.type === 'model_change');
  const asst = branch.findLast(e => e.type === 'message' && e.message.role === 'assistant')?.message;
  return {
    model: model ? { provider: model.provider, id: model.modelId } : asst?.provider && asst?.model ? { provider: asst.provider, id: asst.model } : undefined,
    thinkingLevel: branch.findLast(e => e.type === 'thinking_level_change')?.thinkingLevel ?? asst?.thinkingLevel,
  };
}

function sessionRoot() {
  let setting;
  try { setting = JSON.parse(readFileSync(join(agentDir(), 'settings.json'), 'utf8')).sessionDir; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const cfg = process.env.PI_CODING_AGENT_SESSION_DIR || setting;
  return cfg ? resolve(expandHome(cfg)) : join(agentDir(), 'sessions');
}

export function watchSessions(onChange, onClose) {
  try {
    const w = watch(realpathSync(sessionRoot()), { recursive: true, persistent: false }, (type, file) => { if (file == null || file.endsWith('.jsonl') || type === 'rename') onChange(); });
    w.on('error', () => { w.close(); onClose(); });
    return w;
  } catch { return null; }
}

export async function mapConcurrent(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0, failed = false;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); }
      catch (e) { failed = true; throw e; }
    }
  }));
  return out;
}

const MAX_SCAN_BYTES = 4 * 1024 * 1024;
let scanInFlight = 0;
const scanWaiters = new Set();
const wakeScanWaiters = () => { for (const wake of [...scanWaiters]) wake(); };
const cloneSummary = (s, path = s.path) => ({ ...s, path, created: new Date(s.created.getTime()), modified: new Date(s.modified.getTime()) });

async function withScanBudget(bytes, isAborted, fn) {
  while (!isAborted() && scanInFlight > 0 && scanInFlight + bytes > MAX_SCAN_BYTES) {
    await new Promise(r => { const wake = () => { scanWaiters.delete(wake); r(); }; scanWaiters.add(wake); });
  }
  if (isAborted()) return null;
  scanInFlight += bytes;
  try { return await fn(); }
  finally { scanInFlight -= bytes; wakeScanWaiters(); }
}

/** A session file's header, from its first nonblank line alone; undefined when it has none. */
export async function readHeader(path) {
  const handle = await open(path, 'r');
  try {
    let text = '';
    for (let at = 0, buf = Buffer.alloc(64 * 1024), utf8 = new StringDecoder('utf8'); ; ) {
      const line = text.split('\n').slice(0, -1).find(l => l.trim());
      if (line) { const header = JSON.parse(line); return header?.type === 'session' ? header : undefined; }
      const { bytesRead } = await handle.read(buf, 0, buf.length, at);
      if (!bytesRead) { const rest = (text + utf8.end()).trim(); if (!rest) return undefined; const header = JSON.parse(rest); return header?.type === 'session' ? header : undefined; }
      text += utf8.write(buf.subarray(0, bytesRead)); at += bytesRead;
    }
  } finally { await handle.close(); }
}

/** The entries an open session file gained after `offset` bytes, as an append wrote them. */
export async function readEntriesFrom(handle, offset) {
  const { size } = await handle.stat(), buf = Buffer.alloc(Math.max(0, size - offset));
  for (let at = 0; at < buf.length; ) {
    const { bytesRead } = await handle.read(buf, at, buf.length - at, offset + at);
    if (!bytesRead) break;
    at += bytesRead;
  }
  return buf.toString('utf8').split('\n').flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; } });
}

/** The text of a session file's first user message, read only as far as it. */
export async function readFirstUserText(path) {
  const handle = await open(path, 'r');
  try {
    let rest = '';
    for (let at = 0, buf = Buffer.alloc(64 * 1024), utf8 = new StringDecoder('utf8'); ; ) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, at);
      const lines = (rest + (bytesRead ? utf8.write(buf.subarray(0, bytesRead)) : utf8.end())).split('\n');
      rest = bytesRead ? lines.pop() : '';
      for (const line of lines) {
        let e; try { e = line.trim() && JSON.parse(line); } catch { continue; }
        if (e?.type === 'message' && e.message?.role === 'user') return textContent(e.message.content);
      }
      if (!bytesRead) return '';
      at += bytesRead;
    }
  } finally { await handle.close(); }
}

/** The sessions under Pi's session directory, or under `root`. */
export async function listSessions({ cwd, root } = {}) {
  const files = [], targetCwd = cwd ? resolve(cwd) : null;
  const collect = async dir => {
    const children = await readdir(dir, { withFileTypes: true }).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
    for (const c of children) {
      const p = join(dir, c.name);
      if (c.isDirectory()) await collect(p);
      else if (c.isFile() && c.name.endsWith('.jsonl')) files.push(p);
    }
  };
  await collect(root ?? sessionRoot());
  let aborted = false;
  const abort = () => { aborted = true; wakeScanWaiters(); };
  const sessions = (await mapConcurrent(files, 32, async path => {
    if (aborted) return null;
    try {
      const key = resolve(path), meta = await stat(key), ver = fileVersion(meta), cached = summaries.get(key, ver);
      if (aborted) return null;
      if (cached) return !targetCwd || resolve(cached.cwd) === targetCwd ? cloneSummary(cached, path) : null;
      return await withScanBudget(meta.size, () => aborted, async () => {
        try {
          const { history: { header, entries }, cacheable } = await loadHistory(key, meta);
          if (aborted) return null;
          const branch = activeBranch(entries);
          const first = branch.find(e => e.type === 'message' && e.message.role === 'user');
          const info = branch.findLast(e => e.type === 'session_info');
          const tree = entries.find(e => e.type === 'custom' && e.customType === 'pi-agents-tree' && typeof e.data?.rootId === 'string')?.data;
          const summary = {
            id: header.id, path, cwd: header.cwd, parentSession: header.parentSession ?? null, isSubAgent: basename(dirname(path)) === 'subagents',
            agentOwnerId: typeof tree?.ownerId === 'string' ? tree.ownerId : null, name: info?.name, created: new Date(header.timestamp), modified: meta.mtime, firstMessage: textContent(first?.message.content),
          };
          if (cacheable) {
            summaries.set(key, ver, summary, (summary.firstMessage?.length ?? 0) * 2 + (summary.name?.length ?? 0) * 2 + 512);
            const searchText = searchableText(entries);
            searchTexts.set(key, ver, searchText, searchText.length * 2 + 256);
          }
          return !targetCwd || resolve(header.cwd) === targetCwd ? cloneSummary(summary) : null;
        } catch (e) { if (e.code !== 'ENOENT') aborted = true; throw e; }
      });
    } catch (e) { if (e.code === 'ENOENT') return null; abort(); throw e; }
  })).filter(Boolean);
  return sessions.sort((a, b) => b.modified - a.modified);
}

export function searchableText(entries) {
  const loadout = messageUserLoadout(), out = [];
  for (const e of activeBranch(entries)) {
    if (e.type === 'session_info') { if (e.name) out.push(e.name); continue; }
    const msg = e.type === 'message' ? e.message : undefined;
    if (!msg) continue;
    if (msg.role === 'system') loadout.see(msg);
    else if (msg.role === 'user') { const t = textContent(msg.content); if (t) out.push(t); }
    else if (msg.role === 'toolResult') {
      const t = toUserText(msg.toolName, msg.details, msg.isError);
      if (t !== undefined) {
        const rendered = markdownText(t);
        if (rendered) out.push(rendered);
        loadout.see(msg);
      }
    } else if (msg.role === 'assistant' && !loadout.capable) {
      if (typeof msg.content === 'string') {
        const rendered = msg.content.trim() ? markdownText(msg.content) : '';
        if (rendered) out.push(rendered);
      } else {
        const blocks = msg.content ?? [], lastText = blocks.findLastIndex(b => b.type === 'text');
        for (const [bi, b] of blocks.entries()) {
          if (b.type === 'text' && completedTextPhase(msg, bi, lastText) === 'final_answer' && b.text.trim()) {
            const rendered = markdownText(b.text);
            if (rendered) out.push(rendered);
          }
        }
      }
    }
  }
  return out.join('\n');
}

const attachmentEntry = /^## [^\r\n]+: \/tmp\/codex-remote-attachments\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\/[^/\r\n]+\.(?:[jJ][pP][eE]?[gG]|[pP][nN][gG]|[gG][iI][fF]|[wW][eE][bB][pP])(?:\n(?:[ \t]*\n)*[ \t]*Image attachment: true(?=\n|$))?(?:\n|$)/gm;

function imageAttachmentText(text) {
  if (!text?.startsWith('# Files mentioned by the user:\n')) return text;
  const b = text.indexOf('\n## My request:\n');
  if (b === -1) return text;
  const orig = text.slice(0, b), header = orig.replace(attachmentEntry, '');
  return header !== orig && header.trim() === '# Files mentioned by the user:' ? text.slice(b + 16) : header + text.slice(b);
}

const userContent = (content, imageMapper) => typeof content === 'string' ? [{ type: 'text', text: content, text_elements: [] }] : (() => {
  const hasImg = content?.some(b => b.type === 'image');
  return (content || []).map(b => b.type === 'image' ? imageMapper(b) : { type: 'text', text: hasImg ? imageAttachmentText(b.text) : b.text, text_elements: [] });
})();

export const sessionAgents = entries => entries.flatMap(e => e.type === 'custom' && e.customType === 'pi-agents-agent' && typeof e.data?.id === 'string' ? [{ id: e.data.id, name: e.data.name }] : []);

export function runningAgents(entries) {
  const inputs = new Map();
  for (const e of entries) {
    if (e.type !== 'custom' || typeof e.data !== 'object' || !e.data) continue;
    if (e.customType === 'pi-agents-agent') {
      if (Array.isArray(e.data.inputs)) inputs.set(e.data.id, new Map(e.data.inputs.map(i => [i.id, i.state])));
      else if (!inputs.has(e.data.id)) inputs.set(e.data.id, new Map());
    } else if (e.customType === 'pi-agents-input') inputs.get(e.data.agentId)?.set(e.data.id, e.data.state);
  }
  return new Set([...inputs].filter(([, s]) => [...s.values()].some(v => v === 'queued' || v === 'running')).map(([id]) => id));
}

export const projectTurns = (entries, options) => projectHistory(entries, options).turns;

/** Whether a message after a steer Pi took once message_user answered opens the next turn: any but a user's, the system's, or a hidden one. */
export function opensTurn(msg) { return msg.role !== 'user' && msg.role !== 'system' && !(msg.role === 'custom' && !msg.display); }

export function projectHistory(entries, { leafId, clientIds = {}, entryMappings = {}, cwd = '', senderThreadId, mcpApps = false, imageMapper = b => ({ type: 'image', url: `data:${b.mimeType};base64,${b.data}` }), previous } = {}) {
  const prevLen = previous?.branch?.length ?? 0;
  const linearAppend = Boolean(previous?.linear && leafId === undefined && prevLen > 0 && entries.length >= prevLen && entries[0] === previous.branch[0] && entries[prevLen - 1] === previous.branch[prevLen - 1] && isLinearTail(entries, prevLen));
  const linear = linearAppend || (leafId === undefined && entries.length > 0 && entries[0].parentId == null && isLinearTail(entries, 1));
  const branch = linear ? entries : activeBranch(entries, leafId);
  let resume = prevLen > 0 && prevLen <= branch.length && branch[prevLen - 1] === previous.branch[prevLen - 1];
  if (resume && prevLen === branch.length) return previous;
  let agents;
  if (resume) {
    let added = false;
    for (let i = prevLen; i < branch.length; i++) if (branch[i].type === 'custom' && branch[i].customType === 'pi-agents-agent' && typeof branch[i].data?.id === 'string') { added = true; break; }
    if (added) { resume = false; agents = sessionAgents(branch); }
    else agents = previous.agentsList;
  } else agents = sessionAgents(branch);
  const turns = resume ? previous.turns.slice(0, previous.frozen) : [], tools = new Map();
  const inputs = resume ? previous.inputs : new Map(), answers = resume ? previous.answers : new Set();
  let start = resume ? previous.start : 0, turn, ended = false, answered = false, notices = false, answerItem, hasAnswer = false;
  // `opensNext`: a steer stayed in a turn that had answered through message_user; what follows it opens the next turn.
  let opensNext = false;
  // The turns such a steer opened, which show as live showed them from the start, though they answer nothing; and whether
  // the part that starts at `start` is one, which a read that resumes there carries.
  const opened = (resume ? previous.opened : undefined) ?? new WeakSet();
  let startOpened = resume ? Boolean(previous.startOpened) : false;
  // Whether the turn of the part that starts at `start` had answered before it, which a read that resumes there carries.
  let startHasAnswer = resume ? previous.startHasAnswer : false;
  const loadout = resume && previous.loadout ? previous.loadout.clone() : messageUserLoadout();
  let startLoadout = loadout.clone();
  // Turns whose run answered with a stop while the session spoke through message_user, which Protocol.turns may fold.
  // `answerItems` holds each item message_user answers built, which later answers before the next user message extend.
  const quiet = resume ? previous.quiet : new WeakMap(), answerItems = resume ? previous.answerItems : new WeakSet();
  // The answer items message_user spoke in, which answer the turn; a visual alone does not.
  const toldItems = (resume ? previous.toldItems : undefined) ?? new WeakSet();
  const turnOf = id => entryMappings[id]?.turnId ?? id;
  // A turn shows when it has items, failed or was interrupted, as one whose plain text stays hidden may, or ran (`quiet` has
  // each turn with an assistant message) having started outside message_user, as such a run shows live at once.
  const shown = t => Boolean(t && (t.items.length || t.status === 'failed' || t.status === 'interrupted' || opened.has(t) || (!startLoadout.capable && quiet.has(t))));

  for (let i = start; i < branch.length; i++) {
    const entry = branch[i], msg = entry.type === 'message' ? entry.message : undefined, role = msg?.role;
    if (role === 'system') { loadout.see(msg); continue; }
    const visibleCustom = entry.type === 'custom_message' && entry.display, notice = visibleCustom || (role === 'custom' && msg.display !== false);
    if (!msg && !visibleCustom && entry.type !== 'compaction' && entry.type !== 'branch_summary') continue;
    const mapping = entryMappings[entry.id], curTurnId = turn ? turnOf(turn.id) : undefined;
    // A steer keeps the turn its mapping names: the one it steered, or, in sessions recorded so before, the next, where live
    // put one Pi took after message_user answered. Now such a steer stays, and the first message after it opens the next
    // turn, as live, which opened it once Pi took the steer: anything after it but a user or hidden message, or what live
    // recorded in the steer's turn, as before that rule.
    const opening = opensNext && (msg ? opensTurn(msg) : true) && !(mapping?.turnId && mapping.turnId === curTurnId);
    const newTurn = (role === 'user' && (ended || notices || (hasAnswer && !(mapping?.steer && (!mapping.turnId || mapping.turnId === curTurnId))))) || (notice && ended) || !turn || opening
      || ((role === 'user' || notice || role === 'assistant') && mapping?.turnId && mapping.turnId !== curTurnId)
      || (role === 'bashExecution' && !(mapping && !mapping.turnId))
      || (entry.type === 'compaction' && mapping?.turnId && (mapping.compactionTurn || mapping.turnId !== curTurnId));
    if (newTurn) {
      if ((turn && !shown(turn) && answers.delete(turn.id))
        || (role === 'user' && hasAnswer && !mapping?.steer)
        || (answered && (notice || role === 'user') && !mapping?.steer)
        || opening) answers.add(entry.id);
      // A turn that answered ends where the next starts: at a user message, or after a steer it kept.
      if (turn?.status === 'inProgress' && hasAnswer && (role === 'user' || opening || role === 'assistant')) turn.status = 'completed';
      opensNext = false;
      // A steer after a stop opens a part that mergeTurns joins to the same turn, which still answered.
      const sameTurn = Boolean(mapping?.steer && mapping.turnId && mapping.turnId === curTurnId);
      hasAnswer = startHasAnswer = turn ? hasAnswer && sameTurn : startHasAnswer;
      startOpened = turn ? opening : startOpened;
      ended = role !== 'user' && !notice && !startOpened; answered = false; notices = notice; answerItem = undefined;
      if (shown(turn)) turns.push(turn);
      start = i; startLoadout = loadout.clone(); tools.clear();
      turn = { id: entry.id, items: [], itemsView: 'full', status: 'completed', error: null, startedAt: Math.floor(Date.parse(entry.timestamp) / 1000), completedAt: null, durationMs: null };
      if (startOpened) opened.add(turn);
    }
    if (role === 'user') {
      // Answers after a user message, as to a steer, follow it in their own item; the turn still has answered.
      answerItem = undefined;
      // As the App sent it: its text elements show what a visualization sent in its place.
      const content = userContent(msg.content, imageMapper), els = mapping?.textElements, first = content.find(c => c.type === 'text');
      if (els && first) first.text_elements = els;
      opensNext = Boolean(mapping?.steer && hasAnswer);
      turn.items.push({ type: 'userMessage', id: entry.id, clientId: clientIds[entry.id] ?? msg.clientId ?? null, content });
    } else if (role === 'assistant') {
      const lastText = (msg.content ?? []).findLastIndex(b => b.type === 'text');
      for (const [bi, b] of (msg.content ?? []).entries()) {
        const id = `${entry.id}:${bi}`;
        // A session that speaks through message_user shows only what it said there; its plain text stays hidden.
        if (b.type === 'text') { if (!loadout.capable) turn.items.push(agentItem(id, b.text, completedTextPhase(msg, bi, lastText))); }
        else if (b.type === 'thinking') turn.items.push({ type: 'reasoning', id, content: [], summary: [b.thinking] });
        else if (b.type === 'toolCall') {
          inputs.set(b.id, { name: b.name, args: b.arguments, namespace: b.namespace ?? null });
          // Shown at their results, in the order Pi keeps them, as live turns show them.
          if (b.name !== 'message_user' && b.name !== 'visualize') { const item = toolItem(b.id, b.name, b.arguments, { cwd, namespace: b.namespace, senderThreadId }); tools.set(b.id, item); turn.items.push(item); }
        }
      }
      if (msg.stopReason === 'error') { turn.status = 'failed'; turn.error = { message: msg.errorMessage || 'Pi model request failed', codexErrorInfo: null, additionalDetails: null }; }
      else { turn.status = msg.stopReason === 'aborted' ? 'interrupted' : ['toolUse', 'pending'].includes(msg.stopReason) ? 'inProgress' : 'completed'; if (turn.status === 'completed') turn.error = null; }
      ended = answered = !['toolUse', 'pending'].includes(msg.stopReason); notices = false;
      quiet.set(turn, msg.stopReason === 'stop' && startLoadout.capable && loadout.capable && !opened.has(turn));
    } else if (role === 'toolResult') {
      const toUser = answerText(msg.toolName, msg.details, msg.isError, { apps: mcpApps }), said = toUserText(msg.toolName, msg.details, msg.isError) !== undefined;
      const app = mcpApps && appOf(msg.toolName, msg.details, msg.isError);
      if (toUser !== undefined) {
        // A visual joins the answer without being one: a steer after it still continues the turn.
        if (said) hasAnswer = true;
        if (answerItem) answerItem.text = `${answerItem.text}\n\n${toUser}`;
        else {
          answerItem = agentItem(answerId(msg.toolName, msg.toolCallId), toUser, 'final_answer');
          turn.items.push(answerItem);
          answerItems.add(answerItem);
        }
        if (said) toldItems.add(answerItem);
        loadout.see(msg);
      }
      // With the switch on, its visual is an item of its own, an MCP App.
      if (app) turn.items.push(appItem(`${msg.toolCallId}:app`, msg.details));
      // Any other tool's result shows its item too.
      if ((toUser === undefined && !app) || !answerOnly(msg.toolName)) {
        const call = inputs.get(msg.toolCallId);
        const item = tools.get(msg.toolCallId) ?? (() => { const it = toolItem(msg.toolCallId, msg.toolName, call?.args ?? null, { cwd, namespace: call?.namespace ?? null, senderThreadId }); tools.set(msg.toolCallId, it); turn.items.push(it); return it; })();
        updateToolItem(item, msg, { complete: true, isError: msg.isError, durationMs: msg.durationMs, cwd, senderThreadId, ...call });
      }
    } else if (role === 'bashExecution') {
      turn.items.push({ type: 'commandExecution', id: entry.id, command: msg.command, aggregatedOutput: msg.output, commandActions: [], cwd: msg.cwd || '', durationMs: null, exitCode: msg.exitCode ?? null, pluginId: null, processId: null, scriptPath: null, source: 'userShell', status: msg.cancelled || msg.exitCode !== 0 ? 'failed' : 'completed' });
    } else if (notice) turn.items.push(...noticeItems(entry.id, visibleCustom ? entry : msg, { cwd, agents }));
    else if (entry.type === 'compaction') turn.items.push({ type: 'contextCompaction', id: entry.id });
    else if (entry.type === 'branch_summary') turn.items.push(agentItem(entry.id, entry.summary));
    turn.completedAt = Math.floor(Date.parse(entry.timestamp) / 1000);
    turn.durationMs = (turn.completedAt - turn.startedAt) * 1000;
  }
  const frozen = turns.length;
  if (shown(turn)) turns.push(turn);
  return { turns, branch, start, frozen, inputs, answers, agents: agents.length, agentsList: agents, loadout: startLoadout, linear, quiet, answerItems, toldItems, startHasAnswer, opened, startOpened };
}
