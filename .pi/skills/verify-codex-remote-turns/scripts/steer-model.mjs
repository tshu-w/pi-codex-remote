import { explore } from './bfs.mjs';

// ============================================================================
// Model `turn-steer`: one Codex turn from startTurn(), up to two turn/steer requests,
// one turn/interrupt, optional gate-injected notice split with pending-steer transfer
// to T2, and a Pi run that takes steering input at its turn boundaries.
//
// Source: src/handlers/turns.mjs — turn/steer (owner(), drop(), post-refresh gate,
// idle pending check), turn/interrupt, startTurn, reconcileEntries, recordUsers,
// nextTurn, event() for message_end user/assistant and agent_settled, finish,
// finishNotification.
// ============================================================================

const CID = { P: 'c-start', S1: 'c-s1', S2: 'c-s2', EXT: null };
const STEERS = ['S1', 'S2'];
const MAX_TOOL_USE = 1;

const clone = (s) => JSON.parse(JSON.stringify(s));

function initialState(steers = STEERS) {
  return {
    pi: {
      run: false, // rpc.state.isStreaming
      phase: null, // start | think | tool | answered | aborting | settling
      promptSrc: null,
      entries: [], // { id, role, src }
      queue: [], // undelivered steering input (rpc.state.pendingMessageCount)
      ends: 0, // rpc.messageEnds
      tools: 0,
    },
    t: {
      exists: false,
      accepted: null, // active.acceptance
      users: [], // active.users: { k, steer, itemId }
      observed: 0, // active.observedUsers
      answered: false,
      answerItem: false, // active.hasAnswer: set by message_user, kept across user messages the turn keeps
      answeredTruth: false, // ghost: T1 delivered a message_user answer
      answers: 0, // ghost: message_user answers delivered (bounded to 2)
      userSinceAnswer: false, // ghost: a user message was shown after the last message_user answer
      interruptRequested: false,
      interrupted: false,
      finished: false,
      split: false, // nextTurn() ended T1
      endEntries: null, // entry ids belonging to T1 at split
      completed: [], // active.completed
      fin: null, // finish() frame: { pc, snap, ends }
      stopping: null, // null | wait | abort | done
    },
    t2: {
      exists: false,
      users: [], // users transferred from T1 by nextTurn(), or fallback startTurn user
      observed: 0,
      steeredStart: false,
      awaitingSteerUser: false,
      sent: false,
      finished: false,
    },
    activeTurn: null, // 'T1' | 'T2' | null
    steerSplit: false, // this.steerSplits.has(threadId)
    queueScheduled: false, // scheduleQueue() called when steerSplits cleared on settle
    fallback: null, // null | 'pending' | 'abandoned' | 'refresh' | 'done' | 'rejected'
    fallbackKey: null, // 'S1' | 'S2' | null
    extQueuedBeforeSteer: false,
    splitNotice: false,
    extUserAdded: false,
    st: 'pre', // startTurn pc
    chain: [], // active.inputs: { k, pc }
    steers: Object.fromEntries(steers.map((k) => [k, 'idle'])),
    steerReturnedTurn: {}, // k -> turnId returned by turn/steer
    stranded: [], // steers rejected on settledWithQueue ("stays queued in Pi for the next turn")
    intr: 'idle',
    live: [], // item/completed for user items, { started }, and { done } for turn/completed
    meta: {}, // this.meta.entries: entryId -> { turn, cid, itemId, steer }
    ghost: { abortSent: false, steerAfterAbort: false, writeAfterDone: false, t2BeforeT1Done: false, fallbackRejectedAsBusy: false, steerSentAfterAnswer: false, opened: false, movedAtOpening: [] },
  };
}

function entryOf(s, entryId) {
  return s.pi.entries.find((e) => e.id === entryId);
}

function ownerTurnOf(s, k) {
  if (s.t2.users.some((u) => u.k === k)) return 'T2';
  return 'T1';
}

function complete(n, item) {
  if (item.turn === 'T1' && n.t.finished) n.ghost.writeAfterDone = true;
  if (n.t.completed.includes(item.itemId)) return;
  n.t.completed.push(item.itemId);
  n.live.push(item);
  if (item.entry) n.t.userSinceAnswer = true;
}

// reconcileEntries() + recordUsers() over one rpcEntries() snapshot (turns.mjs).
function recordUsers(n, opts, fromFinish = false) {
  const { t } = n;
  const ignoreGuards = opts.mutateBug === 'oldTurnClaimsNewEntries';
  if (!ignoreGuards && (t.finished || (t.split && !t.endEntries))) return;
  let userIndex = 0;
  for (const entry of n.pi.entries) {
    if (!ignoreGuards && t.endEntries && !t.endEntries.includes(entry.id)) continue;
    if (entry.role !== 'user') continue;
    const user = (t.users[userIndex] ??= { k: null, steer: false, itemId: null });
    userIndex++;
    user.itemId ??= entry.id;
    const nextMap = { turn: 'T1', cid: user.k ? CID[user.k] : null, itemId: user.itemId, steer: user.steer };
    const prev = n.meta[entry.id];
    if (!ignoreGuards && prev?.turn && prev.turn !== 'T1') continue;
    if (t.finished && JSON.stringify(prev) !== JSON.stringify(nextMap)) n.ghost.writeAfterDone = true;
    n.meta[entry.id] = nextMap;
  }
  for (const entry of n.pi.entries) {
    if (!ignoreGuards && t.endEntries && !t.endEntries.includes(entry.id)) continue;
    if (entry.role !== 'user') continue;
    const mapping = n.meta[entry.id];
    if (!mapping || (!ignoreGuards && mapping.turn !== 'T1')) continue;
    if (fromFinish && t.finished) n.ghost.writeAfterDone = true;
    complete(n, { turn: 'T1', entry: entry.id, itemId: mapping.itemId, cid: mapping.cid });
  }
}

