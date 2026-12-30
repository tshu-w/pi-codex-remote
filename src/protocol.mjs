import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { activeBranch, historyPath, listSessions, loadSession, readHistory, readSearchText, projectHistory, projectTurns, watchSessions } from './history.mjs';
import * as sessionTrash from './trash.mjs';
import { Attachments } from './attachments.mjs';
import { ImagePreviews } from './image-previews.mjs';
import { schemaViolation } from './schema.mjs';
import { seconds, modelKey, invalid, defaultPolicy, selectModel, applyEffort, modelIdentity, messageUserLoadout } from './codex.mjs';
import { foldQuietTurns, historyCursor } from './pages.mjs';
import { configHandlers } from './handlers/config.mjs';
import { mcpAppsHandlers, mcpAppsOn } from './handlers/mcp-apps.mjs';
import { execHandlers } from './handlers/exec.mjs';
import { filesHandlers } from './handlers/files.mjs';
import { processHandlers } from './handlers/process.mjs';
import { historyHandlers } from './handlers/history.mjs';
import { queueHandlers, queueMethods } from './handlers/queue.mjs';
import { logTokenUsage, turnsHandlers, turnsMethods } from './handlers/turns.mjs';
import { threadsHandlers, threadsMethods } from './handlers/threads.mjs';

// Each thread's active turn; one that stops being it wakes what waits for it to end (turnEnds).
class ActiveTurns extends Map {
  set(id, turn) { const prev = this.get(id); super.set(id, turn); if (prev !== turn) left(prev); return this; }
  delete(id) { const prev = this.get(id), had = super.delete(id); left(prev); return had; }
}
const left = turn => { for (const wake of turn?.leaving?.splice(0) ?? []) wake(); };

const checkSchema = (msg, method) => { const p = schemaViolation(msg, method); if (p) process.emitWarning(p, 'CodexSchemaWarning'); };
const handlers = { ...configHandlers, ...mcpAppsHandlers, ...execHandlers, ...filesHandlers, ...processHandlers, ...turnsHandlers, ...threadsHandlers, ...historyHandlers, ...queueHandlers };
const mutatingMethods = new Set([
  'thread/resume', 'thread/settings/update', 'thread/fork', 'thread/inject_items', 'thread/revert', 'thread/name/set', 'thread/compact/start',
  'thread/shellCommand', 'thread/delete', 'thread/archive', 'thread/unarchive', 'turn/start', 'turn/interrupt',
  'thread/queue/add', 'thread/queue/list', 'thread/queue/update', 'thread/queue/delete', 'thread/queue/reorder', 'thread/queue/start',
]);
const barrierMethods = new Set(['turn/start', 'thread/shellCommand', 'thread/queue/start']);

export class Protocol {
  constructor({ sessions, cwd = process.cwd(), stateDir, history = { listSessions, loadSession, readHistory, readSearchText, projectHistory, projectTurns, watchSessions }, trash = sessionTrash, onResponse = () => {}, code, releaseDelayMs = 300_000, turnEndMs = 10_000 }) {
    this.previews = new ImagePreviews({ stateDir, loadEntries: async id => { if (!this.catalog.has(id)) await this.discover(); return (await this.entries(id)).entries; } });
    // Visuals as MCP Apps, as the switch was when the daemon started, so that every projection shows them alike.
    const mcpApps = mcpAppsOn(stateDir);
    const previewed = o => ({ ...o, mcpApps, imageMapper: o?.senderThreadId ? b => this.previews.image(b, o.senderThreadId) : undefined });
    Object.assign(this, {
      sessions, trash, cwd: resolve(cwd), stateDir, mcpApps, attachedDir: join(stateDir, 'attached-sessions'), attachments: new Attachments({ stateDir }), onResponse, code, releaseDelayMs, turnEndMs,
      history: { ...history, projectTurns: (e, o) => history.projectTurns(e, previewed(o)), projectHistory: (e, o) => history.projectHistory(e, previewed(o)) },
      loaded: new Map(), opening: new Map(), catalog: new Map(), diskIds: new Set(), probes: new Map(),
      inputEligibility: new Map(), subscribers: new Map(), notificationFilters: new Map(), notificationBarriers: new Map(),
      turnHolds: new Map(), waiting: new Map(), mutating: new Set(), mutationQueues: new Map(), active: new ActiveTurns(), steerSplits: new Map(), execProcesses: new Map(), spawnProcesses: new Map(), spawnGone: new WeakSet(),
      searches: new Map(), meta: { archives: {}, entries: {}, parents: {} }, runningAgents: new Map(), entryReads: new WeakMap(), joining: new WeakMap(),
      projections: new Map(), metaRevision: 0, deletedThreads: new Set(), saving: Promise.resolve(), lastUsed: new Map(), inUse: new Map(),
      probeUsed: new Map(), releases: new Map(),
    });
    this.ready = mkdir(stateDir, { recursive: true, mode: 0o700 })
      .then(() => readFile(join(stateDir, 'threads.json'), 'utf8').then(s => { this.meta = JSON.parse(s); }, e => { if (e.code !== 'ENOENT') throw e; }))
      // Threads deleted before a restart whose files still wait to move stay gone too.
      .then(() => { for (const [id, t] of Object.entries(this.meta.trashPending ?? {})) if (t?.deleted) this.deletedThreads.add(id); });
    this.releaseTimer = setInterval(() => { for (const a of this.active.values()) this.reconcileTurn(a); void this.releaseIdle(); void this.drainTrash(); }, Math.min(releaseDelayMs, 60_000)).unref();
  }

