import { randomUUID } from 'node:crypto';
import { commandOutputDelta, noticeItems, toolItem, updateToolItem } from '../items.mjs';
import { seconds, invalid, invalidRequest, applyEffort, workspaceSettings, executionSettings, providerSettings, modelIdentity, inputPrompt, agentItem, textPhase, completedTextPhase, messageUserLoadout, quietTurn, skippedAnswer, toldSoFar, toUserText } from '../codex.mjs';
import { summaryAnswers, turnView } from '../pages.mjs';
import { activeBranch, runningAgents, sessionAgents } from '../history.mjs';

export const turnsHandlers = {
  async 'turn/start'(params, emit) { return { turn: await this.startTurn(params, emit) }; },
  async 'turn/steer'(params, emit) {
    if (typeof params.expectedTurnId !== 'string') throw invalid('expectedTurnId must be a string.');
    if (!params.expectedTurnId) throw invalidRequest('expectedTurnId must not be empty');
    const active = this.active.get(params.threadId);
    if (!active || active.interrupted || active.finishing) throw invalidRequest('no active turn to steer');
    if (active.turn.id !== params.expectedTurnId) throw invalidRequest(`expected active turn id \`${params.expectedTurnId}\` but found \`${active.turn.id}\``);
    if (active.kind === 'compaction') {
      const message = 'cannot steer a compact turn';
      throw invalidRequest(message, { misalignment: null, message, codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } }, additionalDetails: null });
    }
    if (active.kind) throw invalidRequest('no active turn to steer');
    this.subscribe(params.threadId, emit);
    const prompt = inputPrompt(params.input, this.attachments, emit);
    if (prompt.images?.length && !active.rpc.state.model?.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
    const user = { clientId: params.clientUserMessageId ?? null, steer: true };
    // Pi may take the steer in the next turn, after an Agent message split the turn.
    const drop = () => { for (let turn = active; turn; turn = turn.next) if (turn.users.includes(user)) turn.users.splice(turn.users.indexOf(user), 1); };
    const steering = active.inputs.then(async () => {
      if (!await active.acceptance) throw invalid('The initial prompt was not accepted.');
      if (active.interrupted || active.finished || active.split) throw invalidRequest('no active turn to steer');
      active.users.push(user);
      try {
        // A Pi that is settling, as its extensions finish, would keep a steer queued until another run; a prompt
        // starts the run it waits for once Pi settles.
        await active.rpc.refresh();
        // An extension command, which a steer refuses, stays a steer.
        const command = prompt.message.startsWith('/') ? prompt.message.slice(1).split(' ')[0] : undefined;
        const extension = command !== undefined && (await active.rpc.request('get_commands')).commands.some(each => each.source === 'extension' && each.name === command);
        const response = active.rpc.state.isStreaming || extension ? await active.rpc.request('steer', prompt) : await active.rpc.request('prompt', { ...prompt, streamingBehavior: 'steer' });
        if (response?.disposition === 'handled' && active.imageRejection) {
          const message = active.imageRejection;
          active.imageRejection = undefined;
          throw invalid(message);
        }
        if (response?.disposition === 'queued') {
          await active.rpc.refresh();
          // Pi's queue may also hold terminal input, so it is never cleared.
          if (!active.rpc.state.isStreaming && active.rpc.state.pendingMessageCount > 0 && !active.interrupted) {
            const message = 'Pi settled before steering input could be consumed. It stays queued in Pi for the next turn.';
            active.error = active.error ? `${active.error} ${message}` : message;
            throw invalid(message);
          }
        }
        if (response?.disposition === 'handled') drop();
      } catch (error) {
        drop();
        throw error;
      }
    });
    active.inputs = steering.catch(() => {});
    await steering;
    return { turnId: active.turn.id };
  },
  async 'thread/shellCommand'(params, emit) {
    const { threadId, command } = params;
    if (typeof command !== 'string' || !command.trim()) throw invalid('command must be a non-empty string.');
    const timeoutMs = params.timeoutMs ?? 3_600_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw invalid('timeoutMs must be a non-negative integer.');
    const rpc = this.meta.owned?.[threadId] ? await this.rpc(threadId) : await this.takeover(params, null, {});
    const joined = this.active.get(threadId);
    if (joined?.kind) throw invalid('Wait for the current compaction or shell command to finish.');
    this.subscribe(threadId, emit);
    const active = joined ?? this.startOperationTurn(rpc, 'shell');
    const item = this.startItem(active, {
      type: 'commandExecution', id: randomUUID(), command, cwd: rpc.cwd, commandActions: [], aggregatedOutput: null,
      durationMs: null, exitCode: null, pluginId: null, processId: null, scriptPath: null, source: 'userShell', status: 'inProgress',
    });
    (active.shells ??= []).push(item);
    const running = this.runShell(active, item, timeoutMs, !joined);
    active.inputs = active.inputs.then(() => running).catch(() => {});
    if (!joined) void running.then(() => this.finish(active)).catch(error => {
      active.error = error.message;
      this.finishNotification(active);
    });
    return {};
  },
  async 'turn/interrupt'(params) {
    if (typeof params.turnId !== 'string') throw invalid('turnId must be a string.');
    const active = this.active.get(params.threadId);
    if (!params.turnId) {
      if (!active) {
        if (!this.loaded.has(params.threadId)) throw invalidRequest('no active turn to interrupt');
        await this.queuePause(params.threadId);
        return {};
      }
    } else {
      if (!active) throw invalidRequest('no active turn to interrupt');
      if (active.turn.id !== params.turnId) throw invalidRequest(`expected active turn id ${params.turnId} but found ${active.turn.id}`);
    }
    await this.queuePause(params.threadId);
    active.interrupted = true;
    active.stopping ||= (async () => {
      await active.acceptance;
      await active.inputs;
      if (active.shells?.length) await active.rpc.request('abort_bash');
      await active.rpc.request('abort');
    })();
    await active.stopping;
    return {};
  },
};

