import { explore } from './bfs.mjs';

// ============================================================================
// Model `join-external`: models RpcSession eventSeq/eventSeqAt watermarks and
// joinExternalTurn() snapshot restoration + post-watermark replay + pre-watermark
// extension_ui_request cancellation + openMessage prefix delta replay + error cleanup.
//
// Source: src/sessions.mjs (eventSeq, eventSeqAt), src/handlers/turns.mjs
// (joinExternalTurn, event() joining buffer).
// ============================================================================

const clone = (s) => JSON.parse(JSON.stringify(s));

const SCENARIOS = {
  'same-chunk': {
    initialEntries: [
      { id: 'u1', role: 'user' },
      { id: 'a1', role: 'assistant', toolCalls: [{ id: 'tc1', name: 'bash' }] },
    ],
    turnStartId: 'u1',
    defer: false,
    events: [
      { type: 'tool_execution_end', toolCallId: 'tc1' },
      { type: 'message_update', id: 'd1', text: 'ok' },
      { type: 'message_end', entry: { id: 'tr1', role: 'toolResult', toolCallId: 'tc1' } },
      { type: 'message_end', entry: { id: 'a2', role: 'assistant', text: 'ok', stopReason: 'stop' } },
      { type: 'agent_settled' },
    ],
  },
  'hidden-notice-empty-proj': {
    initialEntries: [
      { id: 'u0', role: 'user' },
      { id: 'a0', role: 'assistant', text: 'prev', stopReason: 'stop' },
      { id: 'hn1', role: 'hidden_notice' },
    ],
    turnStartId: 'hn1',
    defer: true,
    events: [
      { type: 'message_update', id: 'd1', text: 'reply' },
      { type: 'message_end', entry: { id: 'a1', role: 'assistant', text: 'reply', stopReason: 'stop' } },
      { type: 'agent_settled' },
    ],
  },
  'in-flight-tools-visible': {
    initialEntries: [
      { id: 'u1', role: 'user' },
      { id: 'a1', role: 'assistant', toolCalls: [{ id: 'tc1', name: 'bash' }, { id: 'tc2', name: 'read' }] },
    ],
    turnStartId: 'u1',
    defer: false,
    events: [
      { type: 'tool_execution_end', toolCallId: 'tc1' },
      { type: 'tool_execution_end', toolCallId: 'tc2' },
      { type: 'message_end', entry: { id: 'tr1', role: 'toolResult', toolCallId: 'tc1' } },
      { type: 'message_end', entry: { id: 'tr2', role: 'toolResult', toolCallId: 'tc2' } },
      { type: 'agent_settled' },
    ],
  },
  'in-flight-tools-deferred': {
    initialEntries: [
      { id: 'a1', role: 'assistant', toolCalls: [{ id: 'tc1', name: 'bash' }, { id: 'mu1', name: 'message_user' }] },
    ],
    turnStartId: 'a1',
    defer: true,
    events: [
      { type: 'tool_execution_end', toolCallId: 'tc1' },
      { type: 'message_end', entry: { id: 'tr1', role: 'toolResult', toolCallId: 'tc1' } },
      { type: 'message_end', entry: { id: 'tr2', role: 'toolResult', toolCallId: 'mu1', toUser: 'hi' } },
      { type: 'agent_settled' },
    ],
  },
  'pre-watermark-ui-request': {
    // extension_ui_request arrives before get_entries response; must always be cancelled (even if Pi settles before snap).
    initialEntries: [
      { id: 'u1', role: 'user' },
    ],
    turnStartId: 'u1',
    defer: false,
    events: [
      { type: 'extension_ui_request', id: 'ui1' },
      { type: 'message_end', entry: { id: 'a1', role: 'assistant', text: 'done', stopReason: 'stop' } },
      { type: 'agent_settled' },
    ],
  },
  'unpersisted-prefix-delta': {
    // message_start + prefix delta arrive before get_entries response (not persisted in snap);
    // suffix delta arrives after get_entries response. Streamed text must keep full prefix + suffix.
    initialEntries: [
      { id: 'u1', role: 'user' },
    ],
    turnStartId: 'u1',
    defer: false,
    events: [
      { type: 'message_start', role: 'assistant' },
      { type: 'message_update', id: 'd1', text: 'Hello ' },
      { type: 'message_update', id: 'd2', text: 'world' },
      { type: 'message_end', entry: { id: 'a1', role: 'assistant', text: 'Hello world', stopReason: 'stop' } },
      { type: 'agent_settled' },
    ],
  },
  'replay-error': {
    // Buffered replay throws mid-loop on a deferred join: remaining un-replayed
    // extension_ui_request must be cancelled and registered active/waiting must be cleaned up.
    initialEntries: [
      { id: 'a1', role: 'assistant', toolCalls: [{ id: 'tc1', name: 'bash' }] },
    ],
    turnStartId: 'a1',
    defer: true,
    events: [
      { type: 'boom', id: 'err1' },
      { type: 'extension_ui_request', id: 'uiAfterBoom' },
      { type: 'agent_settled' },
    ],
  },
  'join-failure': {
    initialEntries: [
      { id: 'u1', role: 'user' },
    ],
    turnStartId: 'u1',
    defer: false,
    failGetEntries: true,
    events: [
      { type: 'extension_ui_request', id: 'uiFail' },
      { type: 'message_end', entry: { id: 'a1', role: 'assistant', text: 'hi', stopReason: 'stop' } },
      { type: 'agent_settled' },
    ],
  },
};