  saveMetadata() {
    this.metaRevision++;
    return (this.saving = this.saving.catch(() => {}).then(async () => {
      const f = join(this.stateDir, 'threads.json');
      await writeFile(`${f}.tmp`, `${JSON.stringify(this.meta)}\n`, { mode: 0o600 });
      await rename(`${f}.tmp`, f);
    }));
  }

  isArchived(id) { return Boolean(this.meta.trashed?.[id] || this.meta.trashPending?.[id]); }

  checkHistory(header, id, action = 'resuming') {
    if (header.version !== 3) throw invalid(`Legacy Pi history requires a local migration before Codex Remote can ${action === 'displaying' ? 'display' : action === 'forking' ? 'fork' : 'resume'} it.`);
    if (header.id !== id) throw invalid(`Session history identity changed. Refresh the list before ${action}.`);
  }

  async applyRpcSettings(rpc, model, effort, { checkActive = false, checkBusy = false, validate = false, force = false, guard } = {}) {
    const modelChanged = model != null && model !== modelKey(rpc.state.model), effortChanged = effort != null && effort !== rpc.state.thinkingLevel;
    if (checkActive && (this.active.has(rpc.id) || (checkBusy && (rpc.state.isStreaming || rpc.state.isCompacting))) && (modelChanged || effortChanged)) {
      throw invalid('Cannot change model or thinking effort while its turn is active.');
    }
    if (validate) await selectModel(rpc, model ? modelIdentity(model) : rpc.state.model, effort);
    // Pi RPC has no atomic model+level command; set_model already refreshes the level Pi picks for the new model.
    const switching = force ? model : modelChanged;
    if (switching) { guard?.(rpc); await rpc.request('set_model', modelIdentity(model)); }
    // A new model brings its own level: one asked for is set again.
    if (effort != null && (force || switching || (validate ? effort !== rpc.state.thinkingLevel : effortChanged))) { guard?.(rpc); await applyEffort(rpc, effort); }
  }

  backwardsCursors(threadId, turns) {
    const lastTurn = turns.at(-1), lastItem = turns.findLast(t => t.items.length)?.items.at(-1);
    return {
      itemsBackwardsCursor: lastItem ? historyCursor(lastItem.id, true, { threadId, scope: 'items' }) : null,
      turnsBackwardsCursor: lastTurn ? historyCursor(lastTurn.id, true, { threadId, scope: 'turns' }) : null,
    };
  }

  notifyError(threadId, turnId, message, willRetry = false, additionalDetails = null) {
    this.notify(threadId, 'error', { threadId, turnId, willRetry, error: { message, codexErrorInfo: null, additionalDetails } });
  }

  safeEmit(emit, message) { try { emit(message); } catch { this.disconnect(emit); } }

  notify(threadId, method, params, slot = params.turnId ?? params.turn?.id) {
    // A turn of a session that speaks through message_user, which no user started, waits to show until it answers.
    const waiting = this.waiting.get(params.turnId ?? params.turn?.id);
    const usage = method === 'thread/tokenUsage/updated';
    if (waiting?.deferred && waiting.rpc.id === threadId) { if (usage) logTokenUsage('held: its turn waits to show'); return waiting.deferred.push([method, structuredClone(params)]); }
    const hold = this.turnHolds.get(threadId);
    if (hold && (hold.turns.find(t => t.id === slot) ?? hold.turns.at(-1)) !== hold.turns[0]) { if (usage) logTokenUsage('held: an earlier turn is still open'); return hold.pending.push([method, structuredClone(params)]); }
    const listeners = threadId == null ? new Set([...this.notificationFilters.keys(), ...[...this.subscribers.values()].flatMap(s => [...s])]) : this.subscribers.get(threadId) ?? [];
    const barrier = this.notificationBarriers.get(threadId);
    checkSchema({ method, params });
    if (usage) {
      const { last, modelContextWindow } = params.tokenUsage, sent = [...listeners].filter(emit => !this.notificationFilters.get(emit)?.has(method)).length;
      logTokenUsage(`${modelContextWindow == null ? 'unknown' : `${last.totalTokens}/${modelContextWindow}`} to ${sent} client(s)${barrier ? ' after a response' : ''}`);
    }
    for (const emit of listeners) {
      if (this.notificationFilters.get(emit)?.has(method)) continue;
      const msg = { method, params: structuredClone(params) };
      barrier ? barrier.pending.push({ emit, message: msg }) : this.safeEmit(emit, msg);
    }
  }

