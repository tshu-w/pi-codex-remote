import { explore } from './bfs.mjs';
import { answerText, completedTextPhase, messageUserLoadout, toUserText } from '../../../../src/codex.mjs';
import { projectHistory } from '../../../../src/history.mjs';
import { finalAnswers, summaryAnswers, turnView } from '../../../../src/pages.mjs';
import { Protocol } from '../../../../src/protocol.mjs';

// ============================================================================
// Model `message-user-answers`: checks Inv_AnswerOnceInRecordOrder (Scenario Y)
// across live notifications, reconnect join, full view, summary view, and
// timeline entries against an independent static oracle.
//
// Scenario Y: consecutive valid `message_user` results within one turn merge
// in-place into the first `message_user` itemId since the last user message
// (`A\n\nB`); a steered user message in the same turn ends that merge, so
// answers to it start a new item after it; a non-steer user message after
// `message_user` starts a new turn, and so does a steer Pi takes after it
// (d5eb8a3). A visual (`visualize`) joins the answer without answering, so
// input after it stays in the turn. Each turn's item order (user messages and
// final answers) is checked too, as Codex shows items in the order they start.
//
// Inv_AnswersUnfolded: the App shows only a turn's last final answer outside
// its drawer, so no message_user answer may be followed, in its turn, by a
// user message and another answer.
//
// Source: src/codex.mjs (toUserText, completedTextPhase, messageUserLoadout),
// src/handlers/turns.mjs (event() for assistant/toolResult/tool_execution_end,
// joinExternalTurn), src/history.mjs (projectHistory), src/protocol.mjs
// (mergeTurns), src/pages.mjs (finalAnswers, summaryAnswers, turnView),
// src/handlers/history.mjs (thread/timeline/list).
// ============================================================================

const TS = '2026-01-01T00:00:00.000Z';
const VIS = '::codex-inline-vis{file="chart.html"}';
const clone = (s) => JSON.parse(JSON.stringify(s));

