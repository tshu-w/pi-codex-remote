import { explore } from './bfs.mjs';
import { completedTextPhase, messageUserLoadout, toUserText } from '../../../../src/codex.mjs';
import { projectHistory } from '../../../../src/history.mjs';
import { finalAnswers, summaryAnswers, turnView } from '../../../../src/pages.mjs';

// ============================================================================
// Model `message-user-answers`: checks Inv_AnswerOnceInRecordOrder (Scenario Y)
// across live notifications, reconnect join, full view, summary view, and
// timeline entries against an independent static oracle.
//
// Scenario Y: consecutive valid `message_user` results within one turn merge
// in-place into the turn's first `message_user` itemId (`A\n\nB`), while a
// non-steer user message after `message_user` starts a new turn.
//
// Source: src/codex.mjs (toUserText, completedTextPhase, messageUserLoadout),
// src/handlers/turns.mjs (event() for assistant/toolResult/tool_execution_end,
// joinExternalTurn), src/history.mjs (projectHistory), src/protocol.mjs
// (mergeTurns), src/pages.mjs (finalAnswers, summaryAnswers, turnView),
// src/handlers/history.mjs (thread/timeline/list).
// ============================================================================

const TS = '2026-01-01T00:00:00.000Z';
const clone = (s) => JSON.parse(JSON.stringify(s));

