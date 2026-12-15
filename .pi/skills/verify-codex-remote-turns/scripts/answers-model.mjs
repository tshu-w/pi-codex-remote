import { explore } from './bfs.mjs';
import { completedTextPhase, messageUserLoadout, toUserText } from '../../../../src/codex.mjs';
import { projectHistory } from '../../../../src/history.mjs';
import { finalAnswers, summaryAnswers, turnView } from '../../../../src/pages.mjs';

// ============================================================================
// Model `message-user-answers`: checks Inv_AnswerOnceInRecordOrder across live
// notifications, reconnect join, full view, summary view, and timeline entries
// against an independent static oracle (never reusing toUserText() for expected).
//
// Source: src/codex.mjs (toUserText, completedTextPhase, messageUserLoadout),
// src/handlers/turns.mjs (event() for assistant/toolResult/tool_execution_end,
// joinExternalTurn), src/history.mjs (projectHistory), src/pages.mjs (finalAnswers,
// summaryAnswers, turnView), src/handlers/history.mjs (thread/timeline/list).
// ============================================================================

const TS = '2026-01-01T00:00:00.000Z';
const clone = (s) => JSON.parse(JSON.stringify(s));

const SCENARIOS = {
  'ab-no-steer': {
    startCapable: true,
    expectedFinal: [['muA', 'A'], ['muB', 'B']],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a3', text: 'internal done' },
    ],
  },
  'ab-steer-stop': {
    startCapable: true,
    expectedFinal: [['muA', 'A'], ['muB', 'B']],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'assistant_stop', id: 'a2', text: 'after A' },
      { type: 'steer', id: 'u2', text: 'more' },
      { type: 'assistant_calls', id: 'a3', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a4', text: 'after B' },
    ],
  },
  'parallel-ooo': {
    startCapable: true,
    expectedFinal: [['muA', 'A'], ['muB', 'B']],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }, { id: 'muB', text: 'B' }] },
      { type: 'parallel_exec', calls: [{ id: 'muA', text: 'A' }, { id: 'muB', text: 'B' }] },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a2', text: 'done' },
    ],
  },
  'join-between-ab': {
    startCapable: true,
    expectedAtJoin: [['muA', 'A']],
    expectedFinal: [['muA', 'A'], ['muB', 'B']],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'join' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a3', text: 'done' },
    ],
  },
  'invalid-results': {
    startCapable: true,
    expectedFinal: [['muOk', 'OK']],
    expectedInvalid: ['muErr', 'muNum', 'muWs'],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muErr', text: 'err' }, { id: 'muNum', text: 123 }, { id: 'muWs', text: '  \n ' }, { id: 'muOk', text: 'OK' }] },
      { type: 'tool_result', id: 'r1', callId: 'muErr', text: 'err', isError: true },
      { type: 'tool_result', id: 'r2', callId: 'muNum', text: 123 },
      { type: 'tool_result', id: 'r3', callId: 'muWs', text: '  \n ' },
      { type: 'tool_result', id: 'r4', callId: 'muOk', text: 'OK' },
      { type: 'assistant_stop', id: 'a2', text: 'done' },
    ],
  },
  'mixed-final': {
    startCapable: false,
    expectedFinal: [['a1:0', 'Plain final'], ['mu1', 'MU1'], ['mu2', 'MU2']],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_stop', id: 'a1', text: 'Plain final' },
      { type: 'steer', id: 'u2', text: 'now use message_user' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'mu1', text: 'MU1' }] },
      { type: 'exec_end', id: 'mu1', text: 'MU1' },
      { type: 'tool_result', id: 'r1', callId: 'mu1', text: 'MU1' },
      { type: 'assistant_calls', id: 'a3', calls: [{ id: 'mu2', text: 'MU2' }] },
      { type: 'exec_end', id: 'mu2', text: 'MU2' },
      { type: 'tool_result', id: 'r2', callId: 'mu2', text: 'MU2' },
      { type: 'assistant_stop', id: 'a4', text: 'trailing commentary' },
    ],
  },
};

function makeEntries(startCapable) {
  const entries = [];
  if (startCapable) {
    entries.push({ id: 'sys0', parentId: null, type: 'message', timestamp: TS, message: { role: 'system', toolsAdded: [{ name: 'message_user' }] } });
  }
  return entries;
}

