export const revertCommand = 'codex-remote-revert';
export const revertEntryType = 'codex-remote.revert';

export function registerRevertCommand(pi) {
  pi.registerCommand(revertCommand, {
    description: 'Internal step of Codex Remote history edits; not for direct use',
    handler: async (args, ctx) => {
      const { operationId, threadId, expectedLeafId, targetId } = JSON.parse(args);
      if (![operationId, threadId, expectedLeafId, targetId].every(v => typeof v === 'string' && v.length > 0)) throw new Error('Invalid Codex Remote history command.');
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Wait for Pi to become idle before editing history.');
      const mgr = ctx.sessionManager;
      if (mgr.getSessionId() !== threadId || mgr.getLeafId() !== expectedLeafId) throw new Error('Pi history changed before revert. Reopen the thread before retrying.');
      const target = mgr.getBranch().find(e => e.id === targetId);
      if (target?.type !== 'message' || target.message.role !== 'user') throw new Error('Revert must target a user message on the active branch.');
      const data = { operationId, fromLeafId: expectedLeafId, targetId };
      pi.appendEntry(revertEntryType, { ...data, phase: 'anchor' });
      if ((await ctx.navigateTree(targetId, { summarize: false })).cancelled) throw new Error('Pi cancelled the history revert.');
      if (mgr.getLeafId() !== target.parentId) throw new Error('Pi did not navigate to the requested history boundary.');
      pi.appendEntry(revertEntryType, { ...data, phase: 'committed' });
    },
  });
}