  emitDirect(emit, method, params) {
    if (!emit || this.notificationFilters.get(emit)?.has(method)) return;
    checkSchema({ method, params });
    this.safeEmit(emit, { method, params: structuredClone(params) });
  }

  subscribe(id, emit) { (this.subscribers.get(id) ?? this.subscribers.set(id, new Set()).get(id)).add(emit); }

  unsubscribe(id, emit) {
    const s = this.subscribers.get(id);
    s?.delete(emit);
    if (s && !s.size) { this.lastUsed.set(id, Date.now()); this.subscribers.delete(id); }
    for (const p of this.notificationBarriers.get(id)?.pending ?? []) if (p.emit === emit) p.emit = p.message = null;
  }

  disconnect(emit) {
    this.attachments.disconnect(emit);
    for (const { kill } of this.execProcesses.get(emit)?.values() ?? []) kill();
    this.execProcesses.delete(emit);
    this.spawnGone.add(emit);
    for (const { stop } of this.spawnProcesses.get(emit)?.values() ?? []) stop?.();
    this.spawnProcesses.delete(emit);
    for (const { controller } of this.searches.get(emit)?.values() ?? []) controller.abort();
    this.searches.delete(emit);
    this.notificationFilters.delete(emit);
    for (const id of new Set([...this.subscribers.keys(), ...this.notificationBarriers.keys()])) this.unsubscribe(id, emit);
  }

  async discover({ cached = false } = {}) {
    if (this.discovery) return this.discovery;
    if (cached && this.catalogReady && this.catalogWatcher && !this.catalogStale) return;
    this.catalogWatcher ??= this.history.watchSessions(() => { this.catalogStale = true; }, () => { this.catalogWatcher = null; });
    this.catalogStale = false;
    this.discovery = this.refreshCatalog();
    try { await this.discovery; this.catalogReady = true; }
    catch (e) { this.catalogStale = true; throw e; }
    finally { this.discovery = undefined; }
  }

  catalogRecord(rpc, prev, id = rpc.id) {
    return { ...prev, id, path: rpc.sessionFile, cwd: rpc.cwd, name: rpc.state.sessionName ?? prev?.name, created: prev?.created ?? new Date(), modified: prev?.modified ?? new Date(), firstMessage: prev?.firstMessage };
  }

  async refreshCatalog() {
    const records = [...await this.history.listSessions(), ...(await this.history.listSessions({ root: this.attachedDir })).filter(r => this.meta.attached?.[r.id])], found = new Map(records.map(r => [r.id, r])), ids = new Set(found.keys());
    for (const id of new Set([...this.diskIds, ...this.loaded.keys()])) {
      let rpc = this.loaded.get(id);
      const cur = found.get(id), same = () => rpc && this.loaded.get(id) === rpc && rpc.id === id;
      if (same() && rpc.sessionFile && !cur && !this.diskIds.has(id) && !this.active.has(id) && !rpc.state.isStreaming && !rpc.state.isCompacting) {
        try { await rpc.refresh(); }
        catch (e) { if (!rpc.failure) throw e; if (this.loaded.get(id) === rpc) { this.loaded.delete(id); this.catalog.delete(id); } continue; }
      }
      const moved = same() && rpc.sessionFile && cur && await historyPath(cur.path) !== await historyPath(rpc.sessionFile) && same();
      if (!same()) rpc = undefined;
      if (this.meta.trashed?.[id] || (!moved && (!this.diskIds.has(id) || ids.has(id)))) continue;
      if (this.active.has(id) || rpc?.state.isStreaming || rpc?.state.isCompacting) { ids.add(id); continue; }
      this.catalog.delete(id);
      if (rpc) { this.loaded.delete(id); await rpc.close(); }
    }
    this.diskIds = ids;
    // A deleted thread stays gone for this Remote, also when a scan read its file before it moved.
    for (const r of records) if (!this.meta.trashPending?.[r.id]?.deleted && !this.deletedThreads.has(r.id)) this.catalog.set(r.id, r);
    // A Side Chat whose file went while no Pi had it leaves no record behind.
    for (const id of Object.keys(this.meta.attached ?? {})) {
      const r = this.catalog.get(id);
      if (!r || found.has(id) || this.loaded.has(id) || this.meta.trashed?.[id]) continue;
      // A scan may have read the directory before the file was written: only one that is gone goes.
      if (await stat(r.path).then(() => false, e => e.code === 'ENOENT') && this.catalog.get(id) === r && !this.loaded.has(id)) this.catalog.delete(id);
    }
    for (const [id, a] of Object.entries(this.meta.trashed ?? {})) this.catalog.set(id, { ...a.record, path: a.trashPath });
    for (const [id, rpc] of this.loaded) if (rpc.id === id) this.catalog.set(id, this.catalogRecord(rpc, this.catalog.get(id), id));
    const resolved = new Map(), real = p => resolved.get(p) ?? resolved.set(p, historyPath(p)).get(p);
    const paths = new Map(await Promise.all([...this.catalog.values()].filter(r => r.path).map(async r => [await real(this.meta.trashed?.[r.id]?.originalPath ?? r.path), r.id])));
    const parents = new Map(await Promise.all([...this.catalog.values()].map(async r => [r.id, r.parentSession ? await real(r.parentSession) : null])));
    for (const r of this.catalog.values()) r.parentSessionId = (parents.get(r.id) ? paths.get(parents.get(r.id)) : null) ?? (r.isSubAgent ? r.agentOwnerId : null) ?? null;
  }