function appendEntry(entries, id, message) {
  const parentId = entries.at(-1)?.id ?? null;
  entries.push({ id, parentId, type: 'message', timestamp: TS, message });
}

function validText(text, isError, mutateBug) {
  if (mutateBug === 'allowWhitespaceAnswer') {
    return !isError && typeof text === 'string' ? text : undefined;
  }
  return toUserText('message_user', { toUser: { text } }, isError);
}

function projectSingleTurn(entries, steerIds) {
  const entryMappings = {};
  for (const id of steerIds) entryMappings[id] = { turnId: 'u1', itemId: id, steer: true };
  const proj = projectHistory(entries, { entryMappings });
  let merged = null;
  for (const p of proj.turns) {
    const mapped = entryMappings[p.id]?.turnId ?? p.id;
    if (merged && merged.id === mapped) merged = { ...merged, items: [...merged.items, ...p.items], status: p.status };
    else merged = { ...p, id: mapped, items: [...p.items] };
  }
  return merged;
}

// Mirrors thread/timeline/list in src/handlers/history.mjs.
function timelineItems(turn) {
  const entries = [{ type: 'turnStarted', turn_id: turn.id }];
  for (const item of turn.items) entries.push({ type: 'item', turnId: turn.id, item });
  if (turn.status !== 'inProgress') entries.push({ type: 'turnCompleted', turn_id: turn.id, status: turn.status });
  return entries
    .filter((e) => e.type === 'item' && e.item.type === 'agentMessage' && e.item.phase === 'final_answer' && e.item.text.trim())
    .map((e) => [e.item.id, e.item.text]);
}

function applyStep(n, st, mutateBug) {
  if (st.type === 'user' || st.type === 'steer') {
    appendEntry(n.entries, st.id, { role: 'user', content: st.text });
    if (st.type === 'steer') n.steers.push(st.id);
    return;
  }
  if (st.type === 'assistant_calls') {
    const content = st.calls.map((c) => ({ type: 'toolCall', id: c.id, name: 'message_user', arguments: { text: c.text } }));
    appendEntry(n.entries, st.id, { role: 'assistant', stopReason: 'toolUse', content });
    return;
  }
  if (st.type === 'exec_end') {
    if (mutateBug === 'orderByExecEnd') {
      const t = validText(st.text, st.isError, mutateBug);
      if (t !== undefined) {
        const out = mutateBug === 'cumulativePrefix' && n.told !== null ? `${n.told}\n\n${t}` : t;
        n.told = out;
        n.liveAnswers.push({ id: st.id, text: out });
        n.capable = true;
      }
    }
    return;
  }
  if (st.type === 'tool_result') {
    const msg = {
      role: 'toolResult',
      toolCallId: st.callId,
      toolName: 'message_user',
      isError: Boolean(st.isError),
      details: { toUser: { text: st.text } },
      content: [{ type: 'text', text: String(st.text) }],
    };
    appendEntry(n.entries, st.id, msg);
    const t = validText(st.text, st.isError, mutateBug);
    if (t !== undefined) {
      if (mutateBug !== 'orderByExecEnd') {
        const out = mutateBug === 'cumulativePrefix' && n.told !== null ? `${n.told}\n\n${t}` : t;
        n.told = out;
        n.liveAnswers.push({ id: st.callId, text: out });
      }
      n.capable = true;
    } else {
      n.liveToolCards.push({ id: st.callId, isError: Boolean(st.isError) });
    }
    return;
  }
  if (st.type === 'assistant_stop') {
    const msg = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: st.text }] };
    appendEntry(n.entries, st.id, msg);
    const phase = n.capable ? 'commentary' : completedTextPhase(msg, 0, 0);
    if (phase === 'final_answer' && st.text.trim()) {
      n.liveAnswers.push({ id: `${st.id}:0`, text: st.text });
    }
    return;
  }
  if (st.type === 'join') {
    // Reconnect join restores prior final_answer items from projected history (turns.mjs:joinExternalTurn).
    const turn = projectSingleTurn(n.entries, n.steers);
    const restored = (turn?.items ?? [])
      .filter((i) => i.type === 'agentMessage' && i.phase === 'final_answer' && i.text.trim())
      .map((i) => ({ id: i.id, text: i.text }));
    n.joined = true;
    n.joinRestored = restored.map((i) => [i.id, i.text]);
    n.liveAnswers = restored;
    const loadout = messageUserLoadout(n.entries.map((e) => e.message));
    n.capable = loadout.capable;
    n.told = null;
  }
}

