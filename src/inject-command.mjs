export const injectCommand = 'codex-remote-inject';
export const injectedType = 'codex-remote.injected';
// The same for items with images, which a Pi with only the first command would store without them.
export const injectContentCommand = 'codex-remote-inject-content';

/** Adds text the model sees from its next model call, as thread/inject_items does, without starting a turn or showing it. */
export function registerInjectCommand(pi) {
  for (const name of [injectCommand, injectContentCommand]) pi.registerCommand(name, {
    description: 'Add Codex Remote context items',
    handler: async (args, ctx) => {
      const { operationId, threadId, texts, content } = JSON.parse(args);
      if (ctx.sessionManager.getSessionId() !== threadId) throw new Error('Pi session changed before the items were added. Refresh the thread before retrying.');
      // One entry for the request, so that a failed write leaves none of it; while Pi works, it writes it once the current
      // step ends, before its next model call, and before steers queued since.
      pi.sendMessage({ customType: injectedType, content: content ?? texts.map(text => ({ type: 'text', text })), display: false, details: { operationId } }, { triggerTurn: false });
    },
  });
}
