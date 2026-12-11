import { resolve } from 'node:path';

export const seconds = value => Math.floor(new Date(value).getTime() / 1000);
export const modelKey = model => model ? `${encodeURIComponent(model.provider)}/${encodeURIComponent(model.id)}` : null;
export const invalid = message => Object.assign(new Error(message), { code: -32602 });
export const invalidRequest = (message, data) => Object.assign(new Error(message), { code: -32600, ...(data !== undefined ? { data } : {}) });
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const supportedEfforts = model => model?.reasoning ? thinkingLevels.filter(level => model.thinkingLevelMap?.[level] !== null && (!['xhigh', 'max'].includes(level) || model.thinkingLevelMap?.[level] !== undefined)) : ['off'];
/** `level` as far as the model supports it: the nearest higher level it supports, else the nearest lower, as Pi clamps one. */
export function clampEffort(model, level) {
  const efforts = supportedEfforts(model);
  if (efforts.includes(level)) return level;
  const at = thinkingLevels.indexOf(level);
  return thinkingLevels.slice(at + 1).find(each => efforts.includes(each)) ?? thinkingLevels.slice(0, at).reverse().find(each => efforts.includes(each)) ?? efforts[0];
}
export async function applyEffort(rpc, effort) {
  if (effort == null) return;
  if (!supportedEfforts(rpc.state.model).includes(effort)) throw invalid('Requested reasoning effort is unavailable for the selected Pi model.');
  await rpc.request('set_thinking_level', { level: effort });
}
export function workspaceSettings(params, cwd) {
  if (params.cwd && resolve(params.cwd) !== cwd) throw invalid('Changing workspace on an existing Pi session is unsupported.');
  if (params.runtimeWorkspaceRoots != null && (params.runtimeWorkspaceRoots.length !== 1 || resolve(params.runtimeWorkspaceRoots[0]) !== cwd)) throw invalid('Pi supports only the session working directory as its runtime workspace root.');
}
export function executionSettings(params, { ignoreDeveloperInstructions = false } = {}) {
  if (params.disabledPluginIds != null && (!Array.isArray(params.disabledPluginIds) || params.disabledPluginIds.length)) throw invalid('Nonempty or malformed disabledPluginIds are unsupported; Pi plugins cannot be disabled by the desktop client.');
  if (params.permissions != null) {
    if (params.permissions !== ':danger-full-access') throw invalid('Only the :danger-full-access permission profile is supported.');
    if (params.sandbox != null || params.sandboxPolicy != null) throw invalid('permissions cannot be combined with sandbox or sandboxPolicy.');
  }
  if (params.sandbox != null && params.sandbox !== 'danger-full-access' && params.sandbox.type !== 'dangerFullAccess') throw invalid('Pi does not enforce Codex sandbox policies. Use Pi permissions or omit sandbox.');
  if (params.sandboxPolicy != null && params.sandboxPolicy.type !== 'dangerFullAccess') throw invalid('Pi does not enforce Codex sandbox policies. Use Pi permissions or omit sandboxPolicy.');
  if (params.approvalPolicy != null && params.approvalPolicy !== 'never') throw invalid('Pi does not enforce Codex approval policies. Use Pi extensions or omit approvalPolicy.');
  if (params.approvalsReviewer != null && params.approvalsReviewer !== 'user') throw invalid('Delegated Codex approval reviewers are not supported.');
  if (params.dynamicTools != null && (!Array.isArray(params.dynamicTools) || params.dynamicTools.length)) throw invalid('Nonempty or malformed dynamicTools are unsupported; Pi uses its native tools.');
  if (params.personality != null && !['none', 'friendly', 'pragmatic'].includes(params.personality)) throw invalid('personality overrides are not supported by Codex Remote.');
  if (!ignoreDeveloperInstructions && params.developerInstructions != null) throw invalid('developerInstructions overrides are not supported by Codex Remote.');
  for (const key of ['baseInstructions', 'serviceTier', 'outputSchema', 'additionalContext', 'collaborationMode', 'environments', 'selectedCapabilityRoots', 'projectId', 'mockExperimentalField']) if (params[key] != null) throw invalid(`${key} overrides are not supported by Codex Remote.`);
  if (params.summary != null && !['auto', 'concise', 'detailed'].includes(params.summary)) throw invalid('Unsupported summary control. Pi accepts auto, concise and detailed as display hints while retaining native reasoning output; disabling summaries is unsupported.');
  for (const [key, value] of Object.entries(params.config ?? {})) {
    if (/^(features|apps|realtime)\./.test(key)) continue;
    if (key === 'experimental_realtime_ws_model' && (value == null || typeof value === 'string')) continue;
    if (key === 'model_reasoning_effort' && (value == null || typeof value === 'string')) continue;
    throw invalid(`Unsupported config override: ${key}`);
  }
  if (params.historyMode != null && !['legacy', 'paginated'].includes(params.historyMode)) throw invalid('historyMode must be legacy or paginated.');
  if (params.experimentalRawEvents || params.allowProviderModelFallback) throw invalid('Raw Responses events and provider fallback are unsupported.');
  const effort = params.reasoningEffort ?? params.effort ?? params.config?.model_reasoning_effort;
  if (effort != null && effort !== 'none' && !thinkingLevels.includes(effort)) throw invalid(`Unsupported reasoning effort: ${effort}`);
  return effort === 'none' ? 'off' : effort;
}
export function providerSettings(params, rpc) {
  const provider = params.model ? modelIdentity(params.model).provider : rpc.state.model?.provider;
  if (params.modelProvider && params.modelProvider !== 'custom' && params.modelProvider !== provider) throw invalid('modelProvider must match the selected Pi model, or be custom.');
}
export function modelIdentity(key) {
  if (!key) return undefined;
  const slash = key.indexOf('/');
  if (slash < 1) throw invalid('Choose a provider-qualified Pi model from model/list.');
  try { return { provider: decodeURIComponent(key.slice(0, slash)), modelId: decodeURIComponent(key.slice(slash + 1)) }; }
  catch { throw invalid('Choose a provider-qualified Pi model from model/list.'); }
}
export function inputPrompt(input = [], attachments, owner) {
  if (!Array.isArray(input)) throw invalid('input must be an array.');
  const text = [];
  const images = [];
  for (const original of input) {
    const part = original?.type === 'localImage' ? { ...attachments.image(original.path, owner), detail: original.detail } : original;
    if (part?.type === 'text' && typeof part.text === 'string') text.push(part.text);
    else if (part?.type === 'image') {
      if (part.detail != null && part.detail !== 'auto') throw invalid('Pi does not enforce Codex image detail modes; omit detail or use auto.');
      const match = typeof part.url === 'string' && /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.url);
      if (!match) throw invalid('Codex Remote images must use PNG, JPEG, GIF, or WebP base64 data URLs.');
      const bytes = Buffer.from(match[2], 'base64');
      if (!bytes.length || bytes.toString('base64').replace(/=+$/, '') !== match[2].replace(/=+$/, '') || bytes.length > 20 * 1024 * 1024 || images.length >= 10) throw invalid('Invalid or oversized image input (maximum 10 images, 20 MiB each).');
      images.push({ type: 'image', mimeType: match[1], data: match[2] });
    } else throw invalid(`Unsupported input type: ${part?.type ?? 'invalid'}`);
  }
  if (!text.length && !images.length) throw invalid('Input cannot be empty.');
  return { message: text.join('\n\n'), ...(images.length ? { images } : {}) };
}
export function textPhase(block) {
  if (typeof block?.textSignature !== 'string') return null;
  try {
    const signature = JSON.parse(block.textSignature);
    return signature?.v === 1 && typeof signature.id === 'string' && ['commentary', 'final_answer'].includes(signature.phase) ? signature.phase : null;
  } catch {
    return null;
  }
}
export function completedTextPhase(message, index, lastText) {
  return textPhase(message.content[index]) ?? (message.stopReason === 'toolUse' || index < lastText ? 'commentary' : 'final_answer');
}
/**
 * What a main Agent said to the user through `message_user`, as pi-agents and pi-domo mark it: the text of its successful
 * result's `details.toUser`, which shows as the turn's answer, the rest of its text as commentary.
 */
