import { resolve } from 'node:path';

export const seconds = v => Math.floor(new Date(v).getTime() / 1000);
export const modelKey = m => m ? `${encodeURIComponent(m.provider)}/${encodeURIComponent(m.id)}` : null;
export const invalid = msg => Object.assign(new Error(msg), { code: -32602 });
export const invalidRequest = (msg, data) => Object.assign(new Error(msg), { code: -32600, ...(data !== undefined ? { data } : {}) });
export const reqStr = (v, name) => { if (typeof v !== 'string' || !v) throw invalid(`${name} must be a non-empty string.`); return v; };
export const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export const supportedEfforts = m => m?.reasoning
  ? thinkingLevels.filter(l => m.thinkingLevelMap?.[l] !== null && (!['xhigh', 'max'].includes(l) || m.thinkingLevelMap?.[l] !== undefined))
  : ['off'];

export function clampEffort(model, level) {
  const efforts = supportedEfforts(model);
  if (efforts.includes(level)) return level;
  const at = thinkingLevels.indexOf(level);
  return thinkingLevels.slice(at + 1).find(l => efforts.includes(l)) ?? thinkingLevels.slice(0, at).reverse().find(l => efforts.includes(l)) ?? efforts[0];
}

export const defaultPolicy = { approvalPolicy: 'never', approvalsReviewer: 'user', modelProvider: 'custom', activePermissionProfile: null, multiAgentMode: 'explicitRequestOnly', serviceTier: null };

