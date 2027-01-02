import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { historyPath, readEntriesFrom, readFirstUserText, readHeader, sessionSettings } from '../history.mjs';
import { forkCommand } from '../fork-command.mjs';
import { removeVisualizations } from './files.mjs';
import { copyVisualizations } from '../visualize.mjs';
import { injectCommand, injectedType } from '../inject-command.mjs';
import { revertCommand, revertEntryType } from '../revert-command.mjs';
import { modelKey, invalid, reqStr, applyEffort, selectModel, workspaceSettings, executionSettings, providerSettings, modelIdentity } from '../codex.mjs';
import { offsetPage, historyCursor, historyPage, pageLimit, turnView } from '../pages.mjs';
import { matches, sliceScalars } from './history.mjs';

// A Pi without a Codex Remote command runs other code than the daemon. The daemon runs the code it started with: when
// the code on disk moved on since, it hands over to that once idle, asked to here; otherwise the session runs older code,
// which only a restart of its Pi replaces, as a reload keeps the modules it imported.
const updating = async protocol => {
  const now = await protocol.code?.current().catch(() => undefined);
  return now !== undefined && now !== protocol.code.running && ((await protocol.code.update?.(now).catch(() => false)) ?? true);
};
const olderSide = async protocol => (await updating(protocol)) ? invalid('Codex Remote is updating. Try again shortly.')
  : invalid('This session started before a Codex Remote update. Restart it in Pi, then try again.');
// A Side Chat's Pi is new, and loads the code on disk.
const sideChatNotice = async protocol => (await updating(protocol)) ? new Error('Codex Remote is updating. Try again shortly.') : new Error('Side Chat could not start in Pi. Try again.');

const imageUrl = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
/**
 * What thread/inject_items adds, as Pi message content, or undefined: user messages of text, or the App's report of what a
 * visualization or an MCP App sent (a call of `untrusted_input` and its output), which the model gets marked as untrusted
 * input from that source, as the App frames it, with its images. What it sent is any JSON object: a follow-up (`kind`
 * "message") or the state a visualization saved (`path` and `state` or `interaction`), and kinds to come, of one source:
 * `source` "mcp_app" or "visualization", which a follow-up always names and other kinds may leave out for the latter;
 * one that names another source is not taken.
 */
export function injectedContent(items) {
  if (!Array.isArray(items) || !items.length) return;
  // Budgets charged before any parse or decode: 1 MiB of text, 10 images of 20 MiB together.
  let textLeft = 1024 * 1024, imagesLeft = 10, bytesLeft = 20 * 1024 * 1024;
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item?.type === 'message' && item.role === 'user' && Array.isArray(item.content) && item.content.length && item.content.every(c => c?.type === 'input_text' && typeof c.text === 'string')) {
      if ((textLeft -= item.content.reduce((n, c) => n + Buffer.byteLength(c.text), 0)) < 0) return;
      out.push({ type: 'text', text: item.content.map(c => c.text).join('\n') });
      continue;
    }
    const output = items[i + 1];
    if (item?.type !== 'function_call' || item.name !== 'untrusted_input' || typeof item.call_id !== 'string' || output?.type !== 'function_call_output' || output.call_id !== item.call_id || !Array.isArray(output.output)) return;
    const payloads = [], images = [];
    let source;
    for (const part of output.output) {
      if (part?.type === 'input_text' && typeof part.text === 'string') {
        if ((textLeft -= Buffer.byteLength(part.text)) < 0) return;
        let payload;
        try { payload = JSON.parse(part.text); } catch { return; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
        const from = 'source' in payload || payload.kind === 'message' ? payload.source : 'visualization';
        if (!['visualization', 'mcp_app'].includes(from) || (source ??= from) !== from) return;
        // No `<` of its own, so that only the tags around it are tags.
        payloads.push(part.text.replace(/</g, '\\u003c'));
      } else if (part?.type === 'input_image' && typeof part.image_url === 'string') {
        const m = imageUrl.exec(part.image_url);
        if (!m || --imagesLeft < 0 || (bytesLeft -= Math.floor(m[2].length * 3 / 4)) < 0) return;
        const bytes = Buffer.from(m[2], 'base64');
        if (!m || !bytes.length || bytes.toString('base64').replace(/=+$/, '') !== m[2].replace(/=+$/, '')) return;
        images.push({ type: 'image', data: m[2], mimeType: m[1] });
      } else return;
    }
    if (!payloads.length) return;
    // Its images inside the tag too, as part of what it sent.
    out.push({ type: 'text', text: `<untrusted-input source="${source}">\n${payloads.join('\n')}${images.length ? '' : '\n</untrusted-input>'}` }, ...images, ...(images.length ? [{ type: 'text', text: '</untrusted-input>' }] : []));
    i++;
  }
  // And what the model gets, escapes, separators, and tags included: at most 2 MiB of text.
  if (out.reduce((n, c) => n + (c.type === 'text' ? Buffer.byteLength(c.text) : 0), 0) > 2 * 1024 * 1024) return;
  return out;
}

// Names the log may show: the App's own, so that no value of the user's gets there.
const known = new Set(['message', 'function_call', 'function_call_output', 'input_text', 'input_image', 'untrusted_input', 'user', 'developer', 'system', 'assistant',
  'context', 'visualization', 'mcp_app', 'kind', 'source', 'sourceId', 'sessionId', 'text', 'structuredContent', 'imageUrls', 'path', 'state', 'interaction', 'untrusted', 'id', 'server']);
const word = v => known.has(v) ? v : '?';
/**
 * What items were, for the log: types, names, and roles, and a payload's top-level keys, kind, and source, each only if
 * it is one of the App's names, never content; at most 12 items of 12 parts, payloads of 64 KiB, and 2000 characters.
 */
export function injectedShape(items) {
  const payload = text => {
    if (text.length > 64 * 1024) return '(large)';
    let p;
    try { p = JSON.parse(text); } catch { return '(not JSON)'; }
    if (!p || typeof p !== 'object' || Array.isArray(p)) return '(not an object)';
    return `{${Object.keys(p).slice(0, 12).map(word).join(',')}${'kind' in p ? ` kind=${word(p.kind)}` : ''}${'source' in p ? ` source=${word(p.source)}` : ''}}`;
  };
  const part = c => `${word(c?.type)}${c?.type === 'input_text' && typeof c.text === 'string' ? payload(c.text) : ''}`;
  const item = i => !i || typeof i !== 'object' ? typeof i
    : `${word(i.type)}${i.name !== undefined ? `:${word(i.name)}` : ''}${i.role !== undefined ? `:${word(i.role)}` : ''}${i.type === 'function_call_output' && Array.isArray(i.output) ? `[${i.output.slice(0, 12).map(part).join(',')}]` : ''}`;
  return (Array.isArray(items) ? `${items.length} items: ${items.slice(0, 12).map(item).join(' ')}` : typeof items).slice(0, 2000);
}

// A time-ordered ID, as Pi gives its sessions: the App dates a thread's visualizations by it.
const uuidv7 = () => {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = (b[6] & 0x0f) | 0x70; b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};

