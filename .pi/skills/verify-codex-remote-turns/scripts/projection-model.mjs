import { explore } from './bfs.mjs';
import { markdownText, projectHistory, searchableText } from '../../../../src/history.mjs';
import { matches } from '../../../../src/handlers/history.mjs';
import { foldQuietTurns, historyPage, summaryAnswers, turnView } from '../../../../src/pages.mjs';

// ============================================================================
// Model `projection-anchors`: checks Inv_ProjectionAndAnchorsStable using the
// real projectHistory, foldQuietTurns, historyPage, summaryAnswers, turnView,
// and searchableText across appends, mapping updates, reconnects, and searches.
//
// Source: src/history.mjs (projectHistory, searchableText), src/pages.mjs
// (foldQuietTurns, historyPage, summaryAnswers, turnView), src/protocol.mjs
// (mergeTurns, turns cache invalidation), src/handlers/history.mjs (searchOccurrences).
// ============================================================================

const TS = '2026-01-01T00:00:00.000Z';
const CTX = { threadId: 'th-1', scope: 'turns' };
const clone = (s) => JSON.parse(JSON.stringify(s));

const mkEntry = (id, parentId, message) => ({ id, parentId, type: 'message', timestamp: TS, message });

const CHUNKS = [
  // 0: system loadout + user1 + hidden assistant text + message_user A
  [
    mkEntry('sys0', null, { role: 'system', toolsAdded: [{ name: 'message_user' }] }),
    mkEntry('u1', 'sys0', { role: 'user', content: 'alpha request' }),
    mkEntry('a1', 'u1', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'secret-text' }, { type: 'toolCall', id: 'muA', name: 'message_user', arguments: { text: 'needle-one [hello](https://example.com) world' } }] }),
    mkEntry('rA', 'a1', { role: 'toolResult', toolCallId: 'muA', toolName: 'message_user', isError: false, details: { toUser: { text: 'needle-one [hello](https://example.com) world' } }, content: [{ type: 'text', text: 'needle-one [hello](https://example.com) world' }] }),
  ],
  // 1: message_user B + assistant stop + steer user message
  [
    mkEntry('a2', 'rA', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'muB', name: 'message_user', arguments: { text: 'needle-two' } }] }),
    mkEntry('rB', 'a2', { role: 'toolResult', toolCallId: 'muB', toolName: 'message_user', isError: false, details: { toUser: { text: 'needle-two' } }, content: [{ type: 'text', text: 'needle-two' }] }),
    mkEntry('a3', 'rB', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'hidden-stop' }] }),
    mkEntry('u1b', 'a3', { role: 'user', content: 'delta steer' }),
    mkEntry('a3b', 'u1b', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'after-steer' }] }),
  ],
  // 2: quiet external turn (notice + assistant thinking & hidden text stop) -> folds into the turn the steer opened, which
  // shows though it answered nothing
  [
    { id: 'n1', parentId: 'a3b', type: 'custom_message', customType: 'notice', display: true, timestamp: TS, content: 'bg check' },
    mkEntry('q1', 'n1', { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'quiet-thought' }, { type: 'text', text: 'quiet-note' }] }),
  ],
  // 3: Turn 2 with user + stop (no message_user yet) + steer + message_user C + pi-agents-agent custom entry
  [
    mkEntry('u2', 'q1', { role: 'user', content: 'gamma request' }),
    mkEntry('a4', 'u2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'planning' }] }),
    mkEntry('u2b', 'a4', { role: 'user', content: 'steer before answer' }),
    mkEntry('a4b', 'u2b', { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'muC', name: 'message_user', arguments: { text: 'needle-three' } }] }),
    mkEntry('rC', 'a4b', { role: 'toolResult', toolCallId: 'muC', toolName: 'message_user', isError: false, details: { toUser: { text: 'needle-three' } }, content: [{ type: 'text', text: 'needle-three' }] }),
    mkEntry('a5', 'rC', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'done' }] }),
    // A quiet external turn after it folds into Turn 2, which answered: its notice is the last agent message there.
    { id: 'n2', parentId: 'a5', type: 'custom_message', customType: 'notice', display: true, timestamp: TS, content: 'bg check two' },
    mkEntry('q2', 'n2', { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'quiet-note-two' }] }),
    { id: 'ag1', parentId: 'q2', type: 'custom', customType: 'pi-agents-agent', timestamp: TS, data: { id: 'sub-1', name: 'helper' } },
  ],
];

const MAPPING_UPDATES = [
  { u1: { turnId: 'T1', itemId: 'item-u1', clientId: 'cid-1' }, u1b: { turnId: 'T1', itemId: 'item-u1b', clientId: 'cid-1b', steer: true } },
  { u2: { turnId: 'T2', itemId: 'item-u2', clientId: 'cid-2' }, u2b: { turnId: 'T2', itemId: 'item-u2b', clientId: 'cid-2b', steer: true } },
];

