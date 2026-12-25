import { explore } from './bfs.mjs';

// ============================================================================
// Model `user-input`: whether a message the user sends is taken, as the App sends it, against
// the turns Pi runs on its own (sync: see verify.mjs).
//
// The App decides from what it has received: with a turn it knows is active it sends turn/steer,
// and on `no active turn to steer` it falls back to turn/start; with none it sends turn/start.
// Notifications reach the App in order, after the requests in flight, so the App can send
// turn/start while turn/started is on its way, or while the turn waits to show.
//
// Source: src/handlers/turns.mjs — startTurn (the admission of an active turn, the deferred
// branch, both busy checks, the steerSplits fallback), turn/steer (entry gate, the gates after
// active.inputs, closeAnsweredTurnForStart), turn/interrupt, startExternalTurn (deferred turns),
// showTurn, nextTurn after message_user answered (d5eb8a3), finish, finishNotification, foldTurn;
// src/protocol.mjs — handle() (turn/start's thread mutation and notification barrier).
//
// Pi is abstract: a run starts on its own (a queued message, a notice, a host), answers through
// message_user, takes queued input, and settles. Input Pi takes while message_user has answered
// starts the next turn. The App sends one message `U`.
// ============================================================================

const clone = (s) => JSON.parse(JSON.stringify(s));

function initialState() {
  return {
    pi: { run: false, queue: [], ext: 0, stuck: false }, // stuck: Pi took an abort but goes on, with no events
    active: null, // this.active: { id, deferred, hasAnswer, finishing, intr }
    next: 1,
    steerSplit: false,
    inbox: [], // what is on its way to the App, in order: { started } | { completed } | { resp, ok, noActive?, turn?, site? }
    barrier: null, // notifications turn/start holds until it responds
    view: null, // the turn the App knows is active
    sub: 'idle', // idle | steer | start | ok | err
    site: null, // where the request that failed failed
    st: null, // startTurn frame
    sh: null, // turn/steer frame: { pc, target, from }
    taken: 0, // times Pi took U
    shown: [], // turns U shows in
    respTurn: null,
    splitFrom: {}, // the answered turn a turn nextTurn() started came from
    retried: false, // the App retried its steer with the turn a mismatch named
    intr: 'idle', // turn/interrupt: idle | done
  };
}

function notify(n, msg) {
  if (n.barrier) n.barrier.push(msg);
  else n.inbox.push(msg);
}

function newTurn(n, { deferred }) {
  const id = `T${n.next++}`;
  n.active = { id, deferred, hasAnswer: false, finishing: false, intr: false };
  if (!deferred) notify(n, { started: id });
  return n.active;
}

function showTurn(n) {
  if (!n.active.deferred) return;
  n.active.deferred = false;
  notify(n, { started: n.active.id });
}

function completeTurn(n) {
  // A deferred turn that showed nothing folds away; the App never knew it.
  if (!n.active.deferred) notify(n, { completed: n.active.id });
  n.active = null;
}

function respond(n, msg) {
  n.inbox.push({ resp: true, ...msg });
}