export const toUserText = (name, details, isError) => name === 'message_user' && !isError && typeof details?.toUser?.text === 'string' ? details.toUser.text : undefined;

/**
 * Whether a session speaks to the user through `message_user`, as the messages it sees say: as the tools Pi last recorded in
 * its system messages have it, or, in a session where Pi records none, once a `message_user` result said something. A session
 * that does shows only what it said as a turn's answer, and the rest of its text as commentary, also in a turn that said nothing.
 */
export function messageUserLoadout(messages = []) {
  let tools;
  let told = false;
  const loadout = {
    see(message) {
      if (message?.role === 'system' && (message.toolsAdded || message.toolsRemoved)) {
        tools ??= new Set();
        for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
        for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
      } else if (message?.role === 'toolResult' && toUserText(message.toolName, message.details, message.isError) !== undefined) told = true;
    },
    get capable() { return tools ? tools.has('message_user') : told; },
  };
  for (const message of messages) loadout.see(message);
  return loadout;
}

/**
 * The app's message for a turn that answers with nothing, as an automation's that skips its reply: it shows nothing, and
 * the rest of the turn folds behind its "Worked for" line. A turn of a session that speaks through `message_user` ends
 * with it when it said nothing that way.
 */
/** Whether a turn's items wrote something but answered nothing. */
export const quietTurn = items => items.some(item => item.type === 'agentMessage') && !items.some(item => item.type === 'agentMessage' && item.phase === 'final_answer');

export const skippedAnswer = turnId => agentItem(`${turnId}:skip`, '::SKIP_COMPLETION::', 'final_answer');

/** What a turn has said to the user so far, its texts a paragraph each, which its latest answer shows whole. */
export const toldSoFar = (told, text) => told === undefined ? text : `${told}\n\n${text}`;

export const agentItem = (id, text = '', phase = null) => ({ type: 'agentMessage', id, text, phase, delivery: null, memoryCitation: null });