function finishNotification(n, split = false) {
  if (n.t.finished || (n.t.split && !split)) return;
  n.t.finished = true;
  if (n.activeTurn === 'T1') n.activeTurn = null;
  n.live.push({ done: 'T1' });
}

// Remote event() for message_end of a user message.
function onUserMessage(n, entryId, opts) {
  const { t, t2 } = n;
  if (n.activeTurn === 'T2') {
    if (t2.awaitingSteerUser) {
      if (!t2.sent && opts.mutateBug !== 'awaitingSteerUserClaimsForeignUser') return;
      t2.awaitingSteerUser = false;
    }
    const idx = t2.observed;
    t2.observed = idx + 1;
    const user = (t2.users[idx] ??= { k: null, steer: false, itemId: null });
    user.itemId ??= `L${entryId}`;
    const cid = user.k ? CID[user.k] : null;
    n.live.push({ turn: 'T2', entry: entryId, itemId: user.itemId, cid }); n.t.userSinceAnswer = true;
    n.meta[entryId] = { turn: 'T2', cid, itemId: user.itemId, steer: user.steer };
    return;
  }
  if (!t.exists || t.finished || n.activeTurn !== 'T1') {
    const turn = n.activeTurn ?? 'EXT';
    n.live.push({ turn, entry: entryId, itemId: `L${entryId}`, cid: null });
    n.meta[entryId] ??= { turn, cid: null, itemId: `L${entryId}`, steer: false };
    return;
  }
  // event() (turns.mjs): a steer stays in its turn; taken after message_user answered (active.hasAnswer), what Pi says
  // next opens the next turn (opensNext). After any answer, other input calls nextTurn(). (d5eb8a3 split at the steer.)
  const next = t.users[t.observed];
  const stays = next?.steer && !(t.answerItem && opts.mutateBug === 'steerAfterAnswerStartsNextTurn') && opts.mutateBug !== 'lateSteerStartsNextTurn';
  if (stays) { t.answered = false; if (t.answerItem && opts.mutateBug !== 'steerAfterAnswerStaysInTurn') t.opensNext = true; }
  else if (t.answerItem || t.answered) {
    {
      // nextTurn(): T1 splits, bounded by entries before this new user entry.
      const moved = t.users.splice(t.observed);
      t.split = true;
      t.endEntries = n.pi.entries.slice(0, -1).map((e) => e.id);
      t2.exists = true;
      t2.users = moved;
      n.activeTurn = 'T2';
      recordUsers(n, opts);
      finishNotification(n, true);
      const user = (t2.users[0] ??= { k: null, steer: false, itemId: null });
      t2.observed = 1;
      user.itemId ??= `L${entryId}`;
      const cid = user.k ? CID[user.k] : null;
      n.live.push({ turn: 'T2', entry: entryId, itemId: user.itemId, cid }); n.t.userSinceAnswer = true;
      n.meta[entryId] = { turn: 'T2', cid, itemId: user.itemId, steer: user.steer };
      return;
    }
  }
  const index = t.observed;
  t.observed = index + 1;
  // event() clears the merge target (active.answerItem) here, but `t.answerItem` models active.hasAnswer, which a steer
  // kept after an answer leaves set.
  const user = (t.users[index] ??= { k: null, steer: false, itemId: null });
  user.itemId ??= `L${entryId}`;
  complete(n, { turn: 'T1', entry: entryId, itemId: user.itemId, cid: user.k ? CID[user.k] : null });
  // Once Pi has taken the steers committed with it, the next turn opens and shows at once (openNext()); a steer that reaches
  // Pi later leaves it to what Pi says next (opening()).
  if (t.opensNext && !t.users.slice(t.observed).some((u) => u.steer && u.committed) && opts.mutateBug !== 'openAtNextMessage') opening(n, opts);
}

function piMessage(n, role, src, opts) {
  const id = `e${n.pi.entries.length}`;
  n.pi.entries.push({ id, role, src });
  n.pi.ends++;
  if (role === 'user') onUserMessage(n, id, opts);
}

// openNext(): T1 completes with the steer Pi took after message_user answered, and T2 starts.
function opening(n, opts) {
  const { t, t2 } = n;
  if (!t.opensNext || n.activeTurn !== 'T1' || t.finished || t.split) return;
  t.opensNext = false;
  t2.exists = true;
  t2.users = t.users.splice(t.observed);
  // Ghost: steers still to come move with it (F13), which the next invariant reports apart.
  n.ghost.movedAtOpening = t2.users.filter((u) => u.steer && u.k).map((u) => u.k);
  t.split = true;
  t.endEntries = n.pi.entries.map((e) => e.id);
  n.activeTurn = 'T2';
  n.ghost.opened = true;
  recordUsers(n, opts);
  finishNotification(n, true);
}

