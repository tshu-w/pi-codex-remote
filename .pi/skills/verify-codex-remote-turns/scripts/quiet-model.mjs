import { explore } from './bfs.mjs';
import { messageUserLoadout } from '../../../../src/codex.mjs';
import { projectHistory } from '../../../../src/history.mjs';
import { canFoldQuietTurn, foldQuietTurns, quietHost } from '../../../../src/pages.mjs';

// ============================================================================
// Model `quiet-turns`: models deferred quiet turns, cold-join loadout resolution,
// mid-turn loadout add/remove, host eligibility (no host, consecutive quiet, failed
// prior turn), takeover while finishing, handled command without user item, and
// turn/interrupt across assistant stop.
//
// Source: src/handlers/turns.mjs (startOperationTurn, showTurn, quietTarget,
// startTurn waiting takeover, readPriorEntries, event(), finish, foldTurn,
// turn/interrupt), src/pages.mjs (quietHost, canFoldQuietTurn, foldQuietTurns).
// ============================================================================

const clone = (s) => JSON.parse(JSON.stringify(s));

function coldReread(historyTurns, quietFlags) {
  const turns = historyTurns.map((t) => ({ ...t, items: [...t.items] }));
  const quiet = new WeakMap();
  turns.forEach((t, i) => quiet.set(t, Boolean(quietFlags[i])));
  return foldQuietTurns(turns, quiet, null);
}

function checkHost(prev, mutateBug) {
  if (!prev) return false;
  if (mutateBug === 'foldIntoFailedHost') {
    return Boolean(prev.items.some((i) => i.type === 'userMessage' || (i.type === 'agentMessage' && i.phase === 'final_answer' && i.text.trim())));
  }
  return quietHost(prev);
}

function hostIdFor(historyTurns, quietFlags, mutateBug) {
  const shown = coldReread(historyTurns, quietFlags);
  const prev = shown.at(-1);
  return checkHost(prev, mutateBug) ? prev.id : null;
}

const HOST_TURN = {
  id: 'H',
  status: 'completed',
  items: [
    { type: 'userMessage', id: 'uH' },
    { type: 'agentMessage', id: 'aH', phase: 'final_answer', text: 'host answer' },
  ],
};

const FAILED_HOST = {
  id: 'F',
  status: 'failed',
  items: [
    { type: 'userMessage', id: 'uF' },
  ],
};

const SCENARIOS = {
  'cold-first-turn': {
    // Prior eligible host H; cold join starts with unknown loadout (startCapable: undefined).
    priorTurns: [HOST_TURN],
    priorQuiet: [false],
    histCapableChoices: [true, false],
    mode: 'cold',
  },
  'loadout-toggle': {
    // Tests both add (false -> true) and remove (true -> false) mid-turn.
    priorTurns: [HOST_TURN],
    priorQuiet: [false],
    toggleChoices: ['add', 'remove'],
    mode: 'toggle',
  },
  'hosts': {
    // Tests no-host, empty-no-host (only hidden plain text), consecutive quiet turns Q1+Q2, and failed previous turn F.
    hostCases: ['no-host', 'empty-no-host', 'consecutive-quiet', 'failed-prev'],
    mode: 'hosts',
  },
  'takeover-and-handled': {
    // Deferred quiet turn with host H; user startTurn arrives either while running (prompt or handled) or while finishing.
    priorTurns: [HOST_TURN],
    priorQuiet: [false],
    mode: 'takeover',
  },
  'interrupt-across-stop': {
    // Deferred quiet turn with host H; turn/interrupt races with toolUse vs stop.
    priorTurns: [HOST_TURN],
    priorQuiet: [false],
    mode: 'interrupt',
  },
  'join-after-stop-tools-removed': {
    // Quiet turn stops while message_user is in loadout, then a system message removes message_user
    // before agent_settled, and Remote joins before agent_settled. Live join must use stop-time
    // history.quiet (not snapshot-end rpc.loadout) so live disposition matches cold projectHistory.
    mode: 'join-stop-removed',
  },
};

