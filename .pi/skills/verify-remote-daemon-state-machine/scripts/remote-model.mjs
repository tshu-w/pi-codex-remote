import { explore } from './bfs.mjs';

// ============================================================================
// Model 1A: src/remote.mjs — Frame Ack, Silent Stream Cleanup, Reconnect Replay,
//           unorderedPending, and closedStreams LRU Bound (sync commit: 22e0513)
// ============================================================================

const STREAMS = ['c1\0s1', 'c2\0s1'];
const MAX_CLOSED_STREAMS = 1; // src/remote.mjs:11 (scaled from 256; 2 streams triggers eviction)
const MAX_MESSAGE = 4;        // src/remote.mjs:11 (scaled from 100 MiB)
const MAX_SEQ = 2;

function cloneMap(m, cloneVal = (v) => v) {
  const out = new Map();
  for (const [k, v] of m) out.set(k, cloneVal(v));
  return out;
}

function cloneState1A(s) {
  return {
    connected: s.connected,
    pending: cloneMap(s.pending, (frames) => frames.map((f) => ({ ...f }))),
    pendingByStream: cloneMap(s.pendingByStream, (set) => new Set(set)),
    unorderedPending: new Set(s.unorderedPending),
    pendingBytes: s.pendingBytes,
    sequences: new Map(s.sequences),
    incoming: new Map(s.incoming),
    clients: new Set(s.clients),
    closedStreams: [...s.closedStreams],
    streamSilent: new Map(s.streamSilent),
    clientSilent: new Map(s.clientSilent),
    replayMismatch: s.replayMismatch,
    ackScopeViolation: s.ackScopeViolation,
    expireScopeViolation: s.expireScopeViolation,
  };
}

function putPending(s, id, frames, mutateBug) {
  for (const frame of s.pending.get(id) ?? []) {
    if (!frames?.length || mutateBug !== 'forgetSubtractOnReplace') s.pendingBytes -= frame.size;
  }
  const key = id.slice(0, id.lastIndexOf('\0'));
  if (!frames?.length) {
    s.pending.delete(id);
    const ids = s.pendingByStream.get(key);
    ids?.delete(id);
    if (ids?.size === 0) {
      s.pendingByStream.delete(key);
      s.unorderedPending.delete(key);
    }
    return;
  }
  s.pending.set(id, frames);
  for (const frame of frames) s.pendingBytes += frame.size;
  if (!s.pendingByStream.has(key)) {
    s.pendingByStream.set(key, new Set());
    if (!s.streamSilent.has(key)) s.streamSilent.set(key, 0);
  }
  s.pendingByStream.get(key).add(id);
}

function deleteStreamPending(s, key) {
  for (const id of [...(s.pendingByStream.get(key) ?? [])]) putPending(s, id, null);
}

function pruneClosedStreams(s, mutateBug) {
  if (mutateBug === 'skipPruneClosedStreams') return;
  while (s.closedStreams.length > MAX_CLOSED_STREAMS) {
    const oldest = s.closedStreams.shift();
    if (s.pendingByStream.has(oldest) && mutateBug !== 'skipUnorderedPendingOnEvict') {
      s.unorderedPending.add(oldest);
    }
    s.sequences.delete(oldest);
  }
}

function closeClient(s, key, mutateBug) {
  s.closedStreams = s.closedStreams.filter((k) => k !== key);
  s.closedStreams.push(key);
  pruneClosedStreams(s, mutateBug);
  s.clients.delete(key);
  s.incoming.delete(key);
  s.streamSilent.delete(key);
}

function isStreamIdle(s, key, mutateBug) {
  const clientId = key.slice(0, key.indexOf('\0'));
  const used = s.clients.has(key) || s.incoming.has(key);
  const streamAge = s.streamSilent.has(key) ? s.streamSilent.get(key) : 1;
  const clientAge = mutateBug !== 'expireIgnoresClientHeard' && used && s.clientSilent.has(clientId)
    ? s.clientSilent.get(clientId)
    : 1;
  return Math.min(streamAge, clientAge) >= 1;
}

function frameKey(f) {
  return `${f.key}\0${f.seq_id}/${f.segment_id ?? '-'}`;
}

function pendingFrameList(pending) {
  const out = [];
  for (const frames of pending.values()) {
    for (const f of frames) out.push(frameKey(f));
  }
  return out.sort();
}

