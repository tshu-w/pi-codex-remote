import { runSteerModel } from './steer-model.mjs';
import { runNoticeModel } from './notice-model.mjs';
import { runQueueModel } from './queue-model.mjs';
import { runAnswersModel } from './answers-model.mjs';
import { runJoinModel } from './join-model.mjs';
import { runQuietModel } from './quiet-model.mjs';
import { runProjectionModel } from './projection-model.mjs';
import { runInputModel } from './input-model.mjs';
import { SOURCES, SYNC, sourceHash } from './sync.mjs';

const runMutations = process.argv.includes('--mutations');
if (process.argv.includes('--sync')) { console.log(sourceHash()); process.exit(0); }

// Open findings in the current code. A run lists the invariants each finding breaks there:
// each must still fail, no other may, and every run without findings must pass. A finding
// hides later violations of its invariant in its run, so a mutation counts only when it
// breaks an invariant its run's baseline keeps.
const FINDINGS = {
  F13: 'Two steers turn/steer named a turn for, the first taken after message_user answered, which Pi takes one at a time (its default steeringMode): the next turn opens once Pi took the first, the second waits for what Pi says next, which opens it, and shows there, not in the turn turn/steer named; the App, outside its durable host, draws it twice. Steers Pi takes together all stay, and one sent after the next turn opened goes there.',
  F10: 'turn/steer, also the one turn/start sends into an active turn, fails with "Pi settled before steering input could be consumed" when Pi settles between queuing the steer and taking it; Pi takes it in its next run, in a turn other than the one turn/steer named. The steer turn/start sends from steerSplits meets the same.',
  F12: 'The App draws a message turn/start sent twice when it gives the message\'s params to a turn other than, or as well as, the one whose user item it is, which shows after what that turn held: (a) turn/started of a turn Pi started crossed turn/start, so the App made that turn its optimistic one, and the message shows after that turn\'s items (a1) or in another turn (a2); (b) turn/start steered into a turn waiting to show, which shows with what it held before the message; (c) Pi started a turn while turn/start set up, and turn/start steered into it. The App binds its optimistic turn to the next turn/started and opens a turn with params.input, so Remote cannot avoid (a); it could avoid (b) and (c) only by ending the turn and starting one of its own, which loses streamed text in plain sessions and races turn/steer. Nothing is lost: history shows the message once.',
  F11: 'The App retries a turn/steer that names a turn no longer active once, with the turn the error names; when that one has ended too, as when Pi runs three turns within one round trip, the App shows the error.',
  F2: 'startExternalTurn() counts only messages as its own entries, so a compaction that ends before its first rpcEntries() returns lands in priorEntries and is never mapped ("Completed Pi compaction has no new persisted entry").',
};