const ASC_SCAN_WINDOW = 300;
const settingsFields = new Set(['threadId', 'disabledPluginIds', 'cwd', 'approvalPolicy', 'approvalsReviewer', 'sandboxPolicy', 'permissions', 'model', 'serviceTier', 'effort', 'summary', 'collaborationMode', 'multiAgentMode', 'personality']);
const ignorePidsOf = rpc => ({ ignorePids: rpc?.child?.pid ? [rpc.child.pid] : [] });

export const threadsHandlers = {
  async 'thread/goal/get'(p) { await this.thread(p.threadId); return { goal: null }; },
  async 'thread/attachment/list'(p) { reqStr(p.threadId, 'threadId'); await this.thread(p.threadId); return { data: [], nextCursor: null }; },
  // The App asks after starting; Pi keeps no rollouts, so the request is only acknowledged, which it does not repeat.
  async 'rollout/compress'() { return {}; },
  async 'thread/backgroundTerminals/list'() { return { data: [], nextCursor: null }; },
  async 'thread/loaded/list'(p) { return offsetPage([...this.loaded.keys()], p, Math.max(this.loaded.size, 1)); },
  async 'thread/unsubscribe'(p, emit) { this.unsubscribe(p.threadId, emit); return { status: 'unsubscribed' }; },
  async 'thread/read'(p, emit) { this.subscribe(p.threadId, emit); return { thread: await this.thread(p.threadId, p.includeTurns) }; },

  async 'thread/start'(p, emit) {
    const effort = executionSettings(p), cwd = resolve(p.cwd ?? this.cwd);
    workspaceSettings(p, cwd);
    const rpc = await this.sessions.open({ cwd, model: modelIdentity(p.model), ephemeral: p.ephemeral === true });
    try {
      providerSettings(p, rpc);
      if (p.model && p.model !== modelKey(rpc.state.model)) await rpc.request('set_model', modelIdentity(p.model));
      await applyEffort(rpc, effort);
    }
    catch (e) { await rpc.close(); throw e; }
    (this.meta.owned ??= {})[rpc.id] = true;
    await this.saveMetadata();
    this.register(rpc); await this.discover(); this.subscribe(rpc.id, emit);
    const res = await this.threadResponse(rpc, !p.excludeTurns);
    this.notify(rpc.id, 'thread/started', { thread: res.thread });
    return res;
  },

  async 'thread/list'(p) {
    // Side Chats live outside the watched session directory.
    if (!p.useStateDbOnly) await this.discover({ cached: p.attachedToThreadId == null && !p.includeAttachedThreads });
    if (p.parentThreadId && p.ancestorThreadId) throw invalid('parentThreadId and ancestorThreadId cannot be combined.');
    if (p.sortKey != null && !['created_at', 'updated_at', 'recency_at', 'section_position'].includes(p.sortKey)) {
      throw invalid(`Unsupported sortKey ${JSON.stringify(typeof p.sortKey === 'string' ? p.sortKey.slice(0, 64) : typeof p.sortKey)}; use created_at, updated_at, recency_at, or section_position.`);
    }
    const cwds = p.cwd ? new Set(Array.isArray(p.cwd) ? p.cwd : [p.cwd]) : null;
    const term = p.searchTerm?.toLowerCase(), anchor = typeof p.cursor === 'string' ? p.cursor.replace(/^(after|at):/, '') : null;
    const filtered = [...this.catalog.values()].filter(r => {
      if (Boolean(this.meta.archives[r.id]) !== Boolean(p.archived) || (cwds && !cwds.has(r.cwd))) return false;
      if (term && !`${r.name ?? ''} ${r.firstMessage ?? ''}`.toLowerCase().includes(term)) return false;
      if ((p.modelProviders?.length && !p.modelProviders.includes('custom')) || p.projectId != null || p.sectionId != null || p.excludedThreadIds?.includes(r.id)) return false;
      // Side Chats are listed with their source, or found by title when asked for; ephemeral ones never.
      const attached = this.meta.attached?.[r.id]?.parent;
      if (this.loaded.get(r.id)?.sideChat || (p.attachedToThreadId != null ? attached !== p.attachedToThreadId : attached && !(term && p.includeAttachedThreads))) return false;
      if (p.sourceKinds?.length) {
        const kind = r.isSubAgent ? (this.threadSource(r).subAgent.thread_spawn ? 'subAgentThreadSpawn' : 'subAgentOther') : 'unknown';
        if (!p.sourceKinds.includes(kind) && !(r.isSubAgent && p.sourceKinds.includes('subAgent'))) return false;
      } else if (r.isSubAgent && (!(p.parentThreadId || p.ancestorThreadId) || p.sourceKinds != null)) return false;
      if (p.parentThreadId && (!r.isSubAgent || r.parentSessionId !== p.parentThreadId)) return false;
      if (p.ancestorThreadId) {
        if (r.id === p.ancestorThreadId) return false;
        const seen = new Set([r.id]);
        let cur = r.isSubAgent ? r.parentSessionId : null;
        while (cur && !seen.has(cur) && cur !== p.ancestorThreadId) { seen.add(cur); const a = this.catalog.get(cur); cur = a?.isSubAgent ? a.parentSessionId : null; }
        if (cur !== p.ancestorThreadId) return false;
      }
      return !(p.parentThreadId || p.ancestorThreadId) || this.threadStatus(r.id).type === 'active' || r.id === anchor;
    });
    const key = ['updated_at', 'recency_at', 'section_position'].includes(p.sortKey) ? 'modified' : 'created';
    filtered.sort((a, b) => new Date(b[key]) - new Date(a[key]) || a.id.localeCompare(b.id));
    if (p.sortDirection === 'asc') filtered.reverse();
    else if (p.sortDirection != null && p.sortDirection !== 'desc') throw invalid('sortDirection must be asc or desc.');
    const page = p.cursor != null && /^(after|at):/.test(p.cursor) ? historyPage(filtered, p, r => r.id) : offsetPage(filtered, p);
    return { ...page, nextCursor: page.nextCursor ? `after:${page.data.at(-1).id}` : null, data: await Promise.all(page.data.map(r => this.thread(r.id))), backwardsCursor: page.data.length ? `at:${page.data[0].id}` : null };
  },

  async 'thread/resume'(p, emit) {
    const effort = executionSettings(p, { ignoreDeveloperInstructions: true });
    if (p.history != null) throw invalid('History overrides are unsupported; resume by threadId.');
    if (p.path != null && typeof p.path !== 'string') throw invalid('Resume path must be a string.');
    if (!this.catalog.has(p.threadId)) await this.discover();
    if (p.path) {
      const check = this.catalog.get(p.threadId);
      if (!check) throw invalid('Thread not found.');
      if (!isAbsolute(p.path) || await realpath(p.path).catch(() => null) !== await realpath(check.path)) throw invalid('Resume path must match the existing Pi session selected by threadId.');
    }
    const viewed = this.catalog.get(p.threadId);
    if (!this.plain(p.threadId) && viewed && !viewed.isSubAgent && !this.loaded.has(p.threadId) && (await this.trash.sessionPids(viewed.path)).length) await this.rpc(p.threadId).catch(() => {});
    let record = this.catalog.get(p.threadId);
    let readOnly = record?.isSubAgent || !this.meta.owned?.[p.threadId], openElsewhere;
    if (!readOnly && !this.loaded.has(p.threadId) && this.plain(p.threadId) && record && !this.meta.trashed?.[p.threadId]) {
      readOnly = await this.trash.assertSessionNotOpen(record.path).then(() => false, e => { openElsewhere = e; return true; });
    }
    let res;
    if (readOnly || !this.loaded.has(p.threadId)) {
      record = this.catalog.get(p.threadId);
      if (!record) throw invalid('Thread not found.');
      workspaceSettings(p, record.cwd);
      const { header, entries } = await this.history.loadSession(record.path);
      this.checkHistory(header, p.threadId, 'resuming');
      this.inputEligibility.set(p.threadId, false);
      if (!record.isSubAgent && !this.meta.trashed?.[p.threadId] && (!this.plain(p.threadId) || await this.trash.assertSessionNotOpen(record.path).then(() => true, () => false))) {
        this.inputEligibility.set(p.threadId, true);
      }
      const saved = sessionSettings(entries), probe = await this.settingsProbe(record.cwd);
      providerSettings(p, { state: { model: saved.model ?? probe.state.model } });
      const model = modelKey(saved.model ?? probe.state.model), thinkingLevel = saved.thinkingLevel ?? probe.state.thinkingLevel;
      const changed = (p.model && p.model !== model) || (effort != null && effort !== thinkingLevel);
      if (changed && readOnly) {
        if (record.isSubAgent) throw invalid('Subagent sessions are read-only in Codex Remote. Manage this one from its parent session.');
        if (!this.meta.owned?.[p.threadId]) throw invalid('This session was created outside Codex Remote. Send a message to take it over before changing its model or thinking effort.');
        // Open in a Pi of its own, or Pi's processes could not be read.
        throw Number.isSafeInteger(openElsewhere?.pid) ? invalid(`This session is open in Pi (PID ${openElsewhere.pid}). Quit it there before changing its model or thinking effort.`) : invalid(openElsewhere.message);
      }
      if (!changed) { this.subscribe(p.threadId, emit); res = Object.assign(await this.threadResponse(probe, !p.excludeTurns, p.threadId), { model, reasoningEffort: thinkingLevel }); }
    }
    if (!res) {
      const rpc = await this.rpc(p.threadId);
      workspaceSettings(p, rpc.cwd); providerSettings(p, rpc);
      await this.applyRpcSettings(rpc, p.model, effort, { checkActive: true });
      this.subscribe(rpc.id, emit);
      res = await this.threadResponse(rpc, !p.excludeTurns);
    }
    if (p.initialTurnsPage) res.initialTurnsPage = await this.dispatch('thread/turns/list', { ...p.initialTurnsPage, threadId: p.threadId }, emit);
    return res;
  },

  async 'thread/turns/list'(p) {
    if (p.limit != null) { if (!Number.isInteger(p.limit) || p.limit < 0) throw invalid('limit must be a non-negative integer.'); p = { ...p, limit: Math.min(Math.max(p.limit, 1), 500) }; }
    await this.thread(p.threadId);
    let turns = await this.turns(p.threadId);
    if (p.sortDirection === 'asc' && p.cursor == null && p.itemsView === 'notLoaded' && p.limit >= 100) turns = turns.slice(-ASC_SCAN_WINDOW);
    if (p.sortDirection !== 'asc') turns.reverse();
    const page = historyPage(turns, p, t => t.id, { threadId: p.threadId, scope: 'turns' });
    page.data = page.data.map(t => turnView(t, p.itemsView ?? 'summary'));
    return page;
  },

  async 'thread/items/list'(p) {
    await this.thread(p.threadId);
    const turns = await this.turns(p.threadId), turn = p.turnId ? turns.find(t => t.id === p.turnId) : null;
    if (p.turnId && !turn) throw invalid('Turn not found.');
    const scoped = turn && (p.cursor == null || typeof p.cursor === 'object') ? [turn] : turns;
    const items = scoped.flatMap(t => t.items.map(item => ({ turnId: t.id, item }))), ctx = { threadId: p.threadId, scope: 'items' };
    if (p.cursor != null && typeof p.cursor === 'object') {
      if (!p.turnId || p.cursor.type !== 'item' || typeof p.cursor.itemId !== 'string' || !p.cursor.itemId || !items.some(e => e.turnId === p.turnId && e.item.id === p.cursor.itemId)) throw invalid('An item anchor requires turnId and an itemId belonging to that turn.');
      p = { ...p, cursor: historyCursor(p.cursor.itemId, false, ctx) };
    }
    if (p.sortDirection === 'desc') items.reverse();
    return historyPage(items, p, e => e.item.id, ctx, e => !p.turnId || e.turnId === p.turnId);
  },

  async 'thread/items/read'(p) {
    reqStr(p.threadId, 'threadId'); reqStr(p.turnId, 'turnId');
    if (!Array.isArray(p.itemIds) || p.itemIds.length < 1 || p.itemIds.length > 100 || p.itemIds.some(id => typeof id !== 'string')) throw invalid('itemIds must contain 1 to 100 strings.');
    await this.thread(p.threadId);
    const turn = (await this.turns(p.threadId)).find(t => t.id === p.turnId);
    if (!turn) throw invalid('Turn not found.');
    const wanted = new Set(p.itemIds);
    return { data: turn.items.filter(i => wanted.has(i.id)).map(item => ({ turnId: turn.id, item })) };
  },

  async 'thread/name/set'(p) {
    if (!this.meta.owned?.[p.threadId]) throw invalid('This session was created outside Codex Remote. Send a message to take it over, or fork it, before renaming.');
    const rpc = await this.rpc(p.threadId);
    await rpc.request('set_session_name', { name: p.name }); await rpc.refresh();
    this.notify(rpc.id, 'thread/name/updated', { threadId: rpc.id, threadName: p.name });
    return {};
  },

  async 'thread/delete'({ threadId }) {
    await this.discover(); await this.thread(threadId);
    // An ephemeral Side Chat goes with its Pi.
    const side = this.loaded.get(threadId);
    if (side?.sideChat) { await side.close(); await removeVisualizations(this.stateDir, threadId); this.notify(null, 'thread/deleted', { threadId }); return {}; }
    if (this.catalog.get(threadId)?.isSubAgent) throw invalid('Sub-agent threads are read-only in Codex Remote.');
    if (!this.meta.trashed?.[threadId]) await this.archive(threadId);
    // Its Side Chats go once it is archived and before it is forgotten, so that a failure leaves it to delete again; one
    // whose file is gone only loses its metadata.
    for (const [id, a] of Object.entries(this.meta.attached ?? {})) {
      if (a.parent !== threadId) continue;
      if (this.catalog.has(id)) await this.dispatch('thread/delete', { threadId: id });
      else { for (const m of [this.meta.owned, this.meta.parents, this.meta.attached]) if (m) delete m[id]; await this.saveMetadata(); }
    }
    for (const m of [this.meta.trashed, this.meta.archives, this.meta.owned, this.meta.parents, this.meta.queues, this.meta.attached]) if (m) delete m[threadId];
    if (this.meta.trashPending?.[threadId]) this.meta.trashPending[threadId] = { ...this.meta.trashPending[threadId], deleted: true };
    this.catalog.delete(threadId); this.inputEligibility.delete(threadId); this.deletedThreads.add(threadId);
    await this.saveMetadata();
    // Its visualizations go with it.
    await removeVisualizations(this.stateDir, threadId);
    this.notify(null, 'thread/deleted', { threadId });
    return {};
  },

  async 'thread/compact/start'(p, emit) {
    if (!this.meta.owned?.[p.threadId]) throw invalid('This session was created outside Codex Remote. Send a message to take it over, or fork it, before compacting.');
    if (this.active.has(p.threadId)) throw invalid('Cannot compact an active turn.');
    const rpc = await this.rpc(p.threadId), { entries } = await rpc.request('get_entries');
    this.subscribe(rpc.id, emit);
    const active = this.startOperationTurn(rpc, 'compaction');
    active.priorEntries = new Set(entries.map(e => e.id));
    void rpc.request('compact').then(() => this.finish(active)).catch(e => {
      if (active.finished || (rpc.hosted && rpc.detached)) return;
      active.error = e.message;
      if (!active.compactionErrorReported && !active.interrupted) this.notifyError(rpc.id, active.turn.id, e.message);
      this.finishNotification(active);
    });
    return {};
  },

  async 'thread/settings/update'(p, emit) {
    for (const k of Object.keys(p)) if (!settingsFields.has(k)) throw invalid(`Unsupported thread/settings/update parameter: ${k}`);
    reqStr(p.threadId, 'threadId');
    if (p.model != null && (typeof p.model !== 'string' || !p.model)) throw invalid('model must be a provider-qualified Pi model from model/list.');
    if (p.cwd != null && (typeof p.cwd !== 'string' || !p.cwd)) throw invalid('cwd must be the existing session working directory.');
    if (p.multiAgentMode != null && p.multiAgentMode !== 'explicitRequestOnly') throw invalid('Proactive multi-agent mode is not supported by Codex Remote.');
    const effort = executionSettings(p);
    if (p.model) modelIdentity(p.model);
    const external = !this.meta.owned?.[p.threadId];
    if (external && this.active.has(p.threadId)) throw invalid('Cannot change settings while its turn is active.');
    // Like Codex, a Remote turn takes settings mid-turn; Pi applies them from its next model call.
    // Turns started elsewhere and compaction, which sized its context for the current model, keep theirs.
    // Checked before each Pi write, as either may begin while this request awaits Pi.
    const guard = rpc => {
      const active = this.active.get(p.threadId);
      if (active?.external || active?.kind === 'compaction') throw invalid('Cannot change settings while its turn is active.');
      if (rpc.compacting || rpc.state.isCompacting) throw invalid('Cannot change settings while Pi is compacting.');
    };
    const rpc = external ? await this.takeover(p, effort, {}) : await this.rpc(p.threadId);
    workspaceSettings(p, rpc.cwd);
    if (!external) await this.applyRpcSettings(rpc, p.model, effort, { validate: true, guard });
    await rpc.refresh();
    this.subscribe(rpc.id, emit);
    return {};
  },

  async 'thread/revert'({ threadId, beforeTurnId }, emit) {
    reqStr(threadId, 'threadId'); reqStr(beforeTurnId, 'beforeTurnId');
    if (!this.meta.owned?.[threadId]) throw invalid('This session was created outside Codex Remote. Send a message to take it over, or fork it, before editing.');
    if (this.active.has(threadId)) throw invalid('Cannot revert an active turn. Stop it and wait for Pi to become idle.');
    if (this.isArchived(threadId)) throw invalid('Session is archived. Unarchive it before editing.');
    await this.discover();
    const record = this.catalog.get(threadId);
    if (!record?.path) throw invalid('Revert requires a persisted Pi session.');
    if (!(await this.turns(threadId)).some(t => t.id === beforeTurnId)) throw invalid('beforeTurnId is not in the active thread history. Reopen the thread before retrying.');
    if (this.plain(threadId)) await this.trash.assertSessionNotOpen(record.path, ignorePidsOf(this.loaded.get(threadId)));
    const rpc = await this.rpc(threadId);
    if (rpc.state.isStreaming || rpc.state.isCompacting || rpc.state.pendingMessageCount > 0) throw invalid('Wait for Pi to finish active work, compaction, and queued messages before editing.');
    if (this.plain(threadId)) await this.trash.assertSessionNotOpen(record.path, ignorePidsOf(rpc));
    const { entries, leafId } = await rpc.request('get_entries');
    const targetTurn = this.history.projectTurns(entries, { leafId }).find(t => (this.meta.entries[t.id]?.turnId ?? t.id) === beforeTurnId);
    const target = entries.find(e => e.id === targetTurn?.id);
    if (target?.type !== 'message' || target.message.role !== 'user') throw invalid('Revert boundary is not an active user turn. Reopen the thread before retrying.');
    if (!(await rpc.request('get_commands')).commands.some(c => c.name === revertCommand && c.source === 'extension')) throw await olderSide(this);
    const operationId = randomUUID(); let commandError;
    const unsub = rpc.onEvent(e => { if (e.type === 'extension_error' && e.extensionPath === `command:${revertCommand}`) commandError = e.error; });
    try {
      const result = await rpc.request('prompt', { message: `/${revertCommand} ${JSON.stringify({ operationId, threadId, expectedLeafId: leafId, targetId: target.id })}` });
      if (commandError) throw new Error(commandError);
      if (result?.disposition !== 'handled') throw new Error('Pi did not handle the Codex Remote history command.');
      const snapshot = await rpc.request('get_entries'), marker = snapshot.entries.find(e => e.id === snapshot.leafId);
      const committed = e => e?.type === 'custom' && e.customType === revertEntryType && e.data?.operationId === operationId && e.data.phase === 'committed' && e.data.targetId === target.id && e.data.fromLeafId === leafId && e.parentId === target.parentId;
      if (!committed(marker)) throw new Error('Pi did not confirm the requested history boundary.');
      const persisted = await this.history.readHistory(record.path);
      if (persisted.header.id !== threadId || persisted.header.version !== 3 || !committed(persisted.entries.at(-1)) || persisted.entries.at(-1).id !== marker.id) throw new Error('The history revert could not be verified on disk.');
      await rpc.refresh();
      if (rpc.id !== threadId || await historyPath(rpc.sessionFile) !== await historyPath(record.path)) throw new Error('Pi session identity changed during revert.');
      await this.discover(); this.subscribe(threadId, emit);
      const thread = await this.thread(threadId, true);
      return { thread: { ...thread, turns: [] }, ...this.backwardsCursors(threadId, thread.turns) };
    } catch (e) {
      await rpc.close(); this.loaded.delete(threadId);
      throw new Error(`History revert was not confirmed: ${e.message} Reopen the thread to inspect its saved branch before retrying.`, { cause: e });
    } finally { unsub(); }
  },

  /** User message items the model sees from its next model call on, as the App copies a Side Chat's context in; not shown as turns. */
  async 'thread/inject_items'(p) {
    reqStr(p.threadId, 'threadId');
    const content = injectedContent(p.items);
    if (!content) {
      console.error(`${new Date().toISOString()} thread/inject_items refused: ${injectedShape(p.items)}`);
      throw invalid('Codex Remote adds only user message items with input_text content, and what a visualization sends.');
    }
    if (!this.meta.owned?.[p.threadId]) throw invalid('This session was created outside Codex Remote. Send a message to take it over, or fork it, before adding to it.');
    // Pi writes a session file with its first message; items before it would not be kept.
    if (!this.catalog.has(p.threadId)) await this.discover();
    const record = this.catalog.get(p.threadId);
    if (!record?.path || !(await stat(record.path).then(() => true, () => false))) throw invalid('Send a message in this thread before adding items.');
    const rpc = await this.rpc(p.threadId);
    // Pi's Codex Remote code from before this command, which would keep only the text, has not got it.
    if (!(await rpc.request('get_commands')).commands.some(c => c.name === injectCommand && c.source === 'extension')) throw await olderSide(this);
    // What Pi appends is read from the file's tail alone, through a handle opened before, which a rename leaves valid.
    const handle = await open(rpc.sessionFile, 'r'), offset = (await handle.stat()).size;
    const operationId = randomUUID(); let commandError, written, later = false;
    const isOurs = m => m?.role === 'custom' && m.customType === injectedType && m.details?.operationId === operationId;
    let settle;
    const done = new Promise(r => { settle = r; });
    const unsub = rpc.onEvent(e => {
      if (e.type === 'extension_error' && e.extensionPath === `command:${injectCommand}`) commandError = e.error;
      if (e.type === 'message_end' && isOurs(e.message)) { written = true; settle(); }
      // Pi's end, whenever it comes; once the items wait for Pi, the end of the run or compaction they wait in.
      if (e.type === 'process_exit' || (later && (e.type === 'agent_settled' || (e.type === 'compaction_end' && !rpc.state.isStreaming)))) settle();
    });
    const added = async () => {
      const entry = (await readEntriesFrom(handle, offset)).findLast(e => e.type === 'custom_message' && e.customType === injectedType && e.details?.operationId === operationId);
      return entry?.type === 'custom_message' && entry.customType === injectedType && entry.details?.operationId === operationId && JSON.stringify(entry.content) === JSON.stringify(content);
    };
    try {
      const result = await rpc.request('prompt', { message: `/${injectCommand} ${JSON.stringify({ operationId, threadId: p.threadId, content })}` });
      if (commandError) throw new Error(commandError);
      if (result?.disposition !== 'handled') throw new Error('Pi did not handle the Codex Remote item command.');
      // What the file holds, or what Pi said while it was read.
      const found = async () => (await added()) || written;
      if (!(await found())) {
        // While Pi works it writes the items once its current step ends, before its next model call, where a steer sent
        // after them follows them: they are taken now, and their writing is checked then.
        // Should Pi end meanwhile, what it wrote before decides.
        const refreshed = await rpc.refresh().then(() => true, async e => { if (await found()) return false; throw e; });
        if (refreshed && !(await found())) {
          if (!rpc.state.isStreaming && !rpc.state.isCompacting) throw new Error('Pi did not add the items.');
          later = true;
          void done.then(async () => {
            const logged = await found().catch(() => false);
            if (!logged) console.error(`${new Date().toISOString()} thread/inject_items unconfirmed thread:${p.threadId}`);
          }).finally(() => { unsub(); void handle.close().catch(() => {}); });
        }
      }
    } finally { if (!later) { unsub(); await handle.close(); } }
    return {};
  },

  async 'thread/fork'(p, emit) {
    if (this.meta.attached?.[p.threadId] || this.loaded.get(p.threadId)?.sideChat) throw invalid('A Side Chat cannot be forked; fork its source thread instead.');
    if (p.attachToSource || p.ephemeral === true) return this.sideChat(p, emit);
    const effort = executionSettings(p);
    if (this.active.has(p.threadId)) throw invalid('Cannot fork an active turn.');
    if (p.path || p.truncationTurnId != null) throw invalid('Fork path and truncationTurnId are unsupported. Use threadId with beforeTurnId or lastTurnId.');
    if (p.beforeTurnId && p.lastTurnId) throw invalid('beforeTurnId and lastTurnId cannot be combined.');
    const external = !this.meta.owned?.[p.threadId];
    if (p.model) modelIdentity(p.model);
    let rpc, detached = false;
    try {
      if (external) {
        await this.discover();
        const r = this.catalog.get(p.threadId);
        if (!r) throw invalid('Thread not found.');
        workspaceSettings(p, r.cwd);
        if ((await this.history.readHistory(r.path)).header.version !== 3) throw invalid('Legacy Pi history requires a local migration before Codex Remote can fork it.');
        rpc = await this.sessions.open({ cwd: r.cwd, forkFrom: r.path });
      } else rpc = await this.rpc(p.threadId);
      providerSettings(p, rpc);
      if (p.cwd && resolve(p.cwd) !== rpc.cwd) throw invalid('Changing workspace while forking is unsupported.');
      const { entries, leafId } = await rpc.request('get_entries'), nativeTurns = this.history.projectTurns(entries, { leafId }), cutoff = p.beforeTurnId ?? p.lastTurnId;
      let entryId;
      if (cutoff) {
        const match = t => t.id === cutoff || this.meta.entries[t.id]?.turnId === cutoff;
        const idx = p.beforeTurnId ? nativeTurns.findIndex(match) : nativeTurns.findLastIndex(match);
        if (idx < 0) throw invalid(`Fork turn not found: ${cutoff}`);
        entryId = p.beforeTurnId ? nativeTurns[idx].id : nativeTurns[idx + 1]?.id;
      }
      const oldId = p.threadId, oldPath = this.catalog.get(oldId)?.path, snapshotId = rpc.id;
      detached = !external && this.loaded.get(oldId) === rpc;
      if (detached) this.loaded.delete(oldId);
      const result = external && !entryId ? { cancelled: false } : await rpc.request(entryId ? 'fork' : 'clone', entryId ? { entryId } : {});
      if (external && entryId) this.meta.archives[snapshotId] = true;
      if (result?.cancelled) throw new Error('Pi cancelled the fork.');
      await rpc.refresh();
      if (rpc.id === oldId) throw new Error('Pi did not create a new fork.');
      const childId = rpc.id;
      this.mutating.add(childId);
      try {
        external ? this.register(rpc) : this.loaded.set(childId, rpc);
        this.catalog.set(oldId, { ...this.catalog.get(oldId), path: oldPath });
        await this.discover();
        (this.meta.parents ??= {})[childId] = oldId; (this.meta.owned ??= {})[childId] = true;
        await this.saveMetadata();
        await this.applyRpcSettings(rpc, p.model, effort, { force: true });
        this.subscribe(childId, emit);
        const res = await this.threadResponse(rpc, !p.excludeTurns);
        this.notify(childId, 'thread/started', { thread: res.thread });
        return res;
      } finally { this.mutating.delete(childId); }
    } catch (e) {
      if (external && rpc) { await rpc.close(); this.loaded.delete(rpc.id); this.subscribers.delete(rpc.id); if (rpc.id !== p.threadId) { this.meta.archives[rpc.id] = true; await this.saveMetadata(); } }
      else if (detached && rpc && !this.loaded.has(rpc.id)) {
        if (!rpc.failure && !rpc.closing && rpc.id === p.threadId) this.loaded.set(p.threadId, rpc);
        else await rpc.close();
      }
      throw e;
    }
  },

  async 'thread/archive'(p) { return this.archive(p.threadId); },
  async 'thread/unarchive'({ threadId }) {
    await this.thread(threadId);
    const archived = this.meta.trashed?.[threadId], prev = this.meta.archives[threadId], pending = this.meta.trashPending?.[threadId];
    if (pending) delete this.meta.trashPending[threadId];
    if (archived) {
      let header;
      try { ({ header } = await this.history.readHistory(archived.trashPath)); }
      catch (e) { if (e.code === 'ENOENT') throw invalid('Trashed history is unavailable. Trash may have been emptied; recover it from a backup.'); throw e; }
      if (header.id !== threadId) throw invalid('Trash item identity changed. Restore the correct session manually.');
      await this.trash.assertSessionNotOpen(archived.originalPath);
      await this.trash.restoreSession(archived.trashPath, archived.originalPath);
      delete this.meta.trashed[threadId];
      this.catalog.set(threadId, { ...archived.record, path: archived.originalPath });
    }
    this.meta.archives[threadId] = false;
    await this.saveOrRollback({
      label: 'Unarchive', from: archived?.originalPath, to: archived?.trashPath, fallbackPath: archived?.trashPath ?? this.catalog.get(threadId).path,
      beforeRestore: () => { this.meta.archives[threadId] = prev; if (pending) this.meta.trashPending[threadId] = pending; },
      rollbackMeta: () => { if (archived) { this.meta.trashed[threadId] = archived; this.catalog.set(threadId, { ...archived.record, path: archived.trashPath }); } },
    });
    return { thread: await this.thread(threadId) };
  },

  async 'thread/search'(p, emit, id) { return this.searchThreads(p, emit, id, false); },
  async 'thread/search/stream'(p, emit, id) { return this.searchThreads(p, emit, id, true); },
  async 'thread/search/cancel'(p, emit) { return this.cancelSearch(p, emit, 'search'); },
  async 'thread/search/stream/cancel'(p, emit) { return this.cancelSearch(p, emit, 'stream'); },
};