// Mirrors Protocol.mergeTurns (src/protocol.mjs).
function mergeTurns(projection, entryMappings, mutateBug) {
  const merged = [];
  const quiet = new WeakMap(), openAnswer = new WeakMap();
  let lastMapped;
  for (const p of projection.turns) {
    const items = p.items.map((item) => {
      const m = entryMappings[item.id];
      const clientId = item.type === 'userMessage' && m?.clientId ? m.clientId : item.clientId;
      return (m?.itemId ?? item.id) === item.id && clientId === item.clientId
        ? item
        : { ...item, id: m?.itemId ?? item.id, ...(item.type === 'userMessage' ? { clientId } : {}) };
    });
    const last = merged.at(-1);
    const mapped = entryMappings[p.id]?.turnId ?? p.id;
    const id = mapped !== lastMapped ? mapped : projection.answers.has(p.id) ? p.id : last.id;
    lastMapped = mapped;
    const status = p.status === 'inProgress' ? 'interrupted' : p.status;
    const into = last?.id === id ? last : undefined, nextItems = into ? [...last.items] : [];
    let open = into && openAnswer.get(last);
    p.items.forEach((raw, j) => {
      const item = items[j];
      if (item.type === 'userMessage') open = undefined;
      else if (projection.answerItems?.has(raw)) {
        if (open !== undefined) { nextItems[open] = { ...nextItems[open], text: `${nextItems[open].text}\n\n${item.text}` }; return; }
        open = nextItems.length;
      }
      nextItems.push(item);
    });
    if (into) Object.assign(last, { items: nextItems, status, error: p.error, completedAt: p.completedAt });
    else merged.push({ ...p, id, items: nextItems, status });
    openAnswer.set(merged.at(-1), open);
    if (projection.quiet?.has(p)) quiet.set(merged.at(-1), projection.quiet.get(p));
  }
  const folded = foldQuietTurns(merged, quiet, null);
  if (mutateBug === 'anchorDropOnFold' && merged.length !== folded.length && folded.length > 0) {
    // Mutate host turn ID when a quiet turn folds into it.
    folded[folded.length - 1] = { ...folded[folded.length - 1], id: `${folded[folded.length - 1].id}:folded` };
  }
  return folded;
}

// Uses the real shared markdownText() + matches() + summaryAnswers() path from src/handlers/history.mjs.
function searchOccurrences(turns, term, mutateBug) {
  const needle = term.toLowerCase();
  const hits = [];
  for (const turn of turns) {
    const answers = mutateBug === 'searchOnlyLastAgentMessage'
      ? new Set([turn.items.findLast((i) => i.type === 'agentMessage')].filter(Boolean))
      : new Set(summaryAnswers(turn.items));
    for (const item of turn.items) {
      const text = item.type === 'userMessage'
        ? item.content.filter((b) => b.type === 'text').map((b) => b.text).join('')
        : answers.has(item) ? markdownText(item.text) : '';
      for (const _ of matches(text, needle)) hits.push({ turnId: turn.id, itemId: item.id });
    }
  }
  return hits;
}

function runSequence(ops, mutateBug) {
  let entries = [];
  let entryMappings = {};
  let metaRevision = 0;
  let prevProj = null;
  let prevMetaRev = -1;
  const savedAnchors = []; // { cursor, targetId }

  let lastInc = null;
  let lastCold = null;

  for (const op of ops) {
    if (op.type === 'append') {
      entries = entries.concat(CHUNKS[op.idx]);
    } else if (op.type === 'map') {
      entryMappings = { ...entryMappings, ...MAPPING_UPDATES[op.idx] };
      metaRevision++;
    } else if (op.type === 'reconnect') {
      prevProj = null;
      prevMetaRev = -1;
    }

    const usePrev = mutateBug === 'staleIncrementalOnMapping'
      ? prevProj
      : (prevMetaRev === metaRevision ? prevProj : undefined);
    const incProj = projectHistory(entries, { entryMappings, previous: usePrev });
    prevProj = incProj;
    prevMetaRev = metaRevision;

    const coldProj = projectHistory(entries, { entryMappings });
    lastInc = mergeTurns(incProj, entryMappings, mutateBug);
    lastCold = mergeTurns(coldProj, entryMappings, null);

    // Record pagination anchors for visible turns after this step.
    if (lastInc.length > 0 && op.type === 'append') {
      const page = historyPage(lastInc, { limit: 1 }, (t) => t.id, CTX);
      if (page.backwardsCursor && page.data[0]) {
        savedAnchors.push({ cursor: page.backwardsCursor, targetId: page.data[0].id });
      }
    }
  }
  return { entries, entryMappings, inc: lastInc ?? [], cold: lastCold ?? [], savedAnchors };
}