// stopFails: the interrupt's abort leaves Pi running with no events. settleRace: Pi may settle with a steer it queued
// but did not take yet.
export function runInputModel({ capable = true, extBudget = 2, interrupt = false, stopFails = false, settleRace = false, mutateBug = null } = {}) {
  const legacy = (name) => mutateBug === 'legacyStartTurn' || mutateBug === name;
  const tag = [capable ? 'message_user' : 'plain', `${extBudget} Pi runs`, interrupt ? (stopFails ? 'failed stop' : 'interrupt') : null, settleRace ? 'settle race' : null].filter(Boolean).join(', ');

  const transitions = (s) => {
    const out = [];
    const step = (action, fn) => {
      const n = clone(s);
      fn(n);
      out.push({ action, nextState: n });
    };
    const { pi, active } = s;

    // ---- Pi (none of it once stuck)
    if (!pi.stuck) {
    if (!pi.run && !active && !s.steerSplit && pi.ext < extBudget) {
      step('Pi: agent_start on its own -> startExternalTurn()', (n) => {
        n.pi.run = true;
        n.pi.ext++;
        newTurn(n, { deferred: capable });
      });
    }
    if (pi.run && !active && s.steerSplit && pi.ext < extBudget && !pi.queue.length) {
      step('Pi: message_end of a queued message during steerSplits -> startExternalTurn(rpc, 1)', (n) => {
        n.pi.ext++;
        n.steerSplit = false;
        newTurn(n, { deferred: capable });
      });
    }
    if (pi.run && active && !active.hasAnswer && !active.intr && !active.finishing) {
      step('Pi: message_user answers -> showTurn()', (n) => {
        n.active.hasAnswer = true;
        showTurn(n);
      });
    }
    if (pi.run && pi.queue.length) {
      step('Pi: message_end user (U)', (n) => {
        n.pi.queue.shift();
        n.taken++;
        if (n.steerSplit && !n.active) n.steerSplit = false;
        if (!n.active) newTurn(n, { deferred: false });
        else if (n.active.hasAnswer) {
          // nextTurn(): the answered turn completes; the user message shows in the next one.
          const from = n.active.id;
          completeTurn(n);
          n.splitFrom[newTurn(n, { deferred: false }).id] = from;
        } else showTurn(n);
        n.shown.push(n.active.id);
      });
    }
    // Only before turn/steer reads the state after its steer was queued can Pi settle with it untaken.
    const race = settleRace && pi.queue.length && s.sh?.pc === 'queued';
    if (pi.run && (!pi.queue.length || race)) {
      step(`Pi: agent_settled${pi.queue.length ? ' with the steer still queued' : ''}`, (n) => {
        n.pi.run = false;
        if (!n.active) n.steerSplit = false;
        else if (!n.active.finishing) n.active.finishing = true;
      });
    }
    }
    // finish() awaits active.inputs, so it ends after a turn/steer body on its turn.
    if (active?.finishing && !(s.sh?.pc === 'body' && s.sh.target === active.id)) {
      step('finish(): ends', (n) => {
        if (n.pi.run) { n.active.finishing = false; return; }
        completeTurn(n);
      });
    }

    // ---- App
    if (s.sub === 'idle') {
      if (s.view) {
        step(`App: turn/steer(U, expected ${s.view})`, (n) => {
          n.sub = 'steer';
          n.sh = { pc: 'entry', target: n.view, from: 'app' };
        });
      } else {
        step('App: turn/start(U)', (n) => {
          n.sub = 'start';
          n.st = { pc: 'begin' };
          n.barrier = [];
        });
      }
    }
    if (s.inbox.length) {
      const msg = s.inbox[0];
      const label = msg.resp ? `${msg.ok ? 'ok' : msg.noActive ? 'no active turn to steer' : msg.found ? `expected active turn id but found ${msg.found}` : `error (${msg.site})`}` : msg.started ? `turn/started ${msg.started}` : `turn/completed ${msg.completed}`;
      step(`App receives ${msg.resp ? `the ${s.sub} response: ` : ''}${label}`, (n) => {
        n.inbox.shift();
        if (msg.started) n.view = msg.started;
        else if (msg.completed) { if (n.view === msg.completed) n.view = null; }
        else if (msg.ok) {
          if (n.sub === 'start') n.view = msg.turn;
          n.respTurn = msg.turn;
          n.sub = 'ok';
        } else if (n.sub === 'steer' && msg.found && !n.retried) {
          // The App steers again, into the turn the mismatch names (nO()).
          n.retried = true;
          n.sh = { pc: 'entry', target: msg.found, from: 'app' };
        } else if (n.sub === 'steer' && msg.noActive) {
          // canStartAfterSteerError: the App starts a turn instead.
          n.sub = 'start';
          n.st = { pc: 'begin' };
          n.barrier = [];
        } else {
          n.sub = 'err';
          n.site = msg.site;
        }
      });
    }
    // turn/interrupt waits for turn/start's thread mutation.
    if (interrupt && s.intr === 'idle' && s.view && !s.st && active?.id === s.view && !active.intr && !pi.queue.length && !s.sh) {
      step(`App: turn/interrupt(${s.view}) -> abort`, (n) => {
        // Pi settles after the abort (agent_settled below), which starts finish().
        n.intr = 'done';
        n.active.intr = true;
        if (stopFails) n.pi.stuck = true;
      });
    }

    // ---- turn/steer
    const sh = s.sh;
    const steerResult = (n, res) => {
      const from = n.sh.from;
      n.sh = null;
      if (from === 'app') return respond(n, res);
      // startTurn's deferred branch (or, fixed, its admission of any active turn).
      if (res.ok) return finishStart(n, res);
      if (!res.noActive) return finishStart(n, { ok: false, site: 'steer' });
      if (legacy('legacyAdmission')) {
        if (n.active) return finishStart(n, { ok: false, site: 'deferred branch, which rethrows no active turn to steer' });
        return check1(n);
      }
      n.st.pc = 'begin';
    };
    // turn/steer's checks before it chains onto active.inputs.
    const entryGate = (n) => {
      const cur = n.active;
      if (!cur || cur.intr || cur.finishing) return steerResult(n, { ok: false, noActive: true });
      if (cur.id !== n.sh.target) return steerResult(n, { ok: false, found: cur.id, site: 'expected turn mismatch' });
      n.sh.pc = 'body';
    };
    if (sh?.pc === 'entry') step(`turn/steer(${sh.target}): entry gate`, entryGate);
    if (sh?.pc === 'body') {
      step(`turn/steer(${sh.target}): after active.inputs and rpc.refresh()`, (n) => {
        const cur = n.active;
        if (!cur || cur.intr || cur.id !== sh.target) return steerResult(n, { ok: false, noActive: true });
        if (cur.hasAnswer) {
          // closeAnsweredTurnForStart(): the answered turn completes; turn/start goes on from steerSplits.
          if (n.pi.run) n.steerSplit = true;
          completeTurn(n);
          return steerResult(n, { ok: false, noActive: true });
        }
        if (mutateBug !== 'admittedSteerDropsInput' || sh.from !== 'start') n.pi.queue.push('U');
        // To a Pi that runs, a steer, which it queues; to one that does not, a prompt it runs.
        const queued = n.pi.run;
        n.pi.run = true;
        if (queued && settleRace) { n.sh.pc = 'queued'; n.sh.turn = cur.id; return; }
        steerResult(n, { ok: true, turn: cur.id });
      });
    }
    if (sh?.pc === 'queued') {
      step(`turn/steer(${sh.target}): queued -> rpc.refresh()`, (n) => {
        if (!n.pi.run && n.pi.queue.includes('U')) return steerResult(n, { ok: false, site: 'steer, as Pi settled before taking it' });
        steerResult(n, { ok: true, turn: sh.turn });
      });
    }

    // ---- startTurn
    const st = s.st;
    if (st?.pc === 'begin') {
      const cur = active;
      const ending = cur && (cur.finishing || cur.intr);
      if (legacy('legacyAdmission')) {
        // Waits only for a deferred turn that is finishing, and steers only into a deferred turn.
        if (!(cur?.deferred && cur.finishing)) {
          step('startTurn: deferred turn? -> turn/steer, else busy check', (n) => {
            if (!cur?.deferred) return check1(n);
            n.st.pc = 'steering';
            n.sh = { pc: 'entry', target: cur.id, from: 'start' };
            entryGate(n);
          });
        }
      } else if (ending) {
        step(`steerIntoActive: ${cur.id} is ending -> await turnEnds()`, (n) => {
          Object.assign(n.st, { pc: 'waitEnd', target: cur.id, viaFinishing: cur.finishing });
        });
      } else {
        // applyRpcSettings() changes nothing while a turn is active (it refuses a change), so it settles in microtasks,
        // and turn/steer's checks run in this step.
        step(cur ? `steerIntoActive: ${cur.id} is active -> turn/steer(${cur.id})` : 'steerIntoActive: no active turn -> rpc()/takeover()', (n) => {
          if (!cur) return check1(n);
          n.st.pc = 'steering';
          n.sh = { pc: 'entry', target: cur.id, from: 'start' };
          entryGate(n);
        });
      }
    }
    // turnEnds(): the finish() it was in returns, or the turn stops being active (ActiveTurns wakes it).
    if (st?.pc === 'waitEnd') {
      const left = active?.id !== st.target;
      const returned = st.viaFinishing && !(active?.id === st.target && active.finishing);
      if ((left && mutateBug !== 'noWakeOnLeave') || returned || (left && st.viaFinishing)) {
        step(`steerIntoActive: turnEnds(${st.target}) resolves`, (n) => { n.st = { pc: 'begin' }; });
      }
      // turnEndMs passes; modeled only where nothing else can end the wait.
      if (s.pi.stuck && !left && mutateBug !== 'noDeadline') {
        step(`steerIntoActive: turnEnds(${st.target}) times out -> busy`, (n) => finishStart(n, { ok: false, site: 'deadline' }));
      }
    }
    if (st?.pc === 'await') {
      step('startTurn: rpc()/takeover() and applyRpcSettings() return', (n) => { n.st.pc = 'check2'; });
    }
    if (st?.pc === 'check2') {
      step('startTurn: second busy check -> startOperationTurn()', (n) => {
        if (n.active) {
          if (legacy('legacySecondCheck')) return finishStart(n, { ok: false, site: 'second busy check (turns.mjs:252)' });
          n.st = { pc: 'begin' };
          return;
        }
        if (n.st.split) n.steerSplit = false;
        const t = newTurn(n, { deferred: false });
        n.pi.queue.push('U');
        n.pi.run = true;
        finishStart(n, { ok: true, turn: t.id });
      });
    }
    return out;
  };

  // The first busy check runs in the step that reaches it, as does the code after it up to its first await.
  function check1(n) {
    if (n.active) return finishStart(n, { ok: false, site: 'first busy check (turns.mjs:240)' });
    n.st.pc = 'await';
    n.st.split = n.steerSplit;
  }

  // handle(): turn/start responds, then releases the notifications it held.
  function finishStart(n, res) {
    respond(n, res);
    n.inbox.push(...n.barrier);
    n.barrier = null;
    n.st = null;
  }

  const quiescent = (s) => !s.st && !s.sh && !s.inbox.length && !s.pi.run && ['ok', 'err'].includes(s.sub);

  return explore({
    name: `user-input [${tag}]${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: initialState(),
    serialize: (s) => JSON.stringify(s),
    transitions,
    invariants: [
      {
        // (a) While Pi can take input, a message the user sends is not refused.
        name: 'Inv_InputAccepted',
        // A Pi stuck after a failed stop takes no input.
        check: (s) => (s.sub === 'err' && !(s.site === 'deadline' && s.pi.stuck) ? `the App's message was refused at the ${s.site}` : null),
      },
      {
        // (c) A message the App sent is taken and shown exactly once; a refused one never.
        name: 'Inv_InputOnce',
        check(s) {
          if (s.taken > 1 || s.shown.length > 1) return `U taken ${s.taken} times, shown in ${s.shown.join(', ')}`;
          if (!quiescent(s)) return null;
          if (s.sub === 'ok' && (s.taken !== 1 || s.shown.length !== 1)) return `turn/${s.respTurn ? 'start or steer' : '?'} succeeded, but U was taken ${s.taken} times`;
          // It shows in the turn the response named, or in the one Pi went on in after that turn answered (d5eb8a3).
          if (s.sub === 'ok' && s.shown[0] !== s.respTurn && s.splitFrom[s.shown[0]] !== s.respTurn) return `the response named ${s.respTurn}, but U shows in ${s.shown[0]}`;
          if (s.sub === 'err' && s.taken) return 'the request failed, but Pi took U';
          return null;
        },
      },
      {
        // The App's request settles: nothing waits forever.
        name: 'Inv_InputSettles',
        check: (s) => (!transitions(s).length && !['ok', 'err'].includes(s.sub) ? `the App's ${s.sub} request never settles` : null),
      },
    ],
  });
}
