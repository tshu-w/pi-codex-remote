import { randomUUID } from 'node:crypto';
import { invalid, invalidRequest, inputPrompt, reqStr } from '../codex.mjs';

const emptyQueue = () => ({ items: [], paused: false });
const uncertain = () => invalid('This queued message may already have been sent. Check the thread before deleting or resending it.');
const draining = () => invalidRequest('Server is draining; retry after reconnecting', { reason: 'serverShuttingDown' });

function durableInput(input) {
  if (!Array.isArray(input) || input.some(p => p?.type !== 'text' && p?.type !== 'image')) {
    throw invalid('Queued input supports text and base64 data URL images only. Temporary uploads, local paths, audio, skills and mentions cannot be queued.');
  }
  inputPrompt(input);
  if (JSON.stringify(input).length > 32 * 1024 * 1024) throw invalid('Queued input exceeds the 32 MiB limit.');
  return structuredClone(input);
}

export const queueHandlers = {
  async 'thread/queue/add'({ threadId, clientUserMessageId, input }, emit) {
    const queue = await this.requireQueue(threadId, emit);
    reqStr(clientUserMessageId, 'clientUserMessageId');
    if (queue.items.length >= 100) throw invalid('Queue cannot contain more than 100 submissions.');
    const queuedSubmission = { id: randomUUID(), clientUserMessageId, input: durableInput(input) };
    await this.saveQueue(threadId, { ...queue, items: [...queue.items, queuedSubmission] }, true);
    this.scheduleQueue(threadId);
    return { queuedSubmission: structuredClone(queuedSubmission) };
  },
  async 'thread/queue/list'(p, emit) {
    const queue = await this.requireQueue(p.threadId, emit);
    if (p.cursor != null && (typeof p.cursor !== 'string' || !/^\d+$/.test(p.cursor))) throw invalid('Invalid queue pagination cursor.');
    const offset = Number(p.cursor ?? 0);
    if (!Number.isSafeInteger(offset)) throw invalid('Invalid queue pagination cursor.');
    if (p.limit != null && (!Number.isSafeInteger(p.limit) || p.limit < 0)) throw invalid('limit must be a non-negative integer.');
    const limit = Math.max(1, Math.min(p.limit ?? 25, 100));
    return { data: structuredClone(queue.items.slice(offset, offset + limit)), nextCursor: offset + limit < queue.items.length ? String(offset + limit) : null };
  },
  async 'thread/queue/update'({ threadId, queuedSubmissionId, input }, emit) {
    const queue = await this.requireQueue(threadId, emit);
    if (queue.intent) throw uncertain();
    const index = queue.items.findIndex(i => i.id === queuedSubmissionId);
    if (index < 0) throw invalid(`Queued submission not found: ${queuedSubmissionId}`);
    const queuedSubmission = { ...queue.items[index], input: durableInput(input) };
    await this.saveQueue(threadId, { ...queue, items: queue.items.with(index, queuedSubmission) }, true);
    return { queuedSubmission: structuredClone(queuedSubmission) };
  },
  async 'thread/queue/delete'({ threadId, queuedSubmissionId }, emit) {
    const queue = await this.requireQueue(threadId, emit), items = queue.items.filter(i => i.id !== queuedSubmissionId);
    if (items.length === queue.items.length) return { deleted: false };
    const next = { ...queue, items };
    if (next.intent?.queuedSubmissionId === queuedSubmissionId) delete next.intent;
    await this.saveQueue(threadId, next, true);
    return { deleted: true };
  },
  async 'thread/queue/reorder'({ threadId, queuedSubmissionIds }, emit) {
    const queue = await this.requireQueue(threadId, emit);
    if (queue.intent) throw uncertain();
    const byId = new Map(queue.items.map(i => [i.id, i]));
    if (!Array.isArray(queuedSubmissionIds) || queuedSubmissionIds.length !== byId.size || new Set(queuedSubmissionIds).size !== byId.size || queuedSubmissionIds.some(id => !byId.has(id))) {
      throw invalid('Queue reorder must include every queued submission exactly once.');
    }
    await this.saveQueue(threadId, { ...queue, items: queuedSubmissionIds.map(id => byId.get(id)) }, true);
    return {};
  },
  async 'thread/queue/start'(p, emit) {
    await this.requireQueue(p.threadId, emit);
    return { turn: await this.dispatchQueue(p.threadId, p.queuedSubmissionId, emit) };
  },
};