function sameList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function serialize1A(s) {
  const pend = [...s.pending.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, fs]) => `${id}:${fs.map((f) => `${f.seq_id}/${f.segment_id ?? '-'}#${f.size}`).join(',')}`)
    .join(';');
  const pbs = [...s.pendingByStream.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, set]) => `${k}=[${[...set].join(',')}]`)
    .join(';');
  const unord = [...s.unorderedPending].sort().join(',');
  const seqs = [...s.sequences.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join(',');
  const inc = [...s.incoming.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join(',');
  const cli = [...s.clients].sort().join(',');
  const cls = s.closedStreams.join(',');
  const ss = [...s.streamSilent.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join(',');
  const cs = [...s.clientSilent.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join(',');
  const flags = `${s.replayMismatch ? 1 : 0}${s.ackScopeViolation ? 1 : 0}${s.expireScopeViolation ? 1 : 0}`;
  return `${s.connected ? 1 : 0}|${s.pendingBytes}|${flags}|${pend}|${pbs}|${unord}|${seqs}|${inc}|${cli}|${cls}|${ss}|${cs}`;
}

export function runRemoteBacklogModel({ mutateBug = null } = {}) {
  const initialState = {
    connected: true,
    pending: new Map(),
    pendingByStream: new Map(),
    unorderedPending: new Set(),
    pendingBytes: 0,
    sequences: new Map(),
    incoming: new Map(),
    clients: new Set(),
    closedStreams: [],
    streamSilent: new Map(),
    clientSilent: new Map(),
    replayMismatch: false,
    ackScopeViolation: false,
    expireScopeViolation: false,
  };

  return explore({
    name: mutateBug ? `remote-backlog (mutation: ${mutateBug})` : 'remote-backlog',
    initialState,
    serialize: serialize1A,
    transitions(s) {
      const nexts = [];

      // 1. receive(client_message)
      for (const key of STREAMS) {
        const curInc = s.incoming.get(key) ?? -1;
        if (curInc + 1 >= MAX_SEQ) continue;
        const next = cloneState1A(s);
        if (next.clients.has(key) || next.incoming.has(key) || next.pendingByStream.has(key)) {
          next.streamSilent.set(key, 0);
        }
        if (!next.closedStreams.includes(key)) {
          next.clients.add(key);
          next.incoming.set(key, curInc + 1);
        }
        nexts.push({ action: `receive(client_message, ${key}, seq=${curInc + 1})`, nextState: next });
      }

      // 2. emitEvent (single frame size 2, or 2-segment chunked [2, 2])
      for (const key of STREAMS) {
        const curSeq = s.sequences.get(key) ?? 0;
        if (curSeq >= MAX_SEQ) continue;
        for (const kind of ['single', 'chunked']) {
          const frames = kind === 'single'
            ? [{ key, seq_id: curSeq + 1, segment_id: undefined, size: 2 }]
            : [
                { key, seq_id: curSeq + 1, segment_id: 0, size: 2 },
                { key, seq_id: curSeq + 1, segment_id: 1, size: 2 },
              ];
          const addBytes = frames.reduce((t, f) => t + f.size, 0);
          if (s.pendingBytes + addBytes > MAX_MESSAGE) continue;
          const next = cloneState1A(s);
          next.sequences.set(key, curSeq + 1);
          putPending(next, `${key}\0${curSeq + 1}`, frames, mutateBug);
          nexts.push({ action: `emitEvent(${key}, seq=${curSeq + 1}, ${kind})`, nextState: next });
        }
      }

      // 3. receive(ack) — full seq or per-segment
      for (const [key] of s.pendingByStream) {
        const maxSeq = s.sequences.get(key) ?? 0;
        for (let seq = 1; seq <= maxSeq; seq++) {
          for (const segId of [undefined, 0, 1]) {
            const next = cloneState1A(s);
            next.streamSilent.set(key, 0);

            // Expected surviving frames after ack(key, seq, segId)
            const expected = [];
            for (const frames of s.pending.values()) {
              for (const f of frames) {
                const deleted = f.key === key && (
                  f.seq_id < seq ||
                  (f.seq_id === seq && (segId === undefined || f.segment_id === segId))
                );
                if (!deleted) expected.push(frameKey(f));
              }
            }
            expected.sort();

            for (const id of [...(next.pendingByStream.get(key) ?? [])]) {
              const frames = next.pending.get(id);
              if (frames[0].seq_id > seq) {
                if (next.unorderedPending.has(key)) continue;
                break;
              }
              const rest = segId === undefined || mutateBug === 'ackIgnoresSegmentId' || frames[0].seq_id < seq
                ? null
                : frames.filter((f) => f.segment_id !== segId);
              putPending(next, id, rest, mutateBug);
            }

            if (!sameList(pendingFrameList(next.pending), expected)) {
              next.ackScopeViolation = true;
            }
            const label = segId === undefined
              ? `receive(ack, ${key}, seq=${seq})`
              : `receive(ack, ${key}, seq=${seq}, seg=${segId})`;
            nexts.push({ action: label, nextState: next });
          }
        }
      }

      // 4. receive(client_closed) with streamId
      for (const key of STREAMS) {
        if (!s.clients.has(key) && !s.incoming.has(key) && !s.pendingByStream.has(key)) continue;
        if (s.closedStreams.includes(key)) continue;
        const next = cloneState1A(s);
        closeClient(next, key, mutateBug);
        deleteStreamPending(next, key);
        nexts.push({ action: `receive(client_closed, ${key})`, nextState: next });
      }

      // 5. receive(client_closed) without streamId (client-level)
      for (const clientId of ['c1', 'c2']) {
        const hasAny = [...s.clients, ...s.incoming.keys(), ...s.sequences.keys(), ...s.pendingByStream.keys()]
          .some((k) => k.startsWith(`${clientId}\0`));
        if (!hasAny) continue;
        const next = cloneState1A(s);
        const keys = new Set([...next.clients, ...next.incoming.keys(), ...next.sequences.keys()]);
        for (const k of keys) if (k.startsWith(`${clientId}\0`)) closeClient(next, k, mutateBug);
        for (const k of [...next.pendingByStream.keys()]) if (k.startsWith(`${clientId}\0`)) deleteStreamPending(next, k);
        next.clientSilent.delete(clientId);
        nexts.push({ action: `receive(client_closed, client=${clientId})`, nextState: next });
      }

      // 6. Client-level activity (no streamId) updates clientHeard
      for (const clientId of ['c1', 'c2']) {
        if (s.clientSilent.get(clientId) === 0) continue;
        const next = cloneState1A(s);
        next.clientSilent.set(clientId, 0);
        nexts.push({ action: `receive(client_activity, ${clientId})`, nextState: next });
      }

      // 7. Time passes (>= STREAM_IDLE_MS) + expirePending()
      {
        const hasRecent = [...s.streamSilent.values()].some((v) => v === 0) ||
          [...s.clientSilent.values()].some((v) => v === 0);
        if (hasRecent) {
          const next = cloneState1A(s);
          for (const k of next.streamSilent.keys()) next.streamSilent.set(k, 1);
          for (const k of next.clientSilent.keys()) next.clientSilent.set(k, 1);
          nexts.push({ action: 'clockAdvance(>=STREAM_IDLE_MS)', nextState: next });
        }
      }
      {
        const canExpire = [...s.pendingByStream.keys()].some((k) => isStreamIdle(s, k, mutateBug)) ||
          [...s.streamSilent.values()].some((v) => v >= 1) ||
          [...s.clientSilent.values()].some((v) => v >= 1);
        if (canExpire) {
          const next = cloneState1A(s);
          // True expected surviving frames (using unmutated idle definition)
          const expected = [];
          for (const frames of s.pending.values()) {
            for (const f of frames) {
              if (!isStreamIdle(s, f.key, null)) expected.push(frameKey(f));
            }
          }
          expected.sort();

          for (const key of [...next.pendingByStream.keys()]) {
            if (!isStreamIdle(next, key, mutateBug)) continue;
            deleteStreamPending(next, key);
          }
          for (const [k, age] of [...next.streamSilent]) if (age >= 1) next.streamSilent.delete(k);
          for (const [k, age] of [...next.clientSilent]) if (age >= 1) next.clientSilent.delete(k);

          if (!sameList(pendingFrameList(next.pending), expected)) {
            next.expireScopeViolation = true;
          }
          nexts.push({ action: 'expirePending()', nextState: next });
        }
      }

      // 8. Socket disconnect / reconnect (src/remote.mjs:176-182)
      if (s.connected) {
        const next = cloneState1A(s);
        next.connected = false;
        nexts.push({ action: 'socket.close() [disconnect]', nextState: next });
      } else {
        const next = cloneState1A(s);
        next.connected = true;
        const expectedReplay = pendingFrameList(next.pending);
        const sent = [];
        if (mutateBug !== 'skipReconnectReplay') {
          for (const frames of next.pending.values()) {
            for (const f of frames) sent.push(frameKey(f));
          }
        }
        sent.sort();
        if (!sameList(sent, expectedReplay)) next.replayMismatch = true;
        nexts.push({ action: 'socket.open() [reconnect & replay pending]', nextState: next });
      }

      return nexts;
    },
    invariants: [
      {
        name: 'Inv_PendingBytesConservation',
        check(s) {
          let actual = 0;
          for (const [id, frames] of s.pending) {
            if (frames.length === 0) return `Empty frames array left in pending for ${id}`;
            const idStream = id.slice(0, id.lastIndexOf('\0'));
            for (const f of frames) {
              if (f.key !== idStream) return `Frame stream ${f.key} mismatches pending key ${id}`;
              actual += f.size;
            }
          }
          if (s.pendingBytes !== actual) {
            return `pendingBytes=${s.pendingBytes} != actual sum=${actual}`;
          }
          if (s.pendingBytes > MAX_MESSAGE) {
            return `pendingBytes=${s.pendingBytes} > MAX_MESSAGE=${MAX_MESSAGE}`;
          }
          // Verify pendingByStream ownership, global uniqueness, and bijection with pending
          const seenIds = new Set();
          for (const [key, ids] of s.pendingByStream) {
            if (ids.size === 0) return `Empty Set in pendingByStream for ${key}`;
            for (const id of ids) {
              const owner = id.slice(0, id.lastIndexOf('\0'));
              if (owner !== key) return `pendingByStream[${key}] contains id ${id} belonging to ${owner}`;
              if (seenIds.has(id)) return `Duplicate id ${id} across pendingByStream buckets`;
              if (!s.pending.has(id)) return `pendingByStream[${key}] references missing id ${id}`;
              seenIds.add(id);
            }
          }
          if (seenIds.size !== s.pending.size) {
            return `pendingByStream unique ids=${seenIds.size} != pending.size=${s.pending.size}`;
          }
          return null;
        },
      },
      {
        name: 'Inv_ClosedStreamsBounded',
        check(s) {
          if (s.closedStreams.length > MAX_CLOSED_STREAMS) {
            return `closedStreams.size=${s.closedStreams.length} > MAX_CLOSED_STREAMS=${MAX_CLOSED_STREAMS}`;
          }
          return null;
        },
      },
      {
        name: 'Inv_ReconnectReplaysPending',
        check(s) {
          if (s.replayMismatch) return 'socket.open() failed to replay exact pending frame set';
          return null;
        },
      },
      {
        name: 'Inv_AckDeletionScope',
        check(s) {
          if (s.ackScopeViolation) return 'receive(ack) deleted or kept frames outside its target (stream, seq, segment) scope';
          return null;
        },
      },
      {
        name: 'Inv_ExpireDeletionScope',
        check(s) {
          if (s.expireScopeViolation) return 'expirePending() deleted non-idle frames or left idle frames pending';
          return null;
        },
      },
    ],
  });
}

// ============================================================================
// Model 1B: src/remote.mjs — Shutdown Freeze (close() vs in-flight receive() & persist())
//           Splits persist() into snapshot + commit and receive() into pre-persist + continuation.
//           Reflects commit 22e0513: closing guard in receive() and saveDeliveryState(),
//           and client_message relying on persist()/close() for saveDeliveryState().
// ============================================================================

const SHUTDOWN_STREAMS = ['c1\0s1', 'c2\0s1'];

function cloneDelivery(d) {
  return {
    incoming: { ...d.incoming },
    closedStreams: [...d.closedStreams],
  };
}

function cloneState1B(s) {
  return {
    clients: new Set(s.clients),
    incoming: new Map(s.incoming),
    closedStreams: [...s.closedStreams],
    memState: cloneDelivery(s.memState),
    writingSnapshot: s.writingSnapshot ? cloneDelivery(s.writingSnapshot) : null,
    diskState: cloneDelivery(s.diskState),
    scheduledSave: s.scheduledSave,
    closePhase: s.closePhase,
    closing: s.closing,
    enqueuedCount: s.enqueuedCount,
    // Array<{ kind: 'client_message' | 'client_closed', key, seq, step: 'queued' | 'awaitScheduled' | 'awaitWriting' | 'afterPersist', clientClosed }>
    tasks: s.tasks.map((t) => ({ ...t })),
    // Exact (stream -> seq) snapshot frozen at close() (src/remote.mjs:408-409)
    frozenIncoming: s.frozenIncoming ? new Map(s.frozenIncoming) : null,
    handledAfterClose: s.handledAfterClose,
  };
}

function saveDeliveryState1B(s, mutateBug) {
  // src/remote.mjs:386: if (this.closing) return;
  if (mutateBug !== 'dropSaveDeliveryStateClosingGuard' && s.closing) return;
  s.memState = {
    incoming: Object.fromEntries([...s.incoming.entries()].sort(([a], [b]) => a.localeCompare(b))),
    closedStreams: [...s.closedStreams],
  };
}

function closeClient1B(s, key) {
  s.closedStreams = s.closedStreams.filter((k) => k !== key);
  s.closedStreams.push(key);
  s.clients.delete(key);
  s.incoming.delete(key);
  for (const t of s.tasks) {
    if (t.key === key && t.step !== 'queued') t.clientClosed = true;
  }
}

function schedulePersist1B(s) {
  s.scheduledSave = true;
}

function serialize1B(s) {
  const cli = [...s.clients].sort().join(',');
  const inc = [...s.incoming.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join(',');
  const cls = s.closedStreams.join(',');
  const mem = JSON.stringify(s.memState);
  const wrt = s.writingSnapshot ? JSON.stringify(s.writingSnapshot) : '-';
  const dsk = JSON.stringify(s.diskState);
  const tasks = s.tasks.map((t) => `${t.kind}:${t.key}:${t.seq}:${t.step}:${t.clientClosed ? 1 : 0}`).join(';');
  const frz = s.frozenIncoming
    ? [...s.frozenIncoming.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}:${v}`).join(',')
    : '-';
  return `${s.closePhase}|${s.closing ? 1 : 0}|${s.scheduledSave ? 1 : 0}|${s.enqueuedCount}|${s.handledAfterClose ? 1 : 0}|${cli}|${inc}|${cls}|${mem}|${wrt}|${dsk}|${tasks}|${frz}`;
}

export function runRemoteShutdownModel({ mutateBug = null } = {}) {
  const initialState = {
    clients: new Set(['c1\0s1']),
    incoming: new Map([['c1\0s1', 0]]),
    closedStreams: [],
    memState: { incoming: { 'c1\0s1': 0 }, closedStreams: [] },
    writingSnapshot: null,
    diskState: { incoming: { 'c1\0s1': 0 }, closedStreams: [] },
    scheduledSave: false,
    closePhase: 'open',
    closing: false,
    enqueuedCount: 0,
    tasks: [],
    frozenIncoming: null,
    handledAfterClose: false,
  };

  return explore({
    name: mutateBug ? `remote-shutdown (mutation: ${mutateBug})` : 'remote-shutdown',
    initialState,
    serialize: serialize1B,
    transitions(s) {
      const nexts = [];

      // 1. socket.on('message') enqueues up to 2 tasks while socket is open
      if (s.closePhase === 'open' && s.enqueuedCount < 2) {
        for (const key of SHUTDOWN_STREAMS) {
          if (!s.tasks.some((t) => t.key === key && t.kind === 'client_message')) {
            const next = cloneState1B(s);
            next.enqueuedCount++;
            next.tasks.push({ kind: 'client_message', key, seq: 1, step: 'queued', clientClosed: false });
            nexts.push({ action: `socket.on('message', client_message ${key} seq=1) -> enqueue task`, nextState: next });
          }
          if (!s.tasks.some((t) => t.key === key && t.kind === 'client_closed')) {
            const next = cloneState1B(s);
            next.enqueuedCount++;
            next.tasks.push({ kind: 'client_closed', key, seq: 0, step: 'queued', clientClosed: false });
            nexts.push({ action: `socket.on('message', client_closed ${key}) -> enqueue task`, nextState: next });
          }
        }
      }

      // 2a. Microtask starts a queued receive() task (src/remote.mjs:274-380)
      for (let i = 0; i < s.tasks.length; i++) {
        const task = s.tasks[i];
        if (task.step !== 'queued') continue;
        const next = cloneState1B(s);
        const t = next.tasks[i];

        // src/remote.mjs:275: if (this.closing) return;
        if (mutateBug !== 'dropReceiveClosingGuard' && next.closing) {
          next.tasks.splice(i, 1);
          nexts.push({ action: `receive(${t.kind}, ${t.key}) -> skipped (closing)`, nextState: next });
          continue;
        }

        if (next.closedStreams.includes(t.key)) {
          next.tasks.splice(i, 1);
          nexts.push({ action: `receive(${t.kind}, ${t.key}) -> ignored (in closedStreams)`, nextState: next });
          continue;
        }

        if (t.kind === 'client_closed') {
          closeClient1B(next, t.key);
          saveDeliveryState1B(next, mutateBug);
          schedulePersist1B(next);
          t.step = 'awaitScheduled';
          nexts.push({ action: `receive(client_closed, ${t.key}) -> closeClient + saveDeliveryState + persist()`, nextState: next });
        } else {
          next.clients.add(t.key);
          const highest = Math.max(t.seq, next.incoming.get(t.key) ?? -1);
          next.incoming.set(t.key, highest);
          schedulePersist1B(next);
          t.step = 'awaitScheduled';
          nexts.push({ action: `receive(client_message, ${t.key}, seq=${t.seq}) -> persist()`, nextState: next });
        }
      }

      // 2b. receive() continuation after await this.persist() settles (src/remote.mjs:380-382)
      for (let i = 0; i < s.tasks.length; i++) {
        const task = s.tasks[i];
        if (task.step !== 'afterPersist') continue;
        const next = cloneState1B(s);
        const [t] = next.tasks.splice(i, 1);
        if (t.kind === 'client_message' && !t.clientClosed) {
          if (next.closing) next.handledAfterClose = true;
          nexts.push({ action: `receive(${t.kind}, ${t.key}) continuation -> handle()`, nextState: next });
        } else {
          nexts.push({ action: `receive(${t.kind}, ${t.key}) continuation -> return`, nextState: next });
        }
      }

      // 3a. persist() step 1: snapshot this.state and begin store() (src/remote.mjs:81-84)
      if (s.scheduledSave && s.writingSnapshot === null) {
        const next = cloneState1B(s);
        next.scheduledSave = false;
        saveDeliveryState1B(next, mutateBug);
        next.writingSnapshot = cloneDelivery(next.memState);
        for (const t of next.tasks) {
          if (t.step === 'awaitScheduled') t.step = 'awaitWriting';
        }
        nexts.push({ action: 'persist() -> snapshot & begin store()', nextState: next });
      }

      // 3b. persist() step 2: store() atomic rename commits to disk
      if (s.writingSnapshot !== null) {
        const next = cloneState1B(s);
        next.diskState = next.writingSnapshot;
        next.writingSnapshot = null;
        for (const t of next.tasks) {
          if (t.step === 'awaitWriting') t.step = 'afterPersist';
        }
        nexts.push({ action: 'persist() -> commit store() to remote.json', nextState: next });
      }

      // 4. close() begins (src/remote.mjs:407-417)
      if (s.closePhase === 'open') {
        const next = cloneState1B(s);
        saveDeliveryState1B(next, mutateBug);
        next.frozenIncoming = new Map(next.incoming);
        next.closing = true;
        for (const key of [...next.clients]) closeClient1B(next, key);
        next.closePhase = 'draining';
        nexts.push({ action: 'close() -> saveDeliveryState + closing=true + closeClient(all)', nextState: next });
      }

      // 5. close() finishes once all tasks and saving settle (src/remote.mjs:414-415)
      if (s.closePhase === 'draining' && s.tasks.length === 0 && !s.scheduledSave && s.writingSnapshot === null) {
        const next = cloneState1B(s);
        next.closePhase = 'closed';
        nexts.push({ action: 'close() completes [await tasks & saving settled]', nextState: next });
      }

      return nexts;
    },
    invariants: [
      {
        name: 'Inv_ShutdownFreezePreservesState',
        check(s) {
          if (s.closePhase !== 'closed') return null;
          for (const [key, seq] of s.frozenIncoming) {
            if (s.diskState.closedStreams.includes(key)) {
              return `Active stream ${key} was persisted into diskState.closedStreams during shutdown`;
            }
            if (s.diskState.incoming[key] !== seq) {
              return `Active stream ${key} persisted incoming=${s.diskState.incoming[key]} != frozen seq=${seq}`;
            }
          }
          return null;
        },
      },
      {
        name: 'Inv_NoHandleAfterClose',
        check(s) {
          if (s.handledAfterClose) {
            return 'Queued receive() dispatched handle() on a newly created client after close() set closing=true';
          }
          return null;
        },
      },
    ],
  });
}