  async openVerified(record, threadId) {
    const conflict = () => invalid('Session is open in a Pi outside pi-agents, so Codex Remote cannot join it. Quit that Pi first, then retry.');
    let rpc;
    try { rpc = await this.sessions.open({ cwd: record.cwd, sessionFile: record.path, ...this.sideChatOptions(threadId) }); }
    catch (e) { if (this.sessions.hosted && (await this.trash.sessionPids(record.path)).length) throw conflict(); throw e; }
    try {
      if (this.sessions.hosted && (await this.trash.sessionPids(record.path)).length > 1) throw conflict();
      if (rpc.id !== threadId || await historyPath(rpc.sessionFile) !== await historyPath(record.path)) {
        throw invalid('Pi opened a different session. Refresh the list before retrying.');
      }
      return rpc;
    } catch (e) { await rpc.close(); throw e; }
  }

  /** Whether the thread's session runs in Pi itself: always without pi-agents hosts, and for a Side Chat. */
  plain(threadId) { return !this.sessions.hosted || Boolean(this.meta.attached?.[threadId]); }

  /** A Side Chat runs in Pi itself, with the instructions it was opened with. */
  sideChatOptions(threadId) {
    const attached = this.meta.attached?.[threadId];
    return attached ? { plain: true, appendSystemPrompt: attached.instructions } : {};
  }

  async rpc(threadId) {
    await this.discover({ cached: true });
    if (this.catalog.get(threadId)?.isSubAgent) throw invalid('Sub-agent threads are read-only in Codex Remote.');
    if (this.isArchived(threadId)) throw invalid('Session is archived. Unarchive it before resuming or sending tasks.');
    const cached = this.loaded.get(threadId);
    if (cached && !cached.failure) {
      await this.discover({ cached: true });
      if (this.loaded.get(threadId) === cached) {
        try { await cached.refresh(); return cached; }
        catch (e) { if (cached.failure) { this.loaded.delete(threadId); this.catalog.delete(threadId); } throw e; }
      }
    }
    if (cached) this.loaded.delete(threadId);
    if (this.opening.has(threadId)) return this.opening.get(threadId);
    const opening = (async () => {
      const { record, history: { header, entries } } = await this.savedHistory(threadId, `Thread not found: ${threadId}`);
      if (record.isSubAgent) throw invalid('Sub-agent threads are read-only in Codex Remote.');
      this.checkHistory(header, threadId, 'resuming');
      if (this.plain(threadId)) await this.trash.assertSessionNotOpen(record.path);
      const rpc = await this.openVerified(record, threadId);
      if (!rpc.loadout) { rpc.loadout = messageUserLoadout(activeBranch(entries ?? []).map(e => e.type === 'message' ? e.message : undefined)); rpc.loadoutReady = true; }
      this.register(rpc);
      await this.joinExternalTurn(rpc);
      return rpc;
    })();
    this.opening.set(threadId, opening);
    try { return await opening; } finally { this.opening.delete(threadId); }
  }

  async savedHistory(threadId, notFound) {
    await this.discover({ cached: true });
    for (let refreshed = false; ; refreshed = true) {
      const record = this.catalog.get(threadId);
      if (record) { try { return { record, history: await this.history.readHistory(record.path) }; } catch (e) { if (refreshed || e.code !== 'ENOENT') throw e; } }
      else if (refreshed) throw invalid(notFound);
      await this.discover();
    }
  }

