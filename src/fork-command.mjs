import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const forkCommand = 'codex-remote-fork';
const memoryType = 'tape-memory';

/**
 * What a Side Chat starts from: what the source's model sees now, with what Pi reads from the source's history to reopen
 * it, each where it was. The source's latest compaction becomes one of the copy's own, so that extensions that read
 * compactions (pi-tape's anchors) see the same history, after the system messages before it, which the model does not
 * see but which Pi folds into the tools and prompt it reopens with. pi-tape keys its memory snapshots by that
 * compaction; those come along keyed by the new one. So do the latest model and thinking-level changes. Lines Pi would
 * skip are skipped.
 */
export function visibleContext(text, { buildSessionContext, buildSessionProjection }) {
  const entries = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line)); } catch {}
  }
  const header = entries.find(e => e.type === 'session'), body = entries.filter(e => e.type !== 'session');
  const byId = new Map(body.map(e => [e.id, e])), branch = [];
  for (let e = body.at(-1); e; e = e.parentId ? byId.get(e.parentId) : undefined) branch.unshift(e);
  const at = new Map(branch.map((e, i) => [e.id, i]));
  const compaction = branch.findLast(e => e.type === 'compaction'), boundary = compaction?.id ?? null;
  const memory = e => e.type === 'custom' && e.customType === memoryType && (e.data?.boundary ?? null) === boundary;
  const steps = [];
  if (buildSessionProjection) {
    for (const { sourceEntry, messages } of buildSessionProjection(body).entries) {
      if (sourceEntry === compaction) continue;
      const pos = at.get(sourceEntry.id);
      if (memory(sourceEntry)) steps.push({ pos, custom: sourceEntry.data });
      for (const message of messages) steps.push({ pos, message });
    }
    if (compaction) {
      const end = at.get(compaction.id);
      for (const [pos, e] of branch.entries()) if (pos < end && e.type === 'message' && e.message.role === 'system') steps.push({ pos, message: e.message, pinned: true });
      // A history whose prompt lives only in the latest compaction's record gives the copy that record.
      if (!steps.some(x => x.pinned) && compaction.systemMessage) steps.push({ pos: end - 0.5, message: compaction.systemMessage, pinned: true });
      steps.push({ pos: end, compaction: { summary: compaction.summary, tokensBefore: compaction.tokensBefore, details: compaction.details, fromHook: compaction.fromHook, systemMessage: compaction.systemMessage } });
    }
  } else {
    const messages = buildSessionContext(body).messages;
    for (const message of messages) steps.push({ pos: 0, message });
  }
  for (const type of ['model_change', 'thinking_level_change']) {
    const e = branch.findLast(entry => entry.type === type);
    if (e) steps.push({ pos: at.get(e.id), setting: e });
  }
  steps.sort((x, y) => x.pos - y.pos);
  return { header, steps };
}

/** Appends `steps` from visibleContext to a SessionManager, as Pi writes each kind of entry. */
export function writeCopy(sm, steps) {
  let firstKept = null, boundary = null;
  for (const s of steps) {
    if (s.compaction) {
      boundary = sm.appendCompaction(s.compaction.summary, firstKept, s.compaction.tokensBefore, s.compaction.details, s.compaction.fromHook);
      // The source's record of its prompt, rather than one folded again from what the copy holds.
      const entry = sm.getEntry(boundary);
      if (s.compaction.systemMessage) entry.systemMessage = s.compaction.systemMessage; else delete entry.systemMessage;
    }
    else if (s.custom) sm.appendCustomEntry(memoryType, { ...s.custom, boundary });
    else if (s.setting?.type === 'model_change') sm.appendModelChange(s.setting.provider, s.setting.modelId);
    else if (s.setting) sm.appendThinkingLevelChange(s.setting.thinkingLevel);
    else { const entryId = sm.appendMessage(s.message); if (boundary === null && !s.pinned) firstKept ??= entryId; }
  }
}

/**
 * Writes a Side Chat of `source` as `id` beside this Pi's empty session, as Pi writes sessions, and switches to it, so
 * that Pi opens it as it reopens any session: its model, thinking level, and tools from its history.
 */
export function registerForkCommand(pi, pkg) {
  pi.registerCommand(forkCommand, {
    description: 'Start a Codex Remote Side Chat',
    handler: async (args, ctx) => {
      const { source, threadId, id } = JSON.parse(args);
      const { header, steps } = visibleContext(await readFile(source, 'utf8'), pkg);
      if (header?.id !== threadId) throw new Error('The thread changed before its Side Chat started.');
      if (!steps.some(s => s.message?.role === 'user' || s.message?.role === 'assistant')) throw new Error('The thread has no history to start a Side Chat from.');
      // Built in memory, then written whole, never over another, as Pi names its files.
      const sm = pkg.SessionManager.inMemory(ctx.cwd);
      sm.newSession({ id, parentSession: source });
      writeCopy(sm, steps);
      const head = sm.getHeader(), dir = ctx.sessionManager.getSessionDir(), file = join(dir, `${head.timestamp.replace(/[:.]/g, '-')}_${id}.jsonl`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, `${[head, ...sm.getEntries()].map(e => JSON.stringify(e)).join('\n')}\n`, { flag: 'wx' });
      const { cancelled } = await ctx.switchSession(file);
      if (cancelled) throw new Error('Pi did not start the Side Chat.');
    },
  });
}