const runs = [
  // ---- turn-steer (Inv_InputHasOneOwner, Inv_CompletedAfterOwnRecording, F5/F6 fixed)
  { run: () => runSteerModel({ steers: ['S1'], startHandled: false }) },
  { run: () => runSteerModel({ steers: ['S1'], startHandled: true }) },
  { run: () => runSteerModel({ steers: ['S1', 'S2'], startHandled: false }) },
  { run: () => runSteerModel({ steers: ['S1'], startHandled: false, gateSplit: true }) },
  { run: () => runSteerModel({ steers: ['S1'], startHandled: false, answerSplit: true }) },
  // Two steers: F13 when Pi takes queued steers one at a time; none when it takes them all at once.
  { run: () => runSteerModel({ steers: ['S1', 'S2'], startHandled: false, answerSplit: true }), known: { Inv_SteerShownWhereNamed: 'F13' } },
  { run: () => runSteerModel({ steers: ['S1', 'S2'], startHandled: false, answerSplit: true, steeringAll: true }) },

  // ---- user-input (Inv_InputAccepted, Inv_InputOnce, Inv_DrawnOnce and Inv_DrawnOnceDespiteAppBinding over the
  // bubbles the App draws, Inv_InputSettles)
  { run: () => runInputModel({ capable: false, extBudget: 0 }) },
  { run: () => runInputModel({ capable: false, extBudget: 0, interrupt: true }) },
  { run: () => runInputModel({ capable: false }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: true }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: false, drawnCase: 'a1' }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: false, drawnCase: 'a2' }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: true, drawnCase: 'b' }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: false, drawnCase: 'c' }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: false, interrupt: true }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: true, interrupt: true }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: true, interrupt: true, stopFails: true }), known: { Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: true, extBudget: 3 }), known: { Inv_InputAccepted: 'F11', Inv_DrawnOnceDespiteAppBinding: 'F12' } },
  { run: () => runInputModel({ capable: true, settleRace: true }), known: { Inv_InputAccepted: 'F10', Inv_InputOnce: 'F10', Inv_DrawnOnceDespiteAppBinding: 'F12' } },

  // ---- notice-turns
  { run: () => runNoticeModel({ actions: ['N1', 'N2', 'RUN'] }) },
  { run: () => runNoticeModel({ actions: ['N1', 'AG', 'N2'] }) },
  { run: () => runNoticeModel({ actions: ['AG', 'RUN'] }) },
  { run: () => runNoticeModel({ actions: ['N1', 'AG', 'RUN'] }) },
  { run: () => runNoticeModel({ actions: ['N1', 'N2', 'CMP'] }), known: { Inv_PriorEntriesExcludeOwn: 'F2', Inv_LiveMatchesHistory: 'F2' } },
  { run: () => runNoticeModel({ actions: ['RUN', 'CMP', 'N1'] }), known: { Inv_PriorEntriesExcludeOwn: 'F2', Inv_LiveMatchesHistory: 'F2' } },
  // A compaction Pi starts with no turn, which a notice and a terminal run may join; no external turn sees it, so F2 cannot occur.
  { run: () => runNoticeModel({ actions: ['CMP', 'N1', 'RUN'], ordered: true }) },

  // ---- durable-queue
  { run: () => runQueueModel({ requests: ['start', 'turnStart', 'interrupt'] }) },
  { run: () => runQueueModel({ requests: ['interrupt', 'turnStart'] }) },
  { run: () => runQueueModel({ requests: ['addB', 'reorder'] }) },
  { run: () => runQueueModel({ requests: ['addB', 'updateA', 'deleteA', 'reorder'] }) },

  // ---- message-user-answers (Inv_AnswerOnceInRecordOrder, Inv_AnswersUnfolded)
  { run: () => runAnswersModel({ scenario: 'ab-no-steer' }) },
  { run: () => runAnswersModel({ scenario: 'ab-steer-stop' }) },
  { run: () => runAnswersModel({ scenario: 'ab-steer-midturn' }) },
  { run: () => runAnswersModel({ scenario: 'join-after-steer' }) },
  { run: () => runAnswersModel({ scenario: 'steer-then-user' }) },
  { run: () => runAnswersModel({ scenario: 'steer-stop-then-user' }) },
  { run: () => runAnswersModel({ scenario: 'ab-user-split' }) },
  { run: () => runAnswersModel({ scenario: 'parallel-ooo' }) },
  { run: () => runAnswersModel({ scenario: 'join-between-ab' }) },
  { run: () => runAnswersModel({ scenario: 'invalid-results' }) },
  { run: () => runAnswersModel({ scenario: 'mixed-final' }) },
  { run: () => runAnswersModel({ scenario: 'visual-steer-midturn' }) },
  { run: () => runAnswersModel({ scenario: 'visual-join-after-steer' }) },
  { run: () => runAnswersModel({ scenario: 'visual-then-user' }) },

  // ---- join-external (Inv_JoinNoGapOrReplay)
  { run: () => runJoinModel({ scenario: 'same-chunk' }) },
  { run: () => runJoinModel({ scenario: 'hidden-notice-empty-proj' }) },
  { run: () => runJoinModel({ scenario: 'in-flight-tools-visible' }) },
  { run: () => runJoinModel({ scenario: 'in-flight-tools-deferred' }) },
  { run: () => runJoinModel({ scenario: 'pre-watermark-ui-request' }) },
  { run: () => runJoinModel({ scenario: 'unpersisted-prefix-delta' }) },
  { run: () => runJoinModel({ scenario: 'replay-error' }) },
  { run: () => runJoinModel({ scenario: 'join-failure' }) },

  // ---- quiet-turns (Inv_QuietDispositionStable)
  { run: () => runQuietModel({ scenario: 'cold-first-turn' }) },
  { run: () => runQuietModel({ scenario: 'loadout-toggle' }) },
  { run: () => runQuietModel({ scenario: 'hosts' }) },
  { run: () => runQuietModel({ scenario: 'takeover-and-handled' }) },
  { run: () => runQuietModel({ scenario: 'interrupt-across-stop' }) },
  { run: () => runQuietModel({ scenario: 'join-after-stop-tools-removed' }) },

  // ---- projection-anchors (Inv_ProjectionAndAnchorsStable)
  { run: () => runProjectionModel() },
];

