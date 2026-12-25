import { explore } from './bfs.mjs';

// ============================================================================
// Model `durable-queue`: one owned thread's durable queue across queue edits, Codex
// turns, interrupts, daemon close() and a crash/restart (sync: see verify.mjs).
//
// Source: src/handlers/queue.mjs — thread/queue/add, update, delete, reorder, start,
// saveQueue, queuePause, queueResume, queueFinished, scheduleQueue, dispatchQueue;
// src/protocol.mjs — handle() (the mutating-method list, queueResume after turn/start),
// acquireThreadMutation (FIFO per thread), saveMetadata, close() (queueClosing);
// src/handlers/turns.mjs — turn/interrupt (queuePause), finishNotification (queueFinished).
//
// Steps: a Remote step is the synchronous code between two awaits that suspend on I/O (awaits
// that settle in microtasks, as requireQueue() on a cached thread, are folded into it). `mem` is this.meta.queues
// [threadId]; `disk` is threads.json. saveQueue() sets `mem`, and a later step writes it.
// Every request in the mutating list and every scheduleQueue() run holds the thread
// mutation, so `mutex` runs its head only, in FIFO order.
// ============================================================================

const clone = (s) => JSON.parse(JSON.stringify(s));

function initialState(requests) {
  const queue = { items: [['A', 0]], paused: false, intent: null };
  return {
    disk: clone(queue),
    mem: clone(queue),
    mutex: [], // { type, pc, ... }
    turn: null, // { by, sub, pc: prompted | running | ending, interrupted }
    requests, // client requests not yet sent
    closing: false,
    crashed: false,
    sent: [], // [id, version] prompts Pi received
    deleted: [],
    acked: ['A'], // submissions whose add the client saw succeed
    resp: null, // the latest prompt response: ok | fail
    halt: false, // a Codex turn failed or the user interrupted, and no user action resumed since
    pausing: null, // this.queuePausing: the token of the scheduleQueue(pause) that waits for the mutation
    gen: 0, // tokens handed out
    ghost: { autoAfterHalt: false, resumed: false }, // resumed: turn/start resumed the queue, with no halt since
  };
}

const enqueue = (n, task) => n.mutex.push({ pc: 'start', ...task });

const REQUESTS = {
  addB: { type: 'add', sub: 'B', label: 'thread/queue/add(B)' },
  updateA: { type: 'update', sub: 'A', label: 'thread/queue/update(A)' },
  deleteA: { type: 'delete', sub: 'A', label: 'thread/queue/delete(A)' },
  reorder: { type: 'reorder', label: 'thread/queue/reorder' },
  start: { type: 'qstart', label: 'thread/queue/start' },
  turnStart: { type: 'turnStart', label: 'turn/start' },
  interrupt: { type: 'interrupt', label: 'turn/interrupt' },
};

