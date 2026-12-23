import { readFile } from 'node:fs/promises';

export const forkCommand = 'codex-remote-fork';
const memoryType = 'tape-memory';

/**
 * What a Side Chat starts from: what the source's model sees now, in order, and the entries extensions need to rebuild
 * the same prompt. pi-tape keys its memory snapshots by the latest compaction, which the Side Chat does not have, so
 * the snapshots of that compaction come along, where they were, as ones before any compaction. Lines Pi would skip are
 * skipped.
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
  const boundary = branch.findLast(e => e.type === 'compaction')?.id ?? null;
  const memory = e => e.type === 'custom' && e.customType === memoryType && (e.data?.boundary ?? null) === boundary;
  const steps = [];
  if (buildSessionProjection) {
    for (const { sourceEntry, messages } of buildSessionProjection(body).entries) {
      if (memory(sourceEntry)) steps.push({ custom: { customType: memoryType, data: { ...sourceEntry.data, boundary: null } } });
      for (const message of messages) steps.push({ message });
    }
  } else for (const message of buildSessionContext(body).messages) steps.push({ message });
  const { model, thinkingLevel } = buildSessionContext(body);
  return { header, steps, model, thinkingLevel };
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
          for (const s of steps) {
            if (s.custom) sm.appendCustomEntry(s.custom.customType, s.custom.data);
            else sm.appendMessage(s.message);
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
