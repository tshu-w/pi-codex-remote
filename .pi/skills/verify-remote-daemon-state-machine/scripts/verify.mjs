import { runRemoteBacklogModel, runRemoteShutdownModel } from './remote-model.mjs';
import { runDaemonHandoverModel, runDaemonRetirementModel } from './daemon-model.mjs';

const runMutations = process.argv.includes('--mutations');

function printResult(res) {
  const status = res.violations.length === 0
    ? (res.truncated ? 'TRUNCATED' : 'PASS (exhaustive)')
    : `FAIL (${res.violations.length} violation(s))`;
  console.log(`\n=== ${res.name} ===`);
  console.log(`Status: ${status}`);
  console.log(`States: ${res.statesExplored}, Transitions: ${res.transitionsExplored}, MaxDepth: ${res.maxDepth}, Time: ${res.elapsedMs}ms`);
  for (const v of res.violations) {
    console.log(`  [VIOLATION] ${v.name}: ${v.message}`);
    console.log(`  Shortest counterexample (${v.trace.length} steps):`);
    v.trace.forEach((step, idx) => console.log(`    ${idx + 1}. ${step}`));
  }
}

let failed = false;

console.log('--- FORMAL VERIFICATION (sync commit: 22e0513) ---');
const actualRuns = [
  runRemoteBacklogModel(),
  runRemoteShutdownModel(),
  runDaemonHandoverModel(),
  runDaemonRetirementModel(),
];
const baselineViolations = new Map(); // invName -> traceLength
for (const res of actualRuns) {
  printResult(res);
  for (const v of res.violations) baselineViolations.set(v.name, v.trace.length);
  if (res.truncated || res.violations.length > 0) failed = true;
}

if (runMutations) {
  console.log('\n--- MODEL MUTATION SELF-CHECKS (each must fail its expected invariant) ---');
  const mutations = [
    { run: () => runRemoteBacklogModel({ mutateBug: 'forgetSubtractOnReplace' }), expect: 'Inv_PendingBytesConservation' },
    { run: () => runRemoteBacklogModel({ mutateBug: 'skipPruneClosedStreams' }), expect: 'Inv_ClosedStreamsBounded' },
    { run: () => runRemoteBacklogModel({ mutateBug: 'skipReconnectReplay' }), expect: 'Inv_ReconnectReplaysPending' },
    { run: () => runRemoteBacklogModel({ mutateBug: 'ackIgnoresSegmentId' }), expect: 'Inv_AckDeletionScope' },
    { run: () => runRemoteBacklogModel({ mutateBug: 'skipUnorderedPendingOnEvict' }), expect: 'Inv_AckDeletionScope' },
    { run: () => runRemoteBacklogModel({ mutateBug: 'expireIgnoresClientHeard' }), expect: 'Inv_ExpireDeletionScope' },
    { run: () => runRemoteShutdownModel({ mutateBug: 'dropSaveDeliveryStateClosingGuard' }), expect: 'Inv_ShutdownFreezePreservesState' },
    { run: () => runRemoteShutdownModel({ mutateBug: 'dropReceiveClosingGuard' }), expect: 'Inv_NoHandleAfterClose' },
    { run: () => runDaemonHandoverModel({ mutateBug: 'brokenAcquireLock' }), expect: 'Inv_NoSplitBrain' },
    { run: () => runDaemonHandoverModel({ mutateBug: 'releaseLockBeforeUnlinkSocket' }), expect: 'Inv_NoUnlinkOtherSocket' },
    { run: () => runDaemonHandoverModel({ mutateBug: 'dropStopCmdStopRequested' }), expect: 'Inv_NoHandoverAfterStopCommand' },
    { run: () => runDaemonHandoverModel({ mutateBug: 'dropSignalStopRequested' }), expect: 'Inv_NoHandoverAfterPreStartSigterm' },
    { run: () => runDaemonHandoverModel({ mutateBug: 'skipShouldStartBeforeSpawn' }), expect: 'Inv_NoHandoverAfterSigterm' },
    { run: () => runDaemonRetirementModel({ mutateBug: 'skipIdleGuardBeforeHandover' }), expect: 'Inv_HandoverOnlyWhenIdle' },
    { run: () => runDaemonRetirementModel({ mutateBug: 'skipRecheckAfterLoads' }), expect: 'Inv_HandoverOnlyToLoadableVersion' },
  ];
  for (const { run, expect } of mutations) {
    const res = run();
    const match = res.violations.find((v) => v.name === expect);
    const baseLen = baselineViolations.get(expect);
    const caught = Boolean(match) && (baseLen === undefined || match.trace.length < baseLen);
    const note = baseLen !== undefined && match
      ? ` (trace ${match.trace.length} < baseline ${baseLen})`
      : match ? ` (trace ${match.trace.length})` : '';
    console.log(`  [${caught ? 'CAUGHT' : 'MISSED'}] ${res.name} -> expected ${expect}${note} (${res.elapsedMs}ms)`);
    if (!caught) failed = true;
  }
}

process.exit(failed ? 1 : 0);