function onAssistant(n, stopReason, opts = {}) {
  opening(n, opts);
  piMessage(n, 'assistant', null, {});
  const { t } = n;
  if (!t.exists || t.finished || n.activeTurn !== 'T1') return;
  t.answered = !['toolUse'].includes(stopReason);
  if (t.answered) t.interrupted = stopReason === 'aborted';
}

function startFinish(n) {
  const { t } = n;
  if (t.finished || t.split || t.fin) return;
  t.fin = { pc: 'acceptance', snap: 0, ends: -1 };
}

function chainDone(n, upTo) {
  return n.chain.slice(0, upTo).every((c) => c.pc === 'ok' || c.pc === 'err');
}

function dropSteer(n, k) {
  for (const list of [n.t.users, n.t2.users]) {
    const index = list.findIndex((u) => u.k === k && u.steer);
    if (index >= 0) { list.splice(index, 1); return; }
  }
}

function dropInitial(n) {
  const index = n.t.users.findIndex((u) => u.k === 'P' && !u.steer);
  if (index >= n.t.observed) n.t.users.splice(index, 1);
}

const canSteer = (n) =>
  n.t.exists && !n.t.interrupted && !n.t.interruptRequested && !n.t.finished && !n.t.split && n.activeTurn === 'T1';

// One Pi took after message_user answered, still waiting for what opens the next turn, counts too.
const hasPendingSteer = (n) =>
  n.t.opensNext || n.t.users.slice(n.t.observed).some((u) => u.steer && u.committed);