const SCENARIOS = {
  'ab-no-steer': {
    startCapable: true,
    expectedTurns: [{ id: 'u1', answers: [['muA', 'A\n\nB']], order: ['u1', 'muA'] }],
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
    // A steer Pi takes after message_user(A) and a closing stop stays in u1; the message after it opens the next turn.
    startCapable: true,
    expectedTurns: [
      { id: 'u1', answers: [['muA', 'A']], order: ['u1', 'muA', 'u2'] },
      { id: 'a3', answers: [['muB', 'B']], order: ['muB'] },
    ],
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
      { id: 'u1', answers: [['muA', 'A']], order: ['u1', 'muA'] },
      { id: 'u2', answers: [['muB', 'B']], order: ['u2', 'muB'] },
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
  'ab-steer-midturn': {
    // Steer Pi takes mid-run (between tool calls, no stop) after message_user(A): it stays in u1, and the message after it
    // opens the next turn, where the answers to it (B, C) merge with each other, never into muA.
    startCapable: true,
    expectedTurns: [
      { id: 'u1', answers: [['muA', 'A']], order: ['u1', 'muA', 'u2'] },
      { id: 'a2', answers: [['muB', 'B\n\nC']], order: ['muB'] },
    ],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'steer', id: 'u2', text: 'Agent Team' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_calls', id: 'a3', calls: [{ id: 'muC', text: 'C' }] },
      { type: 'exec_end', id: 'muC', text: 'C' },
      { type: 'tool_result', id: 'rC', callId: 'muC', text: 'C' },
      { type: 'assistant_stop', id: 'a4', text: 'done' },
    ],
  },
  'join-after-steer': {
    // Remote joins after Pi took the steer, which stays in u1: what Pi says next still opens the next turn, and muA is not
    // its merge target.
    startCapable: true,
    expectedAtJoin: [['muA', 'A']],
    expectedTurns: [
      { id: 'u1', answers: [['muA', 'A']], order: ['u1', 'muA', 'u2'] },
      { id: 'a2', answers: [['muB', 'B']], order: ['muB'] },
    ],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'steer', id: 'u2', text: 'more' },
      { type: 'join' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a3', text: 'done' },
    ],
  },
  'steer-then-user': {
    // The steer after message_user(A) stays in u1, which answered: an ordinary user message after it starts the next turn.
    startCapable: true,
    expectedTurns: [
      { id: 'u1', answers: [['muA', 'A']], order: ['u1', 'muA', 'u2'] },
      { id: 'u3', answers: [['muC', 'C']], order: ['u3', 'muC'] },
    ],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'steer', id: 'u2', text: 'more' },
      { type: 'user', id: 'u3', text: 'other' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muC', text: 'C' }] },
      { type: 'exec_end', id: 'muC', text: 'C' },
      { type: 'tool_result', id: 'rC', callId: 'muC', text: 'C' },
      { type: 'assistant_stop', id: 'a3', text: 'done' },
    ],
  },
  'steer-stop-then-user': {
    // As steer-then-user, but Pi stopped before taking the steer.
    startCapable: true,
    expectedTurns: [
      { id: 'u1', answers: [['muA', 'A']], order: ['u1', 'muA', 'u2'] },
      { id: 'u3', answers: [['muC', 'C']], order: ['u3', 'muC'] },
    ],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'muA', text: 'A' }] },
      { type: 'exec_end', id: 'muA', text: 'A' },
      { type: 'tool_result', id: 'rA', callId: 'muA', text: 'A' },
      { type: 'assistant_stop', id: 'a2', text: 'after A' },
      { type: 'steer', id: 'u2', text: 'more' },
      { type: 'user', id: 'u3', text: 'other' },
      { type: 'assistant_calls', id: 'a3', calls: [{ id: 'muC', text: 'C' }] },
      { type: 'exec_end', id: 'muC', text: 'C' },
      { type: 'tool_result', id: 'rC', callId: 'muC', text: 'C' },
      { type: 'assistant_stop', id: 'a4', text: 'done' },
    ],
  },
  'visual-steer-midturn': {
    // A visual joins the answer without answering: a steer after it stays in the turn and ends the merge target, so the
    // answer to it follows it in its own item.
    startCapable: true,
    expectedTurns: [{ id: 'u1', answers: [['v1', VIS], ['muB', 'B']], order: ['u1', 'v1', 'u2', 'muB'] }],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'v1', tool: 'visualize', name: 'chart' }] },
      { type: 'tool_result', id: 'rV', callId: 'v1', tool: 'visualize', name: 'chart' },
      { type: 'steer', id: 'u2', text: 'more' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a3', text: 'done' },
    ],
  },
  'visual-join-after-steer': {
    // As visual-steer-midturn, with Remote joining after Pi took the steer: the visual is not the merge target.
    startCapable: true,
    expectedAtJoin: [['v1', VIS]],
    expectedTurns: [{ id: 'u1', answers: [['v1', VIS], ['muB', 'B']], order: ['u1', 'v1', 'u2', 'muB'] }],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'v1', tool: 'visualize', name: 'chart' }] },
      { type: 'tool_result', id: 'rV', callId: 'v1', tool: 'visualize', name: 'chart' },
      { type: 'steer', id: 'u2', text: 'more' },
      { type: 'join' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muB', text: 'B' }] },
      { type: 'exec_end', id: 'muB', text: 'B' },
      { type: 'tool_result', id: 'rB', callId: 'muB', text: 'B' },
      { type: 'assistant_stop', id: 'a3', text: 'done' },
    ],
  },
  'visual-then-user': {
    // An ordinary user message after a visual alone stays in the turn, which has not answered.
    startCapable: true,
    expectedTurns: [{ id: 'u1', answers: [['v1', VIS], ['muC', 'C']], order: ['u1', 'v1', 'u2', 'muC'] }],
    expectedInvalid: [],
    steps: [
      { type: 'user', id: 'u1', text: 'go' },
      { type: 'assistant_calls', id: 'a1', calls: [{ id: 'v1', tool: 'visualize', name: 'chart' }] },
      { type: 'tool_result', id: 'rV', callId: 'v1', tool: 'visualize', name: 'chart' },
      { type: 'user', id: 'u2', text: 'other' },
      { type: 'assistant_calls', id: 'a2', calls: [{ id: 'muC', text: 'C' }] },
      { type: 'exec_end', id: 'muC', text: 'C' },
      { type: 'tool_result', id: 'rC', callId: 'muC', text: 'C' },
      { type: 'assistant_stop', id: 'a3', text: 'done' },
    ],
  },
  'parallel-ooo': {
    startCapable: true,
    expectedTurns: [{ id: 'u1', answers: [['muA', 'A\n\nB']], order: ['u1', 'muA'] }],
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
    expectedTurns: [{ id: 'u1', answers: [['muA', 'A\n\nB']], order: ['u1', 'muA'] }],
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
    expectedTurns: [{ id: 'u1', answers: [['muOk', 'OK']], order: ['u1', 'muOk'] }],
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
    expectedTurns: [{ id: 'u1', answers: [['a1:0', 'Plain final'], ['mu1', 'MU1\n\nMU2']], order: ['u1', 'a1:0', 'u2', 'mu1'] }],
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
      { type: 'assistant_stop', id: 'a4', text: 'trailing internal text' },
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

// Mirrors Protocol.mergeTurns (src/protocol.mjs): projection.answers boundary, and `openAnswer`, the message_user answer
// that later answers extend until a user message (`projection.answerItems` holds each answer projectHistory built).
function projectMergedTurns(entries, maps, mutateBug = null) {
  const entryMappings = mappingsOf(maps);
  const proj = projectHistory(entries, { entryMappings });
  const merged = [];
  const openAnswer = new WeakMap(), answerIds = new Set(), toldIds = new Set();
  let lastMapped;
  for (const p of proj.turns) {
    const last = merged.at(-1);
    const mapped = entryMappings[p.id]?.turnId ?? p.id;
    const id = mutateBug === 'mergeIgnoresAnswerBoundary'
      ? (last ? last.id : mapped)
      : (mapped !== lastMapped ? mapped : proj.answers.has(p.id) ? p.id : last.id);
    lastMapped = mapped;
    const into = last?.id === id ? last : undefined, nextItems = into ? [...last.items] : [];
    let open = into && openAnswer.get(last);
    for (const item of p.items) {
      if (item.type === 'userMessage') { if (mutateBug !== 'mergeAcrossUser') open = undefined; }
      else if (proj.answerItems?.has(item)) {
        answerIds.add(item.id);
        if (proj.toldItems?.has(item)) toldIds.add(item.id);
        if (open !== undefined) { nextItems[open] = { ...nextItems[open], text: `${nextItems[open].text}\n\n${item.text}` }; continue; }
        open = nextItems.length;
      }
      nextItems.push(item);
    }
    if (into) Object.assign(last, { items: nextItems, status: p.status });
    else merged.push({ ...p, id, items: nextItems });
    openAnswer.set(merged.at(-1), open);
  }
  const lastTurn = merged.at(-1);
  const lastAnsIdx = lastTurn ? openAnswer.get(lastTurn) : undefined;
  return { turns: merged, lastAnswerItem: lastAnsIdx !== undefined ? lastTurn.items[lastAnsIdx] : null, answerIds, toldIds };
}

// The entry mappings recordUsers() writes: a steer's, and a user message's that stays in a turn it did not start.
function mappingsOf(maps) {
  return Object.fromEntries(maps.map(({ id, turnId, steer }) => [id, { turnId, itemId: id, ...(steer ? { steer: true } : {}) }]));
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
    return { id: turn.id, answers, order: shownOrder(entries.filter((e) => e.type === 'item').map((e) => e.item)) };
  });
}