function processLiveEvent(n, ev) {
  if (ev.type === 'extension_ui_request') {
    n.uiCancelled.push(ev.id);
    return;
  }
  if (!n.active && ev.type !== 'agent_settled') {
    n.postFailObserved.push(ev.type);
    return;
  }
  if (!n.active) return;
  if (ev.type === 'tool_execution_end') {
    if (!n.active.tools.includes(ev.toolCallId)) {
      n.ghost.missingTool.push(ev.toolCallId);
      return;
    }
    n.delivered.push(`tool_end:${ev.toolCallId}`);
    n.active.completed.push(ev.toolCallId);
  } else if (ev.type === 'message_start') {
    n.streamText = '';
  } else if (ev.type === 'message_update') {
    n.delivered.push(`delta:${ev.id}`);
    n.streamText += ev.text ?? '';
  } else if (ev.type === 'message_end') {
    const e = ev.entry;
    if (e.role === 'toolResult') {
      if (e.toUser) n.delivered.push(`answer:${e.toolCallId}`);
      else n.delivered.push(`tool_result:${e.toolCallId}`);
      if (!n.active.completed.includes(e.toolCallId)) n.active.completed.push(e.toolCallId);
    } else if (e.role === 'assistant') {
      n.delivered.push(`assistant:${e.id}`);
    }
  } else if (ev.type === 'agent_settled') {
    n.delivered.push('settled');
    n.active.finished = true;
  }
}

function runJoinResume(n, spec, mutateBug) {
  const snap = n.snap;
  const snapSeq = n.snapSeq;
  let streamingAtSnap = true;
  for (const b of n.joining) {
    if (b.seq > snapSeq) break;
    if (b.event.type === 'agent_settled') streamingAtSnap = false;
  }

  let replay = [];
  if (streamingAtSnap) {
    const startIdx = snap.findIndex((e) => e.id === spec.turnStartId);
    const hasNative = startIdx >= 0 && snap.slice(startIdx).some((e) => e.role !== 'hidden_notice');
    const first = startIdx < 0 || (!hasNative && mutateBug === 'joinEmptyProjUsesEnd') ? snap.length : startIdx;
    const own = snap.slice(first);
    const prior = snap.slice(0, first).map((e) => e.id);

    const tools = [];
    const completed = [];
    for (const e of own) {
      if (e.role === 'user') { n.restored.push(`user:${e.id}`); completed.push(e.id); }
      if (e.role === 'hidden_notice') { n.restored.push(`hidden:${e.id}`); }
      if (e.role === 'assistant' && e.text) { n.restored.push(`assistant:${e.id}`); }
      if (e.role === 'assistant' && e.toolCalls) {
        for (const tc of e.toolCalls) {
          if (spec.defer || mutateBug !== 'joinSkipsVisibleInFlightTools') tools.push(tc.id);
        }
      }
      if (e.role === 'toolResult') {
        completed.push(e.toolCallId);
        n.restored.push(e.toUser ? `answer:${e.toolCallId}` : `tool_result:${e.toolCallId}`);
      }
    }
    n.active = { prior, tools, completed, defer: spec.defer, finished: false };
    if (spec.defer) n.waiting = true;

    let openMessage = [];
    const flushOpen = () => {
      if (openMessage.length && mutateBug !== 'joinDropsOpenMessagePrefix') replay.push(...openMessage);
      openMessage = [];
    };

    for (const b of n.joining) {
      if (b.seq <= snapSeq) {
        const e = b.event;
        if (mutateBug === 'joinReplaysPreWatermark') {
          replay.push(b);
        } else if (e.type === 'extension_ui_request') {
          if (mutateBug !== 'joinDropsPreWatermarkUiRequest') replay.push(b);
        } else if (e.type === 'tool_execution_end' && !completed.includes(e.toolCallId)) {
          replay.push(b);
        } else if (e.type === 'message_start' && e.role === 'assistant') {
          openMessage = [b];
        } else if (e.type === 'message_update') {
          openMessage.push(b);
        } else if (e.type === 'message_end' && e.entry.role === 'assistant') {
          openMessage = [];
        }
      } else if (mutateBug !== 'joinDropsPostWatermark') {
        flushOpen();
        replay.push(b);
      }
    }
    flushOpen();
  } else {
    if (mutateBug !== 'joinDropsPostWatermark') {
      replay = n.joining.filter((b) => b.seq > snapSeq || (mutateBug !== 'joinDropsPreWatermarkUiRequest' && b.event.type === 'extension_ui_request'));
    }
  }

  n.joining = null;
  n.joinPc = 'done';
  for (let i = 0; i < replay.length; i++) {
    const b = replay[i];
    if (b.event.type === 'boom') {
      n.replayFailed = true;
      if (mutateBug !== 'joinReplayErrorLeavesActiveOrUi') {
        n.active = null;
        n.waiting = false;
        for (const rem of replay.slice(i + 1)) {
          if (rem.event.type === 'extension_ui_request') n.uiCancelled.push(rem.event.id);
        }
      }
      return;
    }
    processLiveEvent(n, b.event);
  }
}

