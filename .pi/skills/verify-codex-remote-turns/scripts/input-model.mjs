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
//
// What the App draws (webview turn view, its turn/started handler and its turn/start reconciliation): each turn opens
// with a bubble of its params.input; while turn/start has not answered, the next turn/started of a turn it does not know
// takes its optimistic turn, with the message's params; the response gives the message's params to the turn it names;
// a user item with the same clientId hides only when nothing but metadata comes before it in its turn. A steer shows
// as a steering item, which the user item it becomes replaces.
// ============================================================================

const clone = (s) => JSON.parse(JSON.stringify(s));

function initialState() {
  return {
    // stuck: Pi took an abort but goes on, with no events; prompted: Pi runs a prompt, whose user message comes first.
    pi: { run: false, queue: [], ext: 0, stuck: false, prompted: false },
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
    steeredInto: null, // the turn turn/start steered into: whether it waited to show, and whether Pi started it as turn/start set up
    retried: false, // the App retried its steer with the turn a mismatch named
    intr: 'idle', // turn/interrupt: idle | done
    // The App's turns, { cid: whose params open it, c: content came before U, u: U's item came, first: nothing came before
    // it }, and whether U went as a steer.
    app: { turns: {}, steered: false, bound: false }, // bound: a turn/started took the optimistic turn
  };
}

function notify(n, msg) {
  if (n.barrier) n.barrier.push(msg);
  else n.inbox.push(msg);
}

// awaiting: a turn turn/start started from steerSplits while Pi runs, whose first user message is its input; until
// then what Pi says shows in the turn it split from.
function newTurn(n, { deferred, awaiting = null }) {
  const id = `T${n.next++}`;
  n.active = { id, deferred, hasAnswer: false, finishing: false, intr: false, held: [], awaiting };
  if (!deferred) notify(n, { started: id });
  return n.active;
}

// A notification of the active turn, which a turn waiting to show holds.
function notifyTurn(n, msg) {
  if (n.active?.deferred) n.active.held.push(msg);
  else notify(n, msg);
}

function showTurn(n) {
  if (!n.active.deferred) return;
  n.active.deferred = false;
  notify(n, { started: n.active.id });
  for (const msg of n.active.held.splice(0)) notify(n, msg);
}

function completeTurn(n) {
  // A deferred turn that showed nothing folds away; the App never knew it.
  if (!n.active.deferred) notify(n, { completed: n.active.id });
  n.active = null;
}

// The bubbles of U the App draws.
// A steer is a steering item in the turn its response named, which a user item of the same message in that turn
// replaces; one in another turn the App, outside its durable host, draws as well.
function bubbles(app) {
  if (app.steered) return 1 + (app.userIn && app.userIn !== app.steered ? 1 : 0);
  let count = 0;
  for (const t of Object.values(app.turns)) {
    if (t.cid === 'U') count++;
    if (t.u && !(t.cid === 'U' && t.first)) count++;
  }
  return count;
}

function respond(n, msg) {
  n.inbox.push({ resp: true, ...msg });
}