export function runProjectionModel({ mutateBug = null } = {}) {
  return explore({
    name: `projection-anchors${mutateBug ? ` (mutation: ${mutateBug})` : ''}`,
    initialState: {
      chunkIdx: 0,
      mapped: [false, false],
      reconnected: false,
      ops: [],
    },
    serialize: (s) => JSON.stringify(s),
    transitions(s) {
      const out = [];
      const step = (action, fn) => {
        const n = clone(s);
        fn(n);
        out.push({ action, nextState: n });
      };

      if (s.chunkIdx < CHUNKS.length) {
        step(`append(chunk ${s.chunkIdx})`, (n) => {
          n.ops.push({ type: 'append', idx: n.chunkIdx });
          n.chunkIdx++;
        });
      }
      // Mapping update 0 can happen once chunk 1 is appended (tests steer mapping invalidating previous projection).
      if (s.chunkIdx >= 2 && !s.mapped[0]) {
        step('updateMapping(u1 -> T1)', (n) => {
          n.mapped[0] = true;
          n.ops.push({ type: 'map', idx: 0 });
        });
      }
      // Mapping update 1 can happen once chunk 3 is appended.
      if (s.chunkIdx >= 4 && !s.mapped[1]) {
        step('updateMapping(u2 -> T2)', (n) => {
          n.mapped[1] = true;
          n.ops.push({ type: 'map', idx: 1 });
        });
      }
      // One reconnect anywhere after chunk 1.
      if (s.chunkIdx >= 1 && !s.reconnected) {
        step('reconnect (drop projection cache)', (n) => {
          n.reconnected = true;
          n.ops.push({ type: 'reconnect' });
        });
      }

      return out;
    },
    invariants: [
      {
        name: 'Inv_ProjectionAndAnchorsStable',
        check(s) {
          if (s.ops.length === 0) return null;
          const { entries, inc, cold, savedAnchors } = runSequence(s.ops, mutateBug);

          // 1. Cold read === Incremental read.
          if (JSON.stringify(inc) !== JSON.stringify(cold)) {
            return `incremental projection diverged from cold read after ${s.ops.map((o) => o.type).join('->')}`;
          }

          // 2. Pagination anchors stay valid for still-visible, unchanged turn IDs.
          const visibleIds = new Set(inc.map((t) => t.id));
          for (const a of savedAnchors) {
            // If u1 was remapped from 'u1' to 'T1', its turn ID intentionally changed; otherwise it must still anchor.
            const remappedU1 = a.targetId === 'u1' && visibleIds.has('T1');
            if (remappedU1) continue;
            if (!visibleIds.has(a.targetId)) {
              return `pagination anchor target ${a.targetId} disappeared after fold/append`;
            }
            let page;
            try { page = historyPage(inc, { cursor: a.cursor, limit: 1 }, (t) => t.id, CTX); }
            catch (e) { return `pagination cursor for ${a.targetId} broke: ${e.message}`; }
            if (page.data[0]?.id !== a.targetId) {
              return `pagination cursor for ${a.targetId} anchored at ${page.data[0]?.id}`;
            }
          }

          // 3. Search consistency: searchOccurrences targets real summary/full cards and agrees with global searchableText.
          const globalText = mutateBug === 'globalSearchIgnoresLoadout'
            ? entries.map((e) => JSON.stringify(e.message ?? '')).join('\n').toLowerCase()
            : mutateBug === 'globalSearchSkipsMarkdown'
              ? entries.filter((e) => e.message?.role === 'user' || e.message?.role === 'toolResult')
                .map((e) => e.message.role === 'user' ? e.message.content : (e.message.details?.toUser?.text ?? ''))
                .join('\n').toLowerCase()
              : searchableText(entries).toLowerCase();

          const expectedPresent = ['alpha'];
          if (s.chunkIdx >= 1) expectedPresent.push('needle-one', 'hello world');
          if (s.chunkIdx >= 2) expectedPresent.push('needle-two', 'delta');
          if (s.chunkIdx >= 4) expectedPresent.push('gamma', 'needle-three');

          for (const term of expectedPresent) {
            const hits = searchOccurrences(inc, term, mutateBug);
            if (hits.length === 0) return `searchOccurrences missed visible term "${term}"`;
            if (!globalText.includes(term)) return `global searchableText missed visible term "${term}"`;
            for (const h of hits) {
              const turn = inc.find((t) => t.id === h.turnId);
              if (!turn) return `searchOccurrences hit nonexistent turn ${h.turnId}`;
              const sumItems = turnView(turn, 'summary').items;
              const fullItems = turnView(turn, 'full').items;
              const hitItem = fullItems.find((i) => i.id === h.itemId);
              if (!hitItem) return `searchOccurrences hit ${h.turnId}/${h.itemId} is not a real card in full`;
              if (hitItem.type === 'agentMessage' && !sumItems.some((i) => i.id === h.itemId)) {
                return `searchOccurrences agent hit ${h.turnId}/${h.itemId} is not a summary answer card`;
              }
            }
          }

          // Plain assistant text in a message_user-capable session stays hidden from projected turns, searchOccurrences, and global searchableText.
          for (const hidden of ['secret-text', 'hidden-stop', 'quiet-note']) {
            if (inc.some((t) => t.items.some((i) => i.type === 'agentMessage' && i.text?.includes(hidden)))) {
              return `projected turn leaked hidden assistant text "${hidden}"`;
            }
            if (searchOccurrences(inc, hidden, mutateBug).length > 0) {
              return `searchOccurrences leaked hidden assistant text "${hidden}"`;
            }
            if (globalText.includes(hidden)) {
              return `global searchableText leaked hidden assistant text "${hidden}"`;
            }
          }

          return null;
        },
      },
    ],
  });
}