  register(rpc) {
    if (!this.loaded.has(rpc.id)) {
      rpc.remoteSettings = { model: modelKey(rpc.state.model), thinkingLevel: rpc.state.thinkingLevel };
      rpc.onEvent(e => { if (e.type === 'agent_settled' || e.type === 'compaction_end') this.lastUsed.set(rpc.id, Date.now()); this.event(rpc, e); });
    }
    this.loaded.set(rpc.id, rpc); this.lastUsed.set(rpc.id, Date.now()); this.inputEligibility.delete(rpc.id);
    this.catalog.set(rpc.id, this.catalogRecord(rpc, this.catalog.get(rpc.id)));
  }

  async entries(threadId) {
    const rpc = this.loaded.get(threadId);
    if (rpc && (this.meta.owned?.[threadId] || this.active.has(threadId) || this.steerSplits.has(threadId))) return this.rpcEntries(rpc);
    const read = () => { const r = this.catalog.get(threadId); if (!r) throw invalid(`Thread not found: ${threadId}`); return this.history.loadSession(r.path); };
    const history = await read().catch(async e => { if (e.code !== 'ENOENT') throw e; await this.discover(); return read(); });
    this.checkHistory(history.header, threadId, 'displaying');
    return history;
  }

/** Pi's turns as Codex shows them: those of a Remote turn as one, and quiet ones in the turn that answered before them. */
  mergeTurns(projection, active) {
    const deferred = Boolean(active?.deferred);
    let merged = [], lastMapped;
    // `openAnswer` has, for each merged turn, the index of the message_user answer that later answers extend until a user message.
    const quiet = new WeakMap(), openAnswer = new WeakMap();
    for (const p of projection.turns) {
      // A turn still waiting to show, as live.
      if (deferred && active.priorEntries && !active.priorEntries.has(p.id)) continue;
      const last = merged.at(-1), mapped = this.meta.entries[p.id]?.turnId ?? p.id;
      const id = mapped !== lastMapped ? mapped : projection.answers.has(p.id) ? p.id : last.id;
      lastMapped = mapped;
      const doneSplit = Boolean(this.meta.completedTurns?.[id] && id !== active?.turn.id);
      const status = p.status === 'inProgress' && id !== active?.turn.id ? (doneSplit ? 'completed' : 'interrupted') : p.status;
      const items = p.items.map(item => {
        const m = this.meta.entries[item.id], clientId = item.type === 'userMessage' && m?.clientId ? m.clientId : item.clientId;
        const fail = doneSplit && item.status === 'inProgress';
        return (m?.itemId ?? item.id) === item.id && clientId === item.clientId && !fail
          ? item
          : { ...item, id: m?.itemId ?? item.id, ...(item.type === 'userMessage' ? { clientId } : {}), ...(fail ? { status: 'failed', ...(item.type === 'dynamicToolCall' ? { success: false } : {}) } : {}) };
      });
      const into = last?.id === id ? last : undefined, nextItems = into ? [...last.items] : [];
      let open = into && openAnswer.get(last);
      p.items.forEach((raw, j) => {
        const item = items[j];
        if (item.type === 'userMessage') open = undefined;
        else if (projection.answerItems?.has(raw)) {
          if (open !== undefined) { nextItems[open] = { ...nextItems[open], text: `${nextItems[open].text}\n\n${item.text}` }; return; }
          open = nextItems.length;
        }
        nextItems.push(item);
      });
      if (into) Object.assign(last, { items: nextItems, status, error: p.error, completedAt: p.completedAt });
      else merged.push({ ...p, id, items: nextItems, status });
      openAnswer.set(merged.at(-1), open);
      if (projection.quiet?.has(p)) quiet.set(merged.at(-1), projection.quiet.get(p));
    }
    return foldQuietTurns(merged, quiet, active?.turn.id);
  }

  /** The turns before entry `before`, as they showed then. */
  async turnsBefore(threadId, before) {
    const rpc = this.loaded.get(threadId), { entries } = await this.entries(threadId), cut = entries.findIndex(e => e.id === before);
    if (cut < 0) return [];
    return this.mergeTurns(this.history.projectHistory(entries.slice(0, cut), { leafId: entries[cut].parentId, entryMappings: this.meta.entries, cwd: rpc?.cwd ?? this.catalog.get(threadId)?.cwd, senderThreadId: threadId }));
  }