const SCENARIOS = {
  'ab-no-steer': {
    startCapable: true,
    expectedTurns: [{ id: 'u1', answers: [['muA', 'A\n\nB']] }],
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
    // Steer explicitly mapped with { turnId: 'u1', steer: true }: stays in u1 and merges into muA.
    startCapable: true,
    expectedTurns: [{ id: 'u1', answers: [['muA', 'A\n\nB']] }],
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
  'ab-user-split': {
    // Non-steer user message u2 after message_user(A): splits into u1 (muA: A) and u2 (muB: B).
    startCapable: true,
    expectedTurns: [
      { id: 'u1', answers: [['muA', 'A']] },
      { id: 'u2', answers: [['muB', 'B']] },
    ],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'user', id: 'u2', text: 'follow-up' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a3', text: 'done' },
    ],
  },
  'parallel-ooo': {
    startCapable: true,
    expectedTurns: [{ id: 'u1', answers: [['muA', 'A\n\nB']] }],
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
    expectedTurns: [{ id: 'u1', answers: [['muA', 'A\n\nB']] }],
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
    expectedTurns: [{ id: 'u1', answers: [['muOk', 'OK']] }],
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
    expectedTurns: [{ id: 'u1', answers: [['a1:0', 'Plain final'], ['mu1', 'MU1\n\nMU2']] }],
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

// Mirrors Protocol.mergeTurns (src/protocol.mjs) including projection.answers boundary and mergedAnswer.
function projectMergedTurns(entries, steerIds, mutateBug = null) {
  const entryMappings = {};
  for (const id of steerIds) entryMappings[id] = { turnId: 'u1', itemId: id, steer: true };
  const proj = projectHistory(entries, { entryMappings });
  const merged = [];
  const mergedAnswer = new WeakMap();
  let lastMapped;
  for (const p of proj.turns) {
    const pAnswer = proj.answerItems?.get(p);
    const segAnswerIdx = pAnswer ? p.items.indexOf(pAnswer) : -1;
    const last = merged.at(-1);
    const mapped = entryMappings[p.id]?.turnId ?? p.id;
    const id = mutateBug === 'mergeIgnoresAnswerBoundary'
      ? (last ? last.id : mapped)
      : (mapped !== lastMapped ? mapped : proj.answers.has(p.id) ? p.id : last.id);
    lastMapped = mapped;
    if (last?.id === id) {
      const prevIdx = mergedAnswer.get(last);
      let nextItems;
      if (prevIdx !== undefined && segAnswerIdx >= 0) {
        nextItems = [...last.items];
        nextItems[prevIdx] = { ...nextItems[prevIdx], text: `${nextItems[prevIdx].text}\n\n${p.items[segAnswerIdx].text}` };
        for (let j = 0; j < p.items.length; j++) if (j !== segAnswerIdx) nextItems.push(p.items[j]);
      } else {
        if (segAnswerIdx >= 0) mergedAnswer.set(last, last.items.length + segAnswerIdx);
        nextItems = [...last.items, ...p.items];
      }
      Object.assign(last, { items: nextItems, status: p.status });
    } else {
      const next = { ...p, id, items: [...p.items] };
      if (segAnswerIdx >= 0) mergedAnswer.set(next, segAnswerIdx);
      merged.push(next);
    }
  }
  const lastTurn = merged.at(-1);
  const lastAnsIdx = lastTurn ? mergedAnswer.get(lastTurn) : undefined;
  return { turns: merged, lastAnswerItem: lastAnsIdx !== undefined ? lastTurn.items[lastAnsIdx] : null };
}

// Mirrors thread/timeline/list in src/handlers/history.mjs.
function timelineTurns(turns) {
  return turns.map((turn) => {
    const entries = [{ type: 'turnStarted', turn_id: turn.id }];
    for (const item of turn.items) entries.push({ type: 'item', turnId: turn.id, item });
    if (turn.status !== 'inProgress') entries.push({ type: 'turnCompleted', turn_id: turn.id, status: turn.status });
    const answers = entries
      .filter((e) => e.type === 'item' && e.item.type === 'agentMessage' && e.item.phase === 'final_answer' && e.item.text.trim())
      .map((e) => [e.item.id, e.item.text]);
    return { id: turn.id, answers };
  });
}

function curLiveTurn(n) {
  return n.liveTurns.at(-1);
}

function recordLiveMessageUser(n, id, text, mutateBug) {
  const cur = curLiveTurn(n);
  if (mutateBug === 'separateFinalAnswerIds') {
    cur.answers.push({ id, text });
    return;
  }
  if (mutateBug === 'duplicateCumulativeIds') {
    const prev = cur.answerIdx !== null ? cur.answers[cur.answerIdx].text : null;
    const merged = prev !== null ? `${prev}\n\n${text}` : text;
    cur.answerIdx = cur.answers.length;
    cur.answers.push({ id, text: merged });
    return;
  }
  if (cur.answerIdx !== null) {
    cur.answers[cur.answerIdx].text = `${cur.answers[cur.answerIdx].text}\n\n${text}`;
  } else {
    cur.answerIdx = cur.answers.length;
    cur.answers.push({ id, text });
  }
}

function applyStep(n, st, mutateBug) {
  if (st.type === 'user') {
    appendEntry(n.entries, st.id, { role: 'user', content: st.text });
    // Non-steer user message starts a new turn when no turn exists or current turn answered.
    const cur = curLiveTurn(n);
    if (!cur || cur.answerIdx !== null) {
      n.liveTurns.push({ id: st.id, answers: [], answerIdx: null });
    }
    return;
  }
  if (st.type === 'steer') {
    appendEntry(n.entries, st.id, { role: 'user', content: st.text });
    n.steers.push(st.id);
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
        recordLiveMessageUser(n, st.id, t, mutateBug);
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
        recordLiveMessageUser(n, st.callId, t, mutateBug);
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
      curLiveTurn(n).answers.push({ id: `${st.id}:0`, text: st.text });
    }
    return;
  }
  if (st.type === 'join') {
    const { turns, lastAnswerItem } = projectMergedTurns(n.entries, n.steers, mutateBug);
    const turn = turns.at(-1);
    const restored = (turn?.items ?? [])
      .filter((i) => i.type === 'agentMessage' && i.phase === 'final_answer' && i.text.trim())
      .map((i) => ({ id: i.id, text: i.text }));
    n.joined = true;
    n.joinRestored = restored.map((i) => [i.id, i.text]);
    const idx = lastAnswerItem ? restored.findIndex((i) => i.id === lastAnswerItem.id) : -1;
    n.liveTurns = turns.map((t, ti) => ti === turns.length - 1
      ? { id: t.id, answers: restored, answerIdx: idx >= 0 ? idx : null }
      : { id: t.id, answers: finalAnswers(t.items).map((i) => ({ id: i.id, text: i.text })), answerIdx: null });
    const loadout = messageUserLoadout(n.entries.map((e) => e.message));
    n.capable = loadout.capable;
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
      joined: false,
      joinRestored: null,
      liveTurns: [],
      liveToolCards: [],
    },
    serialize: (s) => JSON.stringify({ pc: s.pc, pendingExec: s.pendingExec, liveTurns: s.liveTurns, liveToolCards: s.liveToolCards, joined: s.joined }),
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
          if (s.joined && spec.expectedAtJoin && JSON.stringify(s.joinRestored) !== JSON.stringify(spec.expectedAtJoin)) {
            return `join restored ${JSON.stringify(s.joinRestored)} != expected ${JSON.stringify(spec.expectedAtJoin)}`;
          }
          if (s.pc < spec.steps.length) return null;

          const { turns } = projectMergedTurns(s.entries, s.steers, mutateBug);
          if (!turns.length) return 'projected turns missing';

          const expected = JSON.stringify(spec.expectedTurns);
          const live = JSON.stringify(s.liveTurns.map((t) => ({ id: t.id, answers: t.answers.map((a) => [a.id, a.text]) })));
          const full = JSON.stringify(turns.map((t) => ({ id: t.id, answers: finalAnswers(turnView(t, 'full').items).map((i) => [i.id, i.text]) })));
          const summary = JSON.stringify(turns.map((t) => {
            const view = mutateBug === 'summaryOnlyLastAnswer'
              ? { ...t, itemsView: 'summary', items: [t.items.find((i) => i.type === 'userMessage'), t.items.findLast((i) => i.type === 'agentMessage')].filter(Boolean) }
              : turnView(t, 'summary');
            return { id: t.id, answers: summaryAnswers(view.items).map((i) => [i.id, i.text]) };
          }));
          const timeline = JSON.stringify(timelineTurns(turns));

          if (live !== expected) return `live answers ${live} != static expected ${expected}`;
          if (full !== expected) return `full answers ${full} != static expected ${expected}`;
          if (summary !== expected) return `summary answers ${summary} != static expected ${expected}`;
          if (timeline !== expected) return `timeline answers ${timeline} != static expected ${expected}`;

          const allLiveAnswers = s.liveTurns.flatMap((t) => t.answers);
          const allFullItems = turns.flatMap((t) => turnView(t, 'full').items);
          for (const id of spec.expectedInvalid) {
            if (allLiveAnswers.some((a) => a.id === id) || finalAnswers(allFullItems).some((a) => a.id === id)) {
              return `invalid message_user ${id} leaked into final_answer`;
            }
            if (!s.liveToolCards.some((c) => c.id === id) || !allFullItems.some((i) => i.id === id && i.type === 'dynamicToolCall')) {
              return `invalid message_user ${id} missing tool card`;
            }
          }
          return null;
        },
      },
    ],
  });
}