export async function selectModel(rpc, identity, effort, { notFound = 'Requested model is unavailable in Pi. Choose an available model from model/list.', needsImage = false } = {}) {
  const selected = (await rpc.request('get_available_models')).models.find(m => m.provider === identity?.provider && m.id === (identity.modelId ?? identity.id));
  if (!selected) throw invalid(notFound);
  if (effort != null && !supportedEfforts(selected).includes(effort)) throw invalid('Requested reasoning effort is unavailable for the selected Pi model.');
  if (needsImage && !selected.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
  return selected;
}

export async function applyEffort(rpc, effort) {
  if (effort == null) return;
  if (!supportedEfforts(rpc.state.model).includes(effort)) throw invalid('Requested reasoning effort is unavailable for the selected Pi model.');
  await rpc.request('set_thinking_level', { level: effort });
}

export function workspaceSettings(p, cwd) {
  if (p.cwd && resolve(p.cwd) !== cwd) throw invalid('Changing workspace on an existing Pi session is unsupported.');
  if (p.runtimeWorkspaceRoots != null && (p.runtimeWorkspaceRoots.length !== 1 || resolve(p.runtimeWorkspaceRoots[0]) !== cwd)) throw invalid('Pi supports only the session working directory as its runtime workspace root.');
}

const unsupportedKeys = ['baseInstructions', 'serviceTier', 'outputSchema', 'additionalContext', 'collaborationMode', 'environments', 'selectedCapabilityRoots', 'projectId', 'mockExperimentalField'];
const blockedConfigRoots = new Set([
  'sandbox_workspace_write', 'permissions', 'shell_environment_policy',
  'model', 'model_providers', 'instructions', 'base_instructions',
  'compact_prompt', 'service_tier', 'profile', 'profiles', 'mcp_servers', 'tools',
]);
const allowedConfigValues = {
  sandbox_mode: v => v === 'danger-full-access',
  approval_policy: v => v === 'never',
  approvals_reviewer: v => v === 'user',
  default_permissions: v => v === ':danger-full-access',
  model_provider: v => v === 'custom',
  model_reasoning_summary: v => ['auto', 'concise', 'detailed'].includes(v),
  model_reasoning_effort: v => typeof v === 'string',
};
const loggedIgnoredConfigKeys = new Set();

function checkConfigOverrides(config, { ignoreDeveloperInstructions = false } = {}) {
  const unknown = [];
  for (const [k, v] of Object.entries(config ?? {})) {
    const root = k.split('.', 1)[0];
    if (root === 'developer_instructions') {
      if (k !== root || (!ignoreDeveloperInstructions && v != null)) throw invalid(`Unsupported config override: ${k}`);
      continue;
    }
    if (Object.hasOwn(allowedConfigValues, root)) {
      if (k !== root || (v != null && !allowedConfigValues[root](v))) throw invalid(`Unsupported config override: ${k}`);
      continue;
    }
    if (blockedConfigRoots.has(root)) {
      if (v != null) throw invalid(`Unsupported config override: ${k}`);
      continue;
    }
    if (/^(features|apps|realtime)\./.test(k) || k === 'experimental_realtime_ws_model') continue;
    unknown.push(k);
  }
  for (const k of unknown) {
    if (!loggedIgnoredConfigKeys.has(k) && loggedIgnoredConfigKeys.size < 256) {
      loggedIgnoredConfigKeys.add(k);
      // By its name when it is a plain one, as config keys are, and as other otherwise.
      console.error(`${new Date().toISOString()} ignoring unknown config override: ${/^[a-z][a-z0-9_.-]{0,63}$/i.test(k) ? k : 'other'}`);
    }
  }
}
const execRules = [
  [p => p.disabledPluginIds != null && (!Array.isArray(p.disabledPluginIds) || p.disabledPluginIds.length), 'Nonempty or malformed disabledPluginIds are unsupported; Pi plugins cannot be disabled by the desktop client.'],
  [p => p.permissions != null && p.permissions !== ':danger-full-access', 'Only the :danger-full-access permission profile is supported.'],
  [p => p.permissions != null && (p.sandbox != null || p.sandboxPolicy != null), 'permissions cannot be combined with sandbox or sandboxPolicy.'],
  [p => p.sandbox != null && p.sandbox !== 'danger-full-access' && p.sandbox.type !== 'dangerFullAccess', 'Pi does not enforce Codex sandbox policies. Use Pi permissions or omit sandbox.'],
  [p => p.sandboxPolicy != null && p.sandboxPolicy.type !== 'dangerFullAccess', 'Pi does not enforce Codex sandbox policies. Use Pi permissions or omit sandboxPolicy.'],
  [p => p.approvalPolicy != null && p.approvalPolicy !== 'never', 'Pi does not enforce Codex approval policies. Use Pi extensions or omit approvalPolicy.'],
  [p => p.approvalsReviewer != null && p.approvalsReviewer !== 'user', 'Delegated Codex approval reviewers are not supported.'],
  [p => p.dynamicTools != null && (!Array.isArray(p.dynamicTools) || p.dynamicTools.length), 'Nonempty or malformed dynamicTools are unsupported; Pi uses its native tools.'],
  [p => p.isolatedDynamicTools, 'isolatedDynamicTools is unsupported; Pi uses its native tools.'],
  [p => p.personality != null && !['none', 'friendly', 'pragmatic'].includes(p.personality), 'personality overrides are not supported by Codex Remote.'],
  [p => p.summary != null && !['auto', 'concise', 'detailed'].includes(p.summary), 'Unsupported summary control. Pi accepts auto, concise and detailed as display hints while retaining native reasoning output; disabling summaries is unsupported.'],
  [p => p.historyMode != null && !['legacy', 'paginated'].includes(p.historyMode), 'historyMode must be legacy or paginated.'],
  [p => p.experimentalRawEvents || p.allowProviderModelFallback, 'Raw Responses events and provider fallback are unsupported.'],
];

export function executionSettings(p, { ignoreDeveloperInstructions = false } = {}) {
  for (const [bad, msg] of execRules) if (bad(p)) throw invalid(msg);
  if (!ignoreDeveloperInstructions && p.developerInstructions != null) throw invalid('developerInstructions overrides are not supported by Codex Remote.');
  for (const k of unsupportedKeys) if (p[k] != null) throw invalid(`${k} overrides are not supported by Codex Remote.`);
  checkConfigOverrides(p.config, { ignoreDeveloperInstructions });
  const effort = p.reasoningEffort ?? p.effort ?? p.config?.model_reasoning_effort;
  if (effort != null && effort !== 'none' && !thinkingLevels.includes(effort)) throw invalid(`Unsupported reasoning effort: ${effort}`);
  return effort === 'none' ? 'off' : effort;
}

export function providerSettings(p, rpc) {
  const provider = p.model ? modelIdentity(p.model).provider : rpc.state.model?.provider;
  if (p.modelProvider && p.modelProvider !== 'custom' && p.modelProvider !== provider) throw invalid('modelProvider must match the selected Pi model, or be custom.');
}

export function modelIdentity(key) {
  if (!key) return undefined;
  const i = key.indexOf('/');
  if (i < 1) throw invalid('Choose a provider-qualified Pi model from model/list.');
  try { return { provider: decodeURIComponent(key.slice(0, i)), modelId: decodeURIComponent(key.slice(i + 1)) }; }
  catch { throw invalid('Choose a provider-qualified Pi model from model/list.'); }
}

/**
 * The App's text elements of a user message (as the placeholder by which it shows what a visualization sent), kept to show
 * the message again as the App sent it: those of its one text item, when well formed and at most 64 KiB.
 */
export function textElementsOf(input) {
  const texts = Array.isArray(input) ? input.filter(i => i?.type === 'text') : [];
  const els = texts.length === 1 ? texts[0].text_elements : undefined;
  if (!Array.isArray(els) || !els.length || els.length > 64 || typeof texts[0].text !== 'string') return;
  // The size first, before anything is copied.
  if (els.reduce((n, e) => n + (typeof e?.placeholder === 'string' ? Buffer.byteLength(e.placeholder) : 0), 0) > 60 * 1024) return;
  const size = Buffer.byteLength(texts[0].text);
  const ok = els.every(e => e && Number.isSafeInteger(e.byteRange?.start) && Number.isSafeInteger(e.byteRange?.end) && e.byteRange.start >= 0 && e.byteRange.end >= e.byteRange.start && e.byteRange.end <= size
    && (e.placeholder == null || typeof e.placeholder === 'string'));
  if (!ok) return;
  const kept = els.map(e => ({ byteRange: { start: e.byteRange.start, end: e.byteRange.end }, placeholder: e.placeholder ?? null }));
  return Buffer.byteLength(JSON.stringify(kept)) <= 64 * 1024 ? kept : undefined;
}

export function inputPrompt(input = [], attachments, owner) {
  if (!Array.isArray(input)) throw invalid('input must be an array.');
  const text = [], images = [];
  for (const orig of input) {
    const part = orig?.type === 'localImage' ? { ...attachments.image(orig.path, owner), detail: orig.detail } : orig;
    if (part?.type === 'text' && typeof part.text === 'string') text.push(part.text);
    else if (part?.type === 'image') {
      if (part.detail != null && part.detail !== 'auto') throw invalid('Pi does not enforce Codex image detail modes; omit detail or use auto.');
      const m = typeof part.url === 'string' && /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.url);
      if (!m) throw invalid('Codex Remote images must use PNG, JPEG, GIF, or WebP base64 data URLs.');
      const bytes = Buffer.from(m[2], 'base64');
      if (!bytes.length || bytes.toString('base64').replace(/=+$/, '') !== m[2].replace(/=+$/, '') || bytes.length > 20 * 1024 * 1024 || images.length >= 10) {
        throw invalid('Invalid or oversized image input (maximum 10 images, 20 MiB each).');
      }
      images.push({ type: 'image', mimeType: m[1], data: m[2] });
    } else throw invalid(`Unsupported input type: ${part?.type ?? 'invalid'}`);
  }
  if (!text.length && !images.length) throw invalid('Input cannot be empty.');
  return { message: text.join('\n\n'), ...(images.length ? { images } : {}) };
}

