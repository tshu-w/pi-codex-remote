import { explore } from './bfs.mjs';

// ============================================================================
// Model `turn-steer`: one Codex turn from startTurn(), two turn/steer requests, one
// turn/interrupt, and a Pi run that takes steering input at its turn boundaries
// (sync: see verify.mjs).
//
// Source: src/handlers/turns.mjs — turn/steer (22-58), turn/interrupt (76-92), startTurn
// (113-147), reconcileEntries and recordUsers (178-204), event() for message_end user and
// assistant and agent_settled (311-464), finish (466-486), finishNotification (497-511).
//
// Steps: a Remote step is the synchronous code between two awaits; a Pi step is one stdout
// record together with the synchronous event() it triggers. Two simplifications fold a
// request and its response into one step: an rpcEntries() read with the code that uses it,
// and Pi's receipt of a steer/prompt with turn/steer's synchronous send.
// ============================================================================

const CID = { P: 'c-start', S1: 'c-s1', S2: 'c-s2' };
const STEERS = ['S1', 'S2'];
const MAX_TOOL_USE = 1;

const clone = (s) => JSON.parse(JSON.stringify(s));

function initialState(steers = STEERS) {
  return {
    pi: {
      run: false, // rpc.state.isStreaming
      phase: null, // start | think | tool | answered | aborting | settling
      promptSrc: null, // src of pending user prompt while phase === 'start'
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
      interrupted: false,
      finished: false,
      split: false, // nextTurn() ended this turn
      completed: [], // active.completed
      fin: null, // finish() frame: { pc, snap, ends }
      stopping: null, // null | wait | abort | done
    },
    st: 'pre', // startTurn pc
    chain: [], // active.inputs: { k, pc }
    steers: Object.fromEntries(steers.map((k) => [k, 'idle'])),
    intr: 'idle',
    live: [], // item/completed for user items, and { done } for turn/completed
    meta: {}, // this.meta.entries
    ghost: { abortSent: false, steerAfterAbort: false },
  };
}

function srcOf(s, entryId) {
  return s.pi.entries.find((e) => e.id === entryId).src;
}

function complete(n, item) {
  if (n.t.completed.includes(item.itemId)) return;
  n.t.completed.push(item.itemId);
  n.live.push(item);
}

// reconcileEntries() + recordUsers() over one rpcEntries() snapshot (turns.mjs:211-258).
function recordUsers(n) {
  const { t } = n;
  let userIndex = 0;
  for (const entry of n.pi.entries) {
    if (entry.role !== 'user') continue;
    const user = (t.users[userIndex] ??= { k: null, steer: false, itemId: null });
    userIndex++;
    user.itemId ??= entry.id;
    n.meta[entry.id] = { turn: 'T1', cid: user.k ? CID[user.k] : null, itemId: user.itemId, steer: user.steer };
  }
  for (const entry of n.pi.entries) {
    if (entry.role !== 'user') continue;
    const mapping = n.meta[entry.id];
    complete(n, { turn: 'T1', entry: entry.id, itemId: mapping.itemId, cid: mapping.cid });
  }
}

function finishNotification(n) {
  if (n.t.finished) return;
  n.t.finished = true;
  n.live.push({ done: 'T1' });
}

// Remote event() for message_end of a user message (turns.mjs:468-471, 512-520).
function onUserMessage(n, entryId, opts) {
  const { t } = n;
  if (!t.exists || t.finished) {
    // No active turn: Pi's agent_start opened an external turn that shows it.
    n.live.push({ turn: 'EXT', entry: entryId, itemId: `L${entryId}`, cid: null });
    return;
  }
  if (t.answered) {
    if (t.users[t.observed]?.steer && opts.mutateBug !== 'lateSteerStartsNextTurn') t.answered = false;
    else {
      // nextTurn(): this turn ends, and the input starts the next one. Only a broken steer flag splits a turn
      // here (Inv_SteerStaysInTurn), so its completion is not deferred until active.inputs settle as in nextTurn().
      const moved = t.users.splice(t.observed);
      t.split = true;
      finishNotification(n);
      n.live.push({ turn: 'T2', entry: entryId, itemId: `L${entryId}`, cid: moved[0]?.k ? CID[moved[0].k] : null });
      return;
    }
  }
  const index = t.observed;
  t.observed = index + 1;
  const user = (t.users[index] ??= { k: null, steer: false, itemId: null });
  user.itemId ??= `L${entryId}`;
  complete(n, { turn: 'T1', entry: entryId, itemId: user.itemId, cid: user.k ? CID[user.k] : null });
}