// steeringAll: Pi takes every queued steer at once (its steeringMode "all"), not one at each boundary.
export function runSteerModel({ mutateBug = null, steers = STEERS, startHandled = true, gateSplit = false, answerSplit = false, steeringAll = false } = {}) {
  const opts = { mutateBug };
  const tag = [
    steers.length < STEERS.length ? `${steers.length} steer` : null,
    !startHandled ? 'prompt-only' : null,
    gateSplit ? 'gate-split' : null,
    answerSplit ? 'answer-split' : null,
    steeringAll ? 'steering all' : null,
  ].filter(Boolean).join(', ');
  return explore({
    name: `turn-steer${tag ? ` [${tag}]` : ''}${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: initialState(steers),
    serialize: (s) => JSON.stringify(s),
    transitions(s) {
      const out = [];
      const step = (action, fn) => {
        const n = clone(s);
        fn(n);
        out.push({ action, nextState: n });
      };
      const { t, t2, pi } = s;

      // ---- startTurn (turns.mjs)
      if (s.st === 'pre') step('turn/start: active.set(T1), users = [c-start]', (n) => {
        Object.assign(n.t, { exists: true });
        n.activeTurn = 'T1';
        n.t.users.push({ k: 'P', steer: false, itemId: null });
        n.st = 'entries';
      });
      if (s.st === 'entries') {
        step('startTurn: rpcEntries() -> priorEntries; send prompt (Pi runs it)', (n) => {
          n.st = 'await';
          Object.assign(n.pi, { run: true, phase: 'start', promptSrc: 'P' });
        });
        if (startHandled) step('startTurn: rpcEntries() -> priorEntries; send prompt (Pi handles it as a command)', (n) => { n.st = 'awaitHandled'; });
      }
      if (s.st === 'await') step('startTurn: prompt response -> accept(true)', (n) => {
        n.t.accepted = true;
        n.st = n.t.finished || n.t.split ? 'done' : 'record';
      });
      if (s.st === 'awaitHandled') step('startTurn: prompt response handled -> dropInitial -> accept(true) -> await finish()', (n) => {
        if (mutateBug !== 'keepHandledInitialUser') dropInitial(n);
        n.t.accepted = true;
        startFinish(n);
        n.st = 'finishing';
      });
      if (s.st === 'finishing' && !t.fin) step('startTurn: finish() returns -> return turn', (n) => { n.st = 'done'; });
      if (s.st === 'record') step('startTurn: rpcEntries() -> recordUsers()', (n) => {
        const ignoreGuards = mutateBug === 'oldTurnClaimsNewEntries';
        if (ignoreGuards || (!n.t.finished && !n.t.split && n.activeTurn === 'T1')) recordUsers(n, opts);
        n.st = 'save';
      });
      if (s.st === 'save') step('startTurn: saveMetadata() -> return turn', (n) => { n.st = 'done'; });

      // ---- Gate split decomposed into 3 independent steps:
      // 1. Notice arrives after T1 answered (even when a committed steer is still queued in pi.queue):
      //    if an unobserved committed steer exists in T1, the notice stays in T1 (answered = false);
      //    otherwise nextTurn() splits T1 -> T2 and transfers unobserved steers to T2.users.
      if (gateSplit && !s.splitNotice && t.exists && !t.finished && !t.split && t.answered && pi.phase !== 'start') {
        const hasCommittedSteer = t.users.slice(t.observed).some((u) => u.steer && u.committed);
        if (hasCommittedSteer && mutateBug !== 'noticeSplitsCommittedSteer') {
          step('Pi: notice (committed steer pending) -> stays in T1 (answered = false)', (n) => {
            n.splitNotice = true;
            n.t.answered = false;
          });
        } else {
          step('Pi: notice -> nextTurn() splits T1 -> T2 and transfers pending users', (n) => {
            n.splitNotice = true;
            n.t.split = true;
            n.t.endEntries = n.pi.entries.map((e) => e.id);
            n.t2.exists = true;
            n.t2.users = n.t.users.splice(n.t.observed);
            n.activeTurn = 'T2';
          });
        }
      }
      // 2. T1 closing finishes independently once T1's inputs settle (mirrors nextTurn()'s closing async).
      if (t.split && !t.finished && chainDone(s, s.chain.length)) {
        step('nextTurn closing: recordUsers(T1 bounded by endEntries) -> finishNotification(T1)', (n) => {
          recordUsers(n, opts);
          finishNotification(n, true);
        });
      }
      // 3. Optional external user in T2 (only after T1 actually split into T2, with no transferred steer waiting and Pi idle).
      if (gateSplit && t.split && !s.extUserAdded && !pi.run && t2.users.length === 0) {
        step('Pi: external user message in T2', (n) => {
          n.extUserAdded = true;
          piMessage(n, 'user', 'EXT', opts);
        });
      }

      // ---- turn/steer handler guard (turns.mjs)
      for (const k of steers) {
        if (s.steers[k] !== 'idle') continue;
        if (steers.indexOf(k) > 0 && s.steers[steers[steers.indexOf(k) - 1]] === 'idle') continue;
        step(`turn/steer(${CID[k]})`, (n) => {
          const ok = canSteer(n) && !n.t.fin;
          if (!ok) { n.steers[k] = 'rejected'; return; }
          n.steers[k] = 'chained';
          n.chain.push({ k, pc: 'wait' });
        });
      }

      // ---- steering chain bodies (turns.mjs)
      s.chain.forEach((c, i) => {
        const set = (n, pc) => { n.chain[i].pc = pc; };
        const finishSteerOk = (n, handled = false) => {
          n.steerReturnedTurn[c.k] = mutateBug === 'steerReturnsStaleTurnId' ? 'T1' : ownerTurnOf(n, c.k);
          if (!handled) {
            for (const list of [n.t.users, n.t2.users]) {
              const u = list.find((x) => x.k === c.k && x.steer);
              if (u) u.committed = true;
            }
          }
          set(n, 'ok');
          n.steers[c.k] = 'ok';
        };
        if (c.pc === 'wait' && chainDone(s, i) && t.accepted !== null) {
          if (!t.accepted || !canSteer(s)) {
            step(`steer(${CID[c.k]}): acceptance -> no active turn to steer`, (n) => { set(n, 'err'); n.steers[c.k] = 'err'; });
          } else if (t.answerItem && (!hasPendingSteer(s) || mutateBug === 'closeAnsweredTurnWithCommittedSteer')) {
            if (mutateBug === 'answeredSteerSkipsClose') {
              step(`steer(${CID[c.k]}): BUG active.answerItem -> return T2 without closing T1`, (n) => {
                if (!n.t.finished) n.ghost.t2BeforeT1Done = true;
                n.steerReturnedTurn[c.k] = 'T2';
                set(n, 'ok');
                n.steers[c.k] = 'ok';
              });
            } else {
              step(`steer(${CID[c.k]}): active.answerItem -> closeAnsweredTurnForStart(T1) -> reject`, (n) => {
                recordUsers(n, opts);
                if (n.pi.run) n.steerSplit = true;
                finishNotification(n);
                set(n, 'err');
                n.steers[c.k] = 'err';
                if (answerSplit && n.fallback === null) { n.fallback = 'pending'; n.fallbackKey = c.k; }
              });
            }
          } else {
            step(`steer(${CID[c.k]}): get_commands + rpc.refresh()`, (n) => {
              set(n, 'preRefresh');
            });
          }
        }
        if (c.pc === 'preRefresh') {
          if (mutateBug !== 'skipPostRefreshGate' && !canSteer(s)) {
            step(`steer(${CID[c.k]}): post-refresh gate -> no active turn to steer`, (n) => {
              set(n, 'err'); n.steers[c.k] = 'err';
            });
          } else if (t.answerItem && (!hasPendingSteer(s) || mutateBug === 'closeAnsweredTurnWithCommittedSteer') && mutateBug !== 'skipPostRefreshAnswerCheck') {
            step(`steer(${CID[c.k]}): post-refresh active.answerItem -> closeAnsweredTurnForStart(T1) -> reject`, (n) => {
              recordUsers(n, opts);
              if (n.pi.run) n.steerSplit = true;
              finishNotification(n);
              set(n, 'err');
              n.steers[c.k] = 'err';
              if (answerSplit && n.fallback === null) { n.fallback = 'pending'; n.fallbackKey = c.k; }
            });
          } else if (mutateBug !== 'skipIdlePendingCheck' && !s.pi.run && s.pi.queue.length > 0) {
            step(`steer(${CID[c.k]}): post-refresh gate (idle + pending) -> reject`, (n) => {
              set(n, 'err'); n.steers[c.k] = 'err';
            });
          } else {
            const pushUser = (n) => {
              if (n.t.answeredTruth && !hasPendingSteer(n)) n.ghost.steerSentAfterAnswer = true;
              if (mutateBug !== 'pushUserAfterResponse') n.t.users.push({ k: c.k, steer: mutateBug !== 'dropSteerFlag', itemId: null });
            };
            if (s.pi.run) {
              step(`steer(${CID[c.k]}): post-refresh -> users.push -> send rpc steer`, (n) => {
                pushUser(n);
                set(n, 'inFlightSteer');
              });
            } else {
              step(`steer(${CID[c.k]}): post-refresh -> rpc prompt(steer) -> Pi runs it`, (n) => {
                pushUser(n);
                if (n.ghost.abortSent) n.ghost.steerAfterAbort = true;
                Object.assign(n.pi, { run: true, phase: 'start', promptSrc: c.k });
                n.chain[i].disp = 'prompted';
                set(n, 'respPrompt');
              });
              step(`steer(${CID[c.k]}): post-refresh -> rpc prompt/steer -> Pi handles it as a command`, (n) => {
                pushUser(n);
                if (n.ghost.abortSent) n.ghost.steerAfterAbort = true;
                n.chain[i].disp = 'handled';
                set(n, 'respHandled');
              });
            }
          }
        }
        if (c.pc === 'inFlightSteer') {
          for (const disposition of ['queued', 'handled']) {
            step(`steer(${CID[c.k]}): Pi receives rpc steer -> ${disposition === 'queued' ? 'queues it' : 'handles it as a command'}`, (n) => {
              if (n.ghost.abortSent) n.ghost.steerAfterAbort = true;
              if (disposition === 'queued') n.pi.queue.push(c.k);
              n.chain[i].disp = disposition;
              set(n, disposition === 'queued' ? 'respQueued' : 'respHandled');
            });
          }
        }
        if (c.pc === 'respPrompt') step(`steer(${CID[c.k]}): prompt response`, (n) => {
          if (mutateBug === 'pushUserAfterResponse') n.t.users.push({ k: c.k, steer: true, itemId: null });
          finishSteerOk(n);
        });
        if (c.pc === 'respHandled') step(`steer(${CID[c.k]}): disposition handled -> drop()`, (n) => {
          finishSteerOk(n, true);
          dropSteer(n, c.k);
        });
        if (c.pc === 'respQueued') step(`steer(${CID[c.k]}): disposition queued -> rpc.refresh()`, (n) => {
          if (mutateBug === 'pushUserAfterResponse') n.t.users.push({ k: c.k, steer: true, itemId: null });
          set(n, 'refreshing');
        });
        if (c.pc === 'refreshing') step(`steer(${CID[c.k]}): get_state response`, (n) => {
          const ownerIsT1 = ownerTurnOf(n, c.k) === 'T1';
          const intr = ownerIsT1 && (n.t.interrupted || n.t.interruptRequested);
          const settledWithQueue = !n.pi.run && n.pi.queue.length > 0 && !intr;
          if (settledWithQueue && mutateBug !== 'skipSettledQueueCheck') {
            dropSteer(n, c.k);
            n.stranded.push(c.k);
            set(n, 'err'); n.steers[c.k] = 'err';
            return;
          }
          finishSteerOk(n);
        });
      });

      // ---- turn/interrupt (turns.mjs); waits for turn/start's thread mutation.
      if (s.intr === 'idle' && s.st === 'done') step('turn/interrupt(T1)', (n) => {
        if (!n.t.exists || n.t.finished || n.activeTurn !== 'T1') { n.intr = 'rejected'; return; }
        n.intr = 'pausing';
      });
      if (s.intr === 'pausing') step('turn/interrupt: queuePause() saved -> interruptRequested = true', (n) => {
        n.t.interruptRequested = true;
        n.t.stopping = 'wait';
        n.intr = { snap: n.chain.length };
      });
      if (typeof s.intr === 'object' && t.stopping === 'wait' && (mutateBug === 'dropInterruptInputsWait' || chainDone(s, s.intr.snap))) {
        step('turn/interrupt: await acceptance, inputs -> check busy -> rpc abort', (n) => {
          if (n.t.finished || n.t.split) { n.t.stopping = 'done'; n.intr = 'done'; return; }
          const busy = n.pi.run;
          if (!n.t.answered && (busy || n.t.observed === 0)) n.t.interrupted = true;
          if (busy) {
            n.ghost.abortSent = true;
            n.t.stopping = 'abort';
            if (!['aborting', 'settling'].includes(n.pi.phase)) n.pi.phase = 'aborting';
          } else {
            n.t.stopping = 'done';
            n.intr = 'done';
          }
        });
      }
      if (t.stopping === 'abort') step('turn/interrupt: abort response', (n) => { n.t.stopping = 'done'; n.intr = 'done'; });

      // ---- Scenario X fallback turn/start (or client abandonment) after closeAnsweredTurnForStart(T1) rejected turn/steer
      if (answerSplit && s.fallback === 'pending' && s.st === 'done' && !s.activeTurn) {
        const fk = s.fallbackKey;
        if (s.steerSplit) {
          step('client: abandons fallback turn/start while steerSplit active', (n) => {
            n.fallback = 'abandoned';
          });
        }
        if (mutateBug === 'steerSplitRejectsStartAsBusy' && s.steerSplit) {
          step(`turn/start(${CID[fk]}) fallback: BUG rejected as Thread is already running during steerSplits`, (n) => {
            n.fallback = 'rejected';
            n.ghost.fallbackRejectedAsBusy = true;
          });
        } else {
          step(`turn/start(${CID[fk]}) fallback: consume steerSplit=${s.steerSplit} -> startOperationTurn(T2)`, (n) => {
            const hadSplit = n.steerSplit;
            n.steerSplit = false;
            n.activeTurn = 'T2';
            n.t2.exists = true;
            n.t2.users = [{ k: fk, steer: false, itemId: null }];
            n.t2.steeredStart = hadSplit;
            n.t2.awaitingSteerUser = hadSplit && n.pi.run;
            n.t2.sent = false;
            if (!n.t.finished) n.ghost.t2BeforeT1Done = true;
            n.live.push({ started: 'T2' });
            n.fallback = 'refresh';
          });
        }
      }
      if (answerSplit && s.fallback === 'refresh') {
        const fk = s.fallbackKey;
        const useSteer = s.t2.steeredStart && s.pi.run;
        step(`startTurn(T2): rpc.refresh() -> send ${useSteer ? 'steer' : 'prompt'}`, (n) => {
          n.t2.sent = true;
          if (n.t2.steeredStart && n.pi.run) {
            n.pi.queue.push(fk);
          } else {
            n.t2.awaitingSteerUser = false;
            Object.assign(n.pi, { run: true, phase: 'start', promptSrc: fk });
          }
          n.fallback = 'done';
        });
      }
      // External user arrives before T2 sends its steer RPC (!t2.sent).
      if (answerSplit && s.activeTurn === 'T2' && s.t2.awaitingSteerUser && !s.t2.sent && !s.extQueuedBeforeSteer && pi.run) {
        step('Pi: external user arrives before T2 sends steer (!t2.sent)', (n) => {
          n.extQueuedBeforeSteer = true;
          piMessage(n, 'user', 'EXT', opts);
        });
      }

      // ---- Pi run: takes steering input after tool results and after an answer.
      if (pi.run) {
        if (pi.phase === 'start') step(`Pi: message_end user (${pi.promptSrc === 'P' ? 'prompt' : `prompt-steer ${CID[pi.promptSrc]}`})`, (n) => { piMessage(n, 'user', n.pi.promptSrc, opts); n.pi.promptSrc = null; n.pi.phase = 'think'; });
        if (pi.phase === 'think') {
          // A steer Pi takes gets a model request of its own, which may call tools again.
          if (pi.tools < MAX_TOOL_USE + (pi.steersTaken ?? 0)) step('Pi: message_end assistant (toolUse)', (n) => { onAssistant(n, 'toolUse', opts); n.pi.tools++; n.pi.phase = 'tool'; });
          step('Pi: message_end assistant (stop)', (n) => { onAssistant(n, 'stop', opts); n.pi.phase = 'answered'; });
        }
        // message_user answers, the second only after a user message shown since the first: each recorded live in the turn
        // that is active, as the App shows it.
        if (answerSplit && pi.phase === 'tool' && s.activeTurn && t.answers < 2 && (!t.answeredTruth || t.userSinceAnswer)) {
          step('Pi: message_end toolResult (message_user -> active.answerItem)', (n) => {
            opening(n, opts);
            if (n.activeTurn === 'T1') { n.t.answerItem = true; n.t.answeredTruth = true; }
            n.t.answers++;
            n.t.userSinceAnswer = false;
            n.live.push({ answer: n.activeTurn });
            n.pi.ends++;
          });
        }
        if ((pi.phase === 'tool' || pi.phase === 'answered') && pi.queue.length) {
          step(`Pi: message_end user (steer ${(steeringAll ? pi.queue : pi.queue.slice(0, 1)).map((k) => CID[k]).join(', ')})`, (n) => {
            for (const k of n.pi.queue.splice(0, steeringAll ? n.pi.queue.length : 1)) piMessage(n, 'user', k, opts);
            n.pi.steersTaken = (n.pi.steersTaken ?? 0) + 1;
            // Pi steers after its tool results: what it says next is a new model request.
            n.pi.phase = 'think';
          });
        }
        if (pi.phase === 'tool' && !pi.queue.length) step('Pi: tool result -> next model request', (n) => { n.pi.phase = 'think'; });
        if (pi.phase === 'answered' && !pi.queue.length) step('Pi: agent_settled', (n) => {
          Object.assign(n.pi, { run: false, phase: null });
          if (!n.activeTurn && n.steerSplit) {
            n.steerSplit = false;
            if (mutateBug !== 'steerSplitSettleSkipsQueue') n.queueScheduled = true;
            return;
          }
          if (answerSplit && n.activeTurn === 'T2') {
            if (!n.t2.awaitingSteerUser) { n.t2.finished = true; n.live.push({ done: 'T2' }); n.activeTurn = null; }
            return;
          }
          startFinish(n);
        });
        if (pi.phase === 'aborting') step('Pi: message_end assistant (aborted)', (n) => { onAssistant(n, 'aborted'); n.pi.phase = 'settling'; });
        if (pi.phase === 'settling') step('Pi: agent_settled (after abort)', (n) => {
          Object.assign(n.pi, { run: false, phase: null });
          startFinish(n);
        });
      }

      // ---- finish (turns.mjs)
      const f = t.fin;
      if (f) {
        const setF = (n, patch) => Object.assign(n.t.fin, patch);
        if (f.pc === 'acceptance' && t.accepted !== null) step('finish: await acceptance', (n) => setF(n, { pc: 'loop' }));
        if (f.pc === 'loop') step('finish: inputs = active.inputs', (n) => setF(n, { pc: 'inputs', snap: n.chain.length }));
        if (f.pc === 'inputs' && chainDone(s, f.snap) && ['done', null].includes(t.stopping)) {
          step('finish: await inputs, stopping -> rpc.refresh()', (n) => setF(n, { pc: 'inner' }));
        }
        if (f.pc === 'inner') step('finish: check busy() and messageEnds', (n) => {
          if (n.t.finished || n.t.split) { n.t.fin = null; return; }
          const busy = n.pi.run;
          if (!busy && n.t.fin.ends !== n.pi.ends) {
            n.t.fin.ends = n.pi.ends;
            recordUsers(n, opts, true);
            setF(n, { pc: 'save' });
          } else if (!busy && n.t.fin.snap !== n.chain.length) setF(n, { pc: 'loop' });
          else if (busy) n.t.fin = null;
          else { n.t.fin = null; finishNotification(n); }
        });
        if (f.pc === 'save') step('finish: saveMetadata()', (n) => setF(n, { pc: 'inner' }));
      }
      return out;
    },
    invariants: [
      {
        // A steer shows in the turn turn/steer named, where the App draws its steering item.
        name: 'Inv_SteerShownWhereNamed',
        check(s) {
          for (const k of s.ghost.movedAtOpening) if (s.steerReturnedTurn[k] === 'T1' && s.live.some((i) => i.entry && entryOf(s, i.entry).src === k && i.turn === 'T2')) return `steer ${CID[k]}, which turn/steer named T1 for, moved to T2 when an answer opened it`;
          return null;
        },
      },
      {
        name: 'Inv_AnswersUnfolded',
        check(s) {
          for (const turn of ['T1', 'T2']) {
            const seq = s.live.filter((i) => i.answer === turn || (i.entry && i.turn === turn)).map((i) => (i.answer ? 'A' : 'U'));
            const first = seq.indexOf('A');
            if (first >= 0 && seq.slice(first).join('').includes('UA')) return `in ${turn}, a message_user answer is followed by a user message and another answer, so the App folds the first away (${seq.join('')})`;
          }
          return null;
        },
      },
      {
        name: 'Inv_UserItemOnce',
        check(s) {
          for (const e of s.pi.entries) {
            if (e.role !== 'user') continue;
            const items = s.live.filter((i) => i.entry === e.id);
            if (items.length > 1) return `user entry ${e.id} (${CID[e.src]}) shown ${items.length} times`;
            const mapping = s.meta[e.id];
            if (items.length && mapping && mapping.itemId !== items[0].itemId) return `user entry ${e.id} shown live as ${items[0].itemId} but mapped to ${mapping.itemId}`;
          }
          return null;
        },
      },
      {
        name: 'Inv_UserClientId',
        check(s) {
          const done = s.live.findIndex((i) => i.done === 'T1');
          const strandedAfterT1 = (entryId) => {
            const src = entryOf(s, entryId)?.src;
            if (!s.stranded.includes(src) || done < 0) return false;
            const idx = s.live.findIndex((i) => i.entry === entryId);
            return idx > done;
          };
          for (const i of s.live) {
            if (!i.entry || strandedAfterT1(i.entry)) continue;
            const want = CID[entryOf(s, i.entry).src];
            if (i.cid !== want) return `entry ${i.entry} from ${want} shown with clientId ${i.cid}`;
          }
          for (const [id, m] of Object.entries(s.meta)) {
            if (strandedAfterT1(id)) continue;
            const want = CID[entryOf(s, id).src];
            if (m.cid !== want) return `entry ${id} from ${want} mapped with clientId ${m.cid}`;
          }
          return null;
        },
      },
      {
        name: 'Inv_SteerStaysInTurn',
        check(s) {
          if (s.t.split && !s.splitNotice && !s.ghost.opened) return 'a turn with only Codex input was split by nextTurn()';
          const done = s.live.findIndex((i) => i.done === 'T1');
          for (const i of s.live) {
            if (!i.entry || !STEERS.includes(entryOf(s, i.entry).src)) continue;
            const src = entryOf(s, i.entry).src;
            if (s.fallback !== null && src === s.fallbackKey) continue;
            if (s.stranded.includes(src) && done >= 0 && s.live.indexOf(i) > done) continue;
            // Where turn/steer said, also when Pi took it after message_user answered; one moved when an answer opened T2, there (F13).
            const want = s.ghost.movedAtOpening.includes(src) ? 'T2' : (s.steerReturnedTurn[src] ?? ownerTurnOf(s, src));
            if (i.turn !== want) return `steer ${CID[src]} shown in ${i.turn}, not the turn ${want} that turn/steer returned`;
          }
          for (const [id, m] of Object.entries(s.meta)) {
            const src = entryOf(s, id).src;
            if (s.fallback !== null && src === s.fallbackKey) continue;
            if (s.stranded.includes(src) && done >= 0 && m.turn !== 'T1') continue;
            if (STEERS.includes(src) && !m.steer) return `steer entry ${id} mapped without steer: true, so history splits the turn`;
          }
          return null;
        },
      },
      {
        name: 'Inv_InputHasOneOwner',
        check(s) {
          if (s.ghost.t2BeforeT1Done) return 'T2 started or claimed input before answered T1 completed';
          if (s.ghost.steerSentAfterAnswer) return 'turn/steer sent RPC into T1 after it answered through message_user (active.hasAnswer) with no pending steer';
          const done = s.live.findIndex((i) => i.done === 'T1');
          for (const e of s.pi.entries) {
            if (e.role !== 'user') continue;
            const items = s.live.filter((i) => i.entry === e.id);
            const m = s.meta[e.id];
            if (e.src === 'EXT' && s.extQueuedBeforeSteer) {
              // Ignored during awaitingSteerUser: must not emit live into T2 or create a T2 mapping.
              if (items.length > 0 || m) return `foreign queued user ${e.id} was claimed during awaitingSteerUser`;
              continue;
            }
            if (s.stranded.includes(e.src) && done >= 0 && items.every((i) => s.live.indexOf(i) > done) && (!m || m.turn !== 'T1')) continue;
            const wantTurn = e.src === 'EXT' ? 'T2'
              : (s.fallback !== null && e.src === s.fallbackKey) ? 'T2'
                : STEERS.includes(e.src) ? (s.ghost.movedAtOpening.includes(e.src) ? 'T2' : (s.steerReturnedTurn[e.src] ?? ownerTurnOf(s, e.src))) : 'T1';
            const wantCid = CID[e.src];
            if (items.length > 1) return `entry ${e.id} shown ${items.length} times`;
            if (items.length === 1 && (items[0].turn !== wantTurn || items[0].cid !== wantCid)) {
              return `entry ${e.id} owned by ${wantTurn}/${wantCid} shown as ${items[0].turn}/${items[0].cid}`;
            }
            if (m && (m.turn !== wantTurn || m.cid !== wantCid)) {
              return `entry ${e.id} owned by ${wantTurn}/${wantCid} mapped to ${m.turn}/${m.cid}`;
            }
            if (items.length === 1 && m && m.itemId !== items[0].itemId) {
              return `entry ${e.id} itemId mismatch live=${items[0].itemId} meta=${m.itemId}`;
            }
          }
          return null;
        },
      },
      {
        name: 'Inv_CompletedAfterOwnRecording',
        check(s) {
          if (s.ghost.writeAfterDone) return 'T1 wrote live item or mapping after T1 completed';
          const done = s.live.findIndex((i) => i.done === 'T1');
          if (done < 0) return null;
          if (s.live.slice(done + 1).some((i) => i.turn === 'T1')) return 'item/completed for T1 after turn/completed';
          const shown = new Set(s.live.slice(0, done).map((i) => i.entry));
          for (const e of s.pi.entries) {
            if (e.role !== 'user' || e.src === 'EXT') continue;
            if (s.fallback !== null && e.src === s.fallbackKey) continue;
            if (s.stranded.includes(e.src) && !shown.has(e.id)) continue;
            if (s.t.endEntries && !s.t.endEntries.includes(e.id)) continue;
            if (!shown.has(e.id)) return `own user entry ${e.id} not shown before turn/completed`;
            if (!s.meta[e.id] || s.meta[e.id].turn !== 'T1') return `own user entry ${e.id} not mapped to T1 at turn/completed`;
          }
          return null;
        },
      },
      {
        name: 'Inv_NoSteerAfterAbort',
        check: (s) => (s.ghost.steerAfterAbort ? 'Pi received a steer after the interrupt sent abort' : null),
      },
      {
        name: 'Inv_SteerResultHonest',
        check(s) {
          if (s.ghost.fallbackRejectedAsBusy) return 'fallback turn/start during steerSplits was rejected as Thread is already running';
          if (s.fallback === 'abandoned' && !s.pi.run && !s.steerSplit && !s.activeTurn && !s.queueScheduled) {
            return 'steerSplits cleared on agent_settled without calling scheduleQueue()';
          }
          if (!s.t.finished || s.pi.run || s.chain.some((c) => !['ok', 'err'].includes(c.pc))) return null;
          const done = s.live.findIndex((i) => i.done === 'T1');
          for (const k of steers) {
            if (s.fallback !== null && k === s.fallbackKey) continue;
            const takenEntries = s.pi.entries.filter((e) => e.src === k);
            const taken = takenEntries.length > 0;
            const takenOnlyAfterT1 = s.stranded.includes(k) && done >= 0 && takenEntries.every((e) => s.live.findIndex((i) => i.entry === e.id) > done);
            if (s.steers[k] === 'err' && taken && !takenOnlyAfterT1) return `turn/steer(${CID[k]}) failed, but Pi took the input`;
            const handled = s.chain.find((c) => c.k === k)?.disp === 'handled';
            if (s.steers[k] === 'ok' && !taken && !handled && !s.t.interrupted && !s.t.interruptRequested) return `turn/steer(${CID[k]}) succeeded, but Pi never took the input`;
          }
          return null;
        },
      },
    ],
  });
}