export function textPhase(block) {
  if (typeof block?.textSignature !== 'string') return null;
  try { const s = JSON.parse(block.textSignature); return s?.v === 1 && typeof s.id === 'string' && ['commentary', 'final_answer'].includes(s.phase) ? s.phase : null; }
  catch { return null; }
}

export const completedTextPhase = (msg, i, last) => textPhase(msg.content[i]) ?? (msg.stopReason === 'toolUse' || i < last ? 'commentary' : 'final_answer');
export const toUserText = (name, details, isError) => name === 'message_user' && !isError && typeof details?.toUser?.text === 'string' && details.toUser.text.trim() ? details.toUser.text : undefined;
const visualName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
 * The name of the visual a tool result shows, of whichever tool, by its `details.mcpApp` (README, "Interfaces in tool
 * results"): a fragment `<name>.html` in the conversation's visualization folder, named by the end of its `ui://pi/`
 * URI. A visualize result from before that field shows by the name it gave.
 */
export function visualOf(name, details, isError) {
  if (isError) return;
  const app = details?.mcpApp;
  if (app === undefined) return name === 'visualize' && typeof details?.name === 'string' && visualName.test(details.name) ? details.name : undefined;
  if (app?.v !== 1 || app.format !== 'fragment' || typeof app.uri !== 'string' || typeof app.path !== 'string') return;
  const m = /^ui:\/\/pi\/[A-Za-z0-9_.-]+\/([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(app.uri);
  return m && app.path.endsWith(`/${m[1]}.html`) ? m[1] : undefined;
}
/**
 * What a tool result adds to the turn's answer: what message_user said, or the line by which the App shows a saved
 * visual, which it shows in the answer and folds away elsewhere. Only message_user marks a session as one that answers
 * through it.
 */
export function answerText(name, details, isError, { apps = false } = {}) {
  const said = toUserText(name, details, isError), visual = apps && appOf(name, details, isError) ? undefined : visualOf(name, details, isError);
  const parts = [said, visual === undefined ? undefined : `::codex-inline-vis{file="${visual}.html"}`].filter(x => x !== undefined);
  return parts.length ? parts.join('\n\n') : undefined;
}
/** Whether a result's visual shows as an MCP App when the switch is on: one given by `details.mcpApp`. */
export const appOf = (name, details, isError) => details?.mcpApp !== undefined && visualOf(name, details, isError) !== undefined;
// Tools whose results show only in the answer; any other's shows its own item too, so its part of the answer has an ID of
// its own.
export const answerOnly = name => name === 'message_user' || name === 'visualize';
export const answerId = (name, toolCallId) => answerOnly(name) ? toolCallId : `${toolCallId}:visual`;
export const agentItem = (id, text = '', phase = null) => ({ type: 'agentMessage', id, text, phase, delivery: null, memoryCitation: null });

export function messageUserLoadout(messages = [], init) {
  let tools = init?.tools ? new Set(init.tools) : undefined, told = init?.told ?? false;
  const see = m => {
    if (m?.role === 'system' && (m.toolsAdded || m.toolsRemoved)) {
      tools ??= new Set();
      for (const t of m.toolsRemoved ?? []) tools.delete(t.name);
      for (const t of m.toolsAdded ?? []) tools.add(t.name);
    } else if (m?.role === 'toolResult' && toUserText(m.toolName, m.details, m.isError) !== undefined) told = true;
  };
  for (const m of messages) see(m);
  return { see, clone: () => messageUserLoadout([], { tools, told }), get capable() { return tools ? tools.has('message_user') : told; } };
}

export function boundedCache(maxEntries, maxBytes) {
  const entries = new Map();
  let bytes = 0;
  const del = k => { const e = entries.get(k); if (e) { bytes -= e.bytes; entries.delete(k); } };
  return {
    peek: k => entries.get(k)?.value,
    get(k, version) {
      const e = entries.get(k);
      if (!e) return;
      del(k);
      if (version !== undefined && e.version !== version) return;
      entries.set(k, e); bytes += e.bytes;
      return e.value;
    },
    set(k, version, value, size) {
      del(k);
      if (size > maxBytes) return;
      while (entries.size >= maxEntries || bytes + size > maxBytes) del(entries.keys().next().value);
      entries.set(k, { version, value, bytes: size }); bytes += size;
    },
    clear() { entries.clear(); bytes = 0; },
  };
}