export const turnsMethods = {
  async startTurn(params, emit, { turnId = randomUUID() } = {}) {
    params = { ...params, additionalContext: undefined };
    const collaboration = params.collaborationMode;
    if (collaboration != null) {
      const settings = collaboration.settings;
      if (collaboration.mode !== 'default' || !settings || typeof settings !== 'object' || Array.isArray(settings)
        || settings.developer_instructions != null) throw invalid('Only default collaborationMode without developer instructions is supported.');
      if (Object.keys(collaboration).some(key => !['mode', 'settings'].includes(key))
        || Object.keys(settings).some(key => !['model', 'reasoning_effort', 'developer_instructions'].includes(key))) throw invalid('Unknown collaborationMode settings are unsupported.');
      for (const model of [settings.model, params.model]) if (model != null && (typeof model !== 'string' || !model)) throw invalid('collaborationMode requires a provider-qualified Pi model.');
      if (settings.model != null && params.model != null && JSON.stringify(modelIdentity(params.model)) !== JSON.stringify(modelIdentity(settings.model))) throw invalid('collaborationMode model conflicts with the requested model.');
      const efforts = [params.reasoningEffort, params.effort, params.config?.model_reasoning_effort, settings.reasoning_effort]
        .filter(value => value != null).map(value => value === 'none' ? 'off' : value);
      if (new Set(efforts).size > 1) throw invalid('collaborationMode reasoning effort conflicts with the requested effort.');
      params = { ...params, model: settings.model ?? params.model, effort: settings.reasoning_effort ?? params.effort, collaborationMode: undefined };
    }
    const effort = executionSettings(params);
    const prompt = inputPrompt(params.input, this.attachments, emit);
    if (params.model) modelIdentity(params.model);
    if (emit) this.subscribe(params.threadId, emit);
    if (this.active.has(params.threadId)) throw invalid('Thread is already running. Use turn/steer.');
    const external = !this.meta.owned?.[params.threadId];
    const rpc = external ? await this.takeover(params, effort, prompt) : await this.rpc(params.threadId);
    workspaceSettings(params, rpc.cwd);
    providerSettings(params, rpc);
    if (!external) {
      if (params.model) await rpc.request('set_model', modelIdentity(params.model));
      await applyEffort(rpc, effort);
    }
    if (prompt.images?.length && !rpc.state.model?.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
    if (this.active.has(params.threadId)) throw invalid('Thread is already running. Use turn/steer.');
    const active = { rpc, turn: { id: turnId, items: [], status: 'inProgress', error: null, startedAt: seconds(Date.now()), completedAt: null, durationMs: null, itemsView: 'full' }, messageIndex: -1, blocks: new Map(), tools: new Map(), messages: [], users: [{ clientId: params.clientUserMessageId ?? null }], completed: new Set(), startedAt: Date.now() };
    active.acceptance = new Promise(resolve => { active.accept = resolve; });
    active.inputs = Promise.resolve();
    this.active.set(params.threadId, active);
    this.turnHolds.get(params.threadId)?.turns.push({ id: turnId });
    try {
      const { entries } = await this.rpcEntries(rpc);
      this.rememberAgents(rpc, entries);
      active.priorEntries = new Set(entries.map(entry => entry.id));
      this.notify(rpc.id, 'thread/status/changed', { threadId: rpc.id, status: { type: 'active', activeFlags: [] } });
      this.notify(rpc.id, 'turn/started', { threadId: rpc.id, turn: { ...active.turn, items: [], itemsView: 'notLoaded' } });
      const response = active.interrupted ? { disposition: 'handled' } : await rpc.request('prompt', prompt);
      if (response?.disposition === 'handled' && active.imageRejection) throw invalid(active.imageRejection);
      active.accept(true);
      if (response?.disposition === 'handled') await this.finish(active);
      else if (!active.finished) {
        const { entries } = await this.rpcEntries(rpc);
        this.recordUsers(active, entries);
        await this.saveMetadata();
      }
      return structuredClone(turnView(active.turn, 'notLoaded'));
    } catch (error) {
      active.accept(false);
      active.error = error.message;
      if (rpc.failure) { await rpc.close(); this.finishNotification(active); }
      else if (active.priorEntries) await this.finish(active);
      else this.finishNotification(active);
      throw error;
    }
  },

  // Pi's entries only grow while its session stays the same, so each read asks for those after the last one known.
  // Reads of one Pi are serialized, so each extends the entries the previous one returned.
  // A text's phase while it streams: commentary in a session that answers through message_user.
  textPhase(rpc, block) {
    return rpc.loadout?.capable ? 'commentary' : textPhase(block);
  },

  rpcEntries(rpc) {
    const read = (this.entryReads.get(rpc) ?? Promise.resolve()).catch(() => {}).then(async () => {
      // Tools a run records while the entries are read are newer than them.
      const events = rpc.loadoutEvents;
      const install = entries => { if (rpc.loadoutEvents === events) rpc.loadout = messageUserLoadout(entries.map(entry => entry.type === 'message' ? entry.message : undefined)); };
      const known = rpc.knownEntries;
      const since = known?.at(-1)?.id;
      const tail = since === undefined ? undefined : await rpc.request('get_entries', { since }).catch(error => {
        // A switched session or another branch file no longer has it.
        if (/Entry not found/.test(error.message)) return undefined;
        throw error;
      });
      if (!tail) {
        const result = await rpc.request('get_entries');
        rpc.knownEntries = result.entries;
        install(activeBranch(result.entries, result.leafId));
        return result;
      }
      const result = { entries: tail.entries.length ? known.concat(tail.entries) : known, leafId: tail.leafId };
      rpc.messageEndsAt.set(result, rpc.messageEndsAt.get(tail));
      rpc.knownEntries = result.entries;
      install(activeBranch(result.entries, result.leafId));
      return result;
    });
    this.entryReads.set(rpc, read);
    return read;
  },

  rememberAgents(rpc, entries) {
    rpc.agents = [...new Map([...rpc.agents ?? [], ...sessionAgents(entries)].map(agent => [agent.id, agent])).values()];
    this.setRunningAgents(rpc.id, runningAgents(entries));
  },

  setRunningAgents(ownerId, running) {
    const previous = this.runningAgents.get(ownerId) ?? new Set();
    this.runningAgents.set(ownerId, running);
    for (const threadId of new Set([...previous, ...running])) {
      if (previous.has(threadId) !== running.has(threadId)) this.notify(null, 'thread/status/changed', { threadId, status: this.threadStatus(threadId) });
    }
  },

  threadStatus(threadId) {
    if (this.active.has(threadId) || [...this.runningAgents].some(([owner, running]) => running.has(threadId) && this.loaded.has(owner))) return { type: 'active', activeFlags: [] };
    return { type: this.loaded.has(threadId) ? 'idle' : 'notLoaded' };
  },

  reconcileEntries(active, entries) {
    if (!active.priorEntries) return false;
    let changed = false;
    const map = (id, value) => {
      if (JSON.stringify(this.meta.entries[id]) === JSON.stringify(value)) return;
      this.meta.entries[id] = value;
      changed = true;
    };
    let userIndex = 0;
    let messageIndex = 0;
    let shellIndex = 0;
    let noticeIndex = 0;
    for (const entry of entries) {
      if (active.priorEntries.has(entry.id)) continue;
      if (entry.type === 'custom_message' && entry.display) {
        const notice = active.notices?.[noticeIndex++];
        if (notice) map(entry.id, { itemId: notice.id, turnId: active.storedTurnId ?? active.turn.id });
        for (const id of notice?.ids ?? []) if (id !== notice.id) map(entry.id + id.slice(notice.id.length), { itemId: id });
      }
      if (entry.type !== 'message') continue;
      if (entry.message.role === 'user') {
        const user = active.users[userIndex] ??= { clientId: null };
        userIndex++;
        user.itemId ??= entry.id;
        // A joined turn keeps the ID it was stored with, whatever ID it has on the wire.
        map(entry.id, { turnId: active.storedTurnId ?? active.turn.id, clientId: user.clientId, itemId: user.itemId, ...(user.steer ? { steer: true } : {}) });
      }
      else if (entry.message.role === 'assistant') {
        for (const [index, item] of active.messages[messageIndex++] ?? []) map(`${entry.id}:${index}`, { itemId: item.id });
      } else if (entry.message.role === 'bashExecution') {
        const shell = active.shells?.[shellIndex++];
        if (shell) map(entry.id, active.kind === 'shell' ? { itemId: shell.id, turnId: active.storedTurnId ?? active.turn.id } : { itemId: shell.id });
      }
    }
    return changed;
  },

  recordUsers(active, entries) {
    this.reconcileEntries(active, entries);
    for (const entry of entries) {
      if (active.priorEntries?.has(entry.id) || entry.type !== 'message' || entry.message.role !== 'user') continue;
      const mapping = this.meta.entries[entry.id];
      if (active.completed.has(mapping.itemId)) continue;
      const item = this.history.projectTurns([entry], { senderThreadId: active.rpc.id })[0].items[0];
      item.id = mapping.itemId;
      item.clientId = mapping.clientId;
      this.completeItem(active, this.startItem(active, item));
    }
  },

  startItem(active, item) {
    active.turn.items.push(item);
    this.notify(active.rpc.id, 'item/started', { threadId: active.rpc.id, turnId: active.turn.id, item, startedAtMs: Date.now() });
    return item;
  },

  completeItem(active, item) {
    if (active.completed.has(item.id)) return;
    active.completed.add(item.id);
    this.notify(active.rpc.id, 'item/completed', { threadId: active.rpc.id, turnId: active.turn.id, item, completedAtMs: Date.now() });
  },

  startOperationTurn(rpc, kind, turnId = randomUUID()) {
    const active = {
      kind, rpc,
      turn: { id: turnId, items: [], itemsView: 'full', status: 'inProgress', error: null, startedAt: seconds(Date.now()), completedAt: null, durationMs: null },
      tools: new Map(), blocks: new Map(), messages: [], users: [], completed: new Set(),
      startedAt: Date.now(), acceptance: Promise.resolve(true), inputs: Promise.resolve(),
    };
    this.active.set(rpc.id, active);
    this.turnHolds.get(rpc.id)?.turns.push({ id: turnId });
    this.notify(rpc.id, 'thread/status/changed', { threadId: rpc.id, status: { type: 'active', activeFlags: [] } });
    this.notify(rpc.id, 'turn/started', { threadId: rpc.id, turn: { ...active.turn, items: [], itemsView: 'notLoaded' } });
    return active;
  },

  startExternalTurn(rpc, ended = 0) {
    const active = this.startOperationTurn(rpc);
    Object.assign(active, { external: true, messageIndex: -1 });
    this.readPriorEntries(active, ended);
    return active;
  },

  // The entries before a turn Pi started: all but the last `ended` messages and those written since.
  readPriorEntries(active, ended) {
    const { rpc } = active;
    const started = rpc.messageEnds - ended;
    active.inputs = this.rpcEntries(rpc).then(snapshot => {
      this.rememberAgents(rpc, snapshot.entries);
      const written = rpc.messageEndsAt.get(snapshot) - started;
      const messages = snapshot.entries.filter(entry => ['message', 'custom_message'].includes(entry.type));
      const own = new Set(messages.slice(messages.length - written).map(entry => entry.id));
      // A compaction turn's own compaction may end before this read returns; mapCompaction matches it by its result.
      active.priorEntries = new Set(snapshot.entries.filter(entry => !own.has(entry.id) && !(active.kind === 'compaction' && entry.type === 'compaction')).map(entry => entry.id));
    }, error => { active.error = error.message; });
  },

  async joinExternalTurn(rpc) {
    if (!this.sessions.hosted || !rpc.state.isStreaming || this.active.has(rpc.id)) return;
    const { entries, leafId } = await this.rpcEntries(rpc);
    this.rememberAgents(rpc, entries);
    if (!rpc.state.isStreaming || this.active.has(rpc.id)) return;
    const history = this.history.projectHistory(entries, { leafId, entryMappings: this.meta.entries });
    const projected = history.turns;
    const native = projected.at(-1);
    const first = native ? entries.findIndex(entry => entry.id === native.id) : entries.length;
    // Its ID as Protocol.turns gives it: input Pi took after an answer starts a turn of its own.
    const mapped = turn => this.meta.entries[turn.id]?.turnId ?? turn.id;
    let turnId, lastMapped;
    for (const turn of projected) {
      turnId = mapped(turn) !== lastMapped ? mapped(turn) : history.answers.has(turn.id) ? turn.id : turnId;
      lastMapped = mapped(turn);
    }
    const active = this.startOperationTurn(rpc, undefined, native ? turnId : undefined);
    if (native) active.storedTurnId = mapped(native);
    Object.assign(active, { external: true, priorEntries: new Set(entries.slice(0, first).map(entry => entry.id)) });
    for (const entry of entries.slice(first)) {
      const mapping = this.meta.entries[entry.id];
      if (entry.message?.role === 'user') {
        const user = { clientId: mapping?.clientId ?? null, itemId: mapping?.itemId ?? entry.id, steer: mapping?.steer };
        active.users.push(user);
        active.completed.add(user.itemId);
      }
      if (entry.message?.role === 'assistant') active.messages.push(new Map());
      if (entry.type === 'custom_message' && entry.display) (active.notices ??= []).push({ id: mapping?.itemId ?? entry.id });
    }
    // What the turn already said to the user, its answers in its branch, which the next shows too.
    const said = new Set(entries.flatMap(entry => entry.message?.role === 'toolResult' && toUserText(entry.message.toolName, entry.message.details, entry.message.isError) !== undefined ? [entry.message.toolCallId] : []));
    // Of each part of the turn, as a Codex steer after its answer splits it in history.
    const parts = native ? [native] : [];
    const turnOf = turn => this.meta.entries[turn.id]?.turnId ?? turn.id;
    for (let index = projected.length - 2; index >= 0 && this.meta.entries[parts[0].id]?.steer && turnOf(projected[index]) === turnOf(parts[0]); index--) parts.unshift(projected[index]);
    // What it wrote before, which decides how it ends.
    active.joinedItems = parts.flatMap(turn => turn.items);
    for (const item of parts.flatMap(turn => turn.items).filter(item => item.type === 'agentMessage' && said.has(item.id))) {
      active.turn.items.push(item);
      active.completed.add(item.id);
      active.told = item.text;
    }
    active.observedUsers = active.users.length;
    active.messageIndex = active.messages.length - 1;
    const answer = entries.slice(first).findLast(entry => entry.message?.role === 'assistant');
    active.answered = Boolean(answer) && !['toolUse', 'pending'].includes(answer.message.stopReason);
    // As history recorded it when the reply ended.
    active.quiet = native ? history.quiet.get(native) : false;
  },

  // Ends a turn whose run goes on, and continues the run in a new turn from the input that just arrived.
  // The ended turn completes once its inputs, such as an Agent card's read, land; until then the client gets
  // none of the new turn's notifications.
  nextTurn(active) {
    const users = active.users.splice(active.observedUsers ?? 0);
    const { id } = active.rpc;
    // Only this completes the turn now, and no steer still waiting for its inputs reaches Pi.
    active.split = true;
    if (!this.turnHolds.has(id)) this.turnHolds.set(id, { turns: [{ id: active.turn.id }], pending: [] });
    void (async () => {
      try {
        let inputs;
        do {
          inputs = active.inputs;
          await inputs;
        } while (inputs !== active.inputs);
      } catch (error) { active.error = error.message; }
      this.finishNotification(active, true);
    })();
    const next = this.startExternalTurn(active.rpc, 1);
    Object.assign(next, { users, external: active.external });
    active.next = next;
    // The entries before the new turn's are the ended turn's; steers still sent may land in the new turn.
    next.inputs = Promise.all([next.inputs, active.inputs]).then(async () => {
      if (!active.priorEntries || !next.priorEntries) return;
      const { entries } = await this.rpcEntries(active.rpc);
      this.reconcileEntries(active, entries.filter(entry => next.priorEntries.has(entry.id)));
      await this.saveMetadata();
    }).catch(error => { next.error = error.message; });
    return next;
  },

  // A host that stops is reopened by pi-agents: its turn ends without events, and only pending requests fail.
  reconcileTurn(active) {
    if (!this.sessions.hosted || active.kind || active.finishing || active.finished || active.rpc.pending.size) return;
    void this.finish(active).catch(error => {
      active.error = error.message;
      this.finishNotification(active);
    });
  },

  // Pi RPC `bash` is the `!command` path: it runs user_bash hooks and records the output in context.
  async runShell(active, item, timeoutMs, ownsTurn) {
    const { rpc } = active;
    const id = `shell-${item.id}`;
    const started = Date.now();
    if (ownsTurn) active.priorEntries = new Set((await this.rpcEntries(rpc)).entries.map(entry => entry.id));
    const unsubscribe = rpc.onEvent(event => {
      if (event.type !== 'bash_execution_update' || event.id !== id) return;
      item.aggregatedOutput = (item.aggregatedOutput ?? '') + event.delta;
      this.notify(rpc.id, 'item/commandExecution/outputDelta', { threadId: rpc.id, turnId: active.turn.id, itemId: item.id, delta: event.delta });
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; void rpc.request('abort_bash').catch(() => {}); }, timeoutMs);
    try {
      const result = await rpc.request('bash', { id, command: item.command }, { timeoutMs: timeoutMs + 30_000 });
      item.aggregatedOutput = result.output;
      item.exitCode = timedOut || result.cancelled ? -1 : result.exitCode;
      item.status = item.exitCode === 0 ? 'completed' : 'failed';
    } catch (error) {
      item.exitCode = -1;
      item.status = 'failed';
      if (ownsTurn) active.error = error.message;
    } finally {
      clearTimeout(timer);
      unsubscribe();
      item.durationMs = Date.now() - started;
    }
    this.completeItem(active, item);
  },

  mapCompaction(active, item, result, entries) {
    if (Object.values(this.meta.entries).some(value => value.itemId === item.id)) return false;
    // The latest match: an older compaction with the same result may be unmapped, and a compaction turn does not count it as prior.
    const entry = entries.findLast(entry => entry.type === 'compaction' && !active.priorEntries?.has(entry.id) && !this.meta.entries[entry.id]?.itemId && entry.summary === result.summary && entry.firstKeptEntryId === result.firstKeptEntryId);
    if (!entry) return false;
    this.meta.entries[entry.id] = {
      itemId: item.id, turnId: active.storedTurnId ?? active.turn.id,
      ...(active.kind === 'compaction' ? { compactionTurn: true } : {}),
    };
    return true;
  },

  async persistCompaction(active, item, result) {
    const { entries } = await this.rpcEntries(active.rpc);
    this.mapCompaction(active, item, result, entries);
    if (!Object.values(this.meta.entries).some(value => value.itemId === item.id)) throw new Error('Completed Pi compaction has no new persisted entry.');
    await this.saveMetadata();
  },

  event(rpc, event) {
    let active = this.active.get(rpc.id);
    if (event.type === 'thinking_level_changed') {
      void this.refreshThreadSettings(rpc.id).catch(error => process.emitWarning(error));
      return;
    }
    if (event.type === 'extension_ui_request' && event.method === 'notify' && event.notifyType === 'error' && event.message?.startsWith('Codex Remote rejected image:')) {
      if (active) active.imageRejection = event.message;
      return;
    }
    if (event.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(event.method)) {
      void rpc.send({ type: 'extension_ui_response', id: event.id, cancelled: true }).catch(error => {
        if (active) { active.error = error.message; this.finishNotification(active); }
      });
      if (active) this.notify(rpc.id, 'warning', { threadId: rpc.id, message: `Pi dialog cancelled: ${event.title ?? event.method}. Codex Remote dialog approvals are not supported.` });
      return;
    }
    // The tools a run records as it starts.
    if (event.type === 'message_end' && event.message.role === 'system') {
      (rpc.loadout ??= messageUserLoadout()).see(event.message);
      rpc.loadoutEvents = (rpc.loadoutEvents ?? 0) + 1;
    }
    if (event.type === 'process_exit') {
      this.loaded.delete(rpc.id);
      this.setRunningAgents(rpc.id, new Set());
    }
    if ((event.type === 'tool_execution_end' && event.toolName === 'agent') || (event.type === 'message_end' && event.message.customType === 'pi-agents')) {
      void this.rpcEntries(rpc).then(({ entries }) => { if (this.loaded.get(rpc.id) === rpc) this.rememberAgents(rpc, entries); }, () => {});
    }
    if (event.type === 'request_failed') {
      if (active) this.reconcileTurn(active);
      return;
    }
    if (event.type === 'agent_start' && !active) {
      this.startExternalTurn(rpc);
      return;
    }
    if (event.type === 'compaction_start') {
      let operation = active;
      if (!operation) {
        operation = this.startOperationTurn(rpc, 'compaction');
        this.readPriorEntries(operation, 0);
      }
      operation.compactionItem = this.startItem(operation, { type: 'contextCompaction', id: randomUUID() });
      return;
    }
    // An idle Pi appends a visible notice without a run, e.g. an extension command's result after the turn settled.
    if (event.type === 'message_end' && !active && event.message.role === 'custom' && event.message.display && noticeItems('', event.message).length) active = this.startExternalTurn(rpc, 1);
    if (!active) return;
    // Input Pi takes after an answer, e.g. an Agent's result or a queued message, starts a new turn as its history shows.
    // A Codex steer stays in the turn turn/steer returned.
    if (active.answered && !active.kind && event.type === 'message_end') {
      if (event.message.role === 'user' && active.users[active.observedUsers ?? 0]?.steer) active.answered = active.quiet = false;
      else if (event.message.role === 'user' || (event.message.role === 'custom' && event.message.display)) active = this.nextTurn(active);
    }
    if (event.type === 'entry_appended' && event.entry.type === 'compaction') {
      const { entry } = event;
      if (active.completed.has(entry.id)) return;
      this.meta.entries[entry.id] = { itemId: entry.id, turnId: active.storedTurnId ?? active.turn.id };
      this.completeItem(active, this.startItem(active, { type: 'contextCompaction', id: entry.id }));
      return;
    }
    if (event.type === 'compaction_end') {
      const item = active.compactionItem;
      active.compactionItem = undefined;
      if (event.result && !event.aborted && !event.errorMessage && item) {
        (active.compactionMappings ??= []).push({ item, result: event.result });
        this.completeItem(active, item);
        active.inputs = (active.inputs ?? Promise.resolve()).then(() => this.persistCompaction(active, item, event.result));
        active.inputs = active.inputs.catch(error => {
          active.error = error.message;
          this.notify(rpc.id, 'error', { threadId: rpc.id, turnId: active.turn.id, willRetry: false, error: { message: error.message, codexErrorInfo: null, additionalDetails: null } });
        });
      } else {
        if (active.kind === 'compaction') {
          active.interrupted ||= event.aborted;
          active.error = event.errorMessage ?? (event.aborted ? undefined : 'Pi compaction did not produce a result.');
        }
        if (event.errorMessage) {
          active.compactionErrorReported = true;
          this.notify(rpc.id, 'error', { threadId: rpc.id, turnId: active.turn.id, willRetry: Boolean(event.willRetry), error: { message: event.errorMessage, codexErrorInfo: null, additionalDetails: null } });
        }
      }
      if (active.kind === 'compaction' || active.finishAfterCompaction) void this.finish(active).catch(error => {
        active.error = error.message;
        this.finishNotification(active);
      });
      return;
    }
    const assistant = event.type === 'message_update' || (['message_start', 'message_end'].includes(event.type) && event.message.role === 'assistant');
    if (assistant && (event.type === 'message_start' || !active.inMessage)) {
      active.messageIndex++;
      active.blocks = new Map();
    }
    if (assistant) active.inMessage = event.type !== 'message_end';
    if (event.type === 'message_end' && event.message.role === 'user') {
      const index = active.observedUsers ?? 0;
      active.observedUsers = index + 1;
      const user = active.users[index] ??= { clientId: null };
      user.itemId ??= randomUUID();
      if (active.completed.has(user.itemId)) return;
      const item = this.history.projectTurns([{ type: 'message', id: user.itemId, timestamp: new Date().toISOString(), message: event.message }], { senderThreadId: rpc.id })[0].items[0];
      item.clientId = user.clientId;
      this.completeItem(active, this.startItem(active, item));
    } else if (event.type === 'message_end' && event.message.role === 'custom' && event.message.display) {
      const id = randomUUID();
      const notice = { id, ids: [id, ...Array.from({ length: (event.message.details?.results?.length ?? 0) - 1 }, (_, index) => `${id}:${index + 1}`)] };
      (active.notices ??= []).push(notice);
      const show = () => {
        const items = noticeItems(id, event.message, { cwd: rpc.cwd, agents: rpc.agents });
        for (const item of items) this.completeItem(active, this.startItem(active, item));
      };
      if (noticeItems('', event.message, { agents: rpc.agents })[0]?.type !== 'agentMessage' || !event.message.details?.results?.length) show();
      else active.inputs = active.inputs.then(() => this.rpcEntries(rpc)).then(({ entries }) => this.rememberAgents(rpc, entries), () => {}).then(show);
      if (active.external && !rpc.state.isStreaming) void this.finish(active).catch(error => {
        active.error = error.message;
        this.finishNotification(active);
      });
    } else if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      const thinking = update.type.startsWith('thinking_');
      if (!thinking && !update.type.startsWith('text_')) return;
      let item = active.blocks.get(update.contentIndex);
      if (!item) {
        const id = `${active.turn.id}:assistant:${Math.max(0, active.messageIndex)}:${update.contentIndex}`;
        item = this.startItem(active, thinking ? { type: 'reasoning', id, content: [], summary: [''] } : agentItem(id, '', this.textPhase(rpc, update.partial?.content?.[update.contentIndex])));
        active.blocks.set(update.contentIndex, item);
      }
      if (!thinking) item.phase = this.textPhase(rpc, update.partial?.content?.[update.contentIndex]);
      if (update.type.endsWith('_delta')) {
        if (thinking) item.summary[0] += update.delta;
        else item.text += update.delta;
        this.notify(rpc.id, thinking ? 'item/reasoning/summaryTextDelta' : 'item/agentMessage/delta', { threadId: rpc.id, turnId: active.turn.id, itemId: item.id, delta: update.delta, ...(thinking ? { summaryIndex: 0 } : {}) });
      } else if (update.type.endsWith('_end')) {
        if (thinking) item.summary[0] = update.content;
        else item.text = update.content;
      }
    } else if (event.type === 'message_end' && event.message.role === 'assistant') {
      const message = event.message;
      const lastText = (message.content ?? []).findLastIndex(content => content.type === 'text');
      for (const [index, content] of (message.content ?? []).entries()) {
        if (content.type !== 'text' && content.type !== 'thinking') continue;
        let item = active.blocks.get(index);
        if (!item) {
          const id = `${active.turn.id}:assistant:${Math.max(0, active.messageIndex)}:${index}`;
          item = this.startItem(active, content.type === 'text' ? agentItem(id, '', this.textPhase(rpc, content)) : { type: 'reasoning', id, content: [], summary: [''] });
          active.blocks.set(index, item);
        }
        if (content.type === 'text') {
          item.text = content.text;
          // After what the turn said to the user through message_user, the rest of its text is commentary.
          item.phase = rpc.loadout?.capable ? 'commentary' : completedTextPhase(message, index, lastText);
        }
        else item.summary[0] = content.thinking;
        this.completeItem(active, item);
      }
      active.messages.push(new Map(active.blocks));
      active.answered = !['toolUse', 'pending'].includes(message.stopReason);
      // Whether it answered in a session that speaks through message_user then, as history records it.
      active.quiet = message.stopReason === 'stop' && rpc.loadout?.capable;
      active.error = message.stopReason === 'error' ? message.errorMessage || 'Pi model request failed' : undefined;
      active.modelError = message.stopReason === 'error';
      active.interrupted ||= message.stopReason === 'aborted';
    } else if (event.parentToolCallId && event.type.startsWith('tool_execution_')) {
      const spawned = event.type === 'tool_execution_end' && event.toolName === 'agent' && !event.isError && event.result?.details;
      if (typeof spawned?.id === 'string' && typeof spawned.name === 'string') (rpc.agents ??= []).push({ id: spawned.id, name: spawned.name });
    } else if (event.type === 'tool_execution_start') {
      const item = toolItem(event.toolCallId, event.toolName, event.args, { cwd: rpc.cwd, senderThreadId: rpc.id });
      const collab = event.toolName === 'agent' && ['spawn', 'send', 'interrupt', 'abort', 'wait', 'list'].includes(event.args?.action);
      if (!collab && !['read', 'edit', 'write', 'message_user'].includes(event.toolName) && !event.toolName.startsWith('mcp__')) this.startItem(active, item);
      active.tools.set(event.toolCallId, item);
      (active.toolInputs ??= new Map()).set(item.id, { name: event.toolName, args: event.args });
      (active.toolStartedAt ??= new Map()).set(item.id, Date.now());
    } else if (event.type === 'message_end' && event.message.role === 'toolResult' && toUserText(event.message.toolName, event.message.details, event.message.isError) !== undefined) {
      // What a main Agent said to the user, as the turn's answer, in place of its call, in the order Pi records results.
      active.told = toldSoFar(active.told, toUserText(event.message.toolName, event.message.details, event.message.isError));
      this.completeItem(active, this.startItem(active, agentItem(event.message.toolCallId, active.told, 'final_answer')));
      (rpc.loadout ??= messageUserLoadout()).see(event.message);
      rpc.loadoutEvents = (rpc.loadoutEvents ?? 0) + 1;
    } else if ((event.type === 'tool_execution_end' && toUserText(event.toolName, event.result?.details, event.isError) !== undefined) || (event.type === 'tool_execution_update' && event.toolName === 'message_user')) {
      return;
    } else if (event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const item = active.tools.get(event.toolCallId);
      if (!item) return;
      const complete = event.type === 'tool_execution_end';
      const previousOutput = item.aggregatedOutput ?? '';
      updateToolItem(item, complete ? event.result : event.partialResult, {
        complete, isError: event.isError, cwd: rpc.cwd, senderThreadId: rpc.id, ...active.toolInputs?.get(item.id),
        durationMs: event.durationMs ?? Date.now() - (active.toolStartedAt?.get(item.id) ?? Date.now()),
      });
      if (complete && !active.turn.items.some(existing => existing.id === item.id)) this.startItem(active, item);
      if (item.type === 'commandExecution' && active.turn.items.some(existing => existing.id === item.id)) {
        const delta = commandOutputDelta(previousOutput, item.aggregatedOutput);
        if (delta) this.notify(rpc.id, 'item/commandExecution/outputDelta', { threadId: rpc.id, turnId: active.turn.id, itemId: item.id, delta });
      }
      if (complete && item.tool === 'spawnAgent') (rpc.agents ??= []).push({ id: item.receiverThreadIds[0], name: event.result.details.name });
      if (complete) {
        active.toolStartedAt?.delete(item.id);
        active.toolInputs?.delete(item.id);
        this.completeItem(active, item);
      }
    } else if (event.type === 'agent_settled') {
      void this.finish(active).catch(error => {
        active.error = error.message;
        this.finishNotification(active);
      });
    } else if (event.type === 'process_exit') {
      active.error ||= 'Pi process exited before completing the turn.';
      for (const item of active.tools.values()) {
        if (active.completed.has(item.id)) continue;
        item.status = 'failed';
        if (item.type === 'dynamicToolCall') item.success = false;
        if (item.type !== 'fileChange') item.durationMs = Date.now() - (active.toolStartedAt?.get(item.id) ?? Date.now());
        if (!active.turn.items.some(existing => existing.id === item.id)) this.startItem(active, item);
        this.completeItem(active, item);
      }
      this.finishNotification(active);
    }
  },

  async finish(active) {
    if (active.finished) return;
    if (active.finishing) return active.finishing;
    active.finishing = (async () => {
      await active.acceptance;
      // Messages, their deliveries, or a run or compaction that arrive while entries are recorded still belong to this turn.
      // A compaction whose host stopped ends without events, and the reopened Pi reports none.
      const busy = () => active.rpc.state.isStreaming || (active.compactionItem && active.rpc.state.isCompacting);
      let inputs, ends;
      do {
        inputs = active.inputs;
        await inputs;
        await active.stopping?.catch(() => {});
        await active.rpc.refresh();
        while (active.priorEntries && !busy() && ends !== active.rpc.messageEnds) {
          ends = active.rpc.messageEnds;
          const { entries } = await this.rpcEntries(active.rpc);
          this.recordUsers(active, entries);
          await this.saveMetadata();
        }
      } while (!busy() && inputs !== active.inputs);
      if (active.rpc.state.isStreaming) return;
      if (busy()) { active.finishAfterCompaction = true; return; }
      this.finishNotification(active);
    })().finally(() => { active.finishing = undefined; });
    return active.finishing;
  },

  // Notifications of a turn that a held turn precedes wait in the hold until the turns before it complete.
  releaseTurn(active) {
    const { id } = active.rpc;
    const hold = this.turnHolds.get(id);
    const held = hold?.turns.find(turn => turn.id === active.turn.id);
    if (!held) return;
    held.completed = true;
    while (hold.turns[0]?.completed) {
      hold.turns.shift();
      if (hold.turns.length < 2 && !hold.turns[0]?.completed) this.turnHolds.delete(id);
      for (const [method, params] of hold.pending.splice(0)) this.notify(id, method, params);
    }
  },

  finishNotification(active, split = false) {
    if (active.finished || (active.split && !split)) return;
    // A turn of a session that speaks through message_user and said nothing that way, as history ends it.
    if (!active.kind && active.answered && active.quiet && !active.interrupted && !active.error && quietTurn([...(active.joinedItems ?? []), ...active.turn.items])) {
      this.completeItem(active, this.startItem(active, skippedAnswer(active.turn.id)));
    }
    active.finished = true;
    active.turn.status = active.interrupted ? 'interrupted' : active.error ? 'failed' : 'completed';
    active.turn.error = active.turn.status === 'failed' ? { message: active.error, additionalDetails: null, codexErrorInfo: null } : null;
    active.turn.completedAt = seconds(Date.now());
    active.turn.durationMs = Date.now() - active.startedAt;
    const record = this.catalog.get(active.rpc.id);
    if (record) record.modified = new Date();
    if (this.active.get(active.rpc.id) === active) this.active.delete(active.rpc.id);
    const items = summaryAnswers(active.turn.items);
    const turn = { ...active.turn, items, itemsView: items.length ? 'summary' : 'notLoaded' };
    if (active.turn.status === 'failed' && active.modelError) {
      this.notify(active.rpc.id, 'error', { threadId: active.rpc.id, turnId: active.turn.id, willRetry: false, error: active.turn.error });
    }
    this.notify(active.rpc.id, 'turn/completed', { threadId: active.rpc.id, turn });
    // A turn nextTurn() ended completes while the next one runs.
    if (!this.active.has(active.rpc.id)) this.notify(active.rpc.id, 'thread/status/changed', { threadId: active.rpc.id, status: { type: this.loaded.has(active.rpc.id) ? 'idle' : 'notLoaded' } });
    this.releaseTurn(active);
    this.queueFinished(active);
    void this.releaseIdle();
  },
};