function piMessage(n, role, src, opts) {
  const id = `e${n.pi.entries.length}`;
  n.pi.entries.push({ id, role, src });
  n.pi.ends++;
  if (role === 'user') onUserMessage(n, id, opts);
}

function onAssistant(n, stopReason) {
  piMessage(n, 'assistant', null, {});
  const { t } = n;
  if (!t.exists || t.finished) return;
  t.answered = !['toolUse'].includes(stopReason);
  t.interrupted ||= stopReason === 'aborted';
}

function startFinish(n) {
  const { t } = n;
  if (t.finished || t.fin) return;
  t.fin = { pc: 'acceptance', snap: 0, ends: -1 };
}

function chainDone(n, upTo) {
  return n.chain.slice(0, upTo).every((c) => c.pc === 'ok' || c.pc === 'err');
}

// drop() in turn/steer (turns.mjs:25).
function drop(n, k) {
  const index = n.t.users.findIndex((u) => u.k === k && u.steer);
  if (index >= 0) n.t.users.splice(index, 1);
}

export function runSteerModel({ mutateBug = null, steers = STEERS, startHandled = true } = {}) {
  const opts = { mutateBug };
  const tag = [steers.length < STEERS.length ? `${steers.length} steer` : null, !startHandled ? 'prompt-only' : null].filter(Boolean).join(', ');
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
      const { t, pi } = s;

      // ---- startTurn (turns.mjs:113-147); turn/start holds the thread mutation until it returns.
      if (s.st === 'pre') step('turn/start: active.set(T1), users = [c-start]', (n) => {
        Object.assign(n.t, { exists: true });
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
        n.st = n.t.finished ? 'done' : 'record';
      });
      if (s.st === 'awaitHandled') step('startTurn: prompt response handled -> accept(true) -> await finish()', (n) => {
        n.t.accepted = true;
        startFinish(n);
        n.st = 'finishing';
      });
      if (s.st === 'finishing' && !t.fin) step('startTurn: finish() returns -> return turn', (n) => { n.st = 'done'; });
      if (s.st === 'record') step('startTurn: rpcEntries() -> recordUsers()', (n) => {
        recordUsers(n);
        n.st = 'save';
      });
      if (s.st === 'save') step('startTurn: saveMetadata() -> return turn', (n) => { n.st = 'done'; });

      // ---- turn/steer handler guard (turns.mjs:22-38, 56), synchronous up to `active.inputs = ...`.
      for (const k of steers) {
        if (s.steers[k] !== 'idle') continue;
        if (steers.indexOf(k) > 0 && s.steers[steers[steers.indexOf(k) - 1]] === 'idle') continue;
        step(`turn/steer(${CID[k]})`, (n) => {
          const ok = n.t.exists && !n.t.finished && !n.t.interrupted && !n.t.fin && !n.t.split;
          if (!ok) { n.steers[k] = 'rejected'; return; }
          n.steers[k] = 'chained';
          n.chain.push({ k, pc: 'wait' });
        });
      }

      // ---- steering chain bodies (turns.mjs:39-56). After acceptance, the interrupted/finished/split
      // check and users.push(user) run, then rpc.refresh() decides between steer and prompt(streamingBehavior:'steer').
      s.chain.forEach((c, i) => {
        const set = (n, pc) => { n.chain[i].pc = pc; };
        if (c.pc === 'wait' && chainDone(s, i) && t.accepted !== null) {
          if (!t.accepted || t.interrupted || t.finished || t.split) {
            step(`steer(${CID[c.k]}): acceptance -> no active turn to steer`, (n) => { set(n, 'err'); n.steers[c.k] = 'err'; });
          } else {
            step(`steer(${CID[c.k]}): users.push -> rpc.refresh()`, (n) => {
              if (mutateBug !== 'pushUserAfterResponse') n.t.users.push({ k: c.k, steer: mutateBug !== 'dropSteerFlag', itemId: null });
              set(n, 'preRefresh');
            });
          }
        }
        if (c.pc === 'preRefresh') {
          step(`steer(${CID[c.k]}): pre-send get_state (isStreaming=${s.pi.run})`, (n) => {
            n.chain[i].wasStreaming = n.pi.run;
            set(n, 'send');
          });
        }
        if (c.pc === 'send') {
          if (c.wasStreaming) {
            for (const disposition of ['queued', 'handled']) {
              step(`steer(${CID[c.k]}): rpc steer -> Pi ${disposition === 'queued' ? 'queues it' : 'handles it as a command'}`, (n) => {
                if (n.ghost.abortSent) n.ghost.steerAfterAbort = true;
                if (disposition === 'queued') n.pi.queue.push(c.k);
                n.chain[i].disp = disposition;
                set(n, disposition === 'queued' ? 'respQueued' : 'respHandled');
              });
            }
          } else {
            if (!s.pi.run) {
              step(`steer(${CID[c.k]}): rpc prompt(steer) -> Pi runs it`, (n) => {
                if (n.ghost.abortSent) n.ghost.steerAfterAbort = true;
                Object.assign(n.pi, { run: true, phase: 'start', promptSrc: c.k });
                n.chain[i].disp = 'prompted';
                set(n, 'respPrompt');
              });
            } else {
              step(`steer(${CID[c.k]}): rpc prompt(steer) -> Pi queues it`, (n) => {
                if (n.ghost.abortSent) n.ghost.steerAfterAbort = true;
                n.pi.queue.push(c.k);
                n.chain[i].disp = 'queued';
                set(n, 'respQueued');
              });
            }
            step(`steer(${CID[c.k]}): rpc prompt/steer -> Pi handles it as a command`, (n) => {
              if (n.ghost.abortSent) n.ghost.steerAfterAbort = true;
              n.chain[i].disp = 'handled';
              set(n, 'respHandled');
            });
          }
        }
        if (c.pc === 'respPrompt') step(`steer(${CID[c.k]}): prompt response`, (n) => {
          if (mutateBug === 'pushUserAfterResponse') n.t.users.push({ k: c.k, steer: true, itemId: null });
          set(n, 'ok'); n.steers[c.k] = 'ok';
        });
        if (c.pc === 'respHandled') step(`steer(${CID[c.k]}): disposition handled -> drop()`, (n) => {
          drop(n, c.k);
          set(n, 'ok'); n.steers[c.k] = 'ok';
        });
        if (c.pc === 'respQueued') step(`steer(${CID[c.k]}): disposition queued -> rpc.refresh()`, (n) => {
          if (mutateBug === 'pushUserAfterResponse') n.t.users.push({ k: c.k, steer: true, itemId: null });
          set(n, 'refreshing');
        });
        if (c.pc === 'refreshing') step(`steer(${CID[c.k]}): get_state response`, (n) => {
          const settledWithQueue = !n.pi.run && n.pi.queue.length > 0 && !n.t.interrupted;
          if (settledWithQueue && mutateBug !== 'skipSettledQueueCheck') { drop(n, c.k); set(n, 'err'); n.steers[c.k] = 'err'; return; }
          set(n, 'ok'); n.steers[c.k] = 'ok';
        });
      });

      // ---- turn/interrupt (turns.mjs:76-92); waits for turn/start's thread mutation.
      if (s.intr === 'idle' && s.st === 'done') step('turn/interrupt(T1)', (n) => {
        if (!n.t.exists || n.t.finished) { n.intr = 'rejected'; return; }
        n.intr = 'pausing';
      });
      if (s.intr === 'pausing') step('turn/interrupt: queuePause() saved -> interrupted = true', (n) => {
        n.t.interrupted = true;
        n.t.stopping = 'wait';
        n.intr = { snap: n.chain.length };
      });
      if (typeof s.intr === 'object' && t.stopping === 'wait' && (mutateBug === 'dropInterruptInputsWait' || chainDone(s, s.intr.snap))) {
        step('turn/interrupt: await acceptance, inputs -> rpc abort', (n) => {
          n.ghost.abortSent = true;
          n.t.stopping = 'abort';
          if (n.pi.run && !['aborting', 'settling'].includes(n.pi.phase)) n.pi.phase = 'aborting';
        });
      }
      if (t.stopping === 'abort') step('turn/interrupt: abort response', (n) => { n.t.stopping = 'done'; n.intr = 'done'; });

      // ---- Pi run: takes steering input after tool results and after an answer.
      if (pi.run) {
        if (pi.phase === 'start') step(`Pi: message_end user (${pi.promptSrc === 'P' ? 'prompt' : `prompt-steer ${CID[pi.promptSrc]}`})`, (n) => { piMessage(n, 'user', n.pi.promptSrc, opts); n.pi.promptSrc = null; n.pi.phase = 'think'; });
        if (pi.phase === 'think') {
          if (pi.tools < MAX_TOOL_USE) step('Pi: message_end assistant (toolUse)', (n) => { onAssistant(n, 'toolUse'); n.pi.tools++; n.pi.phase = 'tool'; });
          step('Pi: message_end assistant (stop)', (n) => { onAssistant(n, 'stop'); n.pi.phase = 'answered'; });
        }
        if ((pi.phase === 'tool' || pi.phase === 'answered') && pi.queue.length) {
          step(`Pi: message_end user (steer ${CID[pi.queue[0]]})`, (n) => {
            const k = n.pi.queue.shift();
            piMessage(n, 'user', k, opts);
            n.pi.phase = 'tool';
          });
        }
        if (pi.phase === 'tool' && !pi.queue.length) step('Pi: tool result -> next model request', (n) => { n.pi.phase = 'think'; });
        if (pi.phase === 'answered' && !pi.queue.length) step('Pi: agent_settled', (n) => {
          Object.assign(n.pi, { run: false, phase: null });
          startFinish(n);
        });
        if (pi.phase === 'aborting') step('Pi: message_end assistant (aborted)', (n) => { onAssistant(n, 'aborted'); n.pi.phase = 'settling'; });
        if (pi.phase === 'settling') step('Pi: agent_settled (after abort)', (n) => {
          Object.assign(n.pi, { run: false, phase: null });
          startFinish(n);
        });
      }

      // ---- finish (turns.mjs:626-652)
      const f = t.fin;
      if (f) {
        const setF = (n, patch) => Object.assign(n.t.fin, patch);
        if (f.pc === 'acceptance' && t.accepted !== null) step('finish: await acceptance', (n) => setF(n, { pc: 'loop' }));
        if (f.pc === 'loop') step('finish: inputs = active.inputs', (n) => setF(n, { pc: 'inputs', snap: n.chain.length }));
        if (f.pc === 'inputs' && chainDone(s, f.snap) && ['done', null].includes(t.stopping)) {
          step('finish: await inputs, stopping -> rpc.refresh()', (n) => setF(n, { pc: 'inner' }));
        }
        if (f.pc === 'inner') step('finish: check busy() and messageEnds', (n) => {
          const busy = n.pi.run;
          if (!busy && n.t.fin.ends !== n.pi.ends) {
            n.t.fin.ends = n.pi.ends;
            recordUsers(n);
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
          for (const i of s.live) {
            if (!i.entry) continue;
            const want = CID[srcOf(s, i.entry)];
            if (i.cid !== want) return `entry ${i.entry} from ${want} shown with clientId ${i.cid}`;
          }
          for (const [id, m] of Object.entries(s.meta)) {
            const want = CID[srcOf(s, id)];
            if (m.cid !== want) return `entry ${id} from ${want} mapped with clientId ${m.cid}`;
          }
          return null;
        },
      },
      {
        name: 'Inv_SteerStaysInTurn',
        check(s) {
          if (s.t.split) return 'a turn with only Codex input was split by nextTurn()';
          for (const i of s.live) {
            if (!i.entry || !STEERS.includes(srcOf(s, i.entry))) continue;
            if (i.turn !== 'T1') return `steer ${CID[srcOf(s, i.entry)]} shown in ${i.turn}, not the turn turn/steer returned`;
          }
          for (const [id, m] of Object.entries(s.meta)) {
            if (STEERS.includes(srcOf(s, id)) && !m.steer) return `steer entry ${id} mapped without steer: true, so history splits the turn`;
          }
          return null;
        },
      },
      {
        name: 'Inv_CompletedAfterRecording',
        check(s) {
          const done = s.live.findIndex((i) => i.done === 'T1');
          if (done < 0) return null;
          if (s.live.slice(done + 1).some((i) => i.turn === 'T1')) return 'item/completed for T1 after turn/completed';
          if (s.t.split) return null;
          const shown = new Set(s.live.slice(0, done).map((i) => i.entry));
          for (const e of s.pi.entries) {
            if (e.role !== 'user') continue;
            const delivered = s.live.findIndex((i) => i.entry === e.id);
            if (delivered > done) continue;
            if (!shown.has(e.id)) return `user entry ${e.id} not shown before turn/completed`;
            if (!s.meta[e.id]) return `user entry ${e.id} has no entry mapping at turn/completed`;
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
          if (!s.t.finished || s.chain.some((c) => !['ok', 'err'].includes(c.pc))) return null;
          for (const k of steers) {
            const taken = s.pi.entries.some((e) => e.src === k);
            if (s.steers[k] === 'err' && taken) return `turn/steer(${CID[k]}) failed, but Pi took the input`;
            const handled = s.chain.find((c) => c.k === k)?.disp === 'handled';
            if (s.steers[k] === 'ok' && !taken && !handled && !s.t.interrupted) return `turn/steer(${CID[k]}) succeeded, but Pi never took the input`;
          }
          return null;
        },
      },
    ],
  });
}