  async turns(threadId) {
    const rpc = this.loaded.get(threadId), { entries, leafId } = await this.entries(threadId);
    if (rpc) this.rememberAgents(rpc, entries);
    const running = this.active.get(threadId);
    if (running && !running.split && !running.finished && this.reconcileEntries(running, entries)) await this.saveMetadata();
    for (const c of running?.compactionMappings ?? []) {
      if (running.split || running.finished || this.active.get(threadId) !== running) break;
      if (this.mapCompaction(running, c.item, c.result, entries)) await this.saveMetadata();
    }
    const active = this.active.get(threadId), prev = this.projections.get(threadId);
    const cur = prev?.metaRevision === this.metaRevision ? prev : undefined, sameEntries = cur?.entries?.deref() === entries;
    const projection = sameEntries && cur.leafId === leafId ? cur.projection
      : this.history.projectHistory(entries, { leafId, entryMappings: this.meta.entries, cwd: rpc?.cwd ?? this.catalog.get(threadId)?.cwd, senderThreadId: threadId, previous: cur?.projection });
    const deferred = Boolean(active?.deferred);
    let merged = cur?.projection === projection && cur.activeId === active?.turn.id && cur.deferred === deferred ? cur.merged : undefined;
    merged ??= this.mergeTurns(projection, active);
    this.projections.delete(threadId);
    this.projections.set(threadId, { projection, entries: sameEntries ? cur.entries : new WeakRef(entries), leafId, metaRevision: this.metaRevision, activeId: active?.turn.id, deferred, merged });
    if (this.projections.size > 16) this.projections.delete(this.projections.keys().next().value);
    merged = [...merged];
    if (active && !deferred) {
      const idx = merged.findIndex(t => t.id === active.turn.id);
      const items = new Map([...(merged[idx]?.items ?? []), ...active.turn.items].map(i => [i.id, i]));
      const live = structuredClone({ ...merged[idx], ...active.turn, items: [...items.values()], status: 'inProgress', error: null, completedAt: null, durationMs: null });
      idx === -1 ? merged.push(live) : (merged[idx] = live);
    }
    return merged;
  }

  async thread(threadId, includeTurns = false) {
    if (!this.catalog.has(threadId)) await this.discover();
    const r = this.catalog.get(threadId);
    if (!r) throw invalid(`Thread not found: ${threadId}`);
    const rpc = this.loaded.get(threadId), nickname = r.isSubAgent ? rpc?.state.sessionName ?? r.name ?? null : null;
    return {
      id: threadId, sessionId: threadId, cwd: r.cwd, path: r.path ?? null, name: rpc?.state.sessionName ?? r.name ?? null,
      preview: r.firstMessage ?? '', modelProvider: 'custom', cliVersion: 'pi', createdAt: seconds(r.created),
      updatedAt: seconds(r.modified), recencyAt: seconds(r.modified), ephemeral: !r.path || Boolean(this.loaded.get(threadId)?.sideChat),
      attachedToThreadId: this.meta.attached?.[threadId]?.parent ?? null,
      forkedFromId: r.isSubAgent ? null : this.meta.parents?.[threadId] ?? r.parentSessionId ?? null,
      parentThreadId: r.isSubAgent ? r.parentSessionId ?? null : null, status: this.threadStatus(threadId),
      turns: includeTurns ? await this.turns(threadId) : [], source: this.threadSource(r, nickname), threadSource: 'pi',
      agentNickname: nickname, agentRole: null,
      canAcceptDirectInput: !r.isSubAgent && !this.isArchived(threadId) && (this.inputEligibility.get(threadId) ?? Boolean(this.meta.owned?.[threadId])),
      extra: null, gitInfo: null, historyMode: 'paginated', projectId: null, section: null, sectionEnteredAt: null,
    };
  }

  threadSource(r, nickname = r.name ?? null) {
    if (!r.isSubAgent) return { custom: 'pi' };
    let anc = r, depth = 0; const seen = new Set();
    while (anc?.isSubAgent && !seen.has(anc.id)) { seen.add(anc.id); depth++; anc = this.catalog.get(anc.parentSessionId); }
    return anc && !anc.isSubAgent ? { subAgent: { thread_spawn: { parent_thread_id: r.parentSessionId, depth, agent_nickname: nickname } } } : { subAgent: { other: 'pi-agents' } };
  }

  /** `skipTurns`: the client reads the turns itself, so none are projected for the response. */
  async threadResponse(rpc, includeTurns = true, threadId = rpc.id, { skipTurns = false } = {}) {
    await rpc.refresh();
    const thread = await this.thread(threadId), turns = skipTurns ? [] : await this.turns(threadId);
    if (includeTurns) thread.turns = turns;
    return {
      thread, cwd: rpc.cwd, model: modelKey(rpc.state.model), reasoningEffort: rpc.state.thinkingLevel,
      ...defaultPolicy, sandbox: { type: 'dangerFullAccess' }, instructionSources: [], runtimeWorkspaceRoots: [rpc.cwd],
      initialTurnsPage: null, ...this.backwardsCursors(threadId, turns),
    };
  }

