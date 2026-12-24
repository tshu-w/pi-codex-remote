import { invalid } from './codex.mjs';

export function pageLimit(v, fallback = 50) {
  if (v == null) return fallback;
  if (!Number.isInteger(v) || v < 1 || v > 500) throw invalid('limit must be an integer between 1 and 500.');
  return v;
}

export function offsetPage(values, params, fallback = 50) {
  if (params.cursor != null && !/^\d+$/.test(params.cursor)) throw invalid('Invalid pagination cursor.');
  const start = Number(params.cursor ?? 0), limit = pageLimit(params.limit, fallback);
  if (!Number.isSafeInteger(start)) throw invalid('Invalid pagination cursor.');
  return { data: values.slice(start, start + limit), nextCursor: start + limit < values.length ? String(start + limit) : null };
}

export const historyCursor = (id, inclusive, ctx) =>
  ctx ? 'pi:' + Buffer.from(JSON.stringify([ctx.threadId, ctx.scope, id, inclusive])).toString('base64url') : `${inclusive ? 'at' : 'after'}:${id}`;

export function historyPage(values, params, getId, ctx, filter = () => true) {
  if (params.sortDirection != null && !['asc', 'desc'].includes(params.sortDirection)) throw invalid('sortDirection must be asc or desc.');
  let start = 0;
  if (params.cursor != null) {
    let id, inclusive;
    if (typeof params.cursor === 'string' && params.cursor.startsWith('pi:') && ctx) {
      let d;
      try { d = JSON.parse(Buffer.from(params.cursor.slice(3), 'base64url').toString()); }
      catch { throw invalid('Invalid history pagination cursor.'); }
      if (!Array.isArray(d) || d.length !== 4 || d[0] !== ctx.threadId || d[1] !== ctx.scope || typeof d[2] !== 'string' || typeof d[3] !== 'boolean') throw invalid('History cursor does not belong to this thread and page type.');
      [, , id, inclusive] = d;
    } else {
      const m = typeof params.cursor === 'string' && /^(after|at):(.+)$/.exec(params.cursor);
      if (!m || ctx) throw invalid('Invalid history pagination cursor.');
      inclusive = m[1] === 'at'; id = m[2];
    }
    const i = values.findIndex(v => getId(v) === id);
    if (i < 0) throw invalid('History pagination cursor is no longer valid.');
    start = i + (inclusive ? 0 : 1);
  }
  const limit = pageLimit(params.limit), data = [];
  let hasMore = false;
  for (let i = start; i < values.length; i++) {
    if (!filter(values[i])) continue;
    if (data.length === limit) { hasMore = true; break; }
    data.push(values[i]);
  }
  return { data, nextCursor: hasMore ? historyCursor(getId(data.at(-1)), false, ctx) : null, backwardsCursor: data.length ? historyCursor(getId(data[0]), true, ctx) : null };
}

export const finalAnswers = items => items.filter(i => i.type === 'agentMessage' && i.phase === 'final_answer' && i.text.trim());

const isApp = i => i.type === 'mcpToolCall' && Boolean(i.mcpAppUi);
/** What a turn's summary shows: its answers, or the last of its plain text, and the MCP Apps it showed, in their order. */
export function summaryAnswers(items) {
  const answers = finalAnswers(items);
  const last = answers.length ? undefined : items.findLast(i => i.type === 'agentMessage' && i.phase == null && i.text.trim());
  return items.filter(i => answers.includes(i) || i === last || isApp(i));
}

export function turnView(turn, itemsView = 'summary') {
  if (!['notLoaded', 'summary', 'full'].includes(itemsView)) throw invalid('Invalid itemsView.');
  if (itemsView !== 'summary') return { ...turn, itemsView, items: itemsView === 'full' ? turn.items : [] };
  const firstUser = turn.items.find(i => i.type === 'userMessage');
  return { ...turn, itemsView, items: [...new Map([firstUser, ...summaryAnswers(turn.items)].filter(Boolean).map(i => [i.id, i])).values()] };
}

/** Whether a turn answered: it has a final answer with text. */
export const answered = items => finalAnswers(items).length > 0;
/** Whether a turn shows something of its own: an answer, or an MCP App, which shows a turn as an answer does. */
export const shows = items => answered(items) || items.some(isApp);

/** Whether a visible turn can hold following quiet turns. */
export const quietHost = turn => turn?.status === 'completed' && (shows(turn.items) || turn.items.some(i => i.type === 'userMessage'));

/** Whether a finished turn can fold into a preceding quiet host. */
export const canFoldQuietTurn = (turn, quiet, activeId) =>
  Boolean(quiet) && turn.id !== activeId && turn.status === 'completed' && !turn.items.some(i => i.type === 'userMessage') && !shows(turn.items);

/**
 * A finished turn of a session that speaks through message_user, which no user started and which answered nothing, shows as
 * part of the immediately preceding visible turn when that turn completed and answered or was started by the user; otherwise
 * as a turn of its own. `quiet` marks the turns whose run stopped in such a session; the turn that runs is never folded.
 */
export function foldQuietTurns(turns, quiet, activeId) {
  const shown = [];
  for (const turn of turns) {
    const host = shown.at(-1);
    if (quietHost(host) && canFoldQuietTurn(turn, quiet.get(turn), activeId)) { host.items = [...host.items, ...turn.items]; continue; }
    shown.push(turn);
  }
  return shown;
}
