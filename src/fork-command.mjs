import { readFile } from 'node:fs/promises';

export const forkCommand = 'codex-remote-fork';

/**
 * What a Side Chat starts from: the messages the source's model sees now, and the entries extensions need to rebuild
 * the same prompt. pi-tape keys its memory snapshots by the latest compaction, which the Side Chat does not have, so
 * the snapshots of that compaction come along as ones before any compaction.
 */
export function visibleContext(text, buildSessionContext) {
  const lines = text.split('\n'), entries = [];
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    // The last line may still be being written.
    try { entries.push(JSON.parse(line)); } catch (e) { if (i < lines.length - 1) throw e; }
  }
  const body = entries.filter(e => e.type !== 'session'), byId = new Map(body.map(e => [e.id, e])), branch = [];
  for (let e = body.at(-1); e; e = e.parentId ? byId.get(e.parentId) : undefined) branch.unshift(e);
  const boundary = branch.findLast(e => e.type === 'compaction')?.id ?? null;
  const memory = branch.filter(e => e.type === 'custom' && e.customType === 'tape-memory' && (e.data?.boundary ?? null) === boundary)
    .map(e => ({ customType: e.customType, data: { ...e.data, boundary: null } }));
  const { messages, model, thinkingLevel } = buildSessionContext(body);
  return { messages, model, thinkingLevel, custom: memory };
}

/** Replaces this Pi's empty session with a Side Chat of `source`, as Pi writes sessions. */
export function registerForkCommand(pi, { buildSessionContext }) {
  pi.registerCommand(forkCommand, {
    description: 'Start a Codex Remote Side Chat',
    handler: async (args, ctx) => {
      const { source } = JSON.parse(args);
      const { messages, model, thinkingLevel, custom } = visibleContext(await readFile(source, 'utf8'), buildSessionContext);
      if (!messages.length) throw new Error('The thread has no history to start a Side Chat from.');
      const { cancelled } = await ctx.newSession({
        parentSession: source,
        setup: async sm => {
          if (model) sm.appendModelChange(model.provider, model.modelId);
          if (thinkingLevel) sm.appendThinkingLevelChange(thinkingLevel);
          for (const e of custom) sm.appendCustomEntry(e.customType, e.data);
          for (const m of messages) sm.appendMessage(m);
        },
      });
      if (cancelled) throw new Error('Pi did not start the Side Chat.');
    },
  });
}
