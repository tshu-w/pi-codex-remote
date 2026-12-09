import { platform } from 'node:os';
import { join, resolve } from 'node:path';
import { protocolMethods } from '../schema.mjs';
import { clampEffort, executionSettings, modelIdentity, modelKey, invalid, supportedEfforts } from '../codex.mjs';
import { offsetPage } from '../pages.mjs';
import { sessionSettings } from '../history.mjs';

export const configHandlers = {
  async 'initialize'(params, emit) {
    const optOut = params.capabilities?.optOutNotificationMethods ?? [];
    if (!Array.isArray(optOut) || !optOut.every(method => typeof method === 'string')) throw invalid('optOutNotificationMethods must be a string array.');
    this.notificationFilters.set(emit, new Set(optOut));
    if (!this.catalogReady) await this.discover();
    return { userAgent: `pi-codex-remote/${protocolMethods.version}`, codexHome: this.stateDir, platformFamily: 'unix', platformOs: platform() === 'darwin' ? 'macos' : platform() };
  },
  async 'account/read'() { return { account: null, requiresOpenaiAuth: false }; },
  async 'getAuthStatus'() { return { authMethod: null, authToken: null, requiresOpenaiAuth: false }; },
  async 'modelProvider/capabilities/read'() { return { imageGeneration: false, namespaceTools: false, webSearch: false }; },
  async 'config/read'(params) {
    const rpc = await this.settingsProbe(params.cwd ?? this.cwd);
    await rpc.refresh();
    return {
      config: {
        model: modelKey(rpc.state.model), model_provider: 'custom',
        model_reasoning_effort: rpc.state.thinkingLevel ?? null,
        personality: null,
        features: { personality: false },
        approval_policy: 'never', approvals_reviewer: 'user', sandbox_mode: 'danger-full-access',
        default_permissions: ':danger-full-access',
      },
      origins: {}, layers: params.includeLayers ? [] : null,
    };
  },
  // Validates model and effort defaults as Codex would write them, but keeps Pi's settings unchanged.
  async 'config/batchWrite'(params) {
    const filePath = join(this.stateDir, 'config.toml');
    const version = '0';
    if (!Array.isArray(params.edits)) throw invalid('edits must be an array.');
    if (params.filePath != null && (typeof params.filePath !== 'string' || !params.filePath || resolve(params.filePath) !== filePath)) throw invalid('Only the default config file is supported.');
    if (params.reloadUserConfig != null && typeof params.reloadUserConfig !== 'boolean') throw invalid('reloadUserConfig must be a boolean.');
    if (params.expectedVersion != null && params.expectedVersion !== version) throw invalid(`expectedVersion must be ${version} or omitted.`);
    const values = {};
    for (const edit of params.edits) {
      if (!['model', 'model_reasoning_effort'].includes(edit?.keyPath)) throw invalid(`Unsupported config key: ${String(edit?.keyPath).slice(0, 64)}`);
      if (!['replace', 'upsert'].includes(edit.mergeStrategy)) throw invalid('mergeStrategy must be replace or upsert.');
      if (!Object.hasOwn(edit, 'value') || (edit.value !== null && (typeof edit.value !== 'string' || !edit.value))) throw invalid(`${edit.keyPath} must be a non-empty string or null.`);
      values[edit.keyPath] = edit.value;
    }
    const effort = executionSettings({ effort: values.model_reasoning_effort });
    const identity = modelIdentity(values.model);
    if (!identity && effort == null) return { filePath, version, status: 'ok' };
    const rpc = await this.probeRpc();
    let model = rpc.state.model;
    if (identity) {
      const { models } = await rpc.request('get_available_models');
      model = models.find(each => each.provider === identity.provider && each.id === identity.modelId);
      if (!model) throw invalid('Requested model is unavailable in Pi. Choose an available model from model/list.');
    }
    if (effort != null && !supportedEfforts(model).includes(effort)) throw invalid('Requested reasoning effort is unavailable for the selected Pi model.');
    return { filePath, version, status: 'ok' };
  },
  async 'configRequirements/read'() {
    return { requirements: {
      allowedApprovalPolicies: ['never'], allowedApprovalsReviewers: ['user'],
      allowedSandboxModes: ['danger-full-access'],
      allowedPermissionProfiles: { ':danger-full-access': true }, defaultPermissions: ':danger-full-access',
    } };
  },
  async 'permissionProfile/list'(params) {
    return offsetPage([
      { id: ':danger-full-access', description: "Pi execution without a Codex sandbox, under Pi's own permission extensions.", allowed: true },
    ], params, 1);
  },
  async 'collaborationMode/list'() { return { data: [] }; },
  async 'plugin/installed'() { return { marketplaces: [], marketplaceLoadErrors: [] }; },
  async 'plugin/list'() { return { marketplaces: [], marketplaceLoadErrors: [], featuredPluginIds: [] }; },
  async 'hooks/list'() { return { data: [] }; },
  async 'app/list'() { return { data: [], nextCursor: null }; },
  async 'mcpServerStatus/list'() { return { data: [], nextCursor: null }; },
  async 'experimentalFeature/list'() { return { data: [], nextCursor: null }; },
  async 'skills/list'(params) {
    if (params.cwds != null && (!Array.isArray(params.cwds) || !params.cwds.every(cwd => typeof cwd === 'string'))) throw invalid('cwds must be a string array.');
    const data = await Promise.all((params.cwds?.length ? params.cwds : [this.cwd]).map(async value => {
      const cwd = resolve(value);
      const rpc = params.forceReload ? await this.sessions.open({ cwd, ephemeral: true }) : await this.probeRpc(cwd);
      try {
        const { commands } = await rpc.request('get_commands');
        const skills = commands.filter(command => command.source === 'skill').map(command => ({ name: command.name.replace(/^skill:/, ''), description: command.description, path: command.sourceInfo.path, scope: command.sourceInfo.scope === 'project' ? 'repo' : 'user', enabled: true }));
        return { cwd, skills, errors: [] };
      } finally { if (params.forceReload) await rpc.close(); }
    }));
    return { data };
  },
  async 'model/list'(params, emit) {
    const rpc = await this.probeRpc();
    const { models } = await rpc.request('get_available_models');
    const current = modelKey(rpc.state.model);
    const scoped = rpc.modelScope?.length ? new Set(rpc.modelScope.map(modelKey)) : null;
    if (scoped) {
      scoped.add(current);
      for (const [threadId, listeners] of this.subscribers) {
        if (!listeners.has(emit)) continue;
        const model = this.loaded.get(threadId)?.state.model ?? sessionSettings((await this.entries(threadId)).entries).model;
        if (model) scoped.add(modelKey(model));
      }
    }
    const visible = model => !scoped || scoped.has(modelKey(model));
    const visibleModels = models.filter(visible);
    const page = offsetPage(params.includeHidden ? [...visibleModels, ...models.filter(model => !visible(model))] : visibleModels, params, 100);
    return {
      data: page.data.map(model => {
        const key = modelKey(model);
        const efforts = supportedEfforts(model);
        const isDefault = key === current;
        return {
          id: key, model: key, displayName: model.name ?? model.id, description: model.provider,
          hidden: !visible(model), isDefault, inputModalities: model.input ?? ['text'],
          supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort, description: reasoningEffort })),
          // As pi-domo: the level Pi's settings give the model, else its default level, else medium, as far as the model goes.
          defaultReasoningEffort: isDefault ? rpc.state.thinkingLevel ?? 'off' : clampEffort(model, rpc.thinkingSettings?.modelThinkingLevels?.[`${model.provider}/${model.id}`] ?? rpc.thinkingSettings?.defaultThinkingLevel ?? 'medium'),
          additionalSpeedTiers: [], availabilityNux: null, defaultServiceTier: null, modelSpecialty: null,
          multiAgentVersion: null, serviceTiers: [], supportsPersonality: false, upgrade: null, upgradeInfo: null,
        };
      }),
      nextCursor: page.nextCursor,
    };
  },
};