// User messages and final answers in the order a turn shows them.
function shownOrder(items) {
  return items.filter((i) => i.type === 'userMessage' || (i.type === 'agentMessage' && i.phase === 'final_answer' && i.text.trim())).map((i) => i.id);
}

function curLiveTurn(n) {
  return n.liveTurns.at(-1);
}

function recordLiveMessageUser(n, id, text, mutateBug, said = true) {
  const cur = curLiveTurn(n);
  if (said) cur.hasAnswer = true;
  if (mutateBug === 'separateFinalAnswerIds') {
    cur.answers.push({ id, text });
    cur.order.push(id);
    return;
  }
  if (mutateBug === 'duplicateCumulativeIds') {
    const prev = cur.answerIdx !== null ? cur.answers[cur.answerIdx].text : null;
    const merged = prev !== null ? `${prev}\n\n${text}` : text;
    cur.answerIdx = cur.answers.length;
    cur.answers.push({ id, text: merged });
    cur.order.push(id);
    return;
  }
  if (cur.answerIdx !== null) {
    cur.answers[cur.answerIdx].text = `${cur.answers[cur.answerIdx].text}\n\n${text}`;
  } else {
    cur.answerIdx = cur.answers.length;
    cur.answers.push({ id, text });
    cur.order.push(id);
  }
}

// nextTurn() at the message Pi starts after such a steer: the next turn, named after that message. History opens it there
// without the mapping reconcileEntries writes later, as a join before then reads it.
function opening(n, id) {
  if (!n.opensNext) return;
  n.opensNext = false;
  n.liveTurns.push({ id, answers: [], answerIdx: null, order: [], hasAnswer: false });
}

