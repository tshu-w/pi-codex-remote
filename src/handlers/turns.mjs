import { randomUUID } from 'node:crypto';
import { commandOutputDelta, noticeItems, toolItem, updateToolItem } from '../items.mjs';
import { seconds, invalid, invalidRequest, workspaceSettings, executionSettings, providerSettings, modelIdentity, inputPrompt, agentItem, textPhase, completedTextPhase, messageUserLoadout, toldSoFar, toUserText } from '../codex.mjs';
import { quietHost, summaryAnswers, turnView } from '../pages.mjs';
import { activeBranch, runningAgents, sessionAgents } from '../history.mjs';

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

export const turnsHandlers = {
  async 'turn/start'(p, emit) { return { turn: await this.startTurn(p, emit) }; },

  async 'turn/steer'(p, emit) {
    if (typeof p.expectedTurnId !== 'string') throw invalid('expectedTurnId must be a string.');
    if (!p.expectedTurnId) throw invalidRequest('expectedTurnId must not be empty');
    const active = this.active.get(p.threadId);
    if (!active || active.interrupted || active.finishing) throw invalidRequest('no active turn to steer');
    if (active.turn.id !== p.expectedTurnId) throw invalidRequest(`expected active turn id \`${p.expectedTurnId}\` but found \`${active.turn.id}\``);
    if (active.kind === 'compaction') throw invalidRequest('cannot steer a compact turn', { misalignment: null, message: 'cannot steer a compact turn', codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } }, additionalDetails: null });
    if (active.kind) throw invalidRequest('no active turn to steer');
    this.subscribe(p.threadId, emit);
    const prompt = inputPrompt(p.input, this.attachments, emit);
    if (prompt.images?.length && !active.rpc.state.model?.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
    const user = { clientId: p.clientUserMessageId ?? null, steer: true };
    const drop = () => { for (let t = active; t; t = t.next) { const i = t.users.indexOf(user); if (i >= 0) t.users.splice(i, 1); } };
    const steering = active.inputs.then(async () => {
      if (!await active.acceptance) throw invalid('The initial prompt was not accepted.');
      if (active.interrupted || active.finished || active.split) throw invalidRequest('no active turn to steer');
      active.users.push(user);
      try {
        await active.rpc.refresh();
        const cmd = prompt.message.startsWith('/') ? prompt.message.slice(1).split(' ')[0] : undefined;
        const ext = cmd !== undefined && (await active.rpc.request('get_commands')).commands.some(c => c.source === 'extension' && c.name === cmd);
        const res = active.rpc.state.isStreaming || ext ? await active.rpc.request('steer', prompt) : await active.rpc.request('prompt', { ...prompt, streamingBehavior: 'steer' });
        if (res?.disposition === 'handled' && active.imageRejection) { const msg = active.imageRejection; active.imageRejection = undefined; throw invalid(msg); }
        if (res?.disposition === 'queued') {
          await active.rpc.refresh();
          if (!active.rpc.state.isStreaming && active.rpc.state.pendingMessageCount > 0 && !active.interrupted) {
            const msg = 'Pi settled before steering input could be consumed. It stays queued in Pi for the next turn.';
            active.error = active.error ? `${active.error} ${msg}` : msg;
            throw invalid(msg);
          }
        }
        if (res?.disposition === 'handled') drop();
      } catch (e) { drop(); throw e; }
    });
    active.inputs = steering.catch(() => {});
    await steering;
    return { turnId: active.turn.id };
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
    else if (active.turn.id !== p.turnId) throw invalidRequest(`expected active turn id ${p.turnId} but found ${active.turn.id}`);
    await this.queuePause(p.threadId);
    active.interrupted = true;
    await (active.stopping ||= (async () => {
      await active.acceptance; await active.inputs;
      if (active.shells?.length) await active.rpc.request('abort_bash');
      await active.rpc.request('abort');
    })());
    return {};
  },
};

