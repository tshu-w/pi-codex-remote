import { randomUUID } from 'node:crypto';
import { commandOutputDelta, failToolItem, noticeItems, toolItem, updateToolItem } from '../items.mjs';
import { seconds, invalid, invalidRequest, workspaceSettings, executionSettings, providerSettings, modelIdentity, inputPrompt, textElementsOf, agentItem, textPhase, completedTextPhase, messageUserLoadout, answerText, answerOnly, answerId, toUserText, appOf, modelKey } from '../codex.mjs';
import { appItem } from './mcp-apps.mjs';
import { canFoldQuietTurn, quietHost, summaryAnswers, turnView, shows } from '../pages.mjs';
import { remotePrompt } from '../via.mjs';
import { activeBranch, opensTurn, runningAgents, sessionAgents, sessionSettings } from '../history.mjs';

// As Pi counts a model answer's context, and Codex an answer's tokens, with the cached input in the input.
const contextTokens = u => u ? u.totalTokens || u.input + u.output + u.cacheRead + u.cacheWrite : 0;
// What became of a usage update, by labels of its own and counts alone: whether the App was sent one shows in the log.
export const logTokenUsage = what => console.error(`${new Date().toISOString()} thread/tokenUsage/updated ${what}`);
const tokenBreakdown = t => ({ inputTokens: t.input + t.cacheRead + t.cacheWrite, cachedInputTokens: t.cacheRead, cacheWriteInputTokens: t.cacheWrite, outputTokens: t.output, reasoningOutputTokens: 0, totalTokens: t.total });


function normalizeTurnParams(p) {
  p = { ...p, additionalContext: undefined };
  const c = p.collaborationMode;
  if (c == null) return p;
  const s = c.settings;
  if (c.mode !== 'default' || !s || typeof s !== 'object' || Array.isArray(s) || s.developer_instructions != null) throw invalid('Only default collaborationMode without developer instructions is supported.');
  if (Object.keys(c).some(k => k !== 'mode' && k !== 'settings') || Object.keys(s).some(k => !['model', 'reasoning_effort', 'developer_instructions'].includes(k))) throw invalid('Unknown collaborationMode settings are unsupported.');
  for (const m of [s.model, p.model]) if (m != null && (typeof m !== 'string' || !m)) throw invalid('collaborationMode requires a provider-qualified Pi model.');
  if (s.model != null && p.model != null && JSON.stringify(modelIdentity(p.model)) !== JSON.stringify(modelIdentity(s.model))) throw invalid('collaborationMode model conflicts with the requested model.');
  if (new Set([p.reasoningEffort, p.effort, p.config?.model_reasoning_effort, s.reasoning_effort].filter(v => v != null).map(v => v === 'none' ? 'off' : v)).size > 1) throw invalid('collaborationMode reasoning effort conflicts with the requested effort.');
  return { ...p, model: s.model ?? p.model, effort: s.reasoning_effort ?? p.effort, collaborationMode: undefined };
}

// Native Codex refuses a steer into a compacting turn this way, and the App then keeps the message and sends it once the
// turn ends. Pi, compacting while idle, refuses a prompt or holds it until it is done, as pi-tape compacting while it
// settles makes it; a steer it takes while it runs waits in its queue as usual.
const compactTurn = () => invalidRequest('cannot steer a compact turn', { misalignment: null, message: 'cannot steer a compact turn', codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } }, additionalDetails: null });
const compactingFor = active => active.kind === 'compaction' || (active.rpc.state.isCompacting && !active.rpc.state.isStreaming);