const steer = (opts = {}) => (m) => runSteerModel({ steers: ['S1'], startHandled: false, ...opts, ...m });
const input = (opts = {}) => (m) => runInputModel({ capable: true, ...opts, ...m });
const notice = (actions, ordered = false) => (m) => runNoticeModel({ actions, ordered, ...m });
const queue = (requests) => (m) => runQueueModel({ requests, ...m });
const answers = (scenario) => (m) => runAnswersModel({ scenario, ...m });
const join = (scenario) => (m) => runJoinModel({ scenario, ...m });
const quiet = (scenario) => (m) => runQuietModel({ scenario, ...m });
const proj = () => (m) => runProjectionModel(m);

const mutations = [
  // ---- turn-steer
  { run: steer(), mutateBug: 'lateSteerStartsNextTurn', expect: 'Inv_SteerStaysInTurn' },
  { run: steer(), mutateBug: 'dropSteerFlag', expect: 'Inv_SteerStaysInTurn' },
  { run: steer(), mutateBug: 'pushUserAfterResponse', expect: 'Inv_UserClientId' },
  { run: steer(), mutateBug: 'skipSettledQueueCheck', expect: 'Inv_SteerResultHonest' },
  { run: steer(), mutateBug: 'dropInterruptInputsWait', expect: 'Inv_NoSteerAfterAbort' },
  { run: steer({ startHandled: true }), mutateBug: 'keepHandledInitialUser', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ steers: ['S1', 'S2'] }), mutateBug: 'skipIdlePendingCheck', expect: 'Inv_SteerResultHonest' },
  { run: steer({ gateSplit: true }), mutateBug: 'skipPostRefreshGate', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ gateSplit: true }), mutateBug: 'oldTurnClaimsNewEntries', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ gateSplit: true }), mutateBug: 'steerReturnsStaleTurnId', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ gateSplit: true }), mutateBug: 'noticeSplitsCommittedSteer', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ answerSplit: true }), mutateBug: 'answeredSteerSkipsClose', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ answerSplit: true }), mutateBug: 'steerSplitRejectsStartAsBusy', expect: 'Inv_SteerResultHonest' },
  { run: steer({ answerSplit: true }), mutateBug: 'skipPostRefreshAnswerCheck', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ answerSplit: true }), mutateBug: 'awaitingSteerUserClaimsForeignUser', expect: 'Inv_InputHasOneOwner' },
  { run: steer({ answerSplit: true }), mutateBug: 'steerSplitSettleSkipsQueue', expect: 'Inv_SteerResultHonest' },
  { run: steer({ steers: ['S1', 'S2'], answerSplit: true, steeringAll: true }), mutateBug: 'closeAnsweredTurnWithCommittedSteer', expect: 'Inv_InputHasOneOwner' },
  // The next turn opened only at what Pi says after the steer: a steer sent meanwhile still named the turn that answered.
  { run: steer({ steers: ['S1', 'S2'], answerSplit: true, steeringAll: true }), mutateBug: 'openAtNextMessage', expect: 'Inv_SteerShownWhereNamed' },
  // Before d5eb8a3: a steer Pi took after message_user answered stayed in the turn, so its answer folded the first away.
  { run: steer({ answerSplit: true }), mutateBug: 'steerAfterAnswerStaysInTurn', expect: 'Inv_AnswersUnfolded' },
  // d5eb8a3: the steer itself started the next turn, away from the steering item the App drew where turn/steer said.
  { run: steer({ answerSplit: true }), mutateBug: 'steerAfterAnswerStartsNextTurn', expect: 'Inv_SteerStaysInTurn' },

  // ---- user-input (legacy*: startTurn before this check's fix, whole or in part)
  { run: input(), mutateBug: 'legacyStartTurn', expect: 'Inv_InputAccepted' },
  { run: input({ capable: false }), mutateBug: 'legacyStartTurn', expect: 'Inv_InputAccepted' },
  { run: input(), mutateBug: 'legacyAdmission', expect: 'Inv_InputAccepted' },
  { run: input(), mutateBug: 'legacySecondCheck', expect: 'Inv_InputAccepted' },
  { run: input({ interrupt: true }), mutateBug: 'noWakeOnLeave', expect: 'Inv_InputSettles' },
  { run: input(), mutateBug: 'admittedSteerDropsInput', expect: 'Inv_InputOnce' },
  { run: input(), mutateBug: 'startDropsInput', expect: 'Inv_InputOnce' },
  { run: input({ capable: false, extBudget: 0 }), mutateBug: 'responseNamesNewId', expect: 'Inv_DrawnOnce' },
  { run: input({ capable: false }), mutateBug: 'steerAfterAnswerStartsNextTurn', expect: 'Inv_DrawnOnce' },
  { run: input({ interrupt: true, stopFails: true }), mutateBug: 'noDeadline', expect: 'Inv_InputSettles' },
  { run: input({ interrupt: true, stopFails: true }), mutateBug: 'busyAtDeadline', expect: 'Inv_RefusedKept' },

  // ---- notice-turns
  { run: notice(['N1', 'AG', 'N2']), mutateBug: 'finishSkipsInputs', expect: 'Inv_NoItemAfterTurnCompleted' },
  { run: notice(['N1', 'N2', 'RUN']), mutateBug: 'finishReadsEntriesOnce', expect: 'Inv_LiveMatchesHistory' },
  { run: notice(['N1', 'N2', 'RUN']), mutateBug: 'externalTurnIgnoresOwnMessage', expect: 'Inv_PriorEntriesExcludeOwn' },
  { run: notice(['N1', 'N2', 'CMP']), mutateBug: 'finishIgnoresCompaction', expect: 'Inv_CompactionCompletesBeforeTurn' },
  { run: notice(['N1', 'AG', 'RUN']), mutateBug: 'nextTurnSkipsInputs', expect: 'Inv_NoItemAfterTurnCompleted' },
  { run: notice(['N1', 'AG', 'RUN']), mutateBug: 'nextTurnSkipsHold', expect: 'Inv_TurnsInOrder' },
  { run: notice(['CMP', 'N1', 'RUN'], true), mutateBug: 'compactionTurnWithoutPrior', expect: 'Inv_LiveMatchesHistory' },
  { run: notice(['CMP', 'N1', 'RUN'], true), mutateBug: 'compactionTurnCountsOwnCompaction', expect: 'Inv_LiveMatchesHistory' },

  // ---- durable-queue
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'dispatchIgnoresIntent', expect: 'Inv_AtMostOnceSend' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'promptBeforeIntent', expect: 'Inv_SentStaysUncertain' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'removeBeforePrompt', expect: 'Inv_NoSilentLoss' },
  { run: queue(['addB', 'updateA', 'deleteA', 'reorder']), mutateBug: 'updateIgnoresIntent', expect: 'Inv_SentStaysUncertain' },
  { run: queue(['addB', 'updateA', 'deleteA', 'reorder']), mutateBug: 'deleteKeepsIntent', expect: 'Inv_IntentNamesQueuedItem' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'queueFinishedNeverPauses', expect: 'Inv_NoAutoDispatchAfterHalt' },
  { run: queue(['start', 'turnStart', 'interrupt']), mutateBug: 'resumeKeepsPendingPause', expect: 'Inv_PauseFollowsHalt' },
  { run: queue(['interrupt', 'turnStart']), mutateBug: 'resumeCancelsOwnPause', expect: 'Inv_NoAutoDispatchAfterHalt' },
  { run: queue(['addB', 'reorder']), mutateBug: 'scheduleIgnoresPausing', expect: 'Inv_NoAutoDispatchAfterHalt' },

  // ---- message-user-answers
  { run: answers('ab-no-steer'), mutateBug: 'separateFinalAnswerIds', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('ab-no-steer'), mutateBug: 'duplicateCumulativeIds', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('ab-user-split'), mutateBug: 'mergeIgnoresAnswerBoundary', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('parallel-ooo'), mutateBug: 'orderByExecEnd', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('invalid-results'), mutateBug: 'allowWhitespaceAnswer', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('mixed-final'), mutateBug: 'summaryOnlyLastAnswer', expect: 'Inv_AnswerOnceInRecordOrder' },
  // Since d5eb8a3 a steer after message_user starts the next turn, so a merge target a user message must end is a visual's.
  { run: answers('visual-steer-midturn'), mutateBug: 'steerKeepsAnswerTarget', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('visual-then-user'), mutateBug: 'mergeAcrossUser', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('visual-join-after-steer'), mutateBug: 'joinKeepsAnswerTarget', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('visual-then-user'), mutateBug: 'userSplitUsesAnswerTarget', expect: 'Inv_AnswerOnceInRecordOrder' },
  { run: answers('ab-steer-midturn'), mutateBug: 'steerAfterAnswerStaysInTurn', expect: 'Inv_AnswersUnfolded' },
  { run: answers('steer-then-user'), mutateBug: 'steerAfterAnswerStartsNextTurn', expect: 'Inv_AnswerOnceInRecordOrder' },

  // ---- join-external
  { run: join('same-chunk'), mutateBug: 'joinDropsPostWatermark', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('same-chunk'), mutateBug: 'joinReplaysPreWatermark', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('join-failure'), mutateBug: 'joinLeavesHalfStateOnFail', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('join-failure'), mutateBug: 'joinFailDropsBufferedUiCancel', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('in-flight-tools-visible'), mutateBug: 'joinSkipsVisibleInFlightTools', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('hidden-notice-empty-proj'), mutateBug: 'joinEmptyProjUsesEnd', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('pre-watermark-ui-request'), mutateBug: 'joinDropsPreWatermarkUiRequest', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('unpersisted-prefix-delta'), mutateBug: 'joinDropsOpenMessagePrefix', expect: 'Inv_JoinNoGapOrReplay' },
  { run: join('replay-error'), mutateBug: 'joinReplayErrorLeavesActiveOrUi', expect: 'Inv_JoinNoGapOrReplay' },

  // ---- quiet-turns
  { run: quiet('cold-first-turn'), mutateBug: 'revealBeforeLoadoutKnown', expect: 'Inv_QuietDispositionStable' },
  { run: quiet('cold-first-turn'), mutateBug: 'keepHiddenTextOnResolve', expect: 'Inv_QuietDispositionStable' },
  { run: quiet('hosts'), mutateBug: 'foldIntoFailedHost', expect: 'Inv_QuietDispositionStable' },
  { run: quiet('hosts'), mutateBug: 'showEmptyQuietTurnWithoutHost', expect: 'Inv_QuietDispositionStable' },
  { run: quiet('loadout-toggle'), mutateBug: 'foldAcrossLoadoutChange', expect: 'Inv_QuietDispositionStable' },
  { run: quiet('interrupt-across-stop'), mutateBug: 'interruptOverridesStop', expect: 'Inv_QuietDispositionStable' },
  { run: quiet('takeover-and-handled'), mutateBug: 'takeoverSkipsFinishingWait', expect: 'Inv_QuietDispositionStable' },
  { run: quiet('join-after-stop-tools-removed'), mutateBug: 'joinQuietUsesEndLoadout', expect: 'Inv_QuietDispositionStable' },

  // ---- projection-anchors
  { run: proj(), mutateBug: 'staleIncrementalOnMapping', expect: 'Inv_ProjectionAndAnchorsStable' },
  { run: proj(), mutateBug: 'anchorDropOnFold', expect: 'Inv_ProjectionAndAnchorsStable' },
  { run: proj(), mutateBug: 'searchOnlyLastAgentMessage', expect: 'Inv_ProjectionAndAnchorsStable' },
  { run: proj(), mutateBug: 'globalSearchIgnoresLoadout', expect: 'Inv_ProjectionAndAnchorsStable' },
  { run: proj(), mutateBug: 'globalSearchSkipsMarkdown', expect: 'Inv_ProjectionAndAnchorsStable' },
];

let failed = false;

const hash = sourceHash();
console.log(`--- FORMAL VERIFICATION (sources ${hash}) ---`);
if (hash !== SYNC) {
  failed = true;
  console.log(`DRIFT: ${SOURCES.join(', ')} changed since the models were checked against them (${SYNC || 'never'}). Bring the models up to date, then set SYNC in sync.mjs to ${hash}.`);
}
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
