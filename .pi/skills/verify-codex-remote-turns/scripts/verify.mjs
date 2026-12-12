import { runSteerModel } from './steer-model.mjs';
import { runNoticeModel } from './notice-model.mjs';
import { runQueueModel } from './queue-model.mjs';

const SYNC_COMMIT = '22e0513';
const runMutations = process.argv.includes('--mutations');

// Open findings in the current code. A run lists the invariants each finding breaks there:
// each must still fail, no other may, and every run without findings must pass. A finding
// hides later violations of its invariant in its run, so a mutation counts only when it
// breaks an invariant its run's baseline keeps.
const FINDINGS = {
  F2: 'startExternalTurn() counts only messages as its own entries, so a compaction that ends before its first rpcEntries() returns lands in priorEntries and is never mapped ("Completed Pi compaction has no new persisted entry").',
  F5: 'startTurn() keeps its initial user entry in active.users when Pi handles the prompt as a command (disposition: "handled"); a steer already chained on active.inputs then sees !isStreaming, sends prompt({ streamingBehavior: "steer" }), and Pi runs it into active.users[0] with startTurn\'s clientId and without steer: true (introduced in 29e1d2f).',
  F6: 'When a steer S1 races with Pi settling, fails on !isStreaming && pendingMessageCount > 0, and drops itself while staying queued in Pi, a second steer S2 already chained on active.inputs sees !isStreaming and sends prompt({ streamingBehavior: "steer" }), starting a new Pi run in the same turn that consumes the failed S1 without a user slot (introduced in 29e1d2f).',
};

const runs = [
  { run: () => runSteerModel({ steers: ['S1'], startHandled: false }) },
  { run: () => runSteerModel({ steers: ['S1'], startHandled: true }), known: { Inv_UserClientId: 'F5', Inv_SteerStaysInTurn: 'F5' } },
  { run: () => runSteerModel({ steers: ['S1', 'S2'], startHandled: false }), known: { Inv_UserClientId: 'F6', Inv_SteerStaysInTurn: 'F6', Inv_SteerResultHonest: 'F6', Inv_UserItemOnce: 'F6', Inv_CompletedAfterRecording: 'F6' } },
  { run: () => runNoticeModel({ actions: ['N1', 'N2', 'RUN'] }) },
  { run: () => runNoticeModel({ actions: ['N1', 'AG', 'N2'] }) },
  { run: () => runNoticeModel({ actions: ['AG', 'RUN'] }) },
  { run: () => runNoticeModel({ actions: ['N1', 'AG', 'RUN'] }) },
  { run: () => runNoticeModel({ actions: ['N1', 'N2', 'CMP'] }), known: { Inv_PriorEntriesExcludeOwn: 'F2', Inv_LiveMatchesHistory: 'F2' } },
  { run: () => runNoticeModel({ actions: ['RUN', 'CMP', 'N1'] }), known: { Inv_PriorEntriesExcludeOwn: 'F2', Inv_LiveMatchesHistory: 'F2' } },
  // A compaction Pi starts with no turn, which a notice and a terminal run may join; no external turn sees it, so F2 cannot occur.
  { run: () => runNoticeModel({ actions: ['CMP', 'N1', 'RUN'], ordered: true }) },
  { run: () => runQueueModel({ requests: ['start', 'turnStart', 'interrupt'] }) },
  { run: () => runQueueModel({ requests: ['addB', 'reorder'] }) },
  { run: () => runQueueModel({ requests: ['addB', 'updateA', 'deleteA', 'reorder'] }) },
];

