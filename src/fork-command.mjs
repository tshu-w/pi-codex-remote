import { readFile } from 'node:fs/promises';

export const forkCommand = 'codex-remote-fork';
const memoryType = 'tape-memory';

/**
 * What a Side Chat starts from: what the source's model sees now, in order, with the source's latest compaction as a
 * compaction of its own, so that extensions that read compactions (pi-tape's anchors) see the same history. pi-tape
 * keys its memory snapshots by that compaction; those come along, where they were, keyed by the new one. The model and
 * thinking level are those Pi would reopen the source with. Lines Pi would skip are skipped.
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
  // Kept entries go before the compaction, as Pi writes them; `compaction: true` marks where it goes.
  const kept = [], after = [];
  if (buildSessionProjection) {
    for (const { sourceEntry, messages } of buildSessionProjection(body).entries) {
      if (sourceEntry === compaction) continue;
      const steps = compaction && at.get(sourceEntry.id) < at.get(compaction.id) ? kept : after;
      if (memory(sourceEntry)) steps.push({ custom: sourceEntry.data });
      for (const message of messages) steps.push({ message });
    }
  } else {
    const messages = buildSessionContext(body).messages;
    for (const message of compaction ? messages.slice(1) : messages) after.push({ message });
  }
  const steps = compaction && buildSessionProjection
    // Pi records in a compaction the system prompt it held then, from the messages before it.
    ? [...compaction.systemMessage ? [{ message: compaction.systemMessage, pinned: true }] : [], ...kept, { compaction: { summary: compaction.summary, tokensBefore: compaction.tokensBefore, details: compaction.details, fromHook: compaction.fromHook } }, ...after]
    : compaction ? [{ message: buildSessionContext(body).messages[0] }, ...after] : after;
  const modelChange = branch.findLast(e => e.type === 'model_change'), thinking = branch.findLast(e => e.type === 'thinking_level_change');
  const context = buildSessionContext(body);
  return {
    header, steps,
    model: modelChange ? { provider: modelChange.provider, modelId: modelChange.modelId } : context.model,
    thinkingLevel: thinking ? thinking.thinkingLevel : context.thinkingLevel,
  };
}

/** Replaces this Pi's empty session with a Side Chat of `source`, as Pi writes sessions. */
export function registerForkCommand(pi, pkg) {
  pi.registerCommand(forkCommand, {
    description: 'Start a Codex Remote Side Chat',
    handler: async (args, ctx) => {
      const { source, threadId } = JSON.parse(args);
      const { header, steps, model, thinkingLevel } = visibleContext(await readFile(source, 'utf8'), pkg);
      if (header?.id !== threadId) throw new Error('The thread changed before its Side Chat started.');
      // Pi writes a session once it has a user or assistant message.
      if (!steps.some(s => s.message?.role === 'user' || s.message?.role === 'assistant')) throw new Error('The thread has no history to start a Side Chat from.');
      const { cancelled } = await ctx.newSession({
        parentSession: source,
        setup: async sm => {
          let firstKept = null, boundary = null;
          for (const s of steps) {
            if (s.compaction) boundary = sm.appendCompaction(s.compaction.summary, firstKept, s.compaction.tokensBefore, s.compaction.details, s.compaction.fromHook);
            else if (s.custom) sm.appendCustomEntry(memoryType, { ...s.custom, boundary });
            else { const id = sm.appendMessage(s.message); if (boundary === null && !s.pinned) firstKept ??= id; }
          }
          // After the messages, so that a reopened Side Chat takes these over the models its copied answers name.
          if (model) sm.appendModelChange(model.provider, model.modelId);
          if (thinkingLevel) sm.appendThinkingLevelChange(thinkingLevel);
        },
      });
      if (cancelled) throw new Error('Pi did not start the Side Chat.');
    },
  });
}