export const queueMethods = {
  async requireQueue(threadId, emit) {
    reqStr(threadId, 'threadId');
    if (!this.catalog.has(threadId)) await this.discover();
    const r = this.catalog.get(threadId);
    if (!r) throw invalid(`Thread not found: ${threadId}`);
    if (this.meta.trashed?.[threadId] || this.meta.archives?.[threadId]) throw invalid('Unarchive the thread before using its queue.');
    if (!r.path || this.loaded.get(threadId)?.sideChat) throw invalid('Ephemeral threads do not support durable queues.');
    if (r.isSubAgent) throw invalid('Sub-agent threads do not support direct queued input.');
    if (emit) this.subscribe(threadId, emit);
    return this.meta.queues?.[threadId] ?? emptyQueue();
  },
  async saveQueue(threadId, queue, notify = false) {
    this.meta.queues ??= {};
    const prev = this.meta.queues[threadId];
    this.meta.queues[threadId] = queue;
    try { await this.saveMetadata(); }
    catch (e) { prev ? (this.meta.queues[threadId] = prev) : delete this.meta.queues[threadId]; throw e; }
    if (notify) this.notify(threadId, 'thread/queue/changed', { threadId });
  },
  async queuePause(threadId) {
    const q = this.meta.queues?.[threadId] ?? emptyQueue();
    if (q.paused) return;
    (this.meta.queues ??= {})[threadId] = { ...q, paused: true };
    await this.saveMetadata();
  },
  async queueResume(threadId) {
    // A pause that a turn ending before turn/start sent its input asked for, still waiting for the thread, gives way.
    const before = this.pausesBefore?.get(threadId);
    this.pausesBefore?.delete(threadId);
    if (before && this.queuePausing?.get(threadId) === before) this.queuePausing.delete(threadId);
    const q = this.meta.queues?.[threadId];
    if (q?.paused) await this.saveQueue(threadId, { ...q, paused: false });
    this.scheduleQueue(threadId);
  },
  queueFinished(active) { this.applyDeferredSettings(active.rpc.id); this.scheduleQueue(active.rpc.id, !active.external && (active.interrupted || Boolean(active.error))); },
  scheduleQueue(threadId, pause = false) {
    if (this.queueClosing || !this.meta.queues?.[threadId]) return;
    const token = pause ? {} : undefined;
    if (pause) (this.queuePausing ??= new Map()).set(threadId, token);
    void (async () => {
      let release;
      try {
        release = await this.acquireThreadMutation(threadId);
        if (this.queueClosing) return;
        if (pause) return this.queuePausing?.get(threadId) === token ? await this.queuePause(threadId) : undefined;
        const q = this.meta.queues?.[threadId];
        if (!q?.items.length || q.paused || this.queuePausing?.has(threadId) || this.active.has(threadId) || this.steerSplits.has(threadId) || !this.meta.owned?.[threadId] || this.meta.trashed?.[threadId] || this.meta.archives?.[threadId]) return;
        await this.dispatchQueue(threadId);
      } catch (e) { this.notifyError(threadId, this.meta.queues?.[threadId]?.intent?.turnId ?? '', e.message); }
      finally { if (pause && this.queuePausing.get(threadId) === token) this.queuePausing.delete(threadId); release?.(); void this.releaseIdle(); }
    })();
  },
  async dispatchQueue(threadId, queuedSubmissionId, emit) {
    const queue = await this.requireQueue(threadId, emit);
    if (queue.intent) throw uncertain();
    if (!this.meta.owned?.[threadId]) throw invalid('Send a task to take over the thread before starting a queued submission.');
    if (this.queueClosing) throw draining();
    const rpc = await this.rpc(threadId);
    if (this.queueClosing) throw draining();
    await rpc.refresh();
    if (this.queueClosing) throw draining();
    if (this.active.has(threadId) || rpc.state.isStreaming || rpc.state.isCompacting || rpc.state.pendingMessageCount) throw invalid('Thread already has an active or pending turn.');
    const item = queue.items.find(v => queuedSubmissionId == null || v.id === queuedSubmissionId);
    if (!item) throw invalid(queuedSubmissionId == null ? 'Queue is empty.' : `Queued submission not found: ${queuedSubmissionId}`);
    if (inputPrompt(item.input).images?.length && !rpc.state.model?.input?.includes('image')) throw invalid('The selected Pi model does not support image input.');
    const intent = { queuedSubmissionId: item.id, turnId: randomUUID() };
    await this.saveQueue(threadId, { ...queue, paused: false, intent });
    if (this.queueClosing) { await this.saveQueue(threadId, queue); throw draining(); }
    try {
      const turn = await this.startTurn({ threadId, input: item.input, clientUserMessageId: item.clientUserMessageId }, emit, { turnId: intent.turnId, idle: true });
      await this.saveQueue(threadId, { items: queue.items.filter(v => v.id !== item.id), paused: false }, true);
      return turn;
    } catch (e) {
      // A turn that started meanwhile kept it from being sent: it stays queued as it was.
      if (e.unsent) { await this.saveQueue(threadId, queue); throw invalid('Thread already has an active or pending turn.'); }
      throw invalid(`${uncertain().message} Cause: ${e.message}`);
    }
  },
};
