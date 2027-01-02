export const injectCommand = 'codex-remote-add-items';
export const injectedType = 'codex-remote.injected';

/** Adds text the model sees from its next model call, as thread/inject_items does, without starting a turn or showing it. */
export function registerInjectCommand(pi) {
  pi.registerCommand(injectCommand, {
    description: 'Internal step of Codex Remote item additions; not for direct use',
    handler: async (args, ctx) => {
      const { operationId, threadId, content } = JSON.parse(args);
      if (ctx.sessionManager.getSessionId() !== threadId) throw new Error('Pi session changed before the items were added. Reopen the thread before retrying.');
      // One entry for the request, so that a failed write leaves none of it; while Pi works, it writes it once the current
      // step ends, before its next model call, and before steers queued since.
      pi.sendMessage({ customType: injectedType, content, display: false, details: { operationId } }, { triggerTurn: false });
    },
  });
}
