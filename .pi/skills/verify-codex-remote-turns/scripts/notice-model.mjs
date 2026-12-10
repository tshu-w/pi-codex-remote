import { explore } from './bfs.mjs';

// ============================================================================
// Model `notice-turns`: a hosted Pi with no Codex turn, which appends visible notices
// without a run, delivers an Agent result, runs terminal input, or compacts, while
// Remote opens external turns for them and records their entries (sync: see verify.mjs).
//
// Source: src/handlers/turns.mjs — event (agent_start, message_end custom/user/assistant,
// compaction_start, compaction_end, agent_settled), startOperationTurn, startExternalTurn,
// readPriorEntries, nextTurn, reconcileEntries, recordUsers, mapCompaction, persistCompaction, finish,
// finishNotification, releaseTurn; src/protocol.mjs — notify (turnHolds).
//
// Steps: a Pi step is one stdout record together with the synchronous event() it triggers;
// a Remote step is the synchronous code between two awaits. An rpcEntries() read and the
// code that uses its result are one step, which sees Pi's entries and rpc.messageEnds at
// that moment (messageEndsAt); finish()'s rpc.refresh() is folded into its next step.
// ============================================================================

const clone = (s) => JSON.parse(JSON.stringify(s));

// Pi's scripted actions. Each runs once; its records go out one at a time.
const ACTIONS = {
  N1: [{ type: 'notice', src: 'N1' }],
  N2: [{ type: 'notice', src: 'N2' }],
  AG: [{ type: 'notice', src: 'AG', agent: true }],
  RUN: [{ type: 'agent_start' }, { type: 'user', src: 'U' }, { type: 'assistant' }, { type: 'agent_settled' }],
  CMP: [{ type: 'compaction_start' }, { type: 'compaction_end', src: 'CMP' }],
};

function initialState(actions) {
  return {
    pi: { run: false, compacting: false, entries: [], ends: 0, todo: actions, cur: null, pos: 0 },
    turns: [],
    active: null,
    live: [], // what the client got: { started: turn }; { turn, src, itemId } item/completed; { done: turn }; { cstart: turn, itemId }
    hold: null, // this.turnHolds: { turns: [{ id, completed }], pending: [live entries] }
    meta: {}, // this.meta.entries: entryId -> { itemId, turn }
    seq: 0,
  };
}

const turnOf = (n, id) => n.turns.find((t) => t.id === id);

function startOperationTurn(n, kind) {
  const t = {
    id: `X${n.turns.length + 1}`, kind: kind ?? null, external: false,
    users: [], observed: 0, notices: [], answered: false, prior: null,
    chain: [], fin: null, finished: false, finishAfterCompaction: false, compactionItem: null, completed: [], next: null,
  };
  n.turns.push(t);
  n.active = t.id;
  n.hold?.turns.push({ id: t.id, completed: false });
  notify(n, { started: t.id });
  return t;
}

// notify() (protocol.mjs:91-100): with a hold, only the first held turn's notifications reach the client;
// those of later turns, and those without a turn (attributed to the latest), wait in the hold.
function notify(n, entry) {
  const h = n.hold;
  if (h) {
    const id = entry.turn ?? entry.cstart ?? entry.done ?? entry.started;
    const owner = h.turns.find((x) => x.id === id) ?? h.turns.at(-1);
    if (owner.id !== h.turns[0].id) { h.pending.push(entry); return; }
  }
  n.live.push(entry);
}

// releaseTurn(active) (turns.mjs:654-666).
function releaseTurn(n, t) {
  const h = n.hold;
  const held = h?.turns.find((x) => x.id === t.id);
  if (!held) return;
  held.completed = true;
  while (h.turns[0]?.completed) {
    h.turns.shift();
    if (h.turns.length < 2 && !h.turns[0]?.completed) n.hold = null;
    for (const entry of h.pending.splice(0)) notify(n, entry);
  }
}

// readPriorEntries(active, ended) (turns.mjs:293-305): the read that sets priorEntries.
function readPriorEntries(n, t, ended) {
  t.chain.push({ type: 'prior', started: n.pi.ends - ended, pc: 'pending' });
}

// startExternalTurn(rpc, ended) (turns.mjs:286-291).
function startExternalTurn(n, ended, opts) {
  const t = startOperationTurn(n, null);
  t.external = true;
  readPriorEntries(n, t, opts.mutateBug === 'externalTurnIgnoresOwnMessage' ? 0 : ended);
  return t;
}