export const turnsHandlers = {
  async 'turn/start'(p, emit) { return { turn: await this.startTurn(p, emit) }; },

  async 'turn/steer'(p, emit) {
    if (typeof p.expectedTurnId !== 'string') throw invalid('expectedTurnId must be a string.');
    if (!p.expectedTurnId) throw invalidRequest('expectedTurnId must not be empty');
    const active = this.active.get(p.threadId);
    if (!active || active.interrupted || active.interruptRequested || active.finishing) throw invalidRequest('no active turn to steer');
    // The App steers the same message once more, into the turn the error names, and shows the error when that fails too:
    // the log tells a retry's mismatch, which the user sees, by its reason.
    const mismatches = (this.steerMismatches ??= new Map()), key = p.clientUserMessageId == null ? undefined : `${p.threadId}\0${p.clientUserMessageId}`;
    const retried = key !== undefined && mismatches.get(key) === p.expectedTurnId;
    if (key !== undefined) mismatches.delete(key);
    if (active.turn.id !== p.expectedTurnId) {
      if (key !== undefined && !retried) {
        mismatches.set(key, active.turn.id);
        if (mismatches.size > 64) mismatches.delete(mismatches.keys().next().value);
      }
      throw Object.assign(invalidRequest(`expected active turn id \`${p.expectedTurnId}\` but found \`${active.turn.id}\``), { reason: retried ? 'turn-mismatch-retry' : 'turn-mismatch' });
    }
    if (compactingFor(active)) throw compactTurn();
    if (active.kind) throw invalidRequest('no active turn to steer');
    this.subscribe(p.threadId, emit);
    const prompt = inputPrompt(p.input, this.attachments, emit);
    if (prompt.images?.length && !active.rpc.state.model?.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
    const user = { clientId: p.clientUserMessageId ?? null, steer: true, textElements: textElementsOf(p.input) };
    const owner = () => { for (let t = active; t; t = t.next) if (t.users.includes(user)) return t; return active; };
    const drop = () => { for (let t = active; t; t = t.next) { const i = t.users.indexOf(user); if (i >= 0) t.users.splice(i, 1); } };
    const steering = active.inputs.then(async () => {
      if (!await active.acceptance) throw invalid('The initial prompt was not accepted.');
      // One Pi took after message_user answered still waits for what opens the next turn, which would leave its answer here.
      const hasPendingSteer = () => active.opensNext || active.users.slice(active.observedUsers ?? 0).some(u => u.steer && u.committed);
      if (active.interrupted || active.interruptRequested || active.finished || active.split || this.active.get(p.threadId) !== active) throw invalidRequest('no active turn to steer');
      // As in steerIntoActive, events can still say it streams.
      if (active.rpc.state.isCompacting) await active.rpc.refresh();
      if (compactingFor(active)) throw compactTurn();
      if (active.hasAnswer && !hasPendingSteer()) {
        await this.closeAnsweredTurnForStart(active);
        throw invalidRequest('no active turn to steer');
      }
      const cmd = prompt.message.startsWith('/') ? prompt.message.slice(1).split(' ')[0] : undefined;
      const ext = cmd !== undefined && (await active.rpc.request('get_commands')).commands.some(c => c.source === 'extension' && c.name === cmd);
      await active.rpc.refresh();
      if (active.interrupted || active.interruptRequested || active.finished || active.split || this.active.get(p.threadId) !== active) throw invalidRequest('no active turn to steer');
      if (compactingFor(active)) throw compactTurn();
      if (active.hasAnswer && !hasPendingSteer()) {
        await this.closeAnsweredTurnForStart(active);
        throw invalidRequest('no active turn to steer');
      }
      const idlePrompt = !active.rpc.state.isStreaming && !ext;
      if (idlePrompt && active.rpc.state.pendingMessageCount > 0) throw invalidRequest('no active turn to steer');
      active.users.push(user);
      try {
        const sent = remotePrompt(active.rpc, prompt);
        // Pi may start compacting after the state was read: it then refuses the prompt.
        const res = idlePrompt ? await active.rpc.request('prompt', { ...sent, streamingBehavior: 'steer' }).catch(e => { throw /^Cannot submit a prompt while compaction is in progress/.test(e.message) ? compactTurn() : e; }) : await active.rpc.request('steer', sent);
        const target = owner();
        if (res?.disposition === 'handled' && (target.imageRejection || active.imageRejection)) {
          const msg = target.imageRejection || active.imageRejection;
          target.imageRejection = active.imageRejection = undefined;
          throw invalid(msg);
        }
        if (res?.disposition === 'queued') {
          await active.rpc.refresh();
          const current = owner();
          if (!active.rpc.state.isStreaming && active.rpc.state.pendingMessageCount > 0 && !current.interrupted && !current.interruptRequested) {
            const msg = 'Pi settled before steering input could be consumed. It stays queued in Pi for the next turn.';
            current.error = current.error ? `${current.error} ${msg}` : msg;
            throw invalid(msg);
          }
        }
        const turnId = owner().turn.id;
        if (res?.disposition === 'handled') drop();
        else user.committed = true;
        return turnId;
      } catch (e) { drop(); throw e; }
    });
    active.inputs = steering.catch(() => {});
    return { turnId: await steering };
  },

  async 'thread/shellCommand'(p, emit) {
    const { threadId, command } = p, timeoutMs = p.timeoutMs ?? 3_600_000;
    if (typeof command !== 'string' || !command.trim()) throw invalid('command must be a non-empty string.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw invalid('timeoutMs must be a non-negative integer.');
    const rpc = this.meta.owned?.[threadId] ? await this.rpc(threadId) : await this.takeover(p, null, {});
    const joined = this.active.get(threadId);
    if (joined?.kind) throw invalid('Wait for the current compaction or shell command to finish.');
    this.subscribe(threadId, emit);
    const active = joined ?? this.startOperationTurn(rpc, 'shell');
    const item = this.startItem(active, { type: 'commandExecution', id: randomUUID(), command, cwd: rpc.cwd, commandActions: [], aggregatedOutput: null, durationMs: null, exitCode: null, processId: null, scriptPath: null, source: 'userShell', status: 'inProgress' });
    (active.shells ??= []).push(item);
    const running = this.runShell(active, item, timeoutMs, !joined);
    active.inputs = active.inputs.then(() => running).catch(() => {});
    if (!joined) void running.then(() => this.finish(active)).catch(e => { active.error = e.message; this.finishNotification(active); });
    return {};
  },

  async 'turn/interrupt'(p) {
    if (typeof p.turnId !== 'string') throw invalid('turnId must be a string.');
    const active = this.active.get(p.threadId);
    if (!p.turnId) {
      if (!active) { if (!this.loaded.has(p.threadId)) throw invalidRequest('no active turn to interrupt'); await this.queuePause(p.threadId); return {}; }
    } else if (!active) throw invalidRequest('no active turn to interrupt');
    // A turn a steer opened, whose turn/started the App does not have yet, held until the turn it opened from closes: a stop
    // for that one, still in the hold, is for the turn that runs.
    else if (active.turn.id !== p.turnId && !(active.openedFrom?.turn.id === p.turnId && this.heldBehind(active, p.turnId))) throw invalidRequest(`expected active turn id ${p.turnId} but found ${active.turn.id}`);
    // Asked for before the pause is saved, so that a turn opened meanwhile after a steer is the one the stop stops.
    const asked = active.interruptRequested;
    active.interruptRequested = true;
    try { await this.queuePause(p.threadId); } catch (e) {
      if (!asked && !active.stopping) for (let t = active; t; t = t.split && t.next?.opensWithoutUser ? t.next : undefined) t.interruptRequested = false;
      throw e;
    }
    await (active.stopping ||= (async () => {
      await active.acceptance; await active.inputs;
      // What Pi said after a steer it kept may have opened the next turn meanwhile: the stop is for that one.
      let t = active;
      while (t.split && t.next?.opensWithoutUser) { t = t.next; t.interruptRequested = true; }
      if (t.finished || t.split) return;
      if (t.shells?.length) await t.rpc.request('abort_bash');
      const terminal = t.stopReason != null && !['toolUse', 'pending', 'aborted'].includes(t.stopReason);
      const busy = t.rpc.state.isStreaming || t.rpc.state.isCompacting || Boolean(t.shells?.length);
      if (!terminal && !t.error && (busy || (!t.external && t.stopReason == null))) t.interrupted = true;
      try {
        if (busy) await t.rpc.request('abort');
      } finally {
        // What Pi said before it stopped, or went on to say, opened the next turn: this one completed, and the stop is that one's.
        if (t.split && t.next?.opensWithoutUser) { t.interrupted = false; for (let n = t.next; n; n = n.split && n.next?.opensWithoutUser ? n.next : undefined) n.interruptRequested = true; }
      }
    })());
    return {};
  },
};

export const turnsMethods = {
  startOperationTurn(rpc, kind, turnId = randomUUID(), { users = [], notify = true, defer = false, startCapable = rpc.loadoutReady ? rpc.loadout?.capable : undefined } = {}) {
    const active = {
      kind, rpc, startCapable, messageIndex: -1, tools: new Map(), blocks: new Map(), messages: [], users, started: new Set(), completed: new Set(),
      startedAt: Date.now(), acceptance: Promise.resolve(true), inputs: Promise.resolve(),
      turn: { id: turnId, items: [], itemsView: 'full', status: 'inProgress', error: null, startedAt: seconds(Date.now()), completedAt: null, durationMs: null },
    };
    this.active.set(rpc.id, active);
    // In a session that speaks through message_user (or whose loadout is not yet known), a turn no user started waits to show
    // once it answers or the user joins it; if it answers nothing, its items show in the latest turn that answered (finish),
    // and with nothing to show it never shows.
    if (defer && (startCapable === undefined || startCapable)) { active.deferred = []; this.waiting.set(turnId, active); }
    this.turnHolds.get(rpc.id)?.turns.push({ id: turnId });
    if (notify) {
      this.notify(rpc.id, 'thread/status/changed', { threadId: rpc.id, status: { type: 'active', activeFlags: [] } });
      this.notify(rpc.id, 'turn/started', { threadId: rpc.id, turn: { ...active.turn, items: [], itemsView: 'notLoaded' } });
    }
    return active;
  },

  /** Shows a waiting turn: what it sent so far, in order. */
  showTurn(active) {
    const events = active.deferred;
    if (!events) return;
    active.deferred = undefined; this.waiting.delete(active.turn.id);
    for (const [method, params] of events) this.notify(active.rpc.id, method, params);
  },

  /** The preceding visible turn that can hold a waiting turn that answered nothing. */
  async quietTarget(active) {
    if (!active.deferred || active.interrupted || active.error) return;
    if (!canFoldQuietTurn({ ...active.turn, status: 'completed' }, active.quiet)) return;
    // As history had it before the turn, whatever came after it since.
    const first = (await this.rpcEntries(active.rpc)).entries.find(e => active.priorEntries && !active.priorEntries.has(e.id) && (!active.endEntries || active.endEntries.has(e.id)));
    const prev = first && (await this.turnsBefore(active.rpc.id, first.id)).at(-1);
    return quietHost(prev) ? prev.id : undefined;
  },

  /** Withdraws the plain text items a waiting turn holds in `blocks`. */
  dropText(active, blocks) {
    for (const [idx, item] of blocks) {
      if (item.type !== 'agentMessage') continue;
      blocks.delete(idx); active.started.delete(item.id); active.completed.delete(item.id);
      const i = active.turn.items.indexOf(item);
      if (i >= 0) active.turn.items.splice(i, 1);
      if (active.deferred) active.deferred = active.deferred.filter(([, p]) => (p.item?.id ?? p.itemId) !== item.id);
    }
  },

  finishSafe(active) { void this.finish(active).catch(e => { active.error = e.message; this.finishNotification(active); }); },
  emitItem(active, item) { return this.completeItem(active, this.startItem(active, item)); },

  async closeAnsweredTurnForStart(active) {
    const { rpc } = active, threadId = rpc.id;
    const gone = () => active.interrupted || active.interruptRequested || active.finished || active.split || this.active.get(threadId) !== active;
    let dirty = active.metaDirty;
    if (active.priorEntries) {
      const { entries } = await this.rpcEntries(rpc);
      if (gone()) return;
      if (this.recordUsers(active, entries)) dirty = true;
    }
    if (gone()) return;
    await rpc.refresh();
    if (gone()) return;
    if (!active.error) { (this.meta.completedTurns ??= {})[active.turn.id] = true; dirty = true; }
    if (dirty) { active.metaDirty = false; await this.saveMetadata(); }
    if (gone()) {
      if (active.interrupted || active.interruptRequested || active.error) {
        delete this.meta.completedTurns?.[active.turn.id];
        void this.saveMetadata().catch(() => {});
      }
      return;
    }
    if (rpc.state.isStreaming) {
      const tools = new Map(), toolInputs = new Map(), toolStartedAt = new Map(), started = new Set();
      for (const [callId, item] of active.tools) {
        if (active.completed.has(callId)) continue;
        tools.set(callId, item);
        if (active.toolStartedAt?.has(callId)) toolStartedAt.set(callId, active.toolStartedAt.get(callId));
        if (active.started.has(callId)) started.add(callId);
      }
      for (const [callId, input] of active.toolInputs ?? []) if (!active.completed.has(callId)) toolInputs.set(callId, input);
      this.steerSplits.set(threadId, { rpc, turnId: active.turn.id, open: true, answerItem: active.answerItem, tools, toolInputs, toolStartedAt, started });
    }
    this.finishNotification(active);
  },

  /** `idle`: start only a turn of its own, as a queued submission does, which names the turn it starts. */
  async startTurn(p, emit, { turnId = randomUUID(), idle = false } = {}) {
    p = normalizeTurnParams(p);
    const effort = executionSettings(p), prompt = inputPrompt(p.input, this.attachments, emit);
    if (p.model) modelIdentity(p.model);
    if (emit) this.subscribe(p.threadId, emit);
    let rpc, split, deferAfter = false;
    const busy = () => Object.assign(invalid('Thread is already running. Use turn/steer.'), { unsent: true });
    // A turn Pi started while the App sent this, or one the App does not see yet, takes it as a steer.
    for (;;) {
      if (idle && (this.active.has(p.threadId) || this.steerSplits.has(p.threadId))) throw busy();
      const steered = idle ? undefined : await this.steerIntoActive(p, emit, effort);
      if (steered) return steered;
      split = this.steerSplits.get(p.threadId);
      if (split && (this.loaded.get(p.threadId) !== split.rpc || split.rpc.failure)) { this.steerSplits.delete(p.threadId); split = undefined; }
      const external = !this.meta.owned?.[p.threadId];
      rpc = split ? await this.rpc(p.threadId) : external ? await this.takeover(p, effort, prompt, { join: !idle }) : await this.rpc(p.threadId);
      workspaceSettings(p, rpc.cwd); providerSettings(p, rpc);
      // Pi may run already, as for another Agent's report, before Remote hears of it: the turn that starts takes this as a
      // steer, or, should none show in time, the App keeps it in its queue.
      if (!idle && !split) {
        if (!this.active.has(p.threadId)) await rpc.refresh();
        if (this.active.has(p.threadId)) continue;
        if (rpc.state.isStreaming) { if (await this.turnShows(p.threadId)) continue; throw compactTurn(); }
      }
      if (split) {
        // The run the message continues keeps its settings, which take effect once Pi is idle.
        deferAfter = rpc.state.isStreaming;
        if (!deferAfter && await this.ownSettings(rpc, p, effort)) continue;
        if (external) { (this.meta.owned ??= {})[p.threadId] = true; await this.saveMetadata(); }
      } else if (!external && await this.ownSettings(rpc, p, effort)) continue;
      if (prompt.images?.length && !rpc.state.model?.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
      // Pi went on meanwhile: in a turn, or after one that answered.
      if (!this.active.has(p.threadId) && this.steerSplits.get(p.threadId) === split) break;
      if (idle) throw busy();
    }
    if (!idle) this.notePausesBefore(p.threadId);
    // This message's settings supersede those an earlier one left for once Pi is idle.
    if (!deferAfter) this.deferredSettings?.delete(p.threadId);
    const initialUser = { clientId: p.clientUserMessageId ?? null, textElements: textElementsOf(p.input) };
    const active = this.startOperationTurn(rpc, undefined, turnId, { users: [initialUser], notify: false });
    if (split) {
      this.steerSplits.delete(p.threadId);
      active.splitFrom = split;
      active.steeredStart = true;
      if (rpc.state.isStreaming) active.awaitingSteerUser = true;
    }
    active.acceptance = new Promise(r => { active.accept = r; });
    const dropInitial = () => { const i = active.users.indexOf(initialUser); if (i >= (active.observedUsers ?? 0)) active.users.splice(i, 1); };
    // What Pi sends until it answers a prompt waits for the answer: Pi refuses the prompt while a run it started after its
    // state was read, as for another Agent's report, or a compaction, takes messages of its own. Replayed as they came, with
    // the counts Pi had then, as a join replays what it buffered.
    if (!split) active.heldEvents = [];
    const release = () => {
      const held = active.heldEvents ?? [], seq = rpc.eventSeq;
      active.heldEvents = undefined;
      for (const h of held) {
        rpc.replayMessageEnds = h.messageEnds; rpc.eventSeq = h.seq;
        try { this.event(rpc, h.event); } finally { rpc.replayMessageEnds = undefined; rpc.eventSeq = seq; }
      }
    };
    // Messages Pi ends from here on are this turn's, as those of a run Pi starts meanwhile, which the snapshot may hold.
    const ends = rpc.replayMessageEnds ?? rpc.messageEnds;
    try {
      const snap = await this.rpcEntries(rpc), { entries } = snap;
      this.rememberAgents(rpc, entries);
      const msgs = entries.filter(e => e.type === 'message' || e.type === 'custom_message'), late = Math.max(0, (rpc.messageEndsAt?.get(snap) ?? ends) - ends);
      const own = new Set(late ? msgs.slice(-late).map(e => e.id) : []);
      active.priorEntries = new Set(entries.filter(e => !own.has(e.id)).map(e => e.id));
      active.priorSeq = rpc.eventSeqAt?.get(snap) ?? (rpc.eventSeq ?? 0);
      active.startCapable = rpc.loadout?.capable;
      this.notify(rpc.id, 'thread/status/changed', { threadId: rpc.id, status: { type: 'active', activeFlags: [] } });
      this.notify(rpc.id, 'turn/started', { threadId: rpc.id, turn: { ...active.turn, items: [], itemsView: 'notLoaded' } });
      const interrupted = Boolean(active.interrupted || active.interruptRequested);
      if (!interrupted && split) await rpc.refresh();
      let useSteer = Boolean(split && rpc.state.isStreaming);
      if (split) active.preSendUsers = (active.preSendUserSeqs ?? []).filter(s => s > active.priorSeq).length;
      if (!useSteer) { active.awaitingSteerUser = false; if (split) active.startCapable = rpc.loadout?.capable; }
      if (!useSteer && !interrupted) active.heldEvents ??= [];
      // The run the message was to continue ended: a turn of its own takes the settings asked for.
      // Should Pi start a run meanwhile, they wait for it, and Pi refuses the prompt (below).
      if (deferAfter && !useSteer) {
        const raced = {};
        try { await this.applyRpcSettings(rpc, p.model, effort, { force: true, guard: r => { if (r.state.isStreaming || r.state.isCompacting || r.compacting) throw raced; } }); deferAfter = false; this.deferredSettings?.delete(p.threadId); }
        catch (e) { if (e !== raced) throw e; }
      }
      // Pi ran or compacted before Remote sent anything, as for another Agent's report: this turn ends with nothing, what
      // Pi did shows on its own, and the input stays with the App, or in the queue.
      if (!useSteer && !interrupted && active.heldEvents?.some(h => ['agent_start', 'message_start', 'message_end', 'compaction_start'].includes(h.event.type))) {
        dropInitial(); active.accept(true);
        this.finishNotification(active);
        release();
        throw Object.assign(idle ? busy() : compactTurn(), { handedOver: true });
      }
      active.sent = useSteer ? 'steer' : 'prompt';
      const send = steer => rpc.request(steer ? 'steer' : 'prompt', remotePrompt(rpc, prompt));
      let res;
      try { res = interrupted ? { disposition: 'handled' } : await send(useSteer); } catch (e) {
        // Pi began compacting after its state was read: this turn ends with nothing, the compaction has a turn of its own, and
        // the input stays with the App, or in the queue.
        if (!useSteer && /^Cannot submit a prompt while compaction is in progress/.test(e.message)) {
          dropInitial(); active.accept(true);
          this.finishNotification(active);
          release();
          throw Object.assign(idle ? busy() : compactTurn(), { handedOver: true });
        }
        if (useSteer || !/^Agent is already processing/.test(e.message)) { release(); throw e; }
        // Then this turn is that run's, as one started elsewhere, and the input stays with the App, or in the queue.
        dropInitial();
        Object.assign(active, { sent: undefined, external: true });
        active.accept(true);
        release();
        throw Object.assign(idle ? busy() : compactTurn(), { handedOver: true });
      }
      release();
      if (interrupted) active.interrupted = true;
      if (res?.disposition === 'handled' && active.imageRejection) throw invalid(active.imageRejection);
      if (res?.disposition === 'handled') { active.awaitingSteerUser = false; dropInitial(); }
      if (useSteer && res?.disposition === 'queued') {
        await rpc.refresh();
        if (!rpc.state.isStreaming && rpc.state.pendingMessageCount > 0 && !active.interrupted && !active.interruptRequested) {
          throw invalid('Pi settled before steering input could be consumed. It stays queued in Pi for the next turn.');
        }
      }
      active.accept(true);
      if (deferAfter) this.deferSettings(rpc, p.model, effort);
      if (res?.disposition === 'handled') await this.finish(active);
      else if (!active.finished && !active.split) {
        const { entries: after } = await this.rpcEntries(rpc);
        if (!active.finished && !active.split && this.active.get(rpc.id) === active && (this.recordUsers(active, after) || active.metaDirty)) {
          active.metaDirty = false;
          await this.saveMetadata();
        }
      }
      return structuredClone(turnView(active.turn, 'notLoaded'));
    } catch (e) {
      if (e.handedOver) throw e;
      release();
      dropInitial();
      active.accept(false); active.error = e.message;
      if (rpc.failure) { await rpc.close(); this.finishNotification(active); }
      else if (active.priorEntries) await this.finish(active);
      else this.finishNotification(active);
      throw e;
    }
  },

  /** Gives the user's input to the thread's active turn as a steer, after a turn that is ending ends; undefined once none is active. */
  async steerIntoActive(p, emit, effort) {
    for (let active; (active = this.active.get(p.threadId));) {
      // Pi relays agent_settled only after its hooks, so while one compacts the events still say it streams.
      if (active.rpc.state.isCompacting) await active.rpc.refresh();
      if (this.active.get(p.threadId) !== active) continue;
      // A turn that takes no input, as a shell command of Remote's own, or one that does not end in time, as when its stop
      // failed, leaves the message to the App, which keeps it in its queue, as for a compaction.
      if (compactingFor(active) || active.kind) throw compactTurn();
      // One that is ending ends first, as it may fold or show; a stop the user asked for, too.
      if (active.finishing || active.interrupted || active.interruptRequested) {
        if (await this.turnEnds(active)) continue;
        throw compactTurn();
      }
      workspaceSettings(p, active.rpc.cwd); providerSettings(p, active.rpc);
      // As in Codex, a Remote turn takes other settings from Pi's next model call; one started elsewhere, or a compaction,
      // which sized its context for the current model, keeps its own: they take effect once Pi is idle.
      const compacting = rpc => rpc.compacting || rpc.state.isCompacting;
      const now = !active.external && !compacting(active.rpc);
      if (now) { await this.applyRpcSettings(active.rpc, p.model, effort, { guard: rpc => { if (this.active.get(p.threadId) !== active || compacting(rpc)) throw compactTurn(); } }); this.supersedeSettings(p.threadId, p.model, effort); }
      this.notePausesBefore(p.threadId);
      try {
        const { turnId: targetId } = await turnsHandlers['turn/steer'].call(this, { threadId: p.threadId, expectedTurnId: active.turn.id, input: p.input, clientUserMessageId: p.clientUserMessageId }, emit);
        if (!now) this.deferSettings(active.rpc, p.model, effort);
        let target = active;
        for (let t = active; t; t = t.next) if (t.turn.id === targetId) { target = t; break; }
        return structuredClone(turnView(target.turn, 'notLoaded'));
      } catch (e) {
        if (e.code !== -32600 || e.message !== 'no active turn to steer') throw e;
        if (this.active.get(p.threadId) === active && !active.finishing && !active.interrupted && !active.interruptRequested) throw e;
      }
    }
  },

  /** The queue pause a turn that ended asked for, which the turn/start sending input now supersedes (queueResume). */
  notePausesBefore(threadId) { (this.pausesBefore ??= new Map()).set(threadId, this.queuePausing?.get(threadId)); },

  /** Sets the settings a turn of its own asks for; true when Pi started a run meanwhile, which the input then goes to. */
  async ownSettings(rpc, p, effort) {
    const raced = Object.assign(new Error('raced'), { raced: true });
    try {
      await this.applyRpcSettings(rpc, p.model, effort, { force: true, guard: () => {
        if (this.active.has(p.threadId) || rpc.state.isStreaming) throw raced;
        // A compaction, which sized its context for the current model, keeps it: the App keeps the input.
        if (rpc.state.isCompacting || rpc.compacting) throw compactTurn();
      } });
    }
    catch (e) { if (e !== raced) throw e; return true; }
    return false;
  },

  /** Whether a turn becomes the thread's active one within `turnEndMs`. */
  async turnShows(threadId) {
    for (const end = Date.now() + this.turnEndMs; !this.active.has(threadId) && Date.now() < end;) await new Promise(r => setTimeout(r, 10));
    return this.active.has(threadId);
  },

  /** Settings a message sent into a turn started elsewhere asked for, which apply once the thread is idle. */
  deferSettings(rpc, model, effort) {
    // Each one asked for replaces what was left before, also with what it is now, which applying compares; one not asked
    // for stays.
    const prev = this.deferredSettings?.get(rpc.id), next = { rpc, model: model ?? prev?.model, effort: effort ?? prev?.effort };
    if (next.model == null && next.effort == null) return;
    (this.deferredSettings ??= new Map()).set(rpc.id, next);
  },

  /** Drops what settings left for once Pi is idle those just applied replace. */
  supersedeSettings(threadId, model, effort) {
    const left = this.deferredSettings?.get(threadId);
    if (!left) return;
    if (model != null) left.model = undefined;
    if (effort != null) left.effort = undefined;
    if (left.model == null && left.effort == null) this.deferredSettings.delete(threadId);
  },

  applyDeferredSettings(threadId) {
    const settings = this.deferredSettings?.get(threadId);
    if (!settings) return;
    void (async () => {
      let release;
      try {
        release = await this.acquireThreadMutation(threadId);
        const { rpc } = settings;
        // A message since brought its own; or Pi went on, which keeps them for when it is done.
        const busy = () => this.loaded.get(threadId) !== rpc || this.active.has(threadId) || rpc.state.isStreaming || rpc.state.isCompacting || rpc.compacting;
        if (this.deferredSettings?.get(threadId) !== settings || busy()) return;
        this.deferredSettings.delete(threadId);
        try { await this.applyRpcSettings(rpc, settings.model, settings.effort, { guard: () => { if (busy()) throw Object.assign(new Error('busy'), { busy: true }); } }); }
        catch (e) { if (!e.busy) throw e; if (!this.deferredSettings.has(threadId)) this.deferredSettings.set(threadId, settings); }
      } catch (e) { this.notifyError(threadId, '', e.message); }
      finally { release?.(); }
    })();
  },

  /** Whether `active` stops being its thread's active turn, or the finish() it is in returns, within `turnEndMs`. */
  async turnEnds(active) {
    if (this.active.get(active.rpc.id) !== active) return true;
    let wake, timer;
    const left = new Promise(r => (active.leaving ??= []).push((wake = r)));
    const ended = [left, ...(active.finishing ? [active.finishing.catch(() => {})] : [])].map(e => e.then(() => true));
    try { return await Promise.race([...ended, new Promise(r => { timer = setTimeout(r, this.turnEndMs, false); })]); }
    finally {
      clearTimeout(timer);
      const i = active.leaving?.indexOf(wake) ?? -1;
      if (i >= 0) active.leaving.splice(i, 1);
    }
  },

  rpcEntries(rpc) {
    const read = (this.entryReads.get(rpc) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const events = rpc.loadoutEvents, known = rpc.knownEntries, since = known?.at(-1)?.id;
      const tail = since === undefined ? undefined : await rpc.request('get_entries', { since }).catch(e => { if (/Entry not found/.test(e.message)) return undefined; throw e; });
      const result = tail ? { entries: tail.entries.length ? known.concat(tail.entries) : known, leafId: tail.leafId } : await rpc.request('get_entries');
      if (tail) {
        rpc.messageEndsAt.set(result, rpc.messageEndsAt.get(tail));
        rpc.eventSeqAt?.set(result, rpc.eventSeqAt.get(tail));
      }
      rpc.knownEntries = result.entries;
      if (rpc.loadoutEvents === events) {
        rpc.loadout = messageUserLoadout(activeBranch(result.entries, result.leafId).map(e => e.type === 'message' ? e.message : undefined));
        rpc.loadoutFromHistory = true;
        rpc.loadoutReady = true;
        const snapSeq = rpc.eventSeqAt?.get(result) ?? (rpc.eventSeq ?? 0);
        for (const { seq, m } of rpc.pendingLoadout ?? []) if (seq > snapSeq) rpc.loadout.see(m);
        rpc.pendingLoadout = undefined;
      }
      return result;
    });
    this.entryReads.set(rpc, read);
    return read;
  },

  /** How much of its model's context window Pi uses, for the App's usage ring; Pi knows it from a model answer after the latest compaction on. */
  notifyTokenUsage(rpc, turnId) {
    return rpc.request('get_session_stats').then(s => this.tokenUsage(rpc.id, turnId, s?.contextUsage, s?.tokens)).catch(() => logTokenUsage('skipped: failed'));
  },

  tokenUsage(threadId, turnId, { tokens, contextWindow } = {}, t) {
    if (!(tokens === null || Number.isFinite(tokens)) || !Number.isFinite(contextWindow) || !(contextWindow > 0)) return logTokenUsage('skipped: no context usage');
    if (!t) return logTokenUsage('skipped: no totals');
    // Pi knows the context it uses as one count. Not knowing it, as after a compaction, the App shows none.
    const used = Math.round(tokens ?? 0);
    this.notify(threadId, 'thread/tokenUsage/updated', { threadId, turnId, tokenUsage: {
      total: tokenBreakdown(t),
      last: tokenBreakdown({ input: used, output: 0, cacheRead: 0, cacheWrite: 0, total: used }),
      modelContextWindow: tokens === null ? null : contextWindow,
    } });
  },

  /**
   * A resumed thread's usage, which the App forgets on resume. A Pi not running gives what its session keeps: the context
   * of its latest answer since the latest compaction, without what followed it, which Pi would estimate.
   */
  async resumeTokenUsage(threadId) {
    const turnId = (await this.turns(threadId)).at(-1)?.id, rpc = this.loaded.get(threadId);
    if (!turnId) return logTokenUsage('skipped on resume: no turn');
    if (rpc) return this.notifyTokenUsage(rpc, turnId);
    const { entries, leafId } = await this.entries(threadId);
    const answer = e => e.type === 'message' && e.message.role === 'assistant' && !['error', 'aborted'].includes(e.message.stopReason) && contextTokens(e.message.usage) > 0;
    const last = activeBranch(entries, leafId).findLast(e => answer(e) || e.type === 'compaction' || e.type === 'context_edit');
    if (!last || !answer(last)) return logTokenUsage('skipped on resume: no answer since the latest compaction');
    const probe = await this.settingsProbe(this.catalog.get(threadId)?.cwd), model = sessionSettings(entries).model ?? probe.state.model;
    const window = (await probe.request('get_available_models')).models.find(m => m.provider === model?.provider && m.id === model.id)?.contextWindow;
    // A Pi started meanwhile gives its own.
    if (this.loaded.has(threadId)) return logTokenUsage('skipped on resume: Pi started meanwhile');
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    for (const e of entries) if (e.type === 'message' && e.message.role === 'assistant' && e.message.usage) for (const k of Object.keys(total)) total[k] += (k === 'total' ? contextTokens(e.message.usage) : e.message.usage[k]) || 0;
    this.tokenUsage(threadId, turnId, { tokens: contextTokens(last.message.usage), contextWindow: window }, total);
  },

  rememberAgents(rpc, entries) {
    rpc.agents = [...new Map([...rpc.agents ?? [], ...sessionAgents(entries)].map(a => [a.id, a])).values()];
    this.setRunningAgents(rpc.id, runningAgents(entries));
  },

  setRunningAgents(ownerId, running) {
    const prev = this.runningAgents.get(ownerId) ?? new Set();
    this.runningAgents.set(ownerId, running);
    for (const id of new Set([...prev, ...running])) if (prev.has(id) !== running.has(id)) this.notify(null, 'thread/status/changed', { threadId: id, status: this.threadStatus(id) });
  },

  threadStatus(id) {
    if (this.active.has(id) || [...this.runningAgents].some(([owner, r]) => r.has(id) && this.loaded.has(owner))) return { type: 'active', activeFlags: [] };
    return { type: this.loaded.has(id) ? 'idle' : 'notLoaded' };
  },

  reconcileEntries(active, entries) {
    if (!active.priorEntries || active.finished || (active.split && !active.endEntries)) return false;
    let changed = false, ui = 0, mi = 0, si = 0, ni = 0, started = !active.steeredStart, skip = active.preSendUsers ?? 0, opened = !active.opensWithoutUser;
    const map = (id, v) => {
      const prev = this.meta.entries[id];
      if (prev?.turnId && v.turnId && prev.turnId !== v.turnId) return;
      // Text elements once kept stay, as a join after a reconnect does not have them.
      if (prev?.textElements && !v.textElements) v = { ...v, textElements: prev.textElements };
      if (JSON.stringify(prev) !== JSON.stringify(v)) { this.meta.entries[id] = v; changed = true; }
    };
    for (const e of entries) {
      if (active.priorEntries.has(e.id) || (active.endEntries && !active.endEntries.has(e.id))) continue;
      if (!started) {
        if (e.type !== 'message' || e.message.role !== 'user') continue;
        if (skip > 0) { skip--; continue; }
        started = true;
      }
      if (e.type === 'custom_message' && e.display) {
        opened = true;
        const n = active.notices?.[ni++];
        if (n) map(e.id, { itemId: n.id, turnId: active.turn.id, ...(n.steer || this.meta.entries[e.id]?.steer ? { steer: true } : {}) });
        for (const id of n?.ids ?? []) if (id !== n.id) map(e.id + id.slice(n.id.length), { itemId: id });
      }
      // A turn opened after a steer, with no user message, starts at its first entry history shows, which history splits at.
      if (e.type === 'compaction' && !opened) { opened = true; if (!this.meta.entries[e.id]) map(e.id, { turnId: active.turn.id }); }
      if (e.type !== 'message') continue;
      const opener = !opened && opensTurn(e.message);
      if (!opened && e.message.role === 'user') opened = true;
      if (opener) { opened = true; if (e.message.role !== 'bashExecution') map(e.id, { turnId: active.turn.id }); }
      if (e.message.role === 'user') { const u = (active.users[ui++] ??= { clientId: null }); u.itemId ??= e.id; map(e.id, { turnId: active.turn.id, clientId: u.clientId, itemId: u.itemId, ...(u.textElements && { textElements: u.textElements }), ...(u.steer ? { steer: true } : {}) }); }
      else if (e.message.role === 'assistant') for (const [i, item] of active.messages[mi++] ?? []) map(`${e.id}:${i}`, { itemId: item.id });
      else if (e.message.role === 'bashExecution') { const s = active.shells?.[si++]; if (s || opener) map(e.id, { ...(s && { itemId: s.id }), ...(active.kind === 'shell' || opener ? { turnId: active.turn.id } : {}) }); }
    }
    return changed;
  },

  recordUsers(active, entries) {
    const changed = this.reconcileEntries(active, entries);
    if (!active.priorEntries || active.finished || (active.split && !active.endEntries)) return changed;
    for (const e of entries) {
      if (active.priorEntries.has(e.id) || (active.endEntries && !active.endEntries.has(e.id)) || e.type !== 'message' || e.message.role !== 'user') continue;
      const m = this.meta.entries[e.id];
      if (!m || m.turnId !== active.turn.id || active.completed.has(m.itemId)) continue;
      this.showTurn(active);
      active.quiet = false;
      this.emitItem(active, Object.assign(this.history.projectTurns([e], { entryMappings: { [e.id]: m }, senderThreadId: active.rpc.id })[0].items[0], { id: m.itemId, clientId: m.clientId }));
    }
    return changed;
  },

  startItem(active, item) {
    active.started.add(item.id);
    active.turn.items.push(item);
    this.notify(active.rpc.id, 'item/started', { threadId: active.rpc.id, turnId: active.turn.id, item, startedAtMs: Date.now() });
    return item;
  },

  completeItem(active, item) {
    if (active.completed.has(item.id)) return;
    active.completed.add(item.id);
    this.notify(active.rpc.id, 'item/completed', { threadId: active.rpc.id, turnId: active.turn.id, item, completedAtMs: Date.now() });
  },

  startExternalTurn(rpc, ended = 0) {
    const active = Object.assign(this.startOperationTurn(rpc, undefined, undefined, { defer: true }), { external: true });
    this.readPriorEntries(active, ended);
    return active;
  },

  readPriorEntries(active, ended) {
    const { rpc } = active, started = (rpc.replayMessageEnds ?? rpc.messageEnds) - ended;
    const hadLoadout = active.startCapable !== undefined;
    active.inputs = this.rpcEntries(rpc).then(snap => {
      this.rememberAgents(rpc, snap.entries);
      const msgs = snap.entries.filter(e => e.type === 'message' || e.type === 'custom_message');
      const own = new Set(msgs.slice(msgs.length - (rpc.messageEndsAt.get(snap) - started)).map(e => e.id));
      active.priorEntries = new Set(snap.entries.filter(e => !own.has(e.id) && !(active.kind === 'compaction' && e.type === 'compaction')).map(e => e.id));
      if (!hadLoadout) {
        const branch = activeBranch(snap.entries, snap.leafId);
        const startLoadout = messageUserLoadout(branch.filter(e => active.priorEntries.has(e.id)).map(e => e.type === 'message' ? e.message : undefined));
        active.startCapable = startLoadout.capable;
        const turnLoadout = startLoadout.clone();
        const snapSeq = rpc.eventSeqAt?.get(snap) ?? (rpc.eventSeq ?? 0);
        let mi = 0, stopQuiet;
        // Plain text the turn held while its loadout was unknown shows only outside message_user sessions.
        const dropText = blocks => this.dropText(active, blocks);
        const applyAssistant = (blocks, msg) => {
          const lastText = (msg.content ?? []).findLastIndex(c => c.type === 'text');
          if (turnLoadout.capable) dropText(blocks);
          for (const [idx, item] of blocks) {
            if (item.type !== 'agentMessage') continue;
            const phase = completedTextPhase(msg, idx, lastText);
            item.phase = phase;
            for (const [, params] of active.deferred ?? []) if (params.item?.id === item.id) params.item.phase = phase;
          }
          stopQuiet = Boolean(active.startCapable && turnLoadout.capable && msg.stopReason === 'stop');
        };
        for (const e of branch) {
          if (active.priorEntries.has(e.id) || e.type !== 'message') continue;
          const msg = e.message;
          if (msg.role === 'system' || msg.role === 'toolResult') turnLoadout.see(msg);
          else if (msg.role === 'assistant') {
            const blocks = active.messages[mi];
            if (!blocks) continue;
            mi++;
            applyAssistant(blocks, msg);
          }
        }
        for (const entry of active.pendingTimeline ?? []) {
          if (entry.seq <= snapSeq) continue;
          if (entry.blocks) { applyAssistant(entry.blocks, entry.msg); mi++; }
          else turnLoadout.see(entry.msg);
        }
        active.pendingTimeline = undefined;
        if (active.inMessage && turnLoadout.capable) dropText(active.blocks);
        if (active.stopReason === 'stop') active.quiet = mi === active.messages.length && stopQuiet !== undefined ? stopQuiet : Boolean(active.startCapable && rpc.loadout?.capable);
        if (!active.finished && (!active.startCapable || shows(active.turn.items) || active.turn.items.some(i => i.type === 'userMessage'))) this.showTurn(active);
      }
    }, e => { active.error = e.message; });
  },

  async joinExternalTurn(rpc) {
    if (!this.sessions.hosted || !rpc.state.isStreaming || this.active.has(rpc.id) || this.joining.has(rpc)) return;
    const buffered = [];
    this.joining.set(rpc, buffered);
    const cancelUi = items => {
      for (const { event } of items) {
        if (event.type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(event.method)) {
          void rpc.send({ type: 'extension_ui_response', id: event.id, cancelled: true }).catch(() => {});
        }
      }
    };
    let snap;
    try { snap = await this.rpcEntries(rpc); }
    catch (e) { this.joining.delete(rpc); cancelUi(buffered); throw e; }
    let replay = [], joined;
    const cleanupJoined = () => {
      const cur = this.active.get(rpc.id), drop = new Set();
      for (let t = joined; t; t = t.next) drop.add(t);
      if (cur) drop.add(cur);
      for (const t of drop) {
        t.deferred = undefined;
        t.finished = true;
        this.waiting.delete(t.turn.id);
        if (this.active.get(rpc.id) === t) this.active.delete(rpc.id);
      }
      const hold = this.turnHolds.get(rpc.id);
      if (hold) {
        hold.turns = hold.turns.filter(h => ![...drop].some(t => t.turn.id === h.id));
        if (hold.turns.length < 2 && !hold.turns[0]?.completed) this.turnHolds.delete(rpc.id);
      }
    };
    try {
      const { entries, leafId } = snap;
      this.rememberAgents(rpc, entries);
      const snapSeq = rpc.eventSeqAt?.get(snap) ?? (rpc.eventSeq ?? 0);
      let streamingAtSnap = true;
      for (const b of buffered) {
        if (b.seq > snapSeq) break;
        if (b.event.type === 'agent_start') streamingAtSnap = true;
        else if (b.event.type === 'agent_settled') streamingAtSnap = false;
      }
      if (!this.active.has(rpc.id) && streamingAtSnap) {
        const history = this.history.projectHistory(entries, { leafId, entryMappings: this.meta.entries, cwd: rpc.cwd, senderThreadId: rpc.id });
        const projected = history.turns, start = history.branch[history.start];
        // The turn that runs starts where history's last turn does, which may show nothing yet, as after an Agent's message.
        const native = start && projected.at(-1)?.id === start.id ? projected.at(-1) : undefined;
        const first = start ? entries.findIndex(e => e.id === start.id) : entries.length;
        const own = entries.slice(first);
        const turnOf = id => this.meta.entries[id]?.turnId ?? id;
        let lastMapped, mergedId;
        const mergedIds = projected.map(p => {
          const mapped = turnOf(p.id);
          mergedId = mapped !== lastMapped ? mapped : history.answers.has(p.id) ? p.id : mergedId;
          lastMapped = mapped;
          return mergedId;
        });
        const turnId = !start ? undefined : native ? mergedId : (() => {
          const mapped = turnOf(start.id);
          return mapped !== lastMapped ? mapped : history.answers.has(start.id) ? start.id : mergedId;
        })();
        const parts = [];
        if (turnId !== undefined) for (let i = projected.length - 1; i >= 0 && mergedIds[i] === turnId; i--) parts.unshift(projected[i]);
        const partItems = parts.flatMap(t => t.items);
        const startCapable = history.loadout.capable;
        const hasVisibleOrigin = own.some(e => e.message?.role === 'user') || partItems.some(i => i.type === 'userMessage') || shows(partItems) || parts.some(t => history.opened?.has(t));
        const users = [], messages = [], notices = [], completed = new Set(), completedTools = new Set(), toolCalls = new Map();
        const priorEntries = new Set(entries.slice(0, first).map(e => e.id));
        for (const e of own) {
          const m = this.meta.entries[e.id];
          if (e.message?.role === 'user') { const u = { clientId: m?.clientId ?? null, itemId: m?.itemId ?? e.id, steer: m?.steer, textElements: m?.textElements }; users.push(u); completed.add(u.itemId); }
          if (e.message?.role === 'assistant') {
            messages.push(new Map());
            for (const b of e.message.content ?? []) if (b.type === 'toolCall') toolCalls.set(b.id, { name: b.name, args: b.arguments, namespace: b.namespace ?? null });
          }
          if (e.message?.role === 'toolResult') completedTools.add(e.message.toolCallId);
          if (e.type === 'custom_message' && e.display) notices.push({ id: m?.itemId ?? e.id, ...(m?.steer ? { steer: true } : {}) });
        }
        const answerIdx = own.findLastIndex(e => e.message?.role === 'assistant');
        const userAfterAnswer = own.findLastIndex(e => e.message?.role === 'user') > answerIdx;
        const answer = answerIdx >= 0 && !userAfterAnswer ? own[answerIdx] : undefined;
        const turnAnswered = Boolean(answer) && !['toolUse', 'pending'].includes(answer.message.stopReason);
        const turnQuiet = Boolean(native && !userAfterAnswer && history.quiet.get(native));
        let maxMsgIndex = messages.length - 1;
        if (parts.length && (!native || parts.length > 1)) {
          const turnFirst = history.branch.findIndex(e => e.id === parts[0].id);
          if (turnFirst >= 0) maxMsgIndex = Math.max(maxMsgIndex, history.branch.slice(turnFirst).filter(e => e.type === 'message' && e.message.role === 'assistant').length - 1);
        }
        if (turnId) {
          const prefix = `${turnId}:assistant:`;
          for (const item of partItems) {
            const mappedId = this.meta.entries[item.id]?.itemId ?? item.id;
            if (!mappedId.startsWith(prefix)) continue;
            const n = Number(mappedId.slice(prefix.length).split(':')[0]);
            if (Number.isInteger(n)) maxMsgIndex = Math.max(maxMsgIndex, n);
          }
        }
        const active = joined = Object.assign(
          this.startOperationTurn(rpc, undefined, turnId, { users, defer: !hasVisibleOrigin, startCapable }),
          { external: true, priorEntries, messages, observedUsers: users.length, messageIndex: maxMsgIndex, answered: turnAnswered, stopReason: answer?.message.stopReason, quiet: turnQuiet,
            // As message_end would have set them.
            error: answer?.message.stopReason === 'error' ? answer.message.errorMessage || 'Pi model request failed' : undefined,
            modelError: answer?.message.stopReason === 'error', interrupted: turnAnswered && answer.message.stopReason === 'aborted' },
        );
        if (notices.length) active.notices = notices;
        for (const id of completed) active.completed.add(id);
        const remap = item => {
          const id = this.meta.entries[item.id]?.itemId;
          return id && id !== item.id ? { ...item, id } : item;
        };
        // A steer Pi took after message_user answered, with nothing after it yet, waits for what opens the next turn.
        let steerLast = false;
        for (const part of parts) {
          for (const raw of part.items) {
            // A compaction opens no turn.
            if (raw.type !== 'contextCompaction') steerLast = raw.type === 'userMessage' && active.hasAnswer && Boolean(this.meta.entries[raw.id]?.steer);
            if (raw.type === 'userMessage') { active.answerItem = undefined; continue; }
            // An MCP App it showed stays in the turn, as its answers do.
            if (raw.type === 'mcpToolCall' && raw.mcpAppUi) { const item = remap(raw); active.started.add(item.id); active.turn.items.push(item); active.completed.add(item.id); continue; }
            if (raw.type !== 'agentMessage' || raw.phase !== 'final_answer' || !raw.text.trim()) continue;
            const item = { ...remap(raw) };
            if (history.answerItems?.has(raw)) {
              if (history.toldItems?.has(raw)) active.hasAnswer = true;
              if (active.answerItem) active.answerItem.text = `${active.answerItem.text}\n\n${item.text}`;
              else { active.answerItem = item; active.started.add(item.id); active.turn.items.push(item); active.completed.add(item.id); }
            } else {
              active.started.add(item.id); active.turn.items.push(item); active.completed.add(item.id);
            }
          }
        }
        if (steerLast) active.opensNext = true;
        // Restore items and running tools for both deferred and visible joins so in-flight tools still complete.
        for (const raw of native?.items ?? []) {
          const item = remap(raw);
          if (history.answerItems?.has(raw) || active.started.has(item.id)) continue;
          // A web search has no status: it runs until its result.
          if (item.type === 'webSearch' ? completedTools.has(item.id) : item.status !== 'inProgress') {
            if (active.deferred) this.emitItem(active, item);
            else { active.started.add(item.id); active.completed.add(item.id); }
            continue;
          }
          const call = toolCalls.get(item.id);
          const delayStart = call && (['read', 'edit', 'write', 'message_user', 'visualize'].includes(call.name) || call.name.startsWith('mcp__') || (call.name === 'agent' && ['spawn', 'send', 'interrupt', 'abort', 'wait', 'list'].includes(call.args?.action)));
          if (!delayStart) {
            if (active.deferred) this.startItem(active, item);
            else { active.started.add(item.id); active.turn.items.push(item); }
          }
          active.tools.set(item.id, item);
          if (call) (active.toolInputs ??= new Map()).set(item.id, { name: call.name, args: call.args });
        }
        for (const id of completedTools) active.completed.add(id);
        for (const [callId, call] of toolCalls) {
          if (completedTools.has(callId) || active.tools.has(callId)) continue;
          if (call.name === 'message_user') {
            active.tools.set(callId, toolItem(callId, call.name, call.args ?? null, { cwd: rpc.cwd, namespace: call.namespace, senderThreadId: rpc.id }));
            (active.toolInputs ??= new Map()).set(callId, { name: call.name, args: call.args });
          }
        }
        let openCompaction = null, openMessage = [];
        const flushOpen = () => {
          if (openCompaction) { replay.push(openCompaction); openCompaction = null; }
          if (openMessage.length) { replay.push(...openMessage); openMessage = []; }
        };
        for (const b of buffered) {
          if (b.seq <= snapSeq) {
            const e = b.event;
            if (e.type === 'extension_ui_request') replay.push(b);
            else if (e.type === 'tool_execution_start' && !active.tools.has(e.toolCallId) && !active.completed.has(e.toolCallId)) replay.push(b);
            else if ((e.type === 'tool_execution_update' || e.type === 'tool_execution_end') && !active.completed.has(e.toolCallId)) replay.push(b);
            else if (e.type === 'compaction_start') openCompaction = b;
            else if (e.type === 'compaction_end') openCompaction = null;
            else if (e.type === 'message_start' && e.message?.role === 'assistant') openMessage = [b];
            else if (e.type === 'message_update') openMessage.push(b);
            else if (e.type === 'message_end' && e.message?.role === 'assistant') openMessage = [];
          } else {
            flushOpen();
            replay.push(b);
          }
        }
        flushOpen();
      } else {
        replay = buffered.filter(b => b.seq > snapSeq || b.event.type === 'extension_ui_request');
      }
    } catch (e) {
      cleanupJoined();
      cancelUi(buffered);
      throw e;
    } finally {
      this.joining.delete(rpc);
    }
    for (let i = 0; i < replay.length; i++) {
      const { event, messageEnds } = replay[i];
      rpc.replayMessageEnds = messageEnds;
      try { this.event(rpc, event); }
      catch (e) {
        cleanupJoined();
        cancelUi(replay.slice(i + 1));
        throw e;
      } finally { rpc.replayMessageEnds = undefined; }
    }
  },

  /** Whether `active`'s notifications wait in its thread's hold, for turn `before`, still in it, to close. */
  heldBehind(active, before) { const hold = this.turnHolds.get(active.rpc.id); return Boolean(hold && hold.turns[0]?.id !== active.turn.id && hold.turns.some(t => t.id === active.turn.id) && hold.turns.some(t => t.id === before && !t.completed)); },

  /** Completes `active` after the steer it kept, and opens the next turn; `ended` as for nextTurn. */
  openNext(active, ended) {
    active.opensNext = false;
    // It completed: history, until the message that opens the next turn is there, ends with it.
    if (!active.error) { (this.meta.completedTurns ??= {})[active.turn.id] = true; active.metaDirty = true; }
    const next = Object.assign(this.nextTurn(active, ended), { opensWithoutUser: true, openedFrom: active, interruptRequested: active.interruptRequested });
    // It shows at once, though it may answer nothing, as history has it.
    this.showTurn(next);
    return next;
  },

  /** Maps the entries `active` has so far, once Pi has written those it ended. */
  recordEntriesSoon(active) {
    active.inputs = active.inputs.then(async () => {
      if (active.finished || active.split) return;
      if (this.reconcileEntries(active, (await this.rpcEntries(active.rpc)).entries)) {
        // Saved again when the turn ends, should this fail, or something change after it was written.
        const mark = active.metaDirty = {};
        await this.saveMetadata();
        if (active.metaDirty === mark) active.metaDirty = false;
      }
    }).catch(() => {});
  },

  /** `ended`: the messages Pi ended that belong to the next turn already. */
  nextTurn(active, ended = 1) {
    const users = active.users.splice(active.observedUsers ?? 0), { id } = active.rpc;
    active.split = true;
    if (!this.turnHolds.has(id)) this.turnHolds.set(id, { turns: [{ id: active.turn.id }], pending: [] });
    const next = Object.assign(this.startExternalTurn(active.rpc, ended), { users, external: active.external });
    active.next = next;
    const nextPrior = next.inputs;
    const closing = (async () => {
      try { let prev; do { prev = active.inputs; await prev; } while (prev !== active.inputs); } catch (e) { active.error = e.message; }
      await nextPrior;
      if (active.priorEntries && next.priorEntries) {
        active.endEntries = next.priorEntries;
        try {
          const bounded = (await this.rpcEntries(active.rpc)).entries.filter(e => active.endEntries.has(e.id));
          if (this.recordUsers(active, bounded) || active.metaDirty) { active.metaDirty = false; await this.saveMetadata(); }
        } catch (e) { active.error ??= e.message; }
      } else if (active.metaDirty) {
        active.metaDirty = false;
        await this.saveMetadata().catch(e => { active.error ??= e.message; });
      }
      active.foldInto = await this.quietTarget(active).catch(() => undefined);
      // A stop underway decides whether it ended interrupted.
      await active.stopping?.catch(() => {});
      this.finishNotification(active, true);
    })();
    next.inputs = closing.catch(() => {});
    return next;
  },

  reconcileTurn(active) { if (this.sessions.hosted && !active.kind && !active.finishing && !active.finished && !active.rpc.pending.size) this.finishSafe(active); },

  async runShell(active, item, timeoutMs, ownsTurn) {
    const { rpc } = active, id = `shell-${item.id}`, started = Date.now();
    if (ownsTurn) active.priorEntries = new Set((await this.rpcEntries(rpc)).entries.map(e => e.id));
    const unsub = rpc.onEvent(e => {
      if (e.type !== 'bash_execution_update' || e.id !== id) return;
      item.aggregatedOutput = (item.aggregatedOutput ?? '') + e.delta;
      this.notify(rpc.id, 'item/commandExecution/outputDelta', { threadId: rpc.id, turnId: active.turn.id, itemId: item.id, delta: e.delta });
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; void rpc.request('abort_bash').catch(() => {}); }, timeoutMs);
    try {
      const res = await rpc.request('bash', { id, command: item.command }, { timeoutMs: timeoutMs + 30_000 });
      item.aggregatedOutput = res.output; item.exitCode = timedOut || res.cancelled ? -1 : res.exitCode; item.status = item.exitCode === 0 ? 'completed' : 'failed';
    } catch (e) { item.exitCode = -1; item.status = 'failed'; if (ownsTurn) active.error = e.message; }
    finally { clearTimeout(timer); unsub(); item.durationMs = Date.now() - started; }
    this.completeItem(active, item);
  },

  mapCompaction(active, item, result, entries) {
    if (Object.values(this.meta.entries).some(v => v.itemId === item.id)) return false;
    const match = e => e.type === 'compaction' && !this.meta.entries[e.id]?.itemId && e.summary === result.summary && e.firstKeptEntryId === result.firstKeptEntryId;
    // One Pi wrote before the turn read what came before it, as when it compacts right as the turn opens, is its own too.
    const e = entries.findLast(e => match(e) && !active.priorEntries?.has(e.id)) ?? entries.findLast(match);
    if (!e) return false;
    active.priorEntries?.delete(e.id);
    this.meta.entries[e.id] = { itemId: item.id, turnId: active.turn.id, ...(active.kind === 'compaction' ? { compactionTurn: true } : {}) };
    return true;
  },

  async persistCompaction(active, item, result) {
    this.mapCompaction(active, item, result, (await this.rpcEntries(active.rpc)).entries);
    if (!Object.values(this.meta.entries).some(v => v.itemId === item.id)) throw new Error('Completed Pi compaction has no new persisted entry.');
    await this.saveMetadata();
  },

  event(rpc, event) {
    // A Remote that stops lets go of a pi-agents host, whose Pi goes on with the turn; the next Remote joins it.
    if (event.type === 'process_exit' && rpc.hosted && rpc.detached) { this.loaded.delete(rpc.id); return; }
    if (this.joining.has(rpc)) {
      if (event.type === 'process_exit') { this.loaded.delete(rpc.id); this.setRunningAgents(rpc.id, new Set()); }
      this.joining.get(rpc).push({ seq: rpc.eventSeq ?? 0, messageEnds: rpc.messageEnds, event });
      return;
    }
    let active = this.active.get(rpc.id);
    const phase = b => rpc.loadout?.capable ? 'commentary' : textPhase(b);
    // A session that speaks through message_user shows no plain text; a waiting turn whose loadout is unknown holds it until known.
    const hideText = () => rpc.loadout?.capable && (active.startCapable !== undefined || !active.deferred);
    const seeLoadout = m => {
      (rpc.loadout ??= messageUserLoadout()).see(m);
      if (rpc.loadoutFromHistory) rpc.loadoutEvents = (rpc.loadoutEvents ?? 0) + 1;
      else (rpc.pendingLoadout ??= []).push({ seq: rpc.eventSeq ?? 0, m });
      if (active && active.startCapable === undefined) (active.pendingTimeline ??= []).push({ seq: rpc.eventSeq ?? 0, msg: m });
    };
    const ensureBlock = (idx, thinking, partial) => active.blocks.get(idx) ?? (() => {
      const id = `${active.turn.id}:assistant:${Math.max(0, active.messageIndex)}:${idx}`;
      const item = this.startItem(active, thinking ? { type: 'reasoning', id, content: [], summary: [''] } : agentItem(id, '', phase(partial)));
      active.blocks.set(idx, item);
      return item;
    })();
    if (event.type === 'thinking_level_changed') return void this.refreshThreadSettings(rpc.id).catch(e => process.emitWarning(e));
    if (event.type === 'extension_ui_request') {
      if (event.method === 'notify' && event.notifyType === 'error' && event.message?.startsWith('Codex Remote rejected image:')) { if (active) active.imageRejection = event.message; return; }
      if (['select', 'confirm', 'input', 'editor'].includes(event.method)) {
        void rpc.send({ type: 'extension_ui_response', id: event.id, cancelled: true }).catch(e => { if (active) { active.error = e.message; this.finishNotification(active); } });
        if (active) this.notify(rpc.id, 'warning', { threadId: rpc.id, message: `Pi dialog cancelled: ${event.title ?? event.method}. Codex Remote dialog approvals are not supported.` });
        return;
      }
    }
    if (event.type === 'message_end' && event.message.role === 'system') seeLoadout(event.message);
    const failSplitTools = split => {
      if (!split?.tools) return;
      for (const item of split.tools.values()) {
        if (!split.started.has(item.id)) continue;
        failToolItem(item, Date.now() - (split.toolStartedAt?.get(item.id) ?? Date.now()));
        this.notify(rpc.id, 'item/completed', { threadId: rpc.id, turnId: split.turnId, item, completedAtMs: Date.now() });
      }
      split.tools.clear();
    };
    if (event.type === 'process_exit') {
      this.loaded.delete(rpc.id);
      this.setRunningAgents(rpc.id, new Set());
      const split = this.steerSplits.get(rpc.id);
      if (split) {
        this.steerSplits.delete(rpc.id);
        failSplitTools(split);
        this.scheduleQueue(rpc.id);
      }
    }
    if ((event.type === 'tool_execution_end' && event.toolName === 'agent') || (event.type === 'message_end' && event.message.customType === 'pi-agents')) {
      void this.rpcEntries(rpc).then(({ entries }) => { if (this.loaded.get(rpc.id) === rpc) this.rememberAgents(rpc, entries); }, () => {});
    }
    if (event.type === 'request_failed') return active && this.reconcileTurn(active);
    const handleSplitEvent = (split, e) => {
      if (!split) return;
      if (e.type === 'message_end') {
        const msg = e.message;
        if (msg?.role === 'assistant' && split.open) {
          for (const c of msg.content ?? []) if (c.type === 'toolCall' && !split.toolInputs.has(c.id)) split.toolInputs.set(c.id, { name: c.name, args: c.arguments });
          return;
        }
        if (msg?.role === 'custom' && msg.display !== false && split.open) {
          const id = randomUUID();
          for (const item of noticeItems(id, msg, { cwd: rpc.cwd, agents: rpc.agents })) {
            this.notify(rpc.id, 'item/started', { threadId: rpc.id, turnId: split.turnId, item, startedAtMs: Date.now() });
            this.notify(rpc.id, 'item/completed', { threadId: rpc.id, turnId: split.turnId, item, completedAtMs: Date.now() });
          }
          return;
        }
        // Those of other tools only when they show a visual.
        if (msg?.role !== 'toolResult' || !(answerOnly(msg.toolName) || answerText(msg.toolName, msg.details, msg.isError) !== undefined)) return;
        const text = answerText(msg.toolName, msg.details, msg.isError, { apps: this.mcpApps }), app = this.mcpApps && appOf(msg.toolName, msg.details, msg.isError);
        if (text !== undefined) {
          seeLoadout(msg);
          if (split.answerItem) split.answerItem.text = `${split.answerItem.text}\n\n${text}`;
          else if (split.open) {
            // T1 closed after a user message ended its answer: what it says next shows after that message.
            split.answerItem = agentItem(answerId(msg.toolName, msg.toolCallId), text, 'final_answer');
            this.notify(rpc.id, 'item/started', { threadId: rpc.id, turnId: split.turnId, item: split.answerItem, startedAtMs: Date.now() });
          }
          if (split.answerItem) this.notify(rpc.id, 'item/completed', { threadId: rpc.id, turnId: split.turnId, item: split.answerItem, completedAtMs: Date.now() });
        }
        // With the switch on, its visual is an item of its own, an MCP App.
        if (app) {
          if (split.open) {
            const item = appItem(`${msg.toolCallId}:app`, msg.details);
            this.notify(rpc.id, 'item/started', { threadId: rpc.id, turnId: split.turnId, item, startedAtMs: Date.now() });
            this.notify(rpc.id, 'item/completed', { threadId: rpc.id, turnId: split.turnId, item, completedAtMs: Date.now() });
          }
        } else if (text === undefined && split.open) {
          const input = split.toolInputs?.get(msg.toolCallId);
          const item = split.tools?.get(msg.toolCallId) ?? toolItem(msg.toolCallId, msg.toolName, input?.args ?? null, { cwd: rpc.cwd, senderThreadId: rpc.id });
          const durationMs = msg.durationMs ?? (split.toolStartedAt?.has(msg.toolCallId) ? Date.now() - split.toolStartedAt.get(msg.toolCallId) : null);
          updateToolItem(item, msg, { complete: true, isError: msg.isError, durationMs, cwd: rpc.cwd, senderThreadId: rpc.id, name: msg.toolName, args: input?.args });
          if (!split.started.has(item.id)) {
            split.started.add(item.id);
            this.notify(rpc.id, 'item/started', { threadId: rpc.id, turnId: split.turnId, item, startedAtMs: Date.now() });
          }
          this.notify(rpc.id, 'item/completed', { threadId: rpc.id, turnId: split.turnId, item, completedAtMs: Date.now() });
          split.tools?.delete(msg.toolCallId); split.toolInputs?.delete(msg.toolCallId); split.toolStartedAt?.delete(msg.toolCallId);
        }
      } else if (e.type === 'tool_execution_start' && e.toolName !== 'message_user' && !e.parentToolCallId && split.open) {
        const item = toolItem(e.toolCallId, e.toolName, e.args, { cwd: rpc.cwd, senderThreadId: rpc.id });
        const collab = e.toolName === 'agent' && ['spawn', 'send', 'interrupt', 'abort', 'wait', 'list'].includes(e.args?.action);
        if (!collab && !['read', 'edit', 'write', 'message_user', 'visualize'].includes(e.toolName) && !e.toolName.startsWith('mcp__')) {
          split.started.add(item.id);
          this.notify(rpc.id, 'item/started', { threadId: rpc.id, turnId: split.turnId, item, startedAtMs: Date.now() });
        }
        split.tools.set(e.toolCallId, item);
        split.toolInputs.set(item.id, { name: e.toolName, args: e.args });
        split.toolStartedAt.set(item.id, Date.now());
      } else if ((e.type === 'tool_execution_update' || e.type === 'tool_execution_end') && !['message_user', 'visualize'].includes(e.toolName) && !e.parentToolCallId) {
        const item = split.tools?.get(e.toolCallId);
        if (!item) return;
        const complete = e.type === 'tool_execution_end', prevOut = item.aggregatedOutput ?? '';
        updateToolItem(item, complete ? e.result : e.partialResult, {
          complete, isError: e.isError, cwd: rpc.cwd, senderThreadId: rpc.id, ...split.toolInputs?.get(item.id),
          durationMs: e.durationMs ?? Date.now() - (split.toolStartedAt?.get(item.id) ?? Date.now()),
        });
        if (complete && !split.started.has(item.id)) {
          split.started.add(item.id);
          this.notify(rpc.id, 'item/started', { threadId: rpc.id, turnId: split.turnId, item, startedAtMs: Date.now() });
        }
        if (item.type === 'commandExecution' && split.started.has(item.id)) {
          const delta = commandOutputDelta(prevOut, item.aggregatedOutput);
          if (delta) this.notify(rpc.id, 'item/commandExecution/outputDelta', { threadId: rpc.id, turnId: split.turnId, itemId: item.id, delta });
        }
        if (complete) {
          if (item.tool === 'spawnAgent') (rpc.agents ??= []).push({ id: item.receiverThreadIds[0], name: e.result.details.name });
          split.tools.delete(item.id); split.toolStartedAt?.delete(item.id); split.toolInputs?.delete(item.id);
          this.notify(rpc.id, 'item/completed', { threadId: rpc.id, turnId: split.turnId, item, completedAtMs: Date.now() });
        }
      }
    };
    if (!active && this.steerSplits.has(rpc.id)) {
      if (event.type === 'agent_settled') { this.steerSplits.delete(rpc.id); this.applyDeferredSettings(rpc.id); this.scheduleQueue(rpc.id); void this.releaseIdle(); return; }
      if (event.type === 'agent_start') this.steerSplits.delete(rpc.id);
      else if (event.type === 'message_end' && event.message.role === 'user') { this.steerSplits.delete(rpc.id); active = this.startExternalTurn(rpc, 1); }
      else {
        handleSplitEvent(this.steerSplits.get(rpc.id), event);
        return;
      }
    }
    if (event.type === 'agent_start' && !active) return void this.startExternalTurn(rpc);
    if (event.type === 'compaction_start' && !active) {
      const op = this.startOperationTurn(rpc, 'compaction');
      this.readPriorEntries(op, 0);
      op.compactionItem = this.startItem(op, { type: 'contextCompaction', id: randomUUID() });
      return;
    }
    if (event.type === 'message_end' && !active && event.message.role === 'custom' && event.message.display && noticeItems('', event.message).length) active = this.startExternalTurn(rpc, 1);
    if (!active) return;
    if (active.heldEvents) return void active.heldEvents.push({ event, seq: rpc.eventSeq ?? 0, messageEnds: rpc.messageEnds });
    // As the App shows Codex reconnecting, until what the next attempt streams.
    if (event.type === 'auto_retry_start') return void this.notifyError(rpc.id, active.turn.id, `Reconnecting ${event.attempt}/${event.maxAttempts}`, true, event.errorMessage);
    if (active.awaitingSteerUser) {
      if (event.type === 'message_end' && event.message.role === 'user') {
        if (!active.sent) {
          (active.preSendUserSeqs ??= []).push(rpc.eventSeq ?? 0);
          if (active.splitFrom) Object.assign(active.splitFrom, { open: false, answerItem: undefined });
          return;
        }
        active.awaitingSteerUser = false;
        active.startCapable = rpc.loadout?.capable;
      } else if (event.type === 'agent_settled') {
        if (active.sent) this.finishSafe(active);
        return;
      } else if (event.type !== 'process_exit') {
        handleSplitEvent(active.splitFrom, event);
        return;
      }
    }
    // A compaction after a steer that still waits for the next turn opens it, as history has it.
    if (event.type === 'compaction_start' && active.opensNext && !active.kind) active = this.openNext(active, 0);
    if (event.type === 'compaction_start') {
      active.compactionItem = this.startItem(active, { type: 'contextCompaction', id: randomUUID() });
      return;
    }
    // A steer Pi took after message_user answered stays in its turn, where the App shows it as sent, and the answer above it
    // stays unfolded: the next turn opens once Pi has taken the steers it takes with it (below), or else, as when one of
    // them reached Pi too late or Remote joined after, at what Pi says or does next: its start, its first update, or its end.
    if (active.opensNext && !active.kind && (event.type === 'message_update' || (['message_start', 'message_end'].includes(event.type) && opensTurn(event.message))
      || (event.type === 'entry_appended' && event.entry.type === 'compaction'))) {
      active = this.openNext(active, event.type === 'message_end' ? 1 : 0);
    }
    // Where the next turn starts, and the steer's place, are recorded at once, as a join after a restart reads them.
    if (event.type === 'message_end' && active.opensWithoutUser && !active.openingRecorded) { active.openingRecorded = true; this.recordEntriesSoon(active); }
    let steerNotice = false;
    if (!active.kind && event.type === 'message_end') {
      const nextUser = active.users[active.observedUsers ?? 0];
      if (event.message.role === 'user' && nextUser?.steer) { active.answered = false; if (active.hasAnswer) { active.opensNext = true; this.recordEntriesSoon(active); } }
      else if (event.message.role === 'user' && active.hasAnswer) active = this.nextTurn(active);
      else if (active.answered) {
        if (event.message.role === 'custom' && event.message.display && active.users.slice(active.observedUsers ?? 0).some(u => u.steer && u.committed)) {
          active.answered = false;
          steerNotice = true;
        } else if (event.message.role === 'user' || (event.message.role === 'custom' && event.message.display)) active = this.nextTurn(active);
      }
    }
    if (event.type === 'entry_appended' && event.entry.type === 'compaction') {
      if (active.completed.has(event.entry.id)) return;
      this.meta.entries[event.entry.id] = { itemId: event.entry.id, turnId: active.turn.id };
      active.metaDirty = true;
      return this.emitItem(active, { type: 'contextCompaction', id: event.entry.id });
    }
    if (event.type === 'compaction_end') {
      const item = active.compactionItem; active.compactionItem = undefined;
      if (event.result && !event.aborted && !event.errorMessage && item) {
        (active.compactionMappings ??= []).push({ item, result: event.result });
        this.completeItem(active, item);
        active.inputs = (active.inputs ?? Promise.resolve()).then(() => this.persistCompaction(active, item, event.result)).catch(e => { active.error = e.message; this.notifyError(rpc.id, active.turn.id, e.message); });
      } else {
        if (active.kind === 'compaction') { active.interrupted ||= event.aborted; active.error = event.errorMessage ?? (event.aborted ? undefined : 'Pi compaction did not produce a result.'); }
        if (event.errorMessage) { active.compactionErrorReported = true; this.notifyError(rpc.id, active.turn.id, event.errorMessage, Boolean(event.willRetry)); }
      }
      // Pi goes on with a run after compacting, as Remote had no turn for it: the compaction's turn ends once what it shows is
      // out, and the run has a turn of its own, which takes input.
      if (active.kind === 'compaction' && rpc.state.isStreaming) { this.nextTurn(active, 0).external = true; return; }
      if (active.kind === 'compaction' || active.finishAfterCompaction) this.finishSafe(active);
      return;
    }
    const assistant = event.type === 'message_update' || ((event.type === 'message_start' || event.type === 'message_end') && event.message.role === 'assistant');
    if (assistant && (event.type === 'message_start' || !active.inMessage)) { active.messageIndex++; active.blocks = new Map(); }
    if (assistant) active.inMessage = event.type !== 'message_end';

    if (event.type === 'message_end') {
      const msg = event.message;
      if (msg.role === 'user') {
        if (active.startCapable !== undefined) this.showTurn(active);
        active.quiet = false;
        active.stopReason = undefined;
        // Answers after a user message, as to a steer, follow it in their own item, as history has them; `hasAnswer` keeps
        // that the turn answered, which decides where later input goes.
        active.answerItem = undefined;
        const idx = active.observedUsers ?? 0; active.observedUsers = idx + 1;
        const user = (active.users[idx] ??= { clientId: null });
        user.itemId ??= randomUUID();
        if (!active.completed.has(user.itemId)) this.emitItem(active, Object.assign(this.history.projectTurns([{ type: 'message', id: user.itemId, timestamp: new Date().toISOString(), message: msg }], { entryMappings: user.textElements ? { [user.itemId]: { textElements: user.textElements } } : {}, senderThreadId: rpc.id })[0].items[0], { clientId: user.clientId }));
        // Once Pi has taken the steers it takes with this one, the next turn opens and shows at once, so that what the user
        // sends meanwhile is in it, where the App puts it.
        if (active.opensNext && !active.kind && !active.users.slice(active.observedUsers).some(u => u.steer && u.committed)) this.openNext(active, 0);
      } else if (msg.role === 'custom' && msg.display) {
        const id = randomUUID();
        (active.notices ??= []).push({ id, ids: [id, ...Array.from({ length: (msg.details?.results?.length ?? 0) - 1 }, (_, i) => `${id}:${i + 1}`)], ...(steerNotice ? { steer: true } : {}) });
        const show = () => {
          if (active.finished) return;
          for (const item of noticeItems(id, msg, { cwd: rpc.cwd, agents: rpc.agents })) this.emitItem(active, item);
        };
        if (noticeItems('', msg, { agents: rpc.agents })[0]?.type !== 'agentMessage' || !msg.details?.results?.length) show();
        else active.inputs = active.inputs.then(() => this.rpcEntries(rpc)).then(({ entries }) => this.rememberAgents(rpc, entries), () => {}).then(show);
        if (active.external && !rpc.state.isStreaming) this.finishSafe(active);
      } else if (msg.role === 'assistant') {
        const lastText = (msg.content ?? []).findLastIndex(c => c.type === 'text');
        let hasFinalAnswer = false;
        for (const [idx, c] of (msg.content ?? []).entries()) {
          if (c.type === 'toolCall') {
            if (!active.toolInputs?.has(c.id)) (active.toolInputs ??= new Map()).set(c.id, { name: c.name, args: c.arguments });
            continue;
          }
          if (c.type !== 'text' && c.type !== 'thinking') continue;
          if (c.type === 'text' && hideText()) continue;
          const item = ensureBlock(idx, c.type === 'thinking', c);
          if (c.type === 'text') {
            item.text = c.text;
            item.phase = rpc.loadout?.capable ? 'commentary' : completedTextPhase(msg, idx, lastText);
            if (item.phase === 'final_answer' && item.text.trim()) hasFinalAnswer = true;
          } else item.summary[0] = c.thinking;
          this.completeItem(active, item);
        }
        if (hasFinalAnswer && active.startCapable !== undefined) this.showTurn(active);
        const blocks = new Map(active.blocks);
        active.messages.push(blocks);
        if (active.startCapable === undefined) (active.pendingTimeline ??= []).push({ seq: rpc.eventSeq ?? 0, msg, blocks });
        active.stopReason = msg.stopReason;
        active.answered = !['toolUse', 'pending'].includes(msg.stopReason);
        active.quiet = Boolean(active.startCapable && rpc.loadout?.capable && msg.stopReason === 'stop');
        active.error = msg.stopReason === 'error' ? msg.errorMessage || 'Pi model request failed' : undefined;
        void this.notifyTokenUsage(rpc, active.turn.id);
        active.modelError = msg.stopReason === 'error';
        if (active.answered) active.interrupted = msg.stopReason === 'aborted';
      } else if (msg.role === 'toolResult' && (answerOnly(msg.toolName) || answerText(msg.toolName, msg.details, msg.isError) !== undefined)) {
        const text = answerText(msg.toolName, msg.details, msg.isError, { apps: this.mcpApps }), app = this.mcpApps && appOf(msg.toolName, msg.details, msg.isError);
        const durationMs = msg.durationMs ?? active.toolDurations?.get(msg.toolCallId) ?? (active.toolStartedAt?.has(msg.toolCallId) ? Date.now() - active.toolStartedAt.get(msg.toolCallId) : null);
        if (text !== undefined) {
          if (active.startCapable !== undefined) this.showTurn(active);
          if (toUserText(msg.toolName, msg.details, msg.isError) !== undefined) active.hasAnswer = true;
          if (active.answerItem) {
            active.answerItem.text = `${active.answerItem.text}\n\n${text}`;
            this.notify(rpc.id, 'item/completed', { threadId: rpc.id, turnId: active.turn.id, item: active.answerItem, completedAtMs: Date.now() });
          } else {
            active.answerItem = agentItem(answerId(msg.toolName, msg.toolCallId), text, 'final_answer');
            this.emitItem(active, active.answerItem);
          }
          seeLoadout(msg);
        }
        // With the switch on, its visual is an item of its own, an MCP App, which shows a waiting turn as an answer does.
        if (app) {
          if (active.startCapable !== undefined) this.showTurn(active);
          this.emitItem(active, appItem(`${msg.toolCallId}:app`, msg.details));
        } else if (text === undefined) {
          const input = active.toolInputs?.get(msg.toolCallId);
          const item = active.tools.get(msg.toolCallId) ?? toolItem(msg.toolCallId, msg.toolName, input?.args ?? null, { cwd: rpc.cwd, senderThreadId: rpc.id });
          updateToolItem(item, msg, { complete: true, isError: msg.isError, durationMs, cwd: rpc.cwd, senderThreadId: rpc.id, name: msg.toolName, args: input?.args });
          // A visual shows a waiting turn, as an answer does.
          if (item.type === 'agentMessage' && active.startCapable !== undefined) this.showTurn(active);
          if (!active.started.has(item.id)) this.startItem(active, item);
          this.completeItem(active, item);
        }
        active.tools.delete(msg.toolCallId); active.toolInputs?.delete(msg.toolCallId);
        active.toolStartedAt?.delete(msg.toolCallId); active.toolDurations?.delete(msg.toolCallId);
      }
    } else if (event.type === 'message_update') {
      const u = event.assistantMessageEvent, thinking = u.type.startsWith('thinking_');
      if (!thinking && (!u.type.startsWith('text_') || hideText())) return;
      const partial = u.partial?.content?.[u.contentIndex], item = ensureBlock(u.contentIndex, thinking, partial);
      if (!thinking) item.phase = phase(partial);
      if (u.type.endsWith('_delta')) {
        thinking ? (item.summary[0] += u.delta) : (item.text += u.delta);
        this.notify(rpc.id, thinking ? 'item/reasoning/summaryTextDelta' : 'item/agentMessage/delta', { threadId: rpc.id, turnId: active.turn.id, itemId: item.id, delta: u.delta, ...(thinking ? { summaryIndex: 0 } : {}) });
      } else if (u.type.endsWith('_end')) thinking ? (item.summary[0] = u.content) : (item.text = u.content);
    } else if (event.parentToolCallId && event.type.startsWith('tool_execution_')) {
      const d = event.type === 'tool_execution_end' && event.toolName === 'agent' && !event.isError && event.result?.details;
      if (typeof d?.id === 'string' && typeof d.name === 'string') (rpc.agents ??= []).push({ id: d.id, name: d.name });
    } else if (event.type === 'tool_execution_start') {
      const item = toolItem(event.toolCallId, event.toolName, event.args, { cwd: rpc.cwd, senderThreadId: rpc.id });
      const collab = event.toolName === 'agent' && ['spawn', 'send', 'interrupt', 'abort', 'wait', 'list'].includes(event.args?.action);
      if (!collab && !['read', 'edit', 'write', 'message_user', 'visualize'].includes(event.toolName) && !event.toolName.startsWith('mcp__')) this.startItem(active, item);
      active.tools.set(event.toolCallId, item);
      (active.toolInputs ??= new Map()).set(item.id, { name: event.toolName, args: event.args });
      (active.toolStartedAt ??= new Map()).set(item.id, Date.now());
    // These show at their results, in the order Pi keeps them, as history shows them.
    } else if (['message_user', 'visualize'].includes(event.toolName) && (event.type === 'tool_execution_update' || event.type === 'tool_execution_end')) {
      if (event.type === 'tool_execution_end') {
        const started = active.toolStartedAt?.get(event.toolCallId);
        (active.toolDurations ??= new Map()).set(event.toolCallId, event.durationMs ?? (started != null ? Date.now() - started : null));
        active.toolStartedAt?.delete(event.toolCallId);
      }
      return;
    } else if (event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const item = active.tools.get(event.toolCallId);
      if (!item) return;
      const complete = event.type === 'tool_execution_end', prevOut = item.aggregatedOutput ?? '';
      updateToolItem(item, complete ? event.result : event.partialResult, {
        complete, isError: event.isError, cwd: rpc.cwd, senderThreadId: rpc.id, ...active.toolInputs?.get(item.id),
        durationMs: event.durationMs ?? Date.now() - (active.toolStartedAt?.get(item.id) ?? Date.now()),
      });
      if (complete && !active.started.has(item.id)) this.startItem(active, item);
      if (item.type === 'commandExecution' && active.started.has(item.id)) {
        const delta = commandOutputDelta(prevOut, item.aggregatedOutput);
        if (delta) this.notify(rpc.id, 'item/commandExecution/outputDelta', { threadId: rpc.id, turnId: active.turn.id, itemId: item.id, delta });
      }
      if (complete) {
        if (item.tool === 'spawnAgent') (rpc.agents ??= []).push({ id: item.receiverThreadIds[0], name: event.result.details.name });
        active.toolStartedAt?.delete(item.id); active.toolInputs?.delete(item.id);
        this.completeItem(active, item);
      }
    } else if (event.type === 'agent_settled') this.finishSafe(active);
    else if (event.type === 'process_exit') {
      failSplitTools(active.splitFrom);
      active.error ||= 'Pi process exited before completing the turn.';
      for (const item of active.tools.values()) {
        if (active.completed.has(item.id)) continue;
        failToolItem(item, Date.now() - (active.toolStartedAt?.get(item.id) ?? Date.now()));
        if (!active.started.has(item.id)) this.startItem(active, item);
        this.completeItem(active, item);
      }
      this.finishNotification(active);
    }
  },

  async finish(active) {
    if (active.finished || active.split) return;
    if (active.finishing) return active.finishing;
    return (active.finishing = (async () => {
      await active.acceptance;
      const busy = () => active.rpc.state.isStreaming || (active.compactionItem && active.rpc.state.isCompacting);
      let inputs, ends;
      do {
        if (active.finished || active.split) return;
        inputs = active.inputs; await inputs;
        await active.stopping?.catch(() => {});
        if (active.finished || active.split) return;
        await active.rpc.refresh();
        while (active.priorEntries && !active.finished && !active.split && !busy() && ends !== active.rpc.messageEnds) {
          ends = active.rpc.messageEnds;
          const { entries } = await this.rpcEntries(active.rpc);
          if (active.finished || active.split) return;
          if (this.recordUsers(active, entries) || active.metaDirty) { active.metaDirty = false; await this.saveMetadata(); }
        }
        if (active.metaDirty && !active.finished && !active.split && !busy()) {
          active.metaDirty = false;
          await this.saveMetadata();
        }
        if (!active.finished && !active.split && !busy() && inputs === active.inputs && active.deferred) {
          active.foldInto = await this.quietTarget(active);
          if (active.finished || active.split) return;
          await active.rpc.refresh();
        }
      } while (!active.finished && !active.split && !busy() && inputs !== active.inputs);
      if (active.finished || active.split || active.rpc.state.isStreaming) return;
      if (busy()) { active.finishAfterCompaction = true; return; }
      this.finishNotification(active);
    })().finally(() => { active.finishing = undefined; }));
  },

  /** Shows a finished turn that answered nothing as part of the latest turn that answered, or, with nothing to show, not at all. */
  foldTurn(active) {
    const { id } = active.rpc, events = active.deferred;
    active.deferred = undefined; active.finished = true; this.waiting.delete(active.turn.id);
    if (this.active.get(id) === active) this.active.delete(id);
    for (const [method, params] of events) if (method.startsWith('item/')) this.notify(id, method, { ...params, turnId: active.foldInto }, active.turn.id);
    if (active.foldInto) void this.notifyTokenUsage(active.rpc, active.foldInto);
    if (!this.active.has(id)) this.notify(id, 'thread/status/changed', { threadId: id, status: { type: this.loaded.has(id) ? 'idle' : 'notLoaded' } });
    this.releaseTurn(active);
    this.queueFinished(active);
    void this.releaseIdle();
  },

  releaseTurn(active) {
    const { id } = active.rpc, hold = this.turnHolds.get(id), held = hold?.turns.find(t => t.id === active.turn.id);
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
    if (active.metaDirty) { active.metaDirty = false; void this.saveMetadata().catch(() => {}); }
    // A turn a host goes on with does not fail because Remote stops; the next Remote joins it.
    if (active.rpc.hosted && active.rpc.detached) { active.finished = true; if (this.active.get(active.rpc.id) === active) this.active.delete(active.rpc.id); return; }
    // Plain text held while the loadout stayed unknown may belong to a session that speaks through message_user.
    if (active.deferred && active.startCapable === undefined) for (const blocks of [...active.messages, active.blocks]) this.dropText(active, blocks);
    if (active.deferred && !active.interrupted && !active.error && (active.foldInto || !active.turn.items.length)) return this.foldTurn(active);
    this.showTurn(active);
    active.finished = true;
    active.turn.status = active.interrupted ? 'interrupted' : active.error ? 'failed' : 'completed';
    active.turn.error = active.turn.status === 'failed' ? { message: active.error, additionalDetails: null, codexErrorInfo: null } : null;
    active.turn.completedAt = seconds(Date.now());
    active.turn.durationMs = Date.now() - active.startedAt;
    const record = this.catalog.get(active.rpc.id);
    if (record) record.modified = new Date();
    if (this.active.get(active.rpc.id) === active) this.active.delete(active.rpc.id);
    const items = summaryAnswers(active.turn.items), turn = { ...active.turn, items, itemsView: items.length ? 'summary' : 'notLoaded' };
    if (active.turn.status === 'failed' && active.modelError) this.notifyError(active.rpc.id, active.turn.id, active.error);
    this.notify(active.rpc.id, 'turn/completed', { threadId: active.rpc.id, turn });
    void this.notifyTokenUsage(active.rpc, active.turn.id);
    if (!this.active.has(active.rpc.id)) this.notify(active.rpc.id, 'thread/status/changed', { threadId: active.rpc.id, status: { type: this.loaded.has(active.rpc.id) ? 'idle' : 'notLoaded' } });
    this.releaseTurn(active);
    this.queueFinished(active);
    void this.releaseIdle();
  },
};