export function runJoinModel({ scenario = 'same-chunk', mutateBug = null } = {}) {
  const spec = SCENARIOS[scenario];
  return explore({
    name: `join-external [${scenario}]${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: {
      piEntries: clone(spec.initialEntries),
      evIdx: 0,
      eventSeq: 0,
      joinPc: 'idle', // idle | awaiting | snapReady | failReady | done
      joining: null, // null | [{ seq, event }]
      snap: null,
      snapSeq: null,
      active: null,
      waiting: false,
      replayFailed: false,
      restored: [],
      delivered: [],
      uiCancelled: [],
      streamText: '',
      postFailObserved: [],
      ghost: { missingTool: [], swallowedAfterFail: false },
    },
    serialize: (s) => JSON.stringify({
      evIdx: s.evIdx,
      eventSeq: s.eventSeq,
      joinPc: s.joinPc,
      joiningLen: s.joining?.length ?? -1,
      snapSeq: s.snapSeq,
      active: s.active,
      waiting: s.waiting,
      replayFailed: s.replayFailed,
      restored: s.restored,
      delivered: s.delivered,
      uiCancelled: s.uiCancelled,
      streamText: s.streamText,
      postFailObserved: s.postFailObserved,
      ghost: s.ghost,
    }),
    transitions(s) {
      const out = [];
      const step = (action, fn) => {
        const n = clone(s);
        fn(n);
        out.push({ action, nextState: n });
      };

      if (s.joinPc === 'idle') {
        step('joinExternalTurn: joining.set(rpc, []) -> send get_entries', (n) => {
          n.joinPc = 'awaiting';
          n.joining = [];
        });
        return out;
      }

      if (s.joinPc === 'awaiting') {
        if (spec.failGetEntries) {
          step('stdout: get_entries error response', (n) => {
            n.joinPc = 'failReady';
          });
        } else {
          step(`stdout: get_entries response (snapSeq=${s.eventSeq})`, (n) => {
            n.snap = clone(n.piEntries);
            n.snapSeq = n.eventSeq;
            n.joinPc = 'snapReady';
          });
        }
      }

      if (s.evIdx < spec.events.length) {
        const ev = spec.events[s.evIdx];
        step(`stdout: ${ev.type}${ev.toolCallId ? `(${ev.toolCallId})` : ev.id ? `(${ev.id})` : ev.entry ? `(${ev.entry.id})` : ''}`, (n) => {
          n.evIdx++;
          n.eventSeq++;
          if (ev.type === 'message_end') n.piEntries.push(ev.entry);
          if (n.joining !== null) {
            if (n.joinPc === 'done') n.ghost.swallowedAfterFail = true;
            n.joining.push({ seq: n.eventSeq, event: ev });
          } else {
            processLiveEvent(n, ev);
          }
        });
      }

      if (s.joinPc === 'snapReady') {
        step('joinExternalTurn: resume -> restore snap + replay post-watermark', (n) => {
          runJoinResume(n, spec, mutateBug);
        });
      }
      if (s.joinPc === 'failReady') {
        step('joinExternalTurn: catch error -> cleanup joining + cancelBufferedUi', (n) => {
          if (mutateBug !== 'joinFailDropsBufferedUiCancel') {
            for (const b of n.joining ?? []) {
              if (b.event.type === 'extension_ui_request') n.uiCancelled.push(b.event.id);
            }
          }
          if (mutateBug !== 'joinLeavesHalfStateOnFail') n.joining = null;
          n.joinPc = 'done';
        });
      }

      return out;
    },
    invariants: [
      {
        name: 'Inv_JoinNoGapOrReplay',
        check(s) {
          if (s.ghost.missingTool.length) {
            return `in-flight tool ${s.ghost.missingTool[0]} was not tracked on join`;
          }
          if (s.ghost.swallowedAfterFail) {
            return 'event swallowed by stale joining buffer after join failed';
          }
          if (spec.failGetEntries && s.joinPc === 'done') {
            if (s.joining !== null) return 'joining buffer leaked after join failure';
            if (s.active !== null) return 'half-initialized active turn left after join failure';
            if (s.waiting) return 'waiting turn leaked after join failure';
            if (s.evIdx === spec.events.length) {
              for (const ev of spec.events) {
                if (ev.type === 'extension_ui_request') {
                  const c = s.uiCancelled.filter((id) => id === ev.id).length;
                  if (c !== 1) return `buffered extension_ui_request(${ev.id}) cancelled ${c} times on join failure (expected 1)`;
                }
              }
            }
            return null;
          }
          if (s.replayFailed) {
            if (s.joining !== null) return 'joining buffer leaked after replay error';
            if (s.active !== null) return 'active turn leaked after replay error';
            if (s.waiting) return 'waiting turn leaked after replay error';
            if (s.evIdx === spec.events.length) {
              for (const ev of spec.events) {
                if (ev.type === 'extension_ui_request') {
                  const c = s.uiCancelled.filter((id) => id === ev.id).length;
                  if (c !== 1) return `un-replayed extension_ui_request(${ev.id}) cancelled ${c} times after replay error (expected 1)`;
                }
              }
            }
            return null;
          }
          if (s.joinPc !== 'done' || s.evIdx < spec.events.length) return null;

          // Every extension_ui_request must receive exactly one cancel response (even if pre-watermark or Pi settled).
          for (const ev of spec.events) {
            if (ev.type === 'extension_ui_request') {
              const c = s.uiCancelled.filter((id) => id === ev.id).length;
              if (c !== 1) return `extension_ui_request(${ev.id}) cancelled ${c} times (expected 1)`;
            }
          }

          if (!s.active) return null;

          const all = [...s.restored, ...s.delivered];
          const counts = new Map();
          for (const k of all) counts.set(k, (counts.get(k) ?? 0) + 1);
          for (const [k, c] of counts) {
            if (c > 1) return `item/event ${k} restored or replayed ${c} times`;
          }

          // For unpersisted-prefix-delta: when a1 was not yet in snap, streamed text must contain the full prefix + suffix.
          if (scenario === 'unpersisted-prefix-delta' && !s.restored.includes('assistant:a1')) {
            if (s.streamText !== 'Hello world') {
              return `unpersisted assistant stream text was ${JSON.stringify(s.streamText)}, expected "Hello world"`;
            }
          }

          if (scenario === 'hidden-notice-empty-proj' && !counts.has('hidden:hn1')) {
            return 'hidden notice start entry hn1 was skipped (empty projection anchored at entries.length)';
          }
          for (const ev of spec.events) {
            const evSeq = spec.events.indexOf(ev) + 1;
            if (ev.type === 'tool_execution_end') {
              const alreadyCompletedInSnap = s.restored.includes(`tool_result:${ev.toolCallId}`) || s.restored.includes(`answer:${ev.toolCallId}`);
              if (!alreadyCompletedInSnap && !counts.has(`tool_end:${ev.toolCallId}`)) {
                return `tool_execution_end(${ev.toolCallId}) dropped across join`;
              }
            }
            if (ev.type === 'message_update' && s.snapSeq < evSeq && !counts.has(`delta:${ev.id}`)) {
              return `post-watermark delta ${ev.id} dropped across join`;
            }
            if (ev.type === 'message_end') {
              const e = ev.entry;
              const key = e.role === 'toolResult' ? (e.toUser ? `answer:${e.toolCallId}` : `tool_result:${e.toolCallId}`) : `assistant:${e.id}`;
              if (!counts.has(key)) return `message_end ${key} dropped across join`;
            }
          }
          return null;
        },
      },
    ],
  });
}