export function runAnswersModel({ scenario = 'ab-no-steer', mutateBug = null } = {}) {
  const spec = SCENARIOS[scenario];
  return explore({
    name: `message-user-answers [${scenario}]${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: {
      pc: 0,
      pendingExec: null,
      entries: makeEntries(spec.startCapable),
      steers: [],
      capable: spec.startCapable,
      told: null,
      joined: false,
      joinRestored: null,
      liveAnswers: [],
      liveToolCards: [],
    },
    serialize: (s) => JSON.stringify({ pc: s.pc, pendingExec: s.pendingExec, liveAnswers: s.liveAnswers, liveToolCards: s.liveToolCards, joined: s.joined }),
    transitions(s) {
      if (s.pc >= spec.steps.length) return [];
      const out = [];
      const step = (action, fn) => {
        const n = clone(s);
        fn(n);
        out.push({ action, nextState: n });
      };
      const cur = spec.steps[s.pc];
      if (cur.type === 'parallel_exec') {
        const rem = s.pendingExec ?? cur.calls;
        for (let i = 0; i < rem.length; i++) {
          const c = rem[i];
          step(`tool_execution_end(${c.id})`, (n) => {
            applyStep(n, { type: 'exec_end', ...c }, mutateBug);
            const nextRem = rem.filter((_, idx) => idx !== i);
            if (nextRem.length === 0) { n.pendingExec = null; n.pc++; }
            else n.pendingExec = nextRem;
          });
        }
        return out;
      }
      step(`${cur.type}${cur.id ? `(${cur.id})` : ''}`, (n) => {
        applyStep(n, cur, mutateBug);
        n.pc++;
      });
      return out;
    },
    invariants: [
      {
        name: 'Inv_AnswerOnceInRecordOrder',
        check(s) {
          if (s.pendingExec !== null) return null;
          // At join checkpoint, verify joinExternalTurn restored the exact independent oracle.
          if (s.joined && spec.expectedAtJoin && JSON.stringify(s.joinRestored) !== JSON.stringify(spec.expectedAtJoin)) {
            return `join restored ${JSON.stringify(s.joinRestored)} != expected ${JSON.stringify(spec.expectedAtJoin)}`;
          }
          // At completion of scenario, verify live, full, summary, and timeline all match the independent static oracle.
          if (s.pc < spec.steps.length) return null;

          const turn = projectSingleTurn(s.entries, s.steers);
          if (!turn) return 'projected turn missing';
          const full = turnView(turn, 'full');
          const summary = mutateBug === 'summaryOnlyLastAnswer'
            ? { ...turn, itemsView: 'summary', items: [turn.items.find((i) => i.type === 'userMessage'), turn.items.findLast((i) => i.type === 'agentMessage')].filter(Boolean) }
            : turnView(turn, 'summary');

          const expected = JSON.stringify(spec.expectedFinal);
          const fmt = (arr) => JSON.stringify(arr.map((i) => [i.id, i.text]));
          const fullAns = finalAnswers(full.items);
          const sumAns = summaryAnswers(summary.items);
          const tlAns = JSON.stringify(timelineItems(turn));

          if (fmt(s.liveAnswers) !== expected) {
            return `live answers ${fmt(s.liveAnswers)} != static expected ${expected}`;
          }
          if (fmt(fullAns) !== expected) {
            return `full answers ${fmt(fullAns)} != static expected ${expected}`;
          }
          if (fmt(sumAns) !== expected) {
            return `summary answers ${fmt(sumAns)} != static expected ${expected}`;
          }
          if (tlAns !== expected) {
            return `timeline answers ${tlAns} != static expected ${expected}`;
          }
          for (const id of spec.expectedInvalid) {
            if (s.liveAnswers.some((a) => a.id === id) || fullAns.some((a) => a.id === id)) {
              return `invalid message_user ${id} leaked into final_answer`;
            }
            if (!s.liveToolCards.some((c) => c.id === id) || !full.items.some((i) => i.id === id && i.type === 'dynamicToolCall')) {
              return `invalid message_user ${id} missing tool card`;
            }
          }
          return null;
        },
      },
    ],
  });
}