  async refreshThreadSettings(id) {
    const rpc = this.loaded.get(id);
    if (!rpc) return;
    await rpc.refresh();
    if (this.loaded.get(id) === rpc && (rpc.remoteSettings.model !== modelKey(rpc.state.model) || rpc.remoteSettings.thinkingLevel !== rpc.state.thinkingLevel)) this.notifyThreadSettings(rpc);
  }

  notifyThreadSettings(rpc) {
    const model = modelKey(rpc.state.model), effort = rpc.state.thinkingLevel === 'off' ? 'none' : rpc.state.thinkingLevel ?? null;
    rpc.remoteSettings = { model, thinkingLevel: rpc.state.thinkingLevel };
    this.notify(rpc.id, 'thread/settings/updated', { threadId: rpc.id, threadSettings: {
      disabledPluginIds: [], cwd: rpc.cwd, ...defaultPolicy, sandboxPolicy: { type: 'dangerFullAccess' },
      model, effort, summary: null, personality: null, collaborationMode: { mode: 'default', settings: { model, reasoning_effort: effort, developer_instructions: null } },
    } });
  }

  async acquireThreadMutation(threadId) {
    const prev = this.mutationQueues.get(threadId);
    if (!prev && this.mutating.has(threadId)) throw invalid('Thread configuration or history is changing. Retry after the current request finishes.');
    let release;
    const pending = new Promise(r => { release = r; });
    this.mutationQueues.set(threadId, pending);
    await prev;
    this.mutating.add(threadId);
    return () => { this.mutating.delete(threadId); if (this.mutationQueues.get(threadId) === pending) this.mutationQueues.delete(threadId); release(); };
  }

  async handle(message, emit) {
    if (message.id == null) return;
    let releaseMutation, barrier, responded = false;
    // A process reads no thread: a threadId it is given holds none.
    const threadId = message.method === 'process/spawn' ? undefined : message.params?.threadId;
    try {
      await this.ready;
      if (threadId) { await this.releases.get(threadId); this.inUse.set(threadId, (this.inUse.get(threadId) ?? 0) + 1); }
      // A Side Chat only reads its source's file, so it does not hold the source up; it checks the source is still there.
      const sideChat = message.method === 'thread/fork' && (message.params?.attachToSource || message.params?.ephemeral === true);
      if (threadId && mutatingMethods.has(message.method) && !sideChat) releaseMutation = await this.acquireThreadMutation(threadId);
      if (threadId && barrierMethods.has(message.method)) this.notificationBarriers.set(threadId, (barrier = { threadId, pending: [] }));
      const result = await this.dispatch(message.method, message.params ?? {}, emit, message.id);
      if (message.method === 'thread/resume') this.scheduleQueue(threadId);
      if (message.method === 'turn/start') await this.queueResume(threadId);
      this.onResponse(message, null, result);
      checkSchema({ id: message.id, result }, message.method);
      responded = true;
      try { emit({ id: message.id, result }); } catch (e) { this.disconnect(emit); throw e; }
      if ((message.method === 'thread/read' && message.params?.includeTurns) || (message.method === 'thread/resume' && !message.params?.excludeTurns)) {
        this.emitDirect(emit, 'deprecationNotice', { summary: 'Full-history reads of paginated threads are deprecated.', details: 'Use thread/turns/list and thread/items/list; resume with excludeTurns and initialTurnsPage.' });
      }
      if (message.method === 'thread/resume') void this.resumeTokenUsage(threadId).catch(() => logTokenUsage('skipped on resume: failed'));
      if (message.method === 'thread/settings/update') this.notifyThreadSettings(this.loaded.get(threadId));
      if (message.method === 'thread/revert') this.notify(threadId, 'thread/reverted', { threadId });
      if (message.method === 'thread/archive' || message.method === 'thread/unarchive') { this.subscribe(threadId, emit); this.notify(null, message.method === 'thread/archive' ? 'thread/archived' : 'thread/unarchived', { threadId }); }
    } catch (error) {
      if (message.method === 'turn/start') this.pausesBefore?.delete(threadId);
      if (responded) throw error;
      this.onResponse(message, error);
      try { emit({ id: message.id, error: { code: Number.isInteger(error.code) ? error.code : -32000, message: error.message, ...(error.data !== undefined ? { data: error.data } : {}) } }); }
      catch (e) { this.disconnect(emit); throw e; }
    } finally {
      try { for (const p of barrier?.pending ?? []) { const { emit: e, message: m } = p; p.emit = p.message = null; if (e) this.safeEmit(e, m); } }
      finally {
        if (barrier) this.notificationBarriers.delete(barrier.threadId);
        releaseMutation?.();
        if (this.inUse.has(threadId)) {
          const n = this.inUse.get(threadId) - 1;
          n ? this.inUse.set(threadId, n) : this.inUse.delete(threadId);
          this.lastUsed.set(threadId, Date.now());
          void this.releaseIdle();
        }
      }
    }
  }