export const threadsMethods = {
  /**
   * A Side Chat: what the thread's model sees, copied into a Pi of its own, which leaves the source's Pi alone, with the
   * side-chat instructions added to the system prompt. Attached to its source, it is kept apart and opened again with those
   * instructions; ephemeral, it goes when it closes.
   */
  async sideChat(p, emit) {
    const effort = executionSettings(p, { ignoreDeveloperInstructions: true });
    if (p.attachToSource && p.ephemeral) throw invalid('attachToSource and ephemeral cannot be combined.');
    if (p.path || p.truncationTurnId != null || p.beforeTurnId != null || p.lastTurnId != null) throw invalid('A Side Chat forks the whole thread; path, truncationTurnId, beforeTurnId, and lastTurnId are unsupported.');
    if (p.model) modelIdentity(p.model);
    // How long each step took, for daemon.log: numbers alone.
    const ms = {}, started = performance.now();
    let last = started;
    const lap = name => { const now = performance.now(); ms[name] = Math.round(now - last); last = now; };
    // The cached catalog, checked against the file's own header; a scan only when it does not hold.
    const headerOf = async r => r?.path ? readHeader(r.path).catch(e => { if (e.code === 'ENOENT') return undefined; throw e; }) : undefined;
    await this.discover({ cached: true });
    let source = this.catalog.get(p.threadId), header = await headerOf(source);
    if (header?.id !== p.threadId) { await this.discover(); source = this.catalog.get(p.threadId); header = await headerOf(source); }
    lap('catalog');
    if (!source) throw invalid('Thread not found.');
    workspaceSettings(p, source.cwd);
    if (header?.id !== p.threadId) throw invalid('Send a message in this thread before opening a Side Chat.');
    if (header.version !== 3) throw invalid('Legacy Pi history requires a local migration before Codex Remote can fork it.');
    const instructions = typeof p.developerInstructions === 'string' && p.developerInstructions ? p.developerInstructions : undefined;
    const sessionDir = p.attachToSource ? this.attachedDir : await mkdtemp(join(tmpdir(), 'pi-codex-remote-side-'));
    const rpc = await this.sessions.open({ cwd: source.cwd, sessionDir, appendSystemPrompt: instructions, plain: true, ephemeral: !p.attachToSource });
    lap('pi');
    // Its Pi writes the copy, as Pi writes sessions, under an ID chosen here, and opens it.
    const copyId = uuidv7();
    // `notice`: the error the App shows as it is, for a Pi without the command or that does not take it.
    let commandError, notice;
    const unsub = rpc.onEvent(e => { if (e.type === 'extension_error' && e.extensionPath === `command:${forkCommand}`) commandError = e.error; });
    // No one answers a dialog an extension opens meanwhile: as at startup, it fails the copy.
    rpc.initializing = true;
    try {
      // Without the command, the prompt would go to the model.
      if (!(await rpc.request('get_commands')).commands.some(c => c.name === forkCommand && c.source === 'extension')) commandError = (notice = await sideChatNotice(this)).message;
      else {
        const result = await rpc.request('prompt', { message: `/${forkCommand} ${JSON.stringify({ source: source.path, threadId: p.threadId, id: copyId })}` });
        if (!commandError && result?.disposition !== 'handled') commandError = (notice = await sideChatNotice(this)).message;
        if (!commandError) {
          await rpc.refresh();
          const copied = rpc.id === copyId && rpc.sessionFile ? await readHeader(rpc.sessionFile).catch(() => undefined) : undefined;
          if (copied?.id !== copyId || copied.parentSession !== source.path) commandError = 'Pi did not save the Side Chat.';
        }
      }
    } catch (e) { commandError = e.message; } finally { unsub(); rpc.initializing = false; }
    if (commandError) {
      // A copy Pi began to write goes with it: the file of its ID, whatever became of Pi.
      await rpc.close();
      if (p.attachToSource) for (const name of await readdir(sessionDir).catch(() => [])) if (name.endsWith(`_${copyId}.jsonl`)) await rm(join(sessionDir, name), { force: true });
      // A deletion of the source finishes under its mutation.
      const release = await this.acquireThreadMutation(p.threadId);
      const gone = this.deletedThreads.has(p.threadId) || !this.catalog.has(p.threadId);
      release();
      throw gone ? invalid('Thread not found.') : notice ?? new Error(`Pi could not start the Side Chat: ${commandError}`);
    }
    lap('fork');
    const childId = rpc.id, forget = async () => {
      this.catalog.delete(childId); this.loaded.delete(childId);
      for (const m of [this.meta.owned, this.meta.parents, this.meta.attached]) if (m) delete m[childId];
      await this.saveMetadata();
      await removeVisualizations(this.stateDir, childId);
    };
    this.mutating.add(childId);
    let releaseSource;
    try {
      if (childId === p.threadId) throw new Error('Pi did not create a new fork.');
      providerSettings(p, rpc);
      await this.applyRpcSettings(rpc, p.model, effort, { force: true });
      lap('settings');
      // Its history shows the source's visualizations, from its own folder.
      await copyVisualizations(this.stateDir, p.threadId, childId).catch(e => console.error(`${new Date().toISOString()} Side Chat visualizations not copied: ${e.code ?? 'error'}`));
      rpc.sideChat = !p.attachToSource;
      if (rpc.sideChat) void rpc.exited.then(forget, forget).catch(e => console.error(`${new Date().toISOString()} Side Chat cleanup failed: ${e.code ?? 'error'}`));
      // Its Pi started without holding up the source; it is published under the source's mutation, so a deletion of the
      // source either finished before, and it fails here, or comes after and takes it along.
      releaseSource = await this.acquireThreadMutation(p.threadId);
      if (!this.catalog.has(p.threadId) || this.deletedThreads.has(p.threadId)) throw invalid('Thread not found.');
      (this.meta.owned ??= {})[childId] = true; (this.meta.parents ??= {})[childId] = p.threadId;
      if (p.attachToSource) (this.meta.attached ??= {})[childId] = { parent: p.threadId, ...(instructions && { instructions }) };
      await this.saveMetadata();
      // The new session joins the catalog as it is, rather than by a scan of every session.
      this.register(rpc);
      lap('register');
      this.subscribe(childId, emit);
      // Its preview: the source's, which it starts with; from the source's head only when the catalog has none.
      this.catalog.set(childId, { ...this.catalog.get(childId), firstMessage: source.firstMessage ?? await readFirstUserText(source.path).catch(() => '') });
      const res = await this.threadResponse(rpc, !p.excludeTurns, childId, { skipTurns: p.excludeTurns === true });
      lap('response');
      if (!p.attachToSource) this.notify(childId, 'thread/started', { thread: res.thread });
      console.error(`${new Date().toISOString()} thread/fork side chat ms total=${Math.round(performance.now() - started)} ${Object.entries(ms).map(([k, v]) => `${k}=${v}`).join(' ')}`);
      return res;
    } catch (e) {
      const file = rpc.sessionFile;
      await rpc.close();
      if (p.attachToSource && file) await rm(file, { force: true });
      await forget();
      throw e;
    } finally { this.mutating.delete(childId); releaseSource?.(); }
  },

  async saveOrRollback({ label, from, to, fallbackPath, beforeRestore, rollbackMeta }) {
    try { await this.saveMetadata(); }
    catch (e) {
      beforeRestore?.();
      if (from && to) try { await this.trash.restoreSession(from, to); } catch (rb) { throw new Error(`${label} metadata failed; history ${label === 'Archive' ? `remains in Trash at ${from}` : `is at ${from}`}. ${rb.message}`, { cause: e }); }
      rollbackMeta();
      try { await this.saveMetadata(); } catch (rep) { throw new Error(`${label} rollback metadata could not be saved; history is at ${fallbackPath}. Fix state-directory write access before retrying.`, { cause: rep }); }
      throw e;
    }
  },

  async searchThreads(p, emit, requestId, stream) {
    const trimmed = typeof p.searchTerm === 'string' ? p.searchTerm.trim() : '';
    if (!trimmed) throw invalid('searchTerm must be a non-empty string.');
    if (stream && Buffer.byteLength(trimmed, 'utf8') > 65_536) throw invalid('searchTerm exceeds 65,536 UTF-8 bytes.');
    if (p.sortKey != null && !['created_at', 'updated_at', 'recency_at'].includes(p.sortKey)) throw invalid('sortKey must be created_at, updated_at, or recency_at.');
    if (p.sortDirection != null && !['asc', 'desc'].includes(p.sortDirection)) throw invalid('sortDirection must be asc or desc.');
    offsetPage([], p);
    const partialCap = stream ? pageLimit(p.limit) : 0, controller = new AbortController(), entry = { kind: stream ? 'stream' : 'search', controller };
    if (emit && requestId != null) {
      const active = this.searches.get(emit) ?? this.searches.set(emit, new Map()).get(emit);
      if (active.has(requestId)) throw invalid('A search with this requestId is already in progress.');
      active.set(requestId, entry);
    }
    const checkAborted = () => { if (controller.signal.aborted) throw new Error('Search cancelled.'); };
    try {
      checkAborted(); await this.discover(); checkAborted();
      const term = trimmed.toLowerCase(), hits = []; let batch = [], emittedPartials = 0;
      const flush = () => { checkAborted(); if (stream && emit && requestId != null && batch.length) { this.emitDirect(emit, 'thread/search/partial', { requestId, data: batch }); batch = []; } };
      for (const r of this.catalog.values()) {
        checkAborted();
        if (r.isSubAgent || !r.path || Boolean(this.meta.archives[r.id]) !== Boolean(p.archived)) continue;
        let text;
        try { text = await this.history.readSearchText(r.path); }
        catch (e) { if (e?.code === 'ENOENT') continue; throw e; }
        checkAborted();
        const [match] = matches(text, term, { first: true });
        if (!match) continue;
        const { before, match: hit, after } = sliceScalars(text, match[0], match[1], 60, 60);
        const snippet = (before + hit + after).replace(/\s+/g, ' ').trim();
        hits.push({ record: r, snippet });
        if (stream && emit && requestId != null && emittedPartials < partialCap) {
          const thread = await this.thread(r.id); checkAborted();
          batch.push({ thread, snippet });
          if (++emittedPartials >= partialCap || batch.length >= 8) flush();
        }
      }
      flush();
      const sortKey = p.sortKey === 'created_at' ? 'created' : 'modified';
      hits.sort((a, b) => new Date(b.record[sortKey]) - new Date(a.record[sortKey]) || a.record.id.localeCompare(b.record.id));
      if (p.sortDirection === 'asc') hits.reverse();
      const page = offsetPage(hits, p);
      const data = await Promise.all(page.data.map(async ({ record, snippet }) => ({ thread: await this.thread(record.id), snippet })));
      checkAborted();
      return { ...page, data, backwardsCursor: null };
    } finally {
      const active = emit && requestId != null && this.searches.get(emit);
      if (active?.get(requestId) === entry) active.delete(requestId);
      if (active && !active.size) this.searches.delete(emit);
    }
  },

  cancelSearch({ requestId }, emit, kind) {
    if (typeof requestId !== 'string' && !Number.isSafeInteger(requestId)) throw invalid('requestId must be a string or integer.');
    const e = this.searches.get(emit)?.get(requestId);
    if (e?.kind === kind) e.controller.abort();
    return {};
  },

  async archive(threadId) {
    reqStr(threadId, 'threadId');
    await this.discover();
    // A scan that read the sessions before its file was written may miss it: one more, started after.
    if (!this.catalog.has(threadId)) { await this.discovery?.catch(() => {}); await this.discover(); }
    // A thread whose session is gone, as one deleted outside Remote, is as good as archived: the app drops it.
    if (!this.catalog.has(threadId)) return {};
    await this.thread(threadId);
    const r = this.catalog.get(threadId);
    if (r?.isSubAgent) throw invalid('Sub-agent threads are read-only in Codex Remote.');
    if (this.isArchived(threadId)) return {};
    if (!r.path || this.loaded.get(threadId)?.sideChat) throw invalid('Ephemeral sessions have no history file to move to Trash.');
    try { await stat(r.path); } catch (e) { if (e.code === 'ENOENT') throw invalid('Session history is not on disk. Send a message first, or refresh the list if it was removed.'); throw e; }
    if ((await this.history.readHistory(r.path)).header.id !== threadId) throw invalid('Session history identity changed. Refresh the list before archiving.');
    const rpc = this.loaded.get(threadId), active = this.active.get(threadId);
    this.steerSplits.delete(threadId);
    if (!this.plain(threadId)) {
      const prev = this.meta.archives[threadId];
      this.meta.archives[threadId] = true; (this.meta.trashPending ??= {})[threadId] = { path: r.path };
      try { await this.saveMetadata(); } catch (e) { delete this.meta.trashPending[threadId]; this.meta.archives[threadId] = prev; throw e; }
      if (rpc) { await rpc.close(); this.loaded.delete(threadId); }
      if (active) this.finishNotification(active);
      void this.drainTrash();
      return {};
    }
    await this.trash.assertSessionNotOpen(r.path, ignorePidsOf(rpc));
    if (active) { await this.dispatch('turn/interrupt', { threadId, turnId: active.turn.id }); await active.finishing; }
    if (rpc) { await rpc.close(); this.loaded.delete(threadId); }
    if (active) this.finishNotification(active);
    await this.trash.assertSessionNotOpen(r.path);
    return this.moveToTrash(threadId, r);
  },

  async moveToTrash(threadId, record) {
    const originalPath = record.path, trashPath = await this.trash.trashSession(originalPath), prev = this.meta.archives[threadId];
    (this.meta.trashed ??= {})[threadId] = { originalPath, trashPath, record };
    this.meta.archives[threadId] = true;
    this.catalog.set(threadId, { ...record, path: trashPath });
    await this.saveOrRollback({
      label: 'Archive', from: trashPath, to: originalPath, fallbackPath: originalPath,
      rollbackMeta: () => { delete this.meta.trashed[threadId]; prev === undefined ? delete this.meta.archives[threadId] : (this.meta.archives[threadId] = prev); this.catalog.set(threadId, record); },
    });
    return {};
  },

  async drainTrash() {
    if (this.draining || this.queueClosing || !Object.keys(this.meta.trashPending ?? {}).length) return;
    this.draining = true;
    try {
      for (const [id, pending] of Object.entries(this.meta.trashPending)) {
        if (this.loaded.has(id) || this.opening.has(id)) continue;
        let release;
        try {
          release = await this.acquireThreadMutation(id);
          if (this.meta.trashPending[id] !== pending) continue;
          let header;
          try { ({ header } = await this.history.readHistory(pending.path)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          if (header?.id === id) await this.trash.assertSessionNotOpen(pending.path);
          delete this.meta.trashPending[id];
          try {
            if (header?.id !== id) await this.saveMetadata();
            else if (pending.deleted) { await this.trash.trashSession(pending.path); await this.saveMetadata(); }
            else { if (!this.catalog.has(id)) await this.discover(); await this.moveToTrash(id, { ...this.catalog.get(id), path: pending.path }); }
          } catch (e) { this.meta.trashPending[id] = pending; throw e; }
        } catch {} finally { release?.(); }
      }
    } finally { this.draining = false; }
  },

  /** `join`: a turn Pi runs, started elsewhere, joins, for the caller to steer into. */
  async takeover(p, effort, prompt, { join = false } = {}) {
    const id = p.threadId;
    if (this.isArchived(id)) throw invalid('Session is archived. Unarchive it before sending tasks.');
    const { record, history: { header, entries } } = await this.savedHistory(id, 'Thread not found.');
    if (record.isSubAgent) throw invalid('Sub-agent threads are read-only in Codex Remote.');
    workspaceSettings(p, record.cwd);
    this.checkHistory(header, id, 'sending tasks');
    this.inputEligibility.delete(id);
    const hosted = this.sessions.hosted;
    if (!hosted) await this.trash.assertSessionNotOpen(record.path);
    const probe = await this.settingsProbe(record.cwd), saved = sessionSettings(entries);
    const selected = await selectModel(probe, p.model ? modelIdentity(p.model) : saved.model ?? probe.state.model, effort, { notFound: 'Requested model is unavailable in Pi. Choose an available model before sending.', needsImage: Boolean(prompt.images?.length) });
    providerSettings(p, { state: { model: selected } });
    if (!hosted) await this.trash.assertSessionNotOpen(record.path);
    this.checkHistory((await this.history.readHistory(record.path)).header, id, 'sending tasks');
    let rpc, ownershipAttempted = false, running = false;
    try {
      rpc = await this.openVerified(record, id);
      running = hosted && rpc.state.isStreaming;
      if (!running && (rpc.state.isStreaming || rpc.state.isCompacting)) throw invalid('Pi session is already running. Wait for it to finish before retrying.');
      if (!hosted) await this.trash.assertSessionNotOpen(record.path, ignorePidsOf(rpc));
      if (!running) await this.applyRpcSettings(rpc, p.model, effort, { force: true });
      (this.meta.owned ??= {})[id] = true; ownershipAttempted = true;
      await this.saveMetadata();
      this.register(rpc);
      if (running) await this.joinExternalTurn(rpc);
      // One that ended meanwhile leaves the session as the caller asked for it.
      if (running && join && !this.active.has(id)) await this.applyRpcSettings(rpc, p.model, effort, { force: true });
    } catch (e) {
      if (ownershipAttempted) delete this.meta.owned[id];
      try { if (rpc) await rpc.close(); }
      finally { if (ownershipAttempted) try { await this.saveMetadata(); } catch (rep) { throw new Error(`Takeover failed and ownership rollback could not be saved. Fix state-directory write access before retrying. ${rep.message}`, { cause: e }); } }
      throw e;
    }
    if (running && !join) throw invalid('Pi is running a turn started elsewhere. Steer it or wait for it to finish.');
    return rpc;
  },
};