function complete(n, t, item) {
  if (t.completed.includes(item.itemId)) return;
  t.completed.push(item.itemId);
  notify(n, { turn: t.id, ...item });
}

// A turn nextTurn() ended (`ending`, active.split) completes only through nextTurn().
function finishNotification(n, t, split = false) {
  if (t.finished || (t.ending && !split)) return;
  t.finished = true;
  if (n.active === t.id) n.active = null;
  notify(n, { done: t.id });
  releaseTurn(n, t);
}

// nextTurn(active) (turns.mjs:332-362): the ended turn completes once its inputs land (`ending`), and until then
// a hold keeps the new turn's notifications from the client.
function nextTurn(n, t, opts) {
  const users = t.users.splice(t.observed);
  if (!n.hold && opts.mutateBug !== 'nextTurnSkipsHold') n.hold = { turns: [{ id: t.id, completed: false }], pending: [] };
  if (opts.mutateBug === 'nextTurnSkipsInputs') finishNotification(n, t);
  else t.ending = true;
  const next = startExternalTurn(n, 1, opts);
  next.users = users;
  next.external = t.external;
  t.next = next.id;
  next.chain.push({ type: 'nextReconcile', of: t.id, waitLen: t.chain.length, pc: 'pending' });
  return next;
}

function startFinish(n, t) {
  if (t.finished || t.fin) return;
  t.fin = { pc: 'loop', snap: 0, ends: -1 };
}

// reconcileEntries(active, entries) (turns.mjs:211-245), over Pi entries not in priorEntries.
function reconcile(n, t, entries) {
  if (!t.prior) return;
  let userIndex = 0;
  let noticeIndex = 0;
  for (const e of entries) {
    if (t.prior.includes(e.id)) continue;
    if (e.type === 'notice') {
      const notice = t.notices[noticeIndex++];
      if (notice) n.meta[e.id] = { itemId: notice, turn: t.id };
    }
    if (e.type === 'user') {
      const user = (t.users[userIndex] ??= { itemId: null });
      userIndex++;
      user.itemId ??= e.id;
      n.meta[e.id] = { itemId: user.itemId, turn: t.id };
    }
  }
}

function recordUsers(n, t) {
  reconcile(n, t, n.pi.entries);
  for (const e of n.pi.entries) {
    if (t.prior?.includes(e.id) || e.type !== 'user') continue;
    const m = n.meta[e.id];
    complete(n, t, { src: e.src, itemId: m.itemId });
  }
}

function appendEntry(n, type, src) {
  const id = `e${n.pi.entries.length}`;
  n.pi.entries.push({ id, type, src });
  if (type !== 'compaction') n.pi.ends++;
  return id;
}

// event(rpc, record) for one Pi record (turns.mjs:422-624).
function onRecord(n, r, opts) {
  const active = () => (n.active ? turnOf(n, n.active) : null);
  if (r.type === 'agent_start') {
    n.pi.run = true;
    if (!active()) startExternalTurn(n, 0, opts);
    return;
  }
  if (r.type === 'agent_settled') {
    n.pi.run = false;
    if (active()) startFinish(n, active());
    return;
  }
  if (r.type === 'compaction_start') {
    n.pi.compacting = true;
    let op = active();
    if (!op) {
      op = startOperationTurn(n, 'compaction');
      if (opts.mutateBug !== 'compactionTurnWithoutPrior') readPriorEntries(n, op, 0);
    }
    op.compactionItem = `c${n.seq++}`;
    notify(n, { cstart: op.id, itemId: op.compactionItem });
    return;
  }
  if (r.type === 'compaction_end') {
    appendEntry(n, 'compaction', r.src);
    n.pi.compacting = false;
    const t = active();
    if (!t) return;
    const item = t.compactionItem;
    t.compactionItem = null;
    if (item) {
      complete(n, t, { src: r.src, itemId: item });
      t.chain.push({ type: 'persist', itemId: item, pc: 'pending' });
    }
    if (t.kind === 'compaction' || t.finishAfterCompaction) startFinish(n, t);
    return;
  }
  // message_end records
  const id = appendEntry(n, r.type, r.src);
  let t = active();
  if (r.type === 'notice' && !t) t = startExternalTurn(n, 1, opts);
  if (!t) return;
  if (t.answered && !t.kind && (r.type === 'user' || r.type === 'notice')) t = nextTurn(n, t, opts);
  if (r.type === 'user') {
    const index = t.observed;
    t.observed = index + 1;
    const user = (t.users[index] ??= { itemId: null });
    user.itemId ??= `u${id}`;
    complete(n, t, { src: r.src, itemId: user.itemId });
  } else if (r.type === 'notice') {
    const itemId = `n${id}`;
    t.notices.push(itemId);
    if (r.agent) t.chain.push({ type: 'show', src: r.src, itemId, pc: 'pending' });
    else complete(n, t, { src: r.src, itemId });
    if (t.external && !n.pi.run) startFinish(n, t);
  } else if (r.type === 'assistant') {
    t.answered = true;
  }
}