export function runQuietModel({ scenario = 'cold-first-turn', mutateBug = null } = {}) {
  const spec = SCENARIOS[scenario];
  return explore({
    name: `quiet-turns [${scenario}]${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: {
      branch: null,
      historyTurns: [],
      historyQuiet: [],
      active: null, // { id, deferred, startCapable, endCapable, stopReason, quiet, interrupted, finishing, hasUser, answered, items, shownEarly }
      liveTurns: [], // finalized live turns (for comparison with coldReread)
      takeoverReq: 'idle', // idle | waiting_finish | steered | handled | started_new
      intrReq: 'idle', // idle | done
      phase: 'init',
      ghost: { prematureReveal: false, steeredWhileFinishing: false },
    },
    serialize: (s) => JSON.stringify(s),
    transitions(s) {
      const out = [];
      const step = (action, fn) => {
        const n = clone(s);
        fn(n);
        out.push({ action, nextState: n });
      };

      const finalizeActive = (n, asStatus = null) => {
        const a = n.active;
        const liveStatus = asStatus ?? (a.interrupted ? 'interrupted' : 'completed');
        const historyStatus = a.stopReason === 'aborted' ? 'interrupted' : 'completed';
        const liveTurnObj = { id: a.id, status: liveStatus, items: [...a.items] };
        const histItems = a.endCapable ? a.items.filter((it) => it.type !== 'agentMessage') : [...a.items];
        const histTurnObj = { id: a.id, status: historyStatus, items: histItems };
        const isQuiet = mutateBug === 'foldAcrossLoadoutChange'
          ? (a.stopReason === 'stop' && Boolean(a.endCapable || a.startCapable))
          : Boolean(a.quiet);
        const foldable = a.deferred && !a.interrupted && canFoldQuietTurn(liveTurnObj, isQuiet);
        const hostId = foldable ? hostIdFor(n.historyTurns, n.historyQuiet, mutateBug) : null;

        // Mirrors projectHistory's shown(t): omit a completed message_user turn with no visible items.
        const histShown = histTurnObj.items.length > 0 || histTurnObj.status === 'failed' || histTurnObj.status === 'interrupted' || !a.startCapable;
        if (histShown) {
          n.historyTurns.push(histTurnObj);
          n.historyQuiet.push(Boolean(a.startCapable && a.endCapable && a.stopReason === 'stop'));
        }

        // Mirrors finishNotification: a deferred turn with nothing to show (not interrupted/failed) drops via foldTurn.
        if (mutateBug !== 'showEmptyQuietTurnWithoutHost' && a.deferred && !a.interrupted && liveStatus !== 'failed' && liveTurnObj.items.length === 0) {
          // foldTurn with no items: nothing appended, no turn emitted.
        } else if (hostId) {
          // foldTurn: items append to host in liveTurns without a new turn.
          const host = n.liveTurns.find((t) => t.id === hostId);
          if (host) host.items.push(...liveTurnObj.items);
          else n.liveTurns.push(liveTurnObj);
        } else {
          n.liveTurns.push(liveTurnObj);
        }
        n.active = null;
      };

      // ---- Scenario 1: cold-first-turn
      if (spec.mode === 'cold') {
        if (s.phase === 'init') {
          for (const histCapable of spec.histCapableChoices) {
            step(`cold-join startExternalTurn (histCapable=${histCapable})`, (n) => {
              n.branch = histCapable ? 'capable' : 'plain';
              n.historyTurns = clone(spec.priorTurns);
              n.historyQuiet = clone(spec.priorQuiet);
              n.liveTurns = clone(spec.priorTurns);
              n.active = {
                id: 'Q1', deferred: true, startCapable: undefined, endCapable: undefined,
                stopReason: null, quiet: false, interrupted: false, finishing: false,
                hasUser: false, answered: false, items: [], priorResolved: false, histCapable,
              };
              n.phase = 'running';
            });
          }
          return out;
        }
        const a = s.active;
        if (a && !a.stopReason) {
          step('Pi: message_end assistant (stop)', (n) => {
            const na = n.active;
            na.stopReason = 'stop';
            // While startCapable is unknown, plain text is provisionally held (deferred); once
            // message_user capability is known, hideText() skips plain text in message_user mode.
            if (!na.priorResolved || !na.startCapable) {
              na.items.push({ type: 'agentMessage', id: 'a1', phase: 'final_answer', text: 'hello' });
              if (na.priorResolved) { na.answered = true; na.deferred = false; }
            }
            if (mutateBug === 'revealBeforeLoadoutKnown' && !na.priorResolved) {
              na.deferred = false;
              n.ghost.prematureReveal = true;
            }
            if (na.priorResolved) na.quiet = Boolean(na.startCapable && na.endCapable);
          });
        }
        if (a && !a.priorResolved) {
          step('readPriorEntries: resolve loadout from history', (n) => {
            const na = n.active;
            na.priorResolved = true;
            na.startCapable = na.histCapable;
            na.endCapable = na.histCapable;
            if (na.startCapable) {
              // Mirrors dropText(): withdraw plain text provisionally held while loadout was unknown.
              if (mutateBug !== 'keepHiddenTextOnResolve') {
                na.items = na.items.filter((it) => it.type !== 'agentMessage');
              }
            } else {
              for (const it of na.items) if (it.type === 'agentMessage') it.phase = 'final_answer';
              if (na.items.length) na.answered = true;
              na.deferred = false;
            }
            if (na.stopReason === 'stop') na.quiet = Boolean(na.startCapable && na.endCapable);
          });
        }
        if (a && a.stopReason && a.priorResolved) {
          step('finish: agent_settled -> fold or show', (n) => {
            finalizeActive(n);
            n.phase = 'done';
          });
        }
        return out;
      }

      // ---- Scenario 2: loadout-toggle (mid-turn add/remove)
      if (spec.mode === 'toggle') {
        if (s.phase === 'init') {
          for (const kind of spec.toggleChoices) {
            const startCapable = kind === 'remove';
            step(`start external turn (toggle=${kind}, startCapable=${startCapable})`, (n) => {
              n.branch = kind;
              n.historyTurns = clone(spec.priorTurns);
              n.historyQuiet = clone(spec.priorQuiet);
              n.liveTurns = clone(spec.priorTurns);
              n.active = {
                id: 'Q1', deferred: startCapable, startCapable, endCapable: startCapable,
                stopReason: null, quiet: false, interrupted: false, finishing: false,
                hasUser: false, answered: false, items: [], toggled: false,
              };
              n.phase = 'running';
            });
          }
          return out;
        }
        const a = s.active;
        if (a && !a.toggled) {
          step(`Pi: system message toggles loadout (${s.branch})`, (n) => {
            n.active.toggled = true;
            n.active.endCapable = s.branch === 'add';
          });
        }
        if (a && a.toggled && !a.stopReason) {
          step('Pi: message_end assistant (stop)', (n) => {
            const na = n.active;
            na.stopReason = 'stop';
            // Plain text is hidden in message_user mode; model a visible non-answer reasoning step
            // so both `add` (not deferred) and `remove` (deferred, unanswered) stay non-empty and
            // only the startCapable && endCapable guard prevents folding.
            na.items.push({ type: 'reasoning', id: 'r1', summary: ['status'] });
            na.quiet = Boolean(na.startCapable && na.endCapable);
          });
        }
        if (a && a.stopReason) {
          step('finish: agent_settled', (n) => {
            finalizeActive(n);
            n.phase = 'done';
          });
        }
        return out;
      }

      // ---- Scenario 3: hosts (no-host, consecutive-quiet, failed-prev)
      if (spec.mode === 'hosts') {
        if (s.phase === 'init') {
          for (const hc of spec.hostCases) {
            step(`init host case: ${hc}`, (n) => {
              n.branch = hc;
              const prior = (hc === 'no-host' || hc === 'empty-no-host') ? [] : hc === 'failed-prev' ? [FAILED_HOST] : [HOST_TURN];
              n.historyTurns = clone(prior);
              n.historyQuiet = prior.map(() => false);
              n.liveTurns = clone(prior);
              n.phase = 'q1';
            });
          }
          return out;
        }
        if (s.phase === 'q1') {
          step('Q1: quiet turn runs and settles', (n) => {
            const items = n.branch === 'empty-no-host' ? [] : [{ type: 'reasoning', id: 'q1r', summary: ['quiet 1'] }];
            n.active = {
              id: 'Q1', deferred: true, startCapable: true, endCapable: true,
              stopReason: 'stop', quiet: true, interrupted: false, finishing: false,
              hasUser: false, answered: false, items,
            };
            finalizeActive(n);
            n.phase = n.branch === 'consecutive-quiet' ? 'q2' : 'done';
          });
        }
        if (s.phase === 'q2') {
          step('Q2: second consecutive quiet turn runs and settles', (n) => {
            n.active = {
              id: 'Q2', deferred: true, startCapable: true, endCapable: true,
              stopReason: 'stop', quiet: true, interrupted: false, finishing: false,
              hasUser: false, answered: false, items: [{ type: 'reasoning', id: 'q2r', summary: ['quiet 2'] }],
            };
            finalizeActive(n);
            n.phase = 'done';
          });
        }
        return out;
      }

      // ---- Scenario 4: takeover-and-handled
      if (spec.mode === 'takeover') {
        if (s.phase === 'init') {
          step('start deferred quiet turn Q1', (n) => {
            n.historyTurns = clone(spec.priorTurns);
            n.historyQuiet = clone(spec.priorQuiet);
            n.liveTurns = clone(spec.priorTurns);
            n.active = {
              id: 'Q1', deferred: true, startCapable: true, endCapable: true,
              stopReason: null, quiet: false, interrupted: false, finishing: false,
              hasUser: false, answered: false, items: [{ type: 'reasoning', id: 'q1r', summary: ['thinking'] }],
            };
            n.phase = 'running';
          });
          return out;
        }
        const a = s.active;
        if (a && !a.stopReason) {
          step('Pi: Q1 assistant stop -> agent_settled -> finish() starts', (n) => {
            n.active.stopReason = 'stop';
            n.active.quiet = true;
            n.active.finishing = true;
          });
        }
        if (a && !a.finishing && s.takeoverReq === 'idle') {
          step('turn/start: steer into deferred Q1 (user prompt)', (n) => {
            n.takeoverReq = 'steered';
            n.active.deferred = false;
            n.active.hasUser = true;
            n.active.quiet = false;
            n.active.items.push({ type: 'userMessage', id: 'uNew' });
          });
          step('turn/start: steer into deferred Q1 (handled command, no user item)', (n) => {
            n.takeoverReq = 'handled';
            // Handled command produces no userMessage entry; Q1 remains quiet unless user item arrives.
          });
        }
        if (a && a.finishing && s.takeoverReq === 'idle') {
          if (mutateBug === 'takeoverSkipsFinishingWait') {
            step('turn/start: BUG steer into finishing Q1 without waiting', (n) => {
              n.takeoverReq = 'steered';
              n.ghost.steeredWhileFinishing = true;
              n.active.deferred = false;
              n.active.hasUser = true;
              n.active.quiet = false;
              n.active.items.push({ type: 'userMessage', id: 'uNew' });
            });
          } else {
            step('turn/start: awaits Q1.finishing before starting T2', (n) => {
              n.takeoverReq = 'waiting_finish';
            });
          }
        }
        if (a && a.finishing) {
          step('finish(Q1): completes (fold or show)', (n) => {
            finalizeActive(n);
            if (n.takeoverReq === 'waiting_finish') {
              n.active = {
                id: 'T2', deferred: false, startCapable: true, endCapable: true,
                stopReason: 'stop', quiet: false, interrupted: false, finishing: false,
                hasUser: true, answered: false, items: [{ type: 'userMessage', id: 'uT2' }],
              };
              finalizeActive(n);
              n.takeoverReq = 'started_new';
            }
            n.phase = 'done';
          });
        }
        return out;
      }

      // ---- Scenario 5: interrupt-across-stop
      if (spec.mode === 'interrupt') {
        if (s.phase === 'init') {
          step('start deferred quiet turn Q1 (streaming toolUse)', (n) => {
            n.historyTurns = clone(spec.priorTurns);
            n.historyQuiet = clone(spec.priorQuiet);
            n.liveTurns = clone(spec.priorTurns);
            n.active = {
              id: 'Q1', deferred: true, startCapable: true, endCapable: true,
              stopReason: 'toolUse', quiet: false, interrupted: false, finishing: false,
              hasUser: false, answered: false, items: [{ type: 'reasoning', id: 'q1r', summary: ['working'] }],
            };
            n.phase = 'toolUse';
          });
          return out;
        }
        const a = s.active;
        if (a && s.phase === 'toolUse') {
          step('Pi: message_end assistant (stop)', (n) => {
            n.active.stopReason = 'stop';
            n.active.quiet = true;
            n.phase = 'stopped';
          });
        }
        if (a && s.intrReq === 'idle') {
          step(`turn/interrupt(Q1) during ${s.phase}`, (n) => {
            n.intrReq = 'done';
            const terminal = n.active.stopReason != null && !['toolUse', 'pending', 'aborted'].includes(n.active.stopReason);
            if (!terminal) {
              n.active.stopReason = 'aborted';
              n.active.interrupted = true;
              n.active.deferred = false;
              n.active.quiet = false;
              n.phase = 'aborted';
            } else if (mutateBug === 'interruptOverridesStop') {
              // Bug: overrides stopReason=stop as interrupted in live state while Pi persisted stop!
              n.active.interrupted = true;
              n.active.deferred = false;
              n.active.quiet = false;
              n.phase = 'aborted';
            }
          });
        }
        if (a && (s.phase === 'stopped' || s.phase === 'aborted')) {
          step('Pi: agent_settled -> finish(Q1)', (n) => {
            finalizeActive(n, s.phase === 'aborted' ? 'interrupted' : 'completed');
            n.phase = 'done';
          });
        }
        return out;
      }

      // ---- Scenario 6: join-after-stop-tools-removed (uses real projectHistory + messageUserLoadout)
      if (spec.mode === 'join-stop-removed') {
        const TS = '2026-01-01T00:00:00.000Z';
        if (s.phase === 'init') {
          step('Pi: host turn H + quiet Q1 stops (capable=true), then system toolsRemoved (endCapable=false)', (n) => {
            n.entries = [
              { id: 'sys0', parentId: null, type: 'message', timestamp: TS, message: { role: 'system', toolsAdded: [{ name: 'message_user' }] } },
              { id: 'uH', parentId: 'sys0', type: 'message', timestamp: TS, message: { role: 'user', content: 'hi' } },
              { id: 'aH0', parentId: 'uH', type: 'message', timestamp: TS, message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'muH', name: 'message_user', arguments: { text: 'host answer' } }] } },
              { id: 'rH', parentId: 'aH0', type: 'message', timestamp: TS, message: { role: 'toolResult', toolCallId: 'muH', toolName: 'message_user', isError: false, details: { toUser: { text: 'host answer' } }, content: [{ type: 'text', text: 'host answer' }] } },
              { id: 'aH1', parentId: 'rH', type: 'message', timestamp: TS, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] } },
              { id: 'nQ1', parentId: 'aH1', type: 'custom_message', customType: 'notice', display: true, timestamp: TS, content: 'bg tick' },
              { id: 'aQ1', parentId: 'nQ1', type: 'message', timestamp: TS, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'quiet check' }, { type: 'text', text: 'hidden internal note' }] } },
              { id: 'sys1', parentId: 'aQ1', type: 'message', timestamp: TS, message: { role: 'system', toolsRemoved: [{ name: 'message_user' }] } },
            ];
            n.phase = 'pre-join';
          });
          return out;
        }
        if (s.phase === 'pre-join') {
          step('joinExternalTurn: joins Q1 before agent_settled', (n) => {
            const history = projectHistory(n.entries);
            const native = history.turns.at(-1);
            const priorShown = foldQuietTurns(history.turns.slice(0, -1).map((t) => ({ ...t, items: [...t.items] })), history.quiet, null);
            const snapEndCapable = messageUserLoadout(n.entries.map((e) => e.message)).capable;
            const turnQuiet = mutateBug === 'joinQuietUsesEndLoadout'
              ? Boolean(history.loadout.capable && snapEndCapable)
              : Boolean(native && history.quiet.get(native));
            n.liveTurns = clone(priorShown);
            n.active = {
              id: native.id, deferred: true, startCapable: history.loadout.capable, endCapable: snapEndCapable,
              stopReason: 'stop', quiet: turnQuiet, interrupted: false, finishing: false,
              hasUser: false, answered: false, items: clone(native.items),
            };
            n.phase = 'joined';
          });
          return out;
        }
        if (s.phase === 'joined') {
          step('Pi: agent_settled -> finish(Q1)', (n) => {
            const a = n.active;
            const liveTurnObj = { id: a.id, status: 'completed', items: [...a.items] };
            const foldable = a.deferred && !a.interrupted && canFoldQuietTurn(liveTurnObj, a.quiet);
            const host = foldable ? n.liveTurns.at(-1) : null;
            if (host && quietHost(host)) host.items.push(...liveTurnObj.items);
            else n.liveTurns.push(liveTurnObj);
            n.active = null;
            n.phase = 'done';
          });
          return out;
        }
        return out;
      }

      return out;
    },
    invariants: [
      {
        name: 'Inv_QuietDispositionStable',
        check(s) {
          if (s.ghost.prematureReveal) return 'deferred turn was revealed before loadout was resolved';
          if (s.ghost.steeredWhileFinishing) return 'startTurn steered into a deferred turn that was already finishing';

          // While active and deferred, it must not be revealed unless it answered, has a user, or confirmed !startCapable.
          if (s.active && !s.active.deferred && s.active.startCapable === undefined) {
            return 'active turn revealed while startCapable is still unknown';
          }

          // When done (no active turn), liveTurns MUST match cold re-read via foldQuietTurns!
          if (s.phase === 'done' && !s.active) {
            const expected = spec.mode === 'join-stop-removed'
              ? (() => { const h = projectHistory(s.entries); return foldQuietTurns(h.turns, h.quiet, null); })()
              : coldReread(s.historyTurns, s.historyQuiet);
            const norm = (ts) => JSON.stringify(ts.map((t) => ({ id: t.id, status: t.status, items: t.items.map((i) => [i.id, i.type, i.phase ?? null]) })));
            if (norm(s.liveTurns) !== norm(expected)) {
              return `live disposition ${norm(s.liveTurns)} != cold re-read ${norm(expected)}`;
            }
          }
          return null;
        },
      },
    ],
  });
}