export function runQueueModel({ requests = ['addB', 'reorder'], mutateBug = null, crash = true, close = true } = {}) {
  return explore({
    name: `durable-queue [${requests.join(',')}${crash ? ',crash' : ''}${close ? ',close' : ''}]${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: { ...initialState(requests), mutex: [{ type: 'sched', pause: false, pc: 'start' }] },
    serialize: (s) => JSON.stringify(s),
    transitions(s) {
      const out = [];
      const step = (action, fn) => {
        const n = clone(s);
        fn(n);
        out.push({ action, nextState: n });
      };

      // A task that acquires the mutation, either on an idle mutation or when its holder
      // releases it, resumes in a microtask: no Pi record, client request, or close() runs first.
      const urgent = s.mutex[0]?.pc === 'start';

      // ---- client requests arrive and wait for the thread mutation
      if (!urgent) for (const r of s.requests) {
        step(`client: ${REQUESTS[r].label}`, (n) => {
          n.requests = n.requests.filter((x) => x !== r);
          enqueue(n, { ...REQUESTS[r] });
        });
      }

      // ---- environment: daemon close() and crash/restart
      if (!urgent && close && !s.closing && !s.crashed) step('daemon close(): queueClosing = true', (n) => { n.closing = true; });
      if (crash && !s.crashed) step('daemon crashes and restarts; thread/resume -> scheduleQueue()', (n) => {
        n.crashed = true;
        n.closing = false;
        n.mem = clone(n.disk);
        n.mutex = [{ type: 'sched', pause: false, pc: 'start' }];
        n.turn = null;
        n.pausing = null;
        // A restarted daemon keeps only threads.json: a pause written there must keep holding until
        // the user resumes, and one lost with memory is not owed.
        n.halt = n.disk.paused;
        if (n.disk.paused) n.ghost.resumed = false;
      });

      // ---- Pi: prompt response and turn end; finishNotification -> queueFinished -> scheduleQueue(pause)
      const turn = urgent ? null : s.turn;
      if (turn?.pc === 'prompted') {
        step(`Pi: prompt(${turn.sub ?? 'user'}) accepted`, (n) => { n.turn.pc = 'running'; n.resp = 'ok'; });
        step(`Pi: prompt(${turn.sub ?? 'user'}) response fails (it may have run)`, (n) => { n.turn.pc = 'failing'; n.resp = 'fail'; });
      }
      if (turn?.pc === 'running' || turn?.pc === 'failing') {
        const outcomes = turn.interrupted ? ['interrupted'] : turn.pc === 'failing' ? ['failed'] : ['completed', 'failed'];
        for (const outcome of outcomes) {
          step(`turn ${turn.sub ?? 'user'} ends ${outcome} -> queueFinished()`, (n) => {
            n.turn = null;
            const pause = outcome !== 'completed' && mutateBug !== 'queueFinishedNeverPauses';
            if (outcome !== 'completed') {
              n.halt = true;
              n.ghost.resumed = false;
              // The turn a turn/start that has not returned yet started or steered into: its failure follows the input.
              for (const t of n.mutex) if (t.type === 'turnStart' && ((t.pc === 'await' && turn.by === 'user') || t.pc === 'steered')) t.ownFailed = true;
            }
            const token = pause && !n.closing ? ++n.gen : null;
            if (token && mutateBug !== 'scheduleIgnoresPausing') n.pausing = token;
            enqueue(n, { type: 'sched', pause, token });
          });
        }
      }

      // ---- mutex head
      const task = s.mutex[0];
      if (!task) return out;
      const head = (n) => n.mutex[0];
      const release = (n) => { n.mutex.shift(); };
      const flush = (n) => { n.disk = clone(n.mem); };

      // dispatchQueue(threadId, queuedSubmissionId) (queue.mjs:156-185), entered at pc 'dispatch'.
      const dispatch = () => {
        if (task.pc === 'dispatch') step(`${task.type}: dispatchQueue() checks, saveQueue(intent)`, (n) => {
          const t = head(n);
          if ((n.mem.intent && mutateBug !== 'dispatchIgnoresIntent') || n.closing || n.turn) { release(n); return; }
          const item = n.mem.items[0];
          if (!item) { release(n); return; }
          t.snap = clone(n.mem);
          t.item = item;
          if (mutateBug === 'promptBeforeIntent') { t.pc = 'prompt'; return; }
          n.mem = { ...n.mem, paused: false, intent: item[0] };
          t.pc = 'flushIntent';
        });
        if (task.pc === 'flushIntent') step(`${task.type}: intent written`, (n) => {
          const t = head(n);
          flush(n);
          if (mutateBug === 'promptBeforeIntent') { t.pc = 'await'; return; }
          if (n.closing) { n.mem = clone(t.snap); t.pc = 'flushRestore'; return; }
          t.pc = mutateBug === 'removeBeforePrompt' ? 'earlyRemove' : 'prompt';
        });
        if (task.pc === 'earlyRemove') step(`${task.type}: saveQueue(item removed) before prompt`, (n) => {
          const t = head(n);
          n.mem = { items: t.snap.items.filter((x) => x[0] !== t.item[0]), paused: false, intent: null };
          flush(n);
          t.pc = 'prompt';
        });
        if (task.pc === 'flushRestore') step(`${task.type}: queueClosing -> saveQueue(previous queue) -> draining error`, (n) => { flush(n); release(n); });
        if (task.pc === 'prompt') step(`${task.type}: startTurn() -> rpc prompt(${task.item[0]})`, (n) => {
          const t = head(n);
          if (n.halt && t.type === 'sched') n.ghost.autoAfterHalt = true;
          n.sent.push(t.item);
          n.resp = null;
          n.turn = { by: 'queue', sub: t.item[0], pc: 'prompted', interrupted: false };
          if (mutateBug === 'promptBeforeIntent') { n.mem = { ...n.mem, paused: false, intent: t.item[0] }; t.pc = 'flushIntent'; return; }
          t.pc = 'await';
        });
        if (task.pc === 'await' && s.resp === 'ok') step(`${task.type}: startTurn() returns -> saveQueue(item removed)`, (n) => {
          const t = head(n);
          n.mem = { items: t.snap.items.filter((x) => x[0] !== t.item[0]), paused: false, intent: null };
          t.pc = 'flushRemove';
        });
        if (task.pc === 'await' && s.resp === 'fail') step(`${task.type}: startTurn() throws -> uncertain error, intent kept`, (n) => release(n));
        if (task.pc === 'flushRemove') step(`${task.type}: removal written`, (n) => { flush(n); release(n); });
      };

      switch (task.type) {
        case 'sched': // scheduleQueue(threadId, pause) (queue.mjs:132-154)
          if (task.pc === 'start') step(`scheduleQueue(pause=${task.pause}) holds mutation`, (n) => {
            const t = head(n);
            const mine = (n) => { if (n.pausing === t.token) n.pausing = null; };
            if (n.closing) { if (t.pause) mine(n); release(n); return; }
            if (t.pause) {
              // A turn/start since gave the pause way (queueResume() cleared queuePausing).
              if (n.pausing !== t.token && mutateBug !== 'scheduleIgnoresPausing') { release(n); return; }
              if (n.mem.paused) { mine(n); release(n); return; }
              n.mem = { ...n.mem, paused: true };
              t.pc = 'flushPause';
              return;
            }
            if (!n.mem.items.length || n.mem.paused || n.pausing || n.turn) { release(n); return; }
            t.pc = 'dispatch';
          });
          if (task.pc === 'flushPause') step('scheduleQueue: queuePause() written', (n) => { flush(n); if (n.pausing === task.token) n.pausing = null; release(n); });
          dispatch();
          break;
        case 'qstart': // thread/queue/start: the user starts the queue
          if (task.pc === 'start') step('thread/queue/start holds mutation', (n) => { n.halt = false; head(n).pc = 'dispatch'; });
          dispatch();
          break;
        case 'add':
          if (task.pc === 'start') step(`thread/queue/add(${task.sub}) -> saveQueue`, (n) => {
            if (n.mem.items.length >= 2) { release(n); return; }
            n.mem = { ...n.mem, items: [...n.mem.items, [task.sub, 0]] };
            head(n).pc = 'flush';
          });
          if (task.pc === 'flush') step(`thread/queue/add(${task.sub}) written -> scheduleQueue()`, (n) => {
            flush(n);
            n.acked.push(task.sub);
            release(n);
            enqueue(n, { type: 'sched', pause: false });
          });
          break;
        case 'update':
          if (task.pc === 'start') step(`thread/queue/update(${task.sub})`, (n) => {
            const i = n.mem.items.findIndex((x) => x[0] === task.sub);
            if ((n.mem.intent && mutateBug !== 'updateIgnoresIntent') || i < 0) { release(n); return; }
            n.mem = { ...n.mem, items: n.mem.items.map((x, j) => (j === i ? [x[0], x[1] + 1] : x)) };
            head(n).pc = 'flush';
          });
          if (task.pc === 'flush') step(`thread/queue/update(${task.sub}) written`, (n) => { flush(n); release(n); });
          break;
        case 'delete':
          if (task.pc === 'start') step(`thread/queue/delete(${task.sub})`, (n) => {
            const items = n.mem.items.filter((x) => x[0] !== task.sub);
            if (items.length === n.mem.items.length) { release(n); return; }
            const intent = n.mem.intent === task.sub && mutateBug !== 'deleteKeepsIntent' ? null : n.mem.intent;
            n.mem = { ...n.mem, items, intent };
            n.deleted.push(task.sub);
            head(n).pc = 'flush';
          });
          if (task.pc === 'flush') step(`thread/queue/delete(${task.sub}) written`, (n) => { flush(n); release(n); });
          break;
        case 'reorder': // thread/queue/reorder (queue.mjs:66-77); one item is a valid order, and it is saved
          if (task.pc === 'start') step('thread/queue/reorder -> saveQueue', (n) => {
            if (n.mem.intent) { release(n); return; }
            n.mem = { ...n.mem, items: [...n.mem.items].reverse() };
            head(n).pc = 'flush';
          });
          if (task.pc === 'flush') step('thread/queue/reorder written', (n) => { flush(n); release(n); });
          break;
        case 'turnStart': { // turn/start, then handle() awaits queueResume() under the mutation
          // steerIntoActive(): a stopped turn ends first; a running one takes the input as a steer.
          const begin = (n) => {
            if (n.turn?.interrupted) { head(n).pc = 'waitEnd'; return; }
            // notePausesBefore(): the pause a turn that ended asked for, which this input supersedes.
            head(n).before = n.pausing;
            if (n.turn) { head(n).pc = 'steered'; return; }
            n.turn = { by: 'user', sub: null, pc: 'prompted', interrupted: false };
            n.resp = null;
            head(n).pc = 'await';
          };
          if (task.pc === 'start') step('turn/start -> startTurn()', begin);
          if (task.pc === 'waitEnd' && !s.turn) step('turn/start: the stopped turn ended -> rpc prompt', begin);
          if (task.pc === 'steered' || (task.pc === 'await' && s.resp === 'ok')) step(`turn/start returns${task.pc === 'steered' ? ' (a steer)' : ''} -> queueResume()`, (n) => {
            if (!task.ownFailed) { n.halt = false; n.ghost.resumed = true; }
            if (mutateBug === 'resumeCancelsOwnPause' || (mutateBug !== 'resumeKeepsPendingPause' && n.pausing && n.pausing === task.before)) n.pausing = null;
            if (n.mem.paused) { n.mem = { ...n.mem, paused: false }; head(n).pc = 'flush'; return; }
            release(n);
            enqueue(n, { type: 'sched', pause: false });
          });
          if (task.pc === 'await' && s.resp === 'fail') step('turn/start fails', (n) => release(n));
          if (task.pc === 'flush') step('turn/start: queueResume() written -> scheduleQueue()', (n) => {
            flush(n);
            release(n);
            enqueue(n, { type: 'sched', pause: false });
          });
          break;
        }
        case 'interrupt': // turn/interrupt (turns.mjs:79-102)
          if (task.pc === 'start') step('turn/interrupt -> queuePause()', (n) => {
            n.halt = true;
            n.ghost.resumed = false;
            if (!n.mem.paused) { n.mem = { ...n.mem, paused: true }; head(n).pc = 'flush'; return; }
            head(n).pc = 'abort';
          });
          if (task.pc === 'flush') step('turn/interrupt: queuePause() written', (n) => { flush(n); head(n).pc = 'abort'; });
          if (task.pc === 'abort') step('turn/interrupt: interrupted = true -> abort', (n) => {
            if (n.turn && n.turn.pc === 'running') { n.turn.interrupted = true; head(n).pc = 'stopping'; return; }
            release(n);
          });
          if (task.pc === 'stopping') step('turn/interrupt: abort returns', (n) => release(n));
          break;
        default:
          throw new Error(task.type);
      }
      return out;
    },
    invariants: [
      {
        name: 'Inv_AtMostOnceSend',
        check(s) {
          const ids = s.sent.map((x) => x[0]);
          const dup = ids.find((id, i) => ids.indexOf(id) !== i);
          return dup ? `queued submission ${dup} prompted twice` : null;
        },
      },
      {
        name: 'Inv_NoSilentLoss',
        check(s) {
          for (const id of s.acked) {
            if (s.sent.some((x) => x[0] === id) || s.deleted.includes(id)) continue;
            for (const [where, q] of [['threads.json', s.disk], ['memory', s.mem]]) {
              if (!q.items.some((x) => x[0] === id)) return `${id} left the ${where} queue without being sent or deleted`;
            }
          }
          return null;
        },
      },
      {
        name: 'Inv_SentStaysUncertain',
        check(s) {
          for (const [id, v] of s.sent) {
            for (const [where, q] of [['threads.json', s.disk], ['memory', s.mem]]) {
              const item = q.items.find((x) => x[0] === id);
              if (!item) continue;
              if (q.intent !== id) return `${id} was prompted but ${where} keeps it as an ordinary queued submission`;
              if (item[1] !== v) return `${id} was prompted as version ${v} but ${where} now holds version ${item[1]}`;
            }
          }
          return null;
        },
      },
      {
        name: 'Inv_IntentNamesQueuedItem',
        check(s) {
          for (const [where, q] of [['threads.json', s.disk], ['memory', s.mem]]) {
            if (q.intent && !q.items.some((x) => x[0] === q.intent)) return `${where} intent names ${q.intent}, which is no longer queued`;
          }
          return null;
        },
      },
      {
        // The user's latest action wins: with nothing left to run, the queue is paused only after a halt since.
        name: 'Inv_PauseFollowsHalt',
        check: (s) => (!s.mutex.length && !s.turn && !s.requests.length && s.mem.paused && s.ghost.resumed ? 'the queue stays paused though turn/start resumed it after the halt' : null),
      },
      {
        name: 'Inv_NoAutoDispatchAfterHalt',
        check: (s) => (s.ghost.autoAfterHalt ? 'scheduleQueue() dispatched a queued submission after a failed or interrupted Codex turn, before the user resumed' : null),
      },
    ],
  });
}
