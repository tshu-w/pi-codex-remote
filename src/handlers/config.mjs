import { platform } from 'node:os';
import { join, resolve } from 'node:path';
import { protocolMethods } from '../schema.mjs';
import { clampEffort, executionSettings, modelIdentity, modelKey, invalid, selectModel, supportedEfforts } from '../codex.mjs';
import { offsetPage } from '../pages.mjs';
import { sessionSettings } from '../history.mjs';

const empty = {
  'account/read': { account: null, requiresOpenaiAuth: false },
  'getAuthStatus': { authMethod: null, authToken: null, requiresOpenaiAuth: false },
  'modelProvider/capabilities/read': { imageGeneration: false, namespaceTools: false, webSearch: false },
  'configRequirements/read': { requirements: { allowedApprovalPolicies: ['never'], allowedApprovalsReviewers: ['user'], allowedSandboxModes: ['danger-full-access'], allowedPermissionProfiles: { ':danger-full-access': true }, defaultPermissions: ':danger-full-access' } },
  'collaborationMode/list': { data: [] },
  'plugin/installed': { marketplaces: [], marketplaceLoadErrors: [] },
  'plugin/list': { marketplaces: [], marketplaceLoadErrors: [], featuredPluginIds: [] },
  'hooks/list': { data: [] },
  'app/list': { data: [], nextCursor: null },
  'mcpServerStatus/list': { data: [], nextCursor: null },
  'experimentalFeature/list': { data: [], nextCursor: null },
};

export const configHandlers = {
  ...Object.fromEntries(Object.entries(empty).map(([k, v]) => [k, async () => structuredClone(v)])),
  async 'initialize'(params, emit) {
    const optOut = params.capabilities?.optOutNotificationMethods ?? [];
    if (!Array.isArray(optOut) || !optOut.every(m => typeof m === 'string')) throw invalid('optOutNotificationMethods must be a string array.');
    this.notificationFilters.set(emit, new Set(optOut));
    if (!this.catalogReady) await this.discover();
    return { userAgent: `pi-codex-remote/${protocolMethods.version}`, codexHome: this.stateDir, platformFamily: 'unix', platformOs: platform() === 'darwin' ? 'macos' : platform() };
  },
  async 'config/read'(params) {
    const rpc = await this.settingsProbe(params.cwd ?? this.cwd);
    await rpc.refresh();
    return {
      config: { model: modelKey(rpc.state.model), model_provider: 'custom', model_reasoning_effort: rpc.state.thinkingLevel ?? null, personality: null, features: { personality: false }, approval_policy: 'never', approvals_reviewer: 'user', sandbox_mode: 'danger-full-access', default_permissions: ':danger-full-access' },
      origins: {}, layers: params.includeLayers ? [] : null,
    };
  },
  async 'config/batchWrite'(params) {
    const filePath = join(this.stateDir, 'config.toml'), version = '0';
    if (!Array.isArray(params.edits)) throw invalid('edits must be an array.');
    if (params.filePath != null && (typeof params.filePath !== 'string' || !params.filePath || resolve(params.filePath) !== filePath)) throw invalid('Only the default config file is supported.');
    if (params.reloadUserConfig != null && typeof params.reloadUserConfig !== 'boolean') throw invalid('reloadUserConfig must be a boolean.');
    if (params.expectedVersion != null && params.expectedVersion !== version) throw invalid(`expectedVersion must be ${version} or omitted.`);
    const values = {};
    for (const e of params.edits) {
      if (!['model', 'model_reasoning_effort'].includes(e?.keyPath)) throw invalid(`Unsupported config key: ${String(e?.keyPath).slice(0, 64)}`);
      if (!['replace', 'upsert'].includes(e.mergeStrategy)) throw invalid('mergeStrategy must be replace or upsert.');
      if (!Object.hasOwn(e, 'value') || (e.value !== null && (typeof e.value !== 'string' || !e.value))) throw invalid(`${e.keyPath} must be a non-empty string or null.`);
      values[e.keyPath] = e.value;
    }
    const effort = executionSettings({ effort: values.model_reasoning_effort }), identity = modelIdentity(values.model);
    if (!identity && effort == null) return { filePath, version, status: 'ok' };
    const rpc = await this.probeRpc();
    if (identity) await selectModel(rpc, identity, effort);
    else if (!supportedEfforts(rpc.state.model).includes(effort)) throw invalid('Requested reasoning effort is unavailable for the selected Pi model.');
    return { filePath, version, status: 'ok' };
  },
  async 'permissionProfile/list'(params) {
    return offsetPage([{ id: ':danger-full-access', description: "Pi execution without a Codex sandbox, under Pi's own permission extensions.", allowed: true }], params, 1);
  },
  async 'skills/list'(params) {
    if (params.cwds != null && (!Array.isArray(params.cwds) || !params.cwds.every(c => typeof c === 'string'))) throw invalid('cwds must be a string array.');
    return { data: await Promise.all((params.cwds?.length ? params.cwds : [this.cwd]).map(async value => {
      const cwd = resolve(value), rpc = params.forceReload ? await this.sessions.open({ cwd, ephemeral: true }) : await this.probeRpc(cwd);
      try {
        const { commands } = await rpc.request('get_commands');
        return { cwd, errors: [], skills: commands.filter(c => c.source === 'skill').map(c => ({ name: c.name.replace(/^skill:/, ''), description: c.description, path: c.sourceInfo.path, scope: c.sourceInfo.scope === 'project' ? 'repo' : 'user', enabled: true })) };
      } finally { if (params.forceReload) await rpc.close(); }
    })) };
  },
  async 'model/list'(params, emit) {
    const rpc = await this.probeRpc(), { models } = await rpc.request('get_available_models'), current = modelKey(rpc.state.model);
    const scoped = rpc.modelScope?.length ? new Set(rpc.modelScope.map(modelKey)) : null;
    if (scoped) {
      scoped.add(current);
      for (const [id, listeners] of this.subscribers) {
        if (!listeners.has(emit)) continue;
        const m = this.loaded.get(id)?.state.model ?? sessionSettings((await this.entries(id)).entries).model;
        if (m) scoped.add(modelKey(m));
      }
    }
    const visible = m => !scoped || scoped.has(modelKey(m)), vis = models.filter(visible);
    const page = offsetPage(params.includeHidden ? [...vis, ...models.filter(m => !visible(m))] : vis, params, 100);
    return {
      data: page.data.map(m => {
        const key = modelKey(m), isDefault = key === current;
        return {
          id: key, model: key, displayName: m.name ?? m.id, description: m.provider, hidden: !visible(m), isDefault,
          inputModalities: m.input ?? ['text'], supportedReasoningEfforts: supportedEfforts(m).map(r => ({ reasoningEffort: r, description: r })),
          defaultReasoningEffort: isDefault ? rpc.state.thinkingLevel ?? 'off' : clampEffort(m, rpc.thinkingSettings?.modelThinkingLevels?.[`${m.provider}/${m.id}`] ?? rpc.thinkingSettings?.defaultThinkingLevel ?? 'medium'),
          additionalSpeedTiers: [], availabilityNux: null, defaultServiceTier: null, modelSpecialty: null, multiAgentVersion: null, serviceTiers: [], supportsPersonality: false, upgrade: null, upgradeInfo: null,
        };
      }),
      nextCursor: page.nextCursor,
    };
  },
};