function applyStep(n, st, mutateBug) {
  if (st.type === 'user') {
    appendEntry(n.entries, st.id, { role: 'user', content: st.text });
    // Non-steer user message starts a new turn when no turn exists or current turn answered (active.hasAnswer), even
    // when a steer since ended its merge target.
    const cur = curLiveTurn(n);
    n.opensNext = false;
    if (!cur || (mutateBug === 'userSplitUsesAnswerTarget' ? cur.answerIdx !== null : cur.hasAnswer)) {
      n.liveTurns.push({ id: st.id, answers: [], answerIdx: null, order: [], hasAnswer: false });
    } else n.maps.push({ id: st.id, turnId: cur.id });
    // event(): a user message ends the answer later message_user results extend (active.answerItem = undefined).
    curLiveTurn(n).answerIdx = null;
    curLiveTurn(n).order.push(st.id);
    return;
  }
  if (st.type === 'steer') {
    appendEntry(n.entries, st.id, { role: 'user', content: st.text });
    // event(): a steer stays in its turn; taken after message_user answered, what Pi says next opens the next turn.
    // (d5eb8a3 started the next turn with the steer itself.)
    const next = curLiveTurn(n).hasAnswer && mutateBug === 'steerAfterAnswerStartsNextTurn';
    if (next) n.liveTurns.push({ id: st.id, answers: [], answerIdx: null, order: [], hasAnswer: false });
    else if (curLiveTurn(n).hasAnswer && mutateBug !== 'steerAfterAnswerStaysInTurn') n.opensNext = true;
    const cur = curLiveTurn(n);
    n.maps.push({ id: st.id, turnId: cur.id, steer: true });
    if (mutateBug !== 'steerKeepsAnswerTarget') cur.answerIdx = null;
    cur.order.push(st.id);
    return;
  }
  if (st.type === 'assistant_calls' || st.type === 'assistant_stop') opening(n, st.id);
  if (st.type === 'assistant_calls') {
    const content = st.calls.map((c) => ({ type: 'toolCall', id: c.id, name: c.tool ?? 'message_user', arguments: c.tool === 'visualize' ? { name: c.name } : { text: c.text } }));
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
  if (st.type === 'tool_result' && st.tool === 'visualize') {
    const msg = { role: 'toolResult', toolCallId: st.callId, toolName: 'visualize', isError: false, details: { name: st.name }, content: [{ type: 'text', text: 'Saved.' }] };
    appendEntry(n.entries, st.id, msg);
    recordLiveMessageUser(n, st.callId, answerText('visualize', msg.details, false), mutateBug, toUserText('visualize', msg.details, false) !== undefined);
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
    if (!n.capable && completedTextPhase(msg, 0, 0) === 'final_answer' && st.text.trim()) {
      curLiveTurn(n).answers.push({ id: `${st.id}:0`, text: st.text });
      curLiveTurn(n).order.push(`${st.id}:0`);
    }
    return;
  }
  if (st.type === 'join') {
    const { turns, lastAnswerItem, toldIds } = projectMergedTurns(n.entries, n.maps, mutateBug);
    const turn = turns.at(-1);
    const restored = (turn?.items ?? [])
      .filter((i) => i.type === 'agentMessage' && i.phase === 'final_answer' && i.text.trim())
      .map((i) => ({ id: i.id, text: i.text }));
    n.joined = true;
    n.joinRestored = restored.map((i) => [i.id, i.text]);
    // joinExternalTurn: the merge target is the last message_user answer with no user message after it.
    const target = mutateBug === 'joinKeepsAnswerTarget'
      ? turn?.items.findLast((i) => i.type === 'agentMessage' && i.phase === 'final_answer')
      : lastAnswerItem;
    const idx = target ? restored.findIndex((i) => i.id === target.id) : -1;
    n.liveTurns = turns.map((t, ti) => ti === turns.length - 1
      ? { id: t.id, answers: restored, answerIdx: idx >= 0 ? idx : null, order: shownOrder(t.items), hasAnswer: restored.some((i) => toldIds.has(i.id)) }
      : { id: t.id, answers: finalAnswers(t.items).map((i) => ({ id: i.id, text: i.text })), answerIdx: null, order: shownOrder(t.items) });
    const loadout = messageUserLoadout(n.entries.map((e) => e.message));
    n.capable = loadout.capable;
    // joinExternalTurn: a steer last in its turn, after message_user answered, still waits for what opens the next.
    const lastItem = turn?.items.at(-1);
    n.opensNext = Boolean(lastItem?.type === 'userMessage' && n.liveTurns.at(-1).hasAnswer && n.maps.some((m) => m.id === lastItem.id && m.steer));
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
      maps: [],
      capable: spec.startCapable,
      joined: false,
      joinRestored: null,
      liveTurns: [],
      liveToolCards: [],
    },
    serialize: (s) => JSON.stringify({ pc: s.pc, pendingExec: s.pendingExec, liveTurns: s.liveTurns, liveToolCards: s.liveToolCards, joined: s.joined, opensNext: s.opensNext }),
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
        name: 'Inv_AnswersUnfolded',
        check(s) {
          if (s.pendingExec !== null) return null;
          // What message_user said (its ID is its call's), as against a visual alone or plain text.
          const spoken = (id) => id.startsWith('mu');
          const folds = (order) => {
            const first = order.findIndex(spoken);
            const user = order.findIndex((id, i) => i > first && id.startsWith('u'));
            return first >= 0 && user >= 0 && order.slice(user + 1).some((id) => !id.startsWith('u'));
          };
          const views = [['live', s.liveTurns.map((t) => [t.id, t.order])]];
          if (s.pc >= spec.steps.length) {
            const { turns } = projectMergedTurns(s.entries, s.maps, mutateBug);
            views.push(['full', turns.map((t) => [t.id, shownOrder(turnView(t, 'full').items)])], ['timeline', timelineTurns(turns).map((t) => [t.id, t.order])]);
          }
          for (const [view, list] of views) {
            for (const [id, order] of list) if (folds(order)) return `${view}: turn ${id} shows ${order.join(', ')}, so the App folds the message_user answer before the user message away`;
          }
          return null;
        },
      },
      {
        name: 'Inv_AnswerOnceInRecordOrder',
        check(s) {
          if (s.pendingExec !== null) return null;
          if (s.joined && spec.expectedAtJoin && JSON.stringify(s.joinRestored) !== JSON.stringify(spec.expectedAtJoin)) {
            return `join restored ${JSON.stringify(s.joinRestored)} != expected ${JSON.stringify(spec.expectedAtJoin)}`;
          }
          if (s.pc < spec.steps.length) return null;

          const { turns } = projectMergedTurns(s.entries, s.maps, mutateBug);
          if (!turns.length) return 'projected turns missing';
          if (!mutateBug) {
            // The mirror must match the real Protocol.mergeTurns, so the oracle checks production code.
            const entryMappings = mappingsOf(s.maps);
            const real = Protocol.prototype.mergeTurns.call({ meta: { entries: entryMappings } }, projectHistory(s.entries, { entryMappings }));
            if (JSON.stringify(real) !== JSON.stringify(turns)) return `mirror mergeTurns ${JSON.stringify(turns)} != Protocol.mergeTurns ${JSON.stringify(real)}`;
          }

          const expected = JSON.stringify(spec.expectedTurns);
          const live = JSON.stringify(s.liveTurns.map((t) => ({ id: t.id, answers: t.answers.map((a) => [a.id, a.text]), order: t.order })));
          const full = JSON.stringify(turns.map((t) => {
            const items = turnView(t, 'full').items;
            return { id: t.id, answers: finalAnswers(items).map((i) => [i.id, i.text]), order: shownOrder(items) };
          }));
          const summary = JSON.stringify(turns.map((t) => {
            const view = mutateBug === 'summaryOnlyLastAnswer'
              ? { ...t, itemsView: 'summary', items: [t.items.find((i) => i.type === 'userMessage'), t.items.findLast((i) => i.type === 'agentMessage')].filter(Boolean) }
              : turnView(t, 'summary');
            return { id: t.id, answers: summaryAnswers(view.items).map((i) => [i.id, i.text]) };
          }));
          const timeline = JSON.stringify(timelineTurns(turns));

          if (live !== expected) return `live answers ${live} != static expected ${expected}`;
          if (full !== expected) return `full answers ${full} != static expected ${expected}`;
          // The summary view keeps only the first user message, so it checks answers alone.
          if (summary !== JSON.stringify(spec.expectedTurns.map(({ id, answers }) => ({ id, answers })))) return `summary answers ${summary} != static expected ${expected}`;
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