  releasable(id, rpc) {
    const q = this.meta.queues?.[id], saved = !this.sessions.hosted && [...this.sessions.persistedPaths.values()].includes(rpc);
    return this.loaded.get(id) === rpc && !rpc.failure && !rpc.closing && !this.active.has(id) && !this.steerSplits.has(id) && !this.inUse.has(id) && !this.opening.has(id)
      && !rpc.state.isStreaming && !rpc.state.isCompacting && !rpc.state.pendingMessageCount && !(q?.items.length && !q.paused)
      && (saved || (!this.subscribers.has(id) && Date.now() - (this.lastUsed.get(id) ?? 0) >= this.releaseDelayMs));
  }

  async releaseIdle() {
    if (this.queueClosing) return;
    if (this.releasing) { this.releaseAgain = true; return; }
    this.releasing = true; this.releaseAgain = false;
    try {
      for (const [id, rpc] of [...this.loaded]) if (!this.mutating.has(id) && !this.mutationQueues.has(id) && this.releasable(id, rpc)) await this.releaseThread(id, rpc);
      for (const [cwd, opening] of [...this.probes]) {
        if (Date.now() - (this.probeUsed.get(cwd) ?? 0) < this.releaseDelayMs) continue;
        const rpc = await opening.catch(() => undefined);
        if (this.probes.get(cwd) !== opening || Date.now() - (this.probeUsed.get(cwd) ?? 0) < this.releaseDelayMs || rpc?.pending.size) continue;
        this.probes.delete(cwd); await rpc?.close();
      }
    } finally { this.releasing = false; if (this.releaseAgain) void this.releaseIdle(); }
  }

  async releaseThread(id, rpc) {
    let done, release;
    this.releases.set(id, new Promise(r => { done = r; }));
    try {
      release = await this.acquireThreadMutation(id);
      if (!this.releasable(id, rpc)) return;
      await rpc.refresh();
      if (!this.releasable(id, rpc)) return;
      await rpc.close();
      this.loaded.delete(id); this.lastUsed.delete(id);
      this.notify(null, 'thread/closed', { threadId: id });
      this.setRunningAgents(id, new Set());
    } catch { this.lastUsed.set(id, Date.now()); }
    finally { release?.(); this.releases.delete(id); done(); }
  }

  async settingsProbe(cwd = this.cwd) {
    const own = p => stat(join(resolve(p), '.pi')).then(() => true, () => false);
    return this.probeRpc((await own(cwd)) || (await own(this.cwd)) ? cwd : this.cwd);
  }

  async probeRpc(cwd = this.cwd) {
    cwd = resolve(cwd);
    const opening = this.probes.get(cwd) ?? this.probes.set(cwd, this.sessions.open({ cwd, ephemeral: true })).get(cwd);
    this.probeUsed.set(cwd, Date.now());
    try {
      const rpc = await opening;
      this.probeUsed.set(cwd, Date.now());
      if (rpc.failure) {
        if (this.probes.get(cwd) === opening) this.probes.set(cwd, rpc.close().then(() => this.sessions.open({ cwd, ephemeral: true })));
        return this.probeRpc(cwd);
      }
      return rpc;
    } catch (e) { if (this.probes.get(cwd) === opening) this.probes.delete(cwd); throw e; }
  }

  dispatch(method, params, emit, requestId) {
    if (!Object.hasOwn(handlers, method)) throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
    return handlers[method].call(this, params, emit, requestId);
  }

  async close() {
    this.queueClosing = true;
    clearInterval(this.releaseTimer);
    this.catalogWatcher?.close(); this.attachments.close(); this.previews.close();
    for (const m of this.execProcesses.values()) for (const { kill } of m.values()) kill();
    for (const m of this.spawnProcesses.values()) for (const { stop } of m.values()) stop?.();
    for (const m of this.searches.values()) for (const { controller } of m.values()) controller.abort();
    this.searches.clear();
    // Turns a pi-agents host goes on with: record the user messages they showed, so the next Remote keeps their items.
    // A host that does not answer within seconds holds no one up.
    // One that settled meanwhile also finishes.
    await Promise.race([Promise.allSettled([...this.active.values()].filter(a => a.rpc.hosted && a.priorEntries).flatMap(a => [a.finishing, (async () => {
      const { entries } = await this.rpcEntries(a.rpc);
      if (this.recordUsers(a, entries) || a.metaDirty) { a.metaDirty = false; await this.saveMetadata(); }
    })()])), new Promise(r => setTimeout(r, 5000).unref())]);
    await this.sessions.close();
    await this.saving;
  }
}

Object.assign(Protocol.prototype, turnsMethods, threadsMethods, queueMethods);