function chainReady(t, i) {
  return t.chain.slice(0, i).every((c) => c.pc === 'done');
}

// `ordered` runs the actions in the listed order only, e.g. to start with a compaction no turn joins.
export function runNoticeModel({ actions = ['N1', 'N2', 'RUN'], ordered = false, mutateBug = null } = {}) {
  const opts = { mutateBug };
  return explore({
    name: `notice-turns [${actions.join(',')}]${ordered ? ' (ordered)' : ''}${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: initialState(actions),
    serialize: (s) => JSON.stringify(s),
    transitions(s) {
      const out = [];
      const step = (action, fn) => {
        const n = clone(s);
        fn(n);
        out.push({ action, nextState: n });
      };
      const { pi } = s;

      // ---- Pi
      if (pi.cur) {
        const r = ACTIONS[pi.cur][pi.pos];
        step(`Pi: ${r.type}${r.src ? ` (${r.src})` : ''}`, (n) => {
          onRecord(n, r, opts);
          n.pi.pos++;
          if (n.pi.pos === ACTIONS[n.pi.cur].length) { n.pi.cur = null; n.pi.pos = 0; }
        });
      } else {
        for (const a of ordered ? pi.todo.slice(0, 1) : pi.todo) {
          step(`Pi: ${a === 'RUN' ? 'terminal prompt' : a === 'CMP' ? 'compact' : `append notice ${a}`} begins`, (n) => {
            n.pi.todo = n.pi.todo.filter((x) => x !== a);
            n.pi.cur = a;
            n.pi.pos = 0;
          });
        }
      }

      // ---- Remote: active.inputs chains and finish() of every turn
      s.turns.forEach((t, ti) => {
        t.chain.forEach((c, i) => {
          if (c.pc !== 'pending' || !chainReady(t, i)) return;
          if (c.type === 'nextReconcile' && !chainReady(s.turns.find((x) => x.id === c.of), c.waitLen)) return;
          step(`${t.id}: inputs -> ${c.type === 'prior' ? 'rpcEntries() -> priorEntries' : c.type === 'show' ? `rpcEntries() -> show ${c.src}` : c.type === 'persist' ? 'persistCompaction()' : `reconcileEntries(${c.of})`}`, (n) => {
            const nt = n.turns[ti];
            const nc = nt.chain[i];
            nc.pc = 'done';
            if (c.type === 'prior') {
              const written = n.pi.ends - c.started;
              const messages = n.pi.entries.filter((e) => e.type !== 'compaction');
              const own = new Set(messages.slice(messages.length - written).map((e) => e.id));
              // A compaction turn never counts a compaction entry as prior.
              const ownCompaction = (e) => nt.kind === 'compaction' && e.type === 'compaction' && mutateBug !== 'compactionTurnCountsOwnCompaction';
              nt.prior = n.pi.entries.filter((e) => !own.has(e.id) && !ownCompaction(e)).map((e) => e.id);
            } else if (c.type === 'show') {
              complete(n, nt, { src: c.src, itemId: c.itemId });
            } else if (c.type === 'persist') {
              const e = n.pi.entries.findLast((x) => x.type === 'compaction' && !nt.prior?.includes(x.id) && !n.meta[x.id]);
              if (e && !Object.values(n.meta).some((m) => m.itemId === c.itemId)) n.meta[e.id] = { itemId: c.itemId, turn: nt.id };
            } else {
              const old = turnOf(n, c.of);
              if (old.prior && nt.prior) reconcile(n, old, n.pi.entries.filter((e) => nt.prior.includes(e.id)));
            }
          });
        });

        if (t.ending && !t.finished && chainReady(t, t.chain.length)) {
          step(`${t.id}: nextTurn: inputs settled -> finishNotification()`, (n) => finishNotification(n, n.turns[ti], true));
        }

        const f = t.fin;
        if (!f) return;
        const setF = (n, patch) => Object.assign(n.turns[ti].fin, patch);
        if (f.pc === 'loop') step(`${t.id} finish: inputs = active.inputs`, (n) => setF(n, { pc: 'inputs', snap: n.turns[ti].chain.length }));
        if (f.pc === 'inputs' && (['finishSkipsInputs'].includes(mutateBug) || chainReady(t, f.snap))) {
          step(`${t.id} finish: await inputs -> rpc.refresh()`, (n) => setF(n, { pc: 'inner' }));
        }
        if (f.pc === 'inner') step(`${t.id} finish: check busy() and messageEnds`, (n) => {
          const nt = n.turns[ti];
          const busy = n.pi.run || (Boolean(nt.compactionItem) && n.pi.compacting && mutateBug !== 'finishIgnoresCompaction');
          const once = mutateBug === 'finishReadsEntriesOnce' && nt.fin.ends !== -1;
          if (nt.prior && !busy && nt.fin.ends !== n.pi.ends && !once) {
            nt.fin.ends = n.pi.ends;
            recordUsers(n, nt);
            setF(n, { pc: 'save' });
          } else if (!busy && nt.fin.snap !== nt.chain.length) setF(n, { pc: 'loop' });
          else if (n.pi.run) nt.fin = null;
          else if (busy) { nt.finishAfterCompaction = true; nt.fin = null; }
          else { nt.fin = null; finishNotification(n, nt); }
        });
        if (f.pc === 'save') step(`${t.id} finish: saveMetadata()`, (n) => setF(n, { pc: 'inner' }));
      });
      return out;
    },
    invariants: [
      {
        name: 'Inv_ShownOnce',
        check(s) {
          const seen = new Set();
          for (const i of s.live) {
            if (!i.src) continue;
            if (seen.has(i.src)) return `${i.src} shown twice`;
            seen.add(i.src);
          }
          return null;
        },
      },
      {
        name: 'Inv_NoItemAfterTurnCompleted',
        check(s) {
          const done = new Set();
          for (const i of s.live) {
            if (i.done) done.add(i.done);
            else if (done.has(i.turn ?? i.cstart)) return `${i.src ?? 'compaction'} item in ${i.turn ?? i.cstart} after its turn/completed`;
          }
          return null;
        },
      },
      {
        name: 'Inv_TurnsInOrder',
        check(s) {
          // The client gets nothing of a turn before every earlier turn has completed.
          const done = new Set();
          for (const i of s.live) {
            const id = i.turn ?? i.cstart ?? i.started ?? i.done;
            const earlier = s.turns.slice(0, s.turns.findIndex((t) => t.id === id)).find((t) => !done.has(t.id));
            if (earlier) return `${id} notified before ${earlier.id} completed`;
            if (i.done) done.add(i.done);
          }
          return null;
        },
      },
      {
        name: 'Inv_CompactionCompletesBeforeTurn',
        check(s) {
          for (const i of s.live) {
            if (!i.done) continue;
            const started = s.live.filter((x) => x.cstart === i.done).map((x) => x.itemId);
            const before = s.live.slice(0, s.live.indexOf(i));
            for (const id of started) if (!before.some((x) => x.itemId === id && x.src)) return `compaction ${id} in ${i.done} not completed before turn/completed`;
          }
          return null;
        },
      },
      {
        name: 'Inv_PriorEntriesExcludeOwn',
        check(s) {
          for (const t of s.turns) {
            if (!t.prior) continue;
            for (const i of s.live) {
              if (i.turn !== t.id || !i.src) continue;
              const e = s.pi.entries.find((x) => x.src === i.src);
              if (e && t.prior.includes(e.id)) return `${t.id} treats its own ${i.src} entry as prior`;
            }
          }
          return null;
        },
      },
      {
        name: 'Inv_LiveMatchesHistory',
        check(s) {
          const quiet = !s.pi.cur && !s.pi.todo.length && !s.active
            && s.turns.every((t) => t.finished && !t.fin && t.chain.every((c) => c.pc === 'done'));
          if (!quiet) return null;
          for (const e of s.pi.entries) {
            if (e.type === 'assistant') continue;
            const item = s.live.find((i) => i.src === e.src);
            if (!item) return `${e.src} never shown live`;
            const m = s.meta[e.id];
            if (!m) return `${e.src} shown live in ${item.turn} but has no entry mapping, so history shows another item`;
            if (m.itemId !== item.itemId || m.turn !== item.turn) return `${e.src} shown live as ${item.itemId} in ${item.turn}, mapped to ${m.itemId} in ${m.turn}`;
          }
          return null;
        },
      },
    ],
  });
}
