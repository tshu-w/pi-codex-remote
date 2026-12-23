export const injectCommand = 'codex-remote-inject';
export const injectedType = 'codex-remote.injected';

/** Adds text the model sees before the next turn, as thread/inject_items does, without starting one or showing it. */
export function registerInjectCommand(pi) {
  pi.registerCommand(injectCommand, {
    description: 'Add Codex Remote context items',
    handler: async (args, ctx) => {
      const { operationId, threadId, texts } = JSON.parse(args);
      if (ctx.sessionManager.getSessionId() !== threadId) throw new Error('Pi session changed before the items were added. Refresh the thread before retrying.');
      if (!ctx.isIdle() || ctx.hasPendingMessages()) throw new Error('Wait for Pi to become idle before adding items.');
      // One entry for the request, so that a failed write leaves none of it.
      pi.sendMessage({ customType: injectedType, content: texts.map(text => ({ type: 'text', text })), display: false, details: { operationId } });
    },
  });
}