const steer = (m) => runSteerModel({ steers: ['S1'], startHandled: false, ...m });
const notice = (actions, ordered = false) => (m) => runNoticeModel({ actions, ordered, ...m });
const queue = (requests) => (m) => runQueueModel({ requests, ...m });
const mutations = [
  { run: steer, mutateBug: 'lateSteerStartsNextTurn', expect: 'Inv_SteerStaysInTurn' },
  { run: steer, mutateBug: 'dropSteerFlag', expect: 'Inv_SteerStaysInTurn' },
  { run: steer, mutateBug: 'pushUserAfterResponse', expect: 'Inv_UserClientId' },
  { run: steer, mutateBug: 'skipSettledQueueCheck', expect: 'Inv_SteerResultHonest' },
  // Since 29e1d2f added await active.rpc.refresh() between the interrupted check and sending steer/prompt,
  // turn/interrupt's await active.inputs is the sole guard keeping a steer from reaching Pi after abort.
  { run: steer, mutateBug: 'dropInterruptInputsWait', expect: 'Inv_NoSteerAfterAbort' },
  { run: notice(['N1', 'AG', 'N2']), mutateBug: 'finishSkipsInputs', expect: 'Inv_NoItemAfterTurnCompleted' },
  { run: notice(['N1', 'N2', 'RUN']), mutateBug: 'finishReadsEntriesOnce', expect: 'Inv_LiveMatchesHistory' },
  { run: notice(['N1', 'N2', 'RUN']), mutateBug: 'externalTurnIgnoresOwnMessage', expect: 'Inv_PriorEntriesExcludeOwn' },
  { run: notice(['N1', 'N2', 'CMP']), mutateBug: 'finishIgnoresCompaction', expect: 'Inv_CompactionCompletesBeforeTurn' },
  { run: notice(['N1', 'AG', 'RUN']), mutateBug: 'nextTurnSkipsInputs', expect: 'Inv_NoItemAfterTurnCompleted' },
  { run: notice(['N1', 'AG', 'RUN']), mutateBug: 'nextTurnSkipsHold', expect: 'Inv_TurnsInOrder' },
  { run: notice(['CMP', 'N1', 'RUN'], true), mutateBug: 'compactionTurnWithoutPrior', expect: 'Inv_LiveMatchesHistory' },
  { run: notice(['CMP', 'N1', 'RUN'], true), mutateBug: 'compactionTurnCountsOwnCompaction', expect: 'Inv_LiveMatchesHistory' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'dispatchIgnoresIntent', expect: 'Inv_AtMostOnceSend' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'promptBeforeIntent', expect: 'Inv_SentStaysUncertain' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'removeBeforePrompt', expect: 'Inv_NoSilentLoss' },
  { run: queue(['addB', 'updateA', 'deleteA', 'reorder']), mutateBug: 'updateIgnoresIntent', expect: 'Inv_SentStaysUncertain' },
  { run: queue(['addB', 'updateA', 'deleteA', 'reorder']), mutateBug: 'deleteKeepsIntent', expect: 'Inv_IntentNamesQueuedItem' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'queueFinishedNeverPauses', expect: 'Inv_NoAutoDispatchAfterHalt' },
  { run: queue(['addB', 'reorder']), mutateBug: 'scheduleIgnoresPausing', expect: 'Inv_NoAutoDispatchAfterHalt' },
];

let failed = false;

console.log(`--- FORMAL VERIFICATION (sync commit: ${SYNC_COMMIT}) ---`);
const baseline = new Map(); // run name -> Set of violated invariants
for (const { run, known = {} } of runs) {
  const res = run();
  const found = new Set(res.violations.map((v) => v.name));
  const unexpected = res.violations.filter((v) => !known[v.name]);
  const missing = Object.keys(known).filter((name) => !found.has(name));
  const ok = !res.truncated && !unexpected.length && !missing.length;
  if (!ok) failed = true;
  baseline.set(res.name, new Set(res.violations.map((v) => v.name)));
  const status = res.truncated ? 'TRUNCATED' : !ok ? 'FAIL' : missing.length || Object.keys(known).length ? 'PASS (exhaustive; known findings reproduce)' : 'PASS (exhaustive)';
  console.log(`\n=== ${res.name} ===`);
  console.log(`Status: ${status}`);
  console.log(`States: ${res.statesExplored}, Transitions: ${res.transitionsExplored}, MaxDepth: ${res.maxDepth}, Time: ${res.elapsedMs}ms`);
  for (const v of res.violations) {
    console.log(`  [${known[v.name] ? `KNOWN FINDING ${known[v.name]}` : 'VIOLATION'}] ${v.name}: ${v.message}`);
    console.log(`    Shortest counterexample (${v.trace.length} steps):`);
    v.trace.forEach((step, i) => console.log(`      ${i + 1}. ${step}`));
  }
  for (const name of missing) console.log(`  [FINDING NO LONGER REPRODUCES] ${name} (${known[name]}): remove it from FINDINGS and this run's known list`);
}

console.log('\n--- OPEN FINDINGS ---');
for (const [id, text] of Object.entries(FINDINGS)) console.log(`  ${id}: ${text}`);

if (runMutations) {
  console.log('\n--- MODEL MUTATION SELF-CHECKS (each must fail its expected invariant) ---');
  for (const { run, mutateBug, expect } of mutations) {
    const res = run({ mutateBug });
    const match = res.violations.find((v) => v.name === expect);
    const base = baseline.get(res.name.replace(` (mutation: ${mutateBug})`, ''));
    const preexisting = !base || base.has(expect);
    const caught = Boolean(match) && !res.truncated && !preexisting;
    const note = preexisting ? ' (invalid: baseline run missing or already violates it)' : match ? ` (trace ${match.trace.length})` : '';
    console.log(`  [${caught ? 'CAUGHT' : 'MISSED'}] ${res.name} -> expected ${expect}${note} (${res.elapsedMs}ms)`);
    if (!caught) failed = true;
  }
}

process.exit(failed ? 1 : 0);