export const turnsMethods = {
  startOperationTurn(rpc, kind, turnId = randomUUID(), { users = [], notify = true, defer = false } = {}) {
    const active = {
      kind, rpc, messageIndex: -1, tools: new Map(), blocks: new Map(), messages: [], users, started: new Set(), completed: new Set(),
      startedAt: Date.now(), acceptance: Promise.resolve(true), inputs: Promise.resolve(),
      turn: { id: turnId, items: [], itemsView: 'full', status: 'inProgress', error: null, startedAt: seconds(Date.now()), completedAt: null, durationMs: null },
    };
    this.active.set(rpc.id, active);
    // In a session that speaks through message_user, a turn no user started shows once it answers or the user joins it; if
    // it answers nothing, its items show in the latest turn that answered (finish).
    if (defer && rpc.loadout?.capable) { active.deferred = []; this.waiting.set(turnId, active); }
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
    if (!active.deferred || active.interrupted || active.error || !active.quiet || active.told !== undefined || active.turn.items.some(i => i.type === 'userMessage')) return;
    // As history had it before the turn, whatever came after it since.
    const first = (await this.rpcEntries(active.rpc)).entries.find(e => active.priorEntries && !active.priorEntries.has(e.id));
    const prev = first && (await this.turnsBefore(active.rpc.id, first.id)).at(-1);
    return quietHost(prev) ? prev.id : undefined;
  },

  finishSafe(active) { void this.finish(active).catch(e => { active.error = e.message; this.finishNotification(active); }); },
  emitItem(active, item) { return this.completeItem(active, this.startItem(active, item)); },

  async startTurn(p, emit, { turnId = randomUUID() } = {}) {
    p = normalizeTurnParams(p);
    const effort = executionSettings(p), prompt = inputPrompt(p.input, this.attachments, emit);
    if (p.model) modelIdentity(p.model);
    if (emit) this.subscribe(p.threadId, emit);
    // A turn waiting to show takes the user's input as its own, and shows.
    let waiting = this.active.get(p.threadId);
    // One that is ending ends first, as it may fold or show.
    while (waiting?.deferred && waiting.finishing) { await waiting.finishing.catch(() => {}); waiting = this.active.get(p.threadId); }
    if (waiting?.deferred) {
      workspaceSettings(p, waiting.rpc.cwd); providerSettings(p, waiting.rpc);
      await this.applyRpcSettings(waiting.rpc, p.model, effort, { checkActive: true });
      await turnsHandlers['turn/steer'].call(this, { threadId: p.threadId, expectedTurnId: waiting.turn.id, input: p.input, clientUserMessageId: p.clientUserMessageId }, emit);
      this.showTurn(waiting);
      return structuredClone(turnView(waiting.turn, 'notLoaded'));
    }
    if (this.active.has(p.threadId)) throw invalid('Thread is already running. Use turn/steer.');
    const external = !this.meta.owned?.[p.threadId];
    const rpc = external ? await this.takeover(p, effort, prompt) : await this.rpc(p.threadId);
    workspaceSettings(p, rpc.cwd); providerSettings(p, rpc);
    if (!external) await this.applyRpcSettings(rpc, p.model, effort, { force: true });
    if (prompt.images?.length && !rpc.state.model?.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
    if (this.active.has(p.threadId)) throw invalid('Thread is already running. Use turn/steer.');
    const active = this.startOperationTurn(rpc, undefined, turnId, { users: [{ clientId: p.clientUserMessageId ?? null }], notify: false });
    active.acceptance = new Promise(r => { active.accept = r; });
    try {
      const { entries } = await this.rpcEntries(rpc);
      this.rememberAgents(rpc, entries);
      active.priorEntries = new Set(entries.map(e => e.id));
      this.notify(rpc.id, 'thread/status/changed', { threadId: rpc.id, status: { type: 'active', activeFlags: [] } });
      this.notify(rpc.id, 'turn/started', { threadId: rpc.id, turn: { ...active.turn, items: [], itemsView: 'notLoaded' } });
      const res = active.interrupted ? { disposition: 'handled' } : await rpc.request('prompt', prompt);
      if (res?.disposition === 'handled' && active.imageRejection) throw invalid(active.imageRejection);
      active.accept(true);
      if (res?.disposition === 'handled') await this.finish(active);
      else if (!active.finished) { this.recordUsers(active, (await this.rpcEntries(rpc)).entries); await this.saveMetadata(); }
      return structuredClone(turnView(active.turn, 'notLoaded'));
    } catch (e) {
      active.accept(false); active.error = e.message;
      if (rpc.failure) { await rpc.close(); this.finishNotification(active); }
      else if (active.priorEntries) await this.finish(active);
      else this.finishNotification(active);
      throw e;
    }
  },

  rpcEntries(rpc) {
    const read = (this.entryReads.get(rpc) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const events = rpc.loadoutEvents, known = rpc.knownEntries, since = known?.at(-1)?.id;
      const tail = since === undefined ? undefined : await rpc.request('get_entries', { since }).catch(e => { if (/Entry not found/.test(e.message)) return undefined; throw e; });
      const result = tail ? { entries: tail.entries.length ? known.concat(tail.entries) : known, leafId: tail.leafId } : await rpc.request('get_entries');
      if (tail) rpc.messageEndsAt.set(result, rpc.messageEndsAt.get(tail));
      rpc.knownEntries = result.entries;
      if (rpc.loadoutEvents === events) rpc.loadout = messageUserLoadout(activeBranch(result.entries, result.leafId).map(e => e.type === 'message' ? e.message : undefined));
      return result;
    });
    this.entryReads.set(rpc, read);
    return read;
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
    if (!active.priorEntries) return false;
    let changed = false, ui = 0, mi = 0, si = 0, ni = 0;
    const map = (id, v) => { if (JSON.stringify(this.meta.entries[id]) !== JSON.stringify(v)) { this.meta.entries[id] = v; changed = true; } };
    for (const e of entries) {
      if (active.priorEntries.has(e.id)) continue;
      if (e.type === 'custom_message' && e.display) {
        const n = active.notices?.[ni++];
        if (n) map(e.id, { itemId: n.id, turnId: active.turn.id });
        for (const id of n?.ids ?? []) if (id !== n.id) map(e.id + id.slice(n.id.length), { itemId: id });
      }
      if (e.type !== 'message') continue;
      if (e.message.role === 'user') { const u = (active.users[ui++] ??= { clientId: null }); u.itemId ??= e.id; map(e.id, { turnId: active.turn.id, clientId: u.clientId, itemId: u.itemId, ...(u.steer ? { steer: true } : {}) }); }
      else if (e.message.role === 'assistant') for (const [i, item] of active.messages[mi++] ?? []) map(`${e.id}:${i}`, { itemId: item.id });
      else if (e.message.role === 'bashExecution') { const s = active.shells?.[si++]; if (s) map(e.id, active.kind === 'shell' ? { itemId: s.id, turnId: active.turn.id } : { itemId: s.id }); }
    }
    return changed;
  },

  recordUsers(active, entries) {
    this.reconcileEntries(active, entries);
    for (const e of entries) {
      if (active.priorEntries?.has(e.id) || e.type !== 'message' || e.message.role !== 'user') continue;
      const m = this.meta.entries[e.id];
      if (active.completed.has(m.itemId)) continue;
      this.emitItem(active, Object.assign(this.history.projectTurns([e], { senderThreadId: active.rpc.id })[0].items[0], { id: m.itemId, clientId: m.clientId }));
    }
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
    const { rpc } = active, started = rpc.messageEnds - ended;
    active.inputs = this.rpcEntries(rpc).then(snap => {
      this.rememberAgents(rpc, snap.entries);
      const msgs = snap.entries.filter(e => e.type === 'message' || e.type === 'custom_message');
      const own = new Set(msgs.slice(msgs.length - (rpc.messageEndsAt.get(snap) - started)).map(e => e.id));
      active.priorEntries = new Set(snap.entries.filter(e => !own.has(e.id) && !(active.kind === 'compaction' && e.type === 'compaction')).map(e => e.id));
    }, e => { active.error = e.message; });
  },

  async joinExternalTurn(rpc) {
    if (!this.sessions.hosted || !rpc.state.isStreaming || this.active.has(rpc.id)) return;
    const { entries, leafId } = await this.rpcEntries(rpc);
    this.rememberAgents(rpc, entries);
    if (!rpc.state.isStreaming || this.active.has(rpc.id)) return;
    const history = this.history.projectHistory(entries, { leafId, entryMappings: this.meta.entries, cwd: rpc.cwd, senderThreadId: rpc.id });
    const projected = history.turns, start = history.branch[history.start];
    // The turn that runs starts where history's last turn does, which may show nothing yet, as after an Agent's message.
    const native = projected.at(-1)?.id === start?.id ? projected.at(-1) : undefined, first = start ? entries.findIndex(e => e.id === start.id) : entries.length;
    const own = entries.slice(first), mine = e => e.message?.role === 'user' || (e.message?.role === 'toolResult' && toUserText(e.message.toolName, e.message.details, e.message.isError) !== undefined);
    const active = Object.assign(this.startOperationTurn(rpc, undefined, start ? this.meta.entries[start.id]?.turnId ?? start.id : undefined, { defer: !own.some(mine) }), { external: true, priorEntries: new Set(entries.slice(0, first).map(e => e.id)) });
    for (const e of entries.slice(first)) {
      const m = this.meta.entries[e.id];
      if (e.message?.role === 'user') { const u = { clientId: m?.clientId ?? null, itemId: m?.itemId ?? e.id, steer: m?.steer }; active.users.push(u); active.completed.add(u.itemId); }
      if (e.message?.role === 'assistant') active.messages.push(new Map());
      if (e.type === 'custom_message' && e.display) (active.notices ??= []).push({ id: m?.itemId ?? e.id });
    }
    const said = new Set(entries.flatMap(e => e.message?.role === 'toolResult' && toUserText(e.message.toolName, e.message.details, e.message.isError) !== undefined ? [e.message.toolCallId] : []));
    const parts = native ? [native] : [], turnOf = t => this.meta.entries[t.id]?.turnId ?? t.id;
    for (let i = projected.length - 2; i >= 0 && this.meta.entries[parts[0].id]?.steer && turnOf(projected[i]) === turnOf(parts[0]); i--) parts.unshift(projected[i]);
    for (const item of parts.flatMap(t => t.items).filter(i => i.type === 'agentMessage' && said.has(i.id))) { active.started.add(item.id); active.turn.items.push(item); active.completed.add(item.id); active.told = item.text; }
    active.observedUsers = active.users.length; active.messageIndex = active.messages.length - 1;
    const answer = entries.slice(first).findLast(e => e.message?.role === 'assistant');
    active.answered = Boolean(answer) && !['toolUse', 'pending'].includes(answer.message.stopReason);
    active.quiet = answer?.message.stopReason === 'stop' && rpc.loadout?.capable;
    // What it did before Remote joined, which shows with the rest of it.
    if (active.deferred) for (const item of native?.items ?? []) {
      if (active.started.has(item.id)) continue;
      if (item.status !== 'inProgress') { this.emitItem(active, item); continue; }
      // A tool still running ends with its own event, with the call it was made with.
      this.startItem(active, item); active.tools.set(item.id, item);
      const call = entries.flatMap(e => e.message?.role === 'assistant' ? e.message.content ?? [] : []).find(b => b.type === 'toolCall' && b.id === item.id);
      if (call) (active.toolInputs ??= new Map()).set(item.id, { name: call.name, args: call.arguments });
    }
  },

  nextTurn(active) {
    const users = active.users.splice(active.observedUsers ?? 0), { id } = active.rpc;
    active.split = true;
    if (!this.turnHolds.has(id)) this.turnHolds.set(id, { turns: [{ id: active.turn.id }], pending: [] });
    void (async () => {
      try { let prev; do { prev = active.inputs; await prev; } while (prev !== active.inputs); } catch (e) { active.error = e.message; }
      active.foldInto = await this.quietTarget(active).catch(() => undefined);
      this.finishNotification(active, true);
    })();
    const next = Object.assign(this.startExternalTurn(active.rpc, 1), { users, external: active.external });
    active.next = next;
    next.inputs = Promise.all([next.inputs, active.inputs]).then(async () => {
      if (!active.priorEntries || !next.priorEntries) return;
      this.reconcileEntries(active, (await this.rpcEntries(active.rpc)).entries.filter(e => next.priorEntries.has(e.id)));
      await this.saveMetadata();
    }).catch(e => { next.error = e.message; });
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
    const e = entries.findLast(e => e.type === 'compaction' && !active.priorEntries?.has(e.id) && !this.meta.entries[e.id]?.itemId && e.summary === result.summary && e.firstKeptEntryId === result.firstKeptEntryId);
    if (!e) return false;
    this.meta.entries[e.id] = { itemId: item.id, turnId: active.turn.id, ...(active.kind === 'compaction' ? { compactionTurn: true } : {}) };
    return true;
  },

  async persistCompaction(active, item, result) {
    this.mapCompaction(active, item, result, (await this.rpcEntries(active.rpc)).entries);
    if (!Object.values(this.meta.entries).some(v => v.itemId === item.id)) throw new Error('Completed Pi compaction has no new persisted entry.');
    await this.saveMetadata();
  },

  event(rpc, event) {
    let active = this.active.get(rpc.id);
    const phase = b => rpc.loadout?.capable ? 'commentary' : textPhase(b);
    const seeLoadout = m => { (rpc.loadout ??= messageUserLoadout()).see(m); rpc.loadoutEvents = (rpc.loadoutEvents ?? 0) + 1; };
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
    if (event.type === 'process_exit') { this.loaded.delete(rpc.id); this.setRunningAgents(rpc.id, new Set()); }
    if ((event.type === 'tool_execution_end' && event.toolName === 'agent') || (event.type === 'message_end' && event.message.customType === 'pi-agents')) {
      void this.rpcEntries(rpc).then(({ entries }) => { if (this.loaded.get(rpc.id) === rpc) this.rememberAgents(rpc, entries); }, () => {});
    }
    if (event.type === 'request_failed') return active && this.reconcileTurn(active);
    if (event.type === 'agent_start' && !active) return void this.startExternalTurn(rpc);
    if (event.type === 'compaction_start') {
      const op = active ?? (() => { const a = this.startOperationTurn(rpc, 'compaction'); this.readPriorEntries(a, 0); return a; })();
      op.compactionItem = this.startItem(op, { type: 'contextCompaction', id: randomUUID() });
      return;
    }
    if (event.type === 'message_end' && !active && event.message.role === 'custom' && event.message.display && noticeItems('', event.message).length) active = this.startExternalTurn(rpc, 1);
    if (!active) return;
    if (active.answered && !active.kind && event.type === 'message_end') {
      if (event.message.role === 'user' && active.users[active.observedUsers ?? 0]?.steer) active.answered = false;
      else if (event.message.role === 'user' || (event.message.role === 'custom' && event.message.display)) active = this.nextTurn(active);
    }
    if (event.type === 'entry_appended' && event.entry.type === 'compaction') {
      if (active.completed.has(event.entry.id)) return;
      this.meta.entries[event.entry.id] = { itemId: event.entry.id, turnId: active.turn.id };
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
      if (active.kind === 'compaction' || active.finishAfterCompaction) this.finishSafe(active);
      return;
    }
    const assistant = event.type === 'message_update' || ((event.type === 'message_start' || event.type === 'message_end') && event.message.role === 'assistant');
    if (assistant && (event.type === 'message_start' || !active.inMessage)) { active.messageIndex++; active.blocks = new Map(); }
    if (assistant) active.inMessage = event.type !== 'message_end';

    if (event.type === 'message_end') {
      const msg = event.message;
      if (msg.role === 'user') {
        this.showTurn(active);
        active.quiet = false;
        const idx = active.observedUsers ?? 0; active.observedUsers = idx + 1;
        const user = (active.users[idx] ??= { clientId: null });
        user.itemId ??= randomUUID();
        if (!active.completed.has(user.itemId)) this.emitItem(active, Object.assign(this.history.projectTurns([{ type: 'message', id: user.itemId, timestamp: new Date().toISOString(), message: msg }], { senderThreadId: rpc.id })[0].items[0], { clientId: user.clientId }));
      } else if (msg.role === 'custom' && msg.display) {
        const id = randomUUID();
        (active.notices ??= []).push({ id, ids: [id, ...Array.from({ length: (msg.details?.results?.length ?? 0) - 1 }, (_, i) => `${id}:${i + 1}`)] });
        const show = () => { for (const item of noticeItems(id, msg, { cwd: rpc.cwd, agents: rpc.agents })) this.emitItem(active, item); };
        if (noticeItems('', msg, { agents: rpc.agents })[0]?.type !== 'agentMessage' || !msg.details?.results?.length) show();
        else active.inputs = active.inputs.then(() => this.rpcEntries(rpc)).then(({ entries }) => this.rememberAgents(rpc, entries), () => {}).then(show);
        if (active.external && !rpc.state.isStreaming) this.finishSafe(active);
      } else if (msg.role === 'assistant') {
        const lastText = (msg.content ?? []).findLastIndex(c => c.type === 'text');
        for (const [idx, c] of (msg.content ?? []).entries()) {
          if (c.type !== 'text' && c.type !== 'thinking') continue;
          const item = ensureBlock(idx, c.type === 'thinking', c);
          if (c.type === 'text') { item.text = c.text; item.phase = rpc.loadout?.capable ? 'commentary' : completedTextPhase(msg, idx, lastText); }
          else item.summary[0] = c.thinking;
          this.completeItem(active, item);
        }
        active.messages.push(new Map(active.blocks));
        active.answered = !['toolUse', 'pending'].includes(msg.stopReason);
        active.quiet = msg.stopReason === 'stop' && rpc.loadout?.capable;
        active.error = msg.stopReason === 'error' ? msg.errorMessage || 'Pi model request failed' : undefined;
        active.modelError = msg.stopReason === 'error';
        active.interrupted ||= msg.stopReason === 'aborted';
      } else if (msg.role === 'toolResult' && toUserText(msg.toolName, msg.details, msg.isError) !== undefined) {
        this.showTurn(active);
        active.told = toldSoFar(active.told, toUserText(msg.toolName, msg.details, msg.isError));
        this.emitItem(active, agentItem(msg.toolCallId, active.told, 'final_answer'));
        seeLoadout(msg);
      }
    } else if (event.type === 'message_update') {
      const u = event.assistantMessageEvent, thinking = u.type.startsWith('thinking_');
      if (!thinking && !u.type.startsWith('text_')) return;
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
      if (!collab && !['read', 'edit', 'write', 'message_user'].includes(event.toolName) && !event.toolName.startsWith('mcp__')) this.startItem(active, item);
      active.tools.set(event.toolCallId, item);
      (active.toolInputs ??= new Map()).set(item.id, { name: event.toolName, args: event.args });
      (active.toolStartedAt ??= new Map()).set(item.id, Date.now());
    } else if ((event.type === 'tool_execution_end' && toUserText(event.toolName, event.result?.details, event.isError) !== undefined) || (event.type === 'tool_execution_update' && event.toolName === 'message_user')) {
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
      active.error ||= 'Pi process exited before completing the turn.';
      for (const item of active.tools.values()) {
        if (active.completed.has(item.id)) continue;
        item.status = 'failed';
        if (item.type === 'dynamicToolCall') item.success = false;
        if (item.type !== 'fileChange') item.durationMs = Date.now() - (active.toolStartedAt?.get(item.id) ?? Date.now());
        if (!active.started.has(item.id)) this.startItem(active, item);
        this.completeItem(active, item);
      }
      this.finishNotification(active);
    }
  },

  async finish(active) {
    if (active.finished) return;
    if (active.finishing) return active.finishing;
    return (active.finishing = (async () => {
      await active.acceptance;
      const busy = () => active.rpc.state.isStreaming || (active.compactionItem && active.rpc.state.isCompacting);
      let inputs, ends;
      do {
        inputs = active.inputs; await inputs;
        await active.stopping?.catch(() => {});
        await active.rpc.refresh();
        while (active.priorEntries && !busy() && ends !== active.rpc.messageEnds) {
          ends = active.rpc.messageEnds;
          this.recordUsers(active, (await this.rpcEntries(active.rpc)).entries);
          await this.saveMetadata();
        }
        if (!busy() && inputs === active.inputs && active.deferred) {
          active.foldInto = await this.quietTarget(active);
          await active.rpc.refresh();
        }
      } while (!busy() && inputs !== active.inputs);
      if (active.rpc.state.isStreaming) return;
      if (busy()) { active.finishAfterCompaction = true; return; }
      this.finishNotification(active);
    })().finally(() => { active.finishing = undefined; }));
  },

  /** Shows a finished turn that answered nothing as part of the latest turn that answered, without a turn of its own. */
  foldTurn(active) {
    const { id } = active.rpc, events = active.deferred;
    active.deferred = undefined; active.finished = true; this.waiting.delete(active.turn.id);
    if (this.active.get(id) === active) this.active.delete(id);
    for (const [method, params] of events) if (method.startsWith('item/')) this.notify(id, method, { ...params, turnId: active.foldInto }, active.turn.id);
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
    if (active.foldInto && active.deferred && !active.interrupted && !active.error) return this.foldTurn(active);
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
    if (!this.active.has(active.rpc.id)) this.notify(active.rpc.id, 'thread/status/changed', { threadId: active.rpc.id, status: { type: this.loaded.has(active.rpc.id) ? 'idle' : 'notLoaded' } });
    this.releaseTurn(active);
    this.queueFinished(active);
    void this.releaseIdle();
  },
};
