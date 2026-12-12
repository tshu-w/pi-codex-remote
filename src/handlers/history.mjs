import { marked } from 'marked';
import { decodeHTML } from 'entities';
import { boundedCache, invalid } from '../codex.mjs';
import { historyCursor, historyPage, pageLimit } from '../pages.mjs';

const markdownCache = boundedCache(4096, 16 * 1024 * 1024);

function markdownText(markdown) {
  const cached = markdownCache.get(markdown);
  if (cached !== undefined) return cached;
  const render = tokens => tokens.map(t => t.type === 'space' || t.type === 'hr' || t.type === 'br' ? ' '
    : t.type === 'list' ? t.items.map(i => render(i.tokens)).join(' ') + ' '
    : (t.tokens ? render(t.tokens) : t.type === 'text' ? decodeHTML(t.text) : t.text ?? t.raw) + (['paragraph', 'heading', 'blockquote', 'code', 'list_item'].includes(t.type) ? ' ' : '')).join('');
  const text = render(marked.lexer(markdown.trim(), { gfm: false })).replace(/\s+/gu, ' ').trim();
  markdownCache.set(markdown, undefined, text, (markdown.length + text.length) * 2 + 128);
  return text;
}

const splitsSurrogate = (s, i) => i > 0 && i < s.length && s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) <= 0xdbff && s.charCodeAt(i) >= 0xdc00 && s.charCodeAt(i) <= 0xdfff;

export function matches(text, needle, { first = false } = {}) {
  const lower = text.toLowerCase(), initial = lower.indexOf(needle);
  if (initial < 0) return [];
  const ranges = [];
  if (lower.length === text.length && needle.length > 0) {
    for (let i = initial; i >= 0; i = lower.indexOf(needle, i + needle.length)) {
      const end = i + needle.length;
      ranges.push([i - Number(splitsSurrogate(text, i)), end + Number(splitsSurrogate(text, end))]);
      if (first) break;
    }
    return ranges;
  }
  const spans = [];
  let orig = 0, mapped = 0, start = -1;
  const targetEnd = initial + needle.length - 1;
  for (const ch of text) {
    const end = orig + ch.length, len = ch.toLowerCase().length;
    if (first) {
      if (start < 0 && mapped + len > initial) start = orig;
      if (mapped + len > targetEnd) return [[start, end]];
      mapped += len;
    } else for (let k = 0; k < len; k++) spans.push([orig, end]);
    orig = end;
  }
  if (!first) for (let i = initial; i >= 0; i = lower.indexOf(needle, i + needle.length)) ranges.push([spans[i][0], spans[i + needle.length - 1][1]]);
  return ranges;
}

export function sliceScalars(text, start, end, beforeCount, afterCount) {
  let b = start, a = end;
  for (let n = 0; n < beforeCount && b > 0; n++) {
    b--;
    if (b > 0 && text.charCodeAt(b) >= 0xdc00 && text.charCodeAt(b) <= 0xdfff && text.charCodeAt(b - 1) >= 0xd800 && text.charCodeAt(b - 1) <= 0xdbff) b--;
  }
  for (let n = 0; n < afterCount && a < text.length; n++) {
    a += (a + 1 < text.length && text.charCodeAt(a) >= 0xd800 && text.charCodeAt(a) <= 0xdbff && text.charCodeAt(a + 1) >= 0xdc00 && text.charCodeAt(a + 1) <= 0xdfff) ? 2 : 1;
  }
  return { before: text.slice(b, start), match: text.slice(start, end), after: text.slice(end, a) };
}

export const historyHandlers = {
  async 'thread/searchOccurrences'(params) {
    if (typeof params.searchTerm !== 'string' || !params.searchTerm.trim()) throw invalid('searchTerm must be a non-empty string.');
    pageLimit(params.limit);
    await this.thread(params.threadId);
    const turns = await this.turns(params.threadId), occurrences = [], needle = params.searchTerm.toLowerCase();
    for (const turn of turns) {
      const final = turn.items.findLast(i => i.type === 'agentMessage' && i.phase === 'final_answer') ?? turn.items.findLast(i => i.type === 'agentMessage');
      for (const item of turn.items) {
        const text = item.type === 'userMessage' ? item.content.filter(b => b.type === 'text').map(b => b.text).join('') : item === final ? markdownText(item.text) : '';
        for (const [idx, [s, e]] of matches(text, needle).entries()) {
          const { before, match, after } = sliceScalars(text, s, e, 49, 96);
          const pre = before.length < s ? '... ' : '', suf = e + after.length < text.length ? ' ...' : '', ms = pre.length + before.length;
          occurrences.push({ id: JSON.stringify([turn.id, item.id, idx]), value: { turnId: turn.id, itemId: item.id, turnCursor: historyCursor(turn.id, true, { threadId: params.threadId, scope: 'turns' }), snippet: pre + before + match + after + suf, snippetMatchRange: { start: ms, end: ms + e - s } } });
        }
      }
    }
    const page = historyPage(occurrences, params, o => o.id, { threadId: params.threadId, scope: `searchOccurrences:${params.searchTerm}` });
    return { data: page.data.map(o => o.value), nextCursor: page.nextCursor };
  },
  async 'thread/timeline/list'(params) {
    const limit = pageLimit(params.limit);
    await this.thread(params.threadId);
    const turns = await this.turns(params.threadId);
    const start = params.cursor == null ? Math.max(0, turns.reduce((n, t) => n + 1 + t.items.length + Number(t.status !== 'inProgress'), 0) - limit - 1) : 0;
    const entries = [], append = (id, value, position) => entries.push({ id, value: { ...value, position } });
    let pos = 0;
    for (const t of turns) {
      if (pos >= start) append(JSON.stringify([t.id, 'start']), { type: 'turnStarted', turn_id: t.id, started_at: t.startedAt ?? null }, pos);
      const itemStart = pos + 1, itemEnd = itemStart + t.items.length;
      for (let i = Math.max(0, start - itemStart); i < t.items.length; i++) append(JSON.stringify([t.id, 'item', t.items[i].id]), { type: 'item', turnId: t.id, item: t.items[i] }, itemStart + i);
      const done = t.status !== 'inProgress';
      if (done && itemEnd >= start) append(JSON.stringify([t.id, 'end']), { type: 'turnCompleted', turn_id: t.id, status: t.status, error: t.error ?? null, started_at: t.startedAt ?? null, completed_at: t.completedAt ?? null, duration_ms: t.durationMs ?? null }, itemEnd);
      pos = itemEnd + Number(done);
    }
    const page = historyPage(entries.reverse(), params, e => e.id, { threadId: params.threadId, scope: 'timeline' });
    return { data: page.data.reverse().map(e => e.value), nextCursor: page.nextCursor, activeRealtimeSessionAtPageStart: null };
  },
};