// stopFails: the interrupt's abort leaves Pi running with no events. settleRace: Pi may settle with a steer it queued
// but did not take yet.
// drawnCase: report only that case of F12.
export function runInputModel({ capable = true, extBudget = 2, interrupt = false, stopFails = false, settleRace = false, drawnCase = null, mutateBug = null } = {}) {
  const legacy = (name) => mutateBug === 'legacyStartTurn' || mutateBug === name;
  const tag = [capable ? 'message_user' : 'plain', `${extBudget} Pi runs`, interrupt ? (stopFails ? 'failed stop' : 'interrupt') : null, settleRace ? 'settle race' : null, drawnCase ? `F12(${drawnCase})` : null].filter(Boolean).join(', ');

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
        n.active.duringStart = Boolean(n.barrier);
      });
    }
    if (pi.run && !active && s.steerSplit && pi.ext < extBudget && !pi.queue.length) {
      step('Pi: message_end of a queued message during steerSplits -> startExternalTurn(rpc, 1)', (n) => {
        n.pi.ext++;
        n.steerSplit = false;
        newTurn(n, { deferred: capable });
        n.active.duringStart = Boolean(n.barrier);
        // The message is the turn's first item.
        notifyTurn(n, { content: n.active.id });
      });
    }
    // What Pi says or does next, after a steer it took after message_user answered, opens the next turn (nextTurn()).
    const opening = (n) => { if (!n.active.opensNext) return; completeTurn(n); newTurn(n, { deferred: capable }); };
    // An item of its own, as a tool call: it shows a turn waiting to show no sooner.
    if (pi.run && !pi.prompted && active && (!active.item || active.opensNext) && !active.intr && !active.finishing) {
      step(`Pi: a tool item${active.awaiting ? ` (in ${active.awaiting}, which steerSplits keeps open)` : active.opensNext ? ' -> nextTurn()' : ''}`, (n) => {
        opening(n);
        n.active.item = true;
        if (n.active.awaiting) return notify(n, { content: n.active.awaiting });
        notifyTurn(n, { content: n.active.id });
      });
    }
    if (pi.run && !pi.prompted && active && (!active.hasAnswer || active.opensNext) && !active.splitSaid && !active.intr && !active.finishing) {
      step(`Pi: message_user answers${active.awaiting ? ` (in ${active.awaiting}, which steerSplits keeps open)` : active.opensNext ? ' -> nextTurn(), showTurn()' : ' -> showTurn()'}`, (n) => {
        if (n.active.awaiting) { n.active.splitSaid = true; return notify(n, { content: n.active.awaiting }); }
        opening(n);
        n.active.hasAnswer = true;
        showTurn(n);
        notifyTurn(n, { content: n.active.id });
      });
    }
    if (pi.run && pi.queue.length) {
      step('Pi: message_end user (U)', (n) => {
        n.pi.queue.shift();
        n.pi.prompted = false;
        n.taken++;
        if (n.steerSplit && !n.active) n.steerSplit = false;
        if (!n.active) newTurn(n, { deferred: false });
        else if (n.active.awaiting) n.active.awaiting = null;
        else if (n.active.hasAnswer && mutateBug === 'steerAfterAnswerStartsNextTurn') {
          // d5eb8a3: the answered turn completed, and the user message showed in the next one.
          completeTurn(n);
          newTurn(n, { deferred: false });
        } else {
          // A steer taken after message_user answered stays in its turn; the next opens and shows at once (openNext()).
          if (n.active.hasAnswer) n.active.opensNext = true;
          showTurn(n);
        }
        n.shown.push(n.active.id);
        notifyTurn(n, { user: n.active.id });
        if (n.active.opensNext && mutateBug !== 'openAtNextMessage') { completeTurn(n); newTurn(n, { deferred: false }); }
      });
    }
    // Only before turn/steer reads the state after its steer was queued can Pi settle with it untaken.
    const race = settleRace && pi.queue.length && (s.sh?.pc === 'queued' || s.st?.pc === 'sentQueued');
    if (pi.run && !pi.prompted && (!pi.queue.length || race)) {
      step(`Pi: agent_settled${pi.queue.length ? ' with the steer still queued' : ''}`, (n) => {
        n.pi.run = false;
        if (!n.active) n.steerSplit = false;
        else if (!n.active.finishing) n.active.finishing = true;
      });
    }
    }
    // finish() awaits active.inputs, and its turn's acceptance, which comes with the prompt's response.
    if (active?.finishing && !active.unsent && !(s.sh?.pc === 'body' && s.sh.target === active.id)) {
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
        });
      }
    }
    if (s.inbox.length) {
      const msg = s.inbox[0];
      const label = msg.resp ? `${msg.ok ? `ok${msg.turn ? ` ${msg.turn}` : ''}` : msg.noActive ? 'no active turn to steer' : msg.found ? `expected active turn id but found ${msg.found}` : `error (${msg.site})`}`
        : msg.started ? `turn/started ${msg.started}` : msg.completed ? `turn/completed ${msg.completed}` : msg.user ? `item/completed U in ${msg.user}` : `an item in ${msg.content}`;
      step(`App receives ${msg.resp ? `the ${s.sub} response: ` : ''}${label}`, (n) => {
        n.inbox.shift();
        const turn = (id) => (n.app.turns[id] ??= { cid: null, c: false, u: false, first: false });
        if (msg.started) {
          const known = Boolean(n.app.turns[msg.started]);
          turn(msg.started);
          n.view = msg.started;
          // The optimistic turn of a turn/start not answered yet becomes the turn that started.
          if (!known && n.sub === 'start' && !n.app.bound) { n.app.turns[msg.started].cid = 'U'; n.app.bound = msg.started; }
        }
        else if (msg.completed) { if (n.view === msg.completed) n.view = null; }
        else if (msg.content) { const t = turn(msg.content); if (!t.u) t.c = true; }
        else if (msg.user) { const t = turn(msg.user); t.u = true; t.first = !t.c; n.app.userIn = msg.user; }
        else if (msg.ok) {
          // turn/start: the optimistic turn merges into the turn named, which takes its params; a steer is a steering item.
          // rf() finds the optimistic turn only while no turn/started took it.
          if (n.sub === 'start') { const id = mutateBug === 'responseNamesNewId' ? `${msg.turn}*` : msg.turn; n.view = id; turn(id); if (!n.app.bound) n.app.turns[id].cid = 'U'; }
          else n.app.steered = msg.turn;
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
        } else {
          n.sub = 'err';
          n.site = msg.site;
          // An error the App knows, as for a compaction, keeps U in its queue.
          n.appKeeps = Boolean(msg.appKeeps);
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
          if (n.pi.run) n.steerSplit = cur.id;
          completeTurn(n);
          return steerResult(n, { ok: false, noActive: true });
        }
        if (mutateBug !== 'admittedSteerDropsInput' || sh.from !== 'start') n.pi.queue.push('U');
        if (sh.from === 'start') n.steeredInto = { deferred: cur.deferred, duringStart: Boolean(cur.duringStart) };
        // To a Pi that runs, a steer, which it queues; to one that does not, a prompt it runs.
        const queued = n.pi.run;
        n.pi.run = true;
        if (!queued) n.pi.prompted = true;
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
    // handle() holds the thread's notifications from its first step on, once it has the thread mutation.
    const holding = (fn) => (n) => { n.barrier ??= []; fn(n); };
    if (st?.pc === 'begin') {
      const cur = active;
      const ending = cur && (cur.finishing || cur.intr);
      if (legacy('legacyAdmission')) {
        // Waits only for a deferred turn that is finishing, and steers only into a deferred turn.
        if (!(cur?.deferred && cur.finishing)) {
          step('startTurn: deferred turn? -> turn/steer, else busy check', holding((n) => {
            if (!cur?.deferred) return check1(n);
            n.st.pc = 'steering';
            n.sh = { pc: 'entry', target: cur.id, from: 'start' };
            entryGate(n);
          }));
        }
      } else if (ending) {
        step(`steerIntoActive: ${cur.id} is ending -> await turnEnds()`, holding((n) => {
          Object.assign(n.st, { pc: 'waitEnd', target: cur.id, viaFinishing: cur.finishing });
        }));
      } else {
        // U carries no other settings, so applyRpcSettings() changes nothing and settles in microtasks, and turn/steer's
        // checks run in this step.
        step(cur ? `steerIntoActive: ${cur.id} is active -> turn/steer(${cur.id})` : 'steerIntoActive: no active turn -> rpc()/takeover()', holding((n) => {
          if (!cur) return check1(n);
          n.st.pc = 'steering';
          n.sh = { pc: 'entry', target: cur.id, from: 'start' };
          entryGate(n);
        }));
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
        step(`steerIntoActive: turnEnds(${st.target}) times out -> compactTurn()`, (n) => finishStart(n, { ok: false, site: 'deadline', appKeeps: mutateBug !== 'busyAtDeadline' }));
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
        // From steerSplits while Pi runs, the input goes as a steer, and the next user message is it.
        const awaiting = n.st.split && n.steerSplit === n.st.split && n.pi.run ? n.st.split : null;
        if (n.st.split) n.steerSplit = false;
        const t = newTurn(n, { deferred: false, awaiting });
        t.unsent = true;
        n.st.pc = 'send';
        n.st.turn = t.id;
      });
    }
    if (st?.pc === 'send') {
      step(`startTurn(${st.turn}): rpcEntries(), then rpc ${s.pi.run ? 'steer' : 'prompt'} -> responds`, (n) => {
        const t = n.active;
        if (t?.id === st.turn) {
          // Pi settled meanwhile: a prompt, which its user message starts; and finish(), which waited for it, returns.
          if (!n.pi.run) { t.awaiting = null; t.finishing = false; }
        }
        if (mutateBug !== 'startDropsInput') n.pi.queue.push('U');
        const queued = n.pi.run;
        if (!queued) n.pi.prompted = true;
        n.pi.run = true;
        // A steer Pi queued: rpc.refresh() looks whether Pi settled with it untaken.
        if (queued && settleRace) { n.st.pc = 'sentQueued'; return; }
        // accept(true): finish() may go on.
        if (t?.id === st.turn) t.unsent = false;
        finishStart(n, { ok: true, turn: st.turn });
      });
    }
    if (st?.pc === 'sentQueued') {
      step(`startTurn(${st.turn}): steer queued -> rpc.refresh()`, (n) => {
        if (n.active?.id === st.turn) n.active.unsent = false;
        if (!n.pi.run && n.pi.queue.includes('U')) return finishStart(n, { ok: false, site: 'startTurn steer, as Pi settled before taking it' });
        finishStart(n, { ok: true, turn: st.turn });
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

  const drawnTwice = (s) => quiescent(s) && s.sub === 'ok' && s.taken === 1 && bubbles(s.app) !== 1;
  // F12, where the App draws U twice: (a) a crossing turn/started took the optimistic turn; (b) turn/start steered into a turn waiting to show; (c) into
  // one Pi started as turn/start set up.
  // (a1) U shows in the turn the binding took, after its items; (a2) in another turn.
  const f12Case = (s) => (bubbles(s.app) !== 2 ? null : s.app.bound ? (s.app.bound === s.app.userIn ? 'a1' : 'a2') : s.steeredInto?.deferred ? 'b' : s.steeredInto?.duringStart ? 'c' : null);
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
        // (b) A message refused because the turn did not end in time stays in the App's queue.
        name: 'Inv_RefusedKept',
        check: (s) => (s.sub === 'err' && s.site === 'deadline' && !s.appKeeps ? 'the App\'s message was refused as busy, and the App drops it' : null),
      },
      {
        // (c) A message the App sent is taken and shown exactly once; a refused one never.
        name: 'Inv_InputOnce',
        check(s) {
          if (s.taken > 1 || s.shown.length > 1) return `U taken ${s.taken} times, shown in ${s.shown.join(', ')}`;
          if (!quiescent(s)) return null;
          if (s.sub === 'ok' && (s.taken !== 1 || s.shown.length !== 1)) return `turn/${s.respTurn ? 'start or steer' : '?'} succeeded, but U was taken ${s.taken} times`;
          if (s.sub === 'err' && s.taken) return 'the request failed, but Pi took U';
          return null;
        },
      },
      {
        // (c) as the user sees it: the App draws a message that succeeded once. Where the App's own binding of its
        // optimistic turn causes it (F12), the next invariant reports it, by case.
        name: 'Inv_DrawnOnce',
        check: (s) => (drawnTwice(s) && !f12Case(s) ? `the App draws U ${bubbles(s.app)} times (${JSON.stringify(s.app.turns)})` : null),
      },
      {
        name: 'Inv_DrawnOnceDespiteAppBinding',
        check(s) {
          const c = drawnTwice(s) && f12Case(s);
          if (!c || (drawnCase && c !== drawnCase)) return null;
          return `F12(${c}): the App draws U ${bubbles(s.app)} times (${JSON.stringify(s.app.turns)})`;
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
