---
name: verify-remote-daemon-state-machine
description: "Model-check the pi-codex-remote forwarding backlog, shutdown freeze, and daemon lock, handover, and retirement state machines in src/remote.mjs and src/daemon.mjs. Use when changing pending frame tracking, ack handling, silent stream expiry, closedStreams pruning, close() or persist() shutdown sequencing, acquireLock(), createRetirement(), or serve() handover, signal, and auto-start logic."
---

# Verify remote and daemon state machines

This skill runs a finite-state breadth-first search model check over hand-written models of `src/remote.mjs` and `src/daemon.mjs`. A model check explores every reachable interleaving within small bounds and prints the shortest counterexample when an invariant, a property that must hold in every state, fails.

## Run the checks

The models match sync commit `22e0513`, the commit where they were last confirmed against the source. Check for source drift before trusting a passing run.

```bash
git diff 22e0513 -- src/remote.mjs src/daemon.mjs
```

Run the models, or pass `--mutations` to run a mutation check that injects 15 single-point faults into the models and checks that each fault breaks its target invariant. `verify.mjs` exits `0` when all four models finish without truncation and report zero violations.

```bash
node .pi/skills/verify-remote-daemon-state-machine/scripts/verify.mjs
node .pi/skills/verify-remote-daemon-state-machine/scripts/verify.mjs --mutations
```

Model checks do not run production JavaScript. Run the source regression tests to check `src/remote.mjs` and `src/daemon.mjs`.

```bash
node tests/run.mjs --test tests/remote.test.mjs tests/daemon.test.mjs
```

## Covered source and invariants

| Model | Source functions | Invariants and what they protect |
| --- | --- | --- |
| `remote-backlog` | `src/remote.mjs`: `putPending`, `deleteStreamPending`, `expirePending` (`lastHeard` inlined), `emitEvent`, `receive` (`unorderedPending`), `pruneClosedStreams`, `closeClient`, `connect` | `Inv_PendingBytesConservation` keeps `pendingBytes` equal to queued frame bytes and within `MAX_MESSAGE`, and keeps `pendingByStream` aligned with unique IDs. `Inv_ClosedStreamsBounded` caps `closedStreams` at `MAX_CLOSED_STREAMS`. `Inv_ReconnectReplaysPending` checks that `socket.open()` replays each pending frame once. `Inv_AckDeletionScope` and `Inv_ExpireDeletionScope` limit deletions to their target frames. |
| `remote-shutdown` | `src/remote.mjs`: `persist`, `receive`, `saveDeliveryState`, `closeClient`, `close` | `Inv_ShutdownFreezePreservesState` preserves every active stream's frozen `incoming` sequence on disk and keeps it out of `closedStreams` after `close()` finishes. `Inv_NoHandleAfterClose` blocks a queued `receive()` from calling `handle()` after `closing` is true. |
| `daemon-handover` | `src/daemon.mjs`: `acquireLock`, `start`, `serve` | `Inv_NoSplitBrain` prevents two daemons from holding the lock at once. `Inv_NoUnlinkOtherSocket` prevents an exiting daemon from unlinking a live daemon's `control.sock`. `Inv_NoHandoverAfterStopCommand`, `Inv_NoHandoverAfterPreStartSigterm`, and `Inv_NoHandoverAfterSigterm` block handover spawns after `control('stop')`, `SIGTERM`, or `SIGINT`. |
| `daemon-retirement` | `src/daemon.mjs`: `createRetirement` | `Inv_HandoverOnlyWhenIdle` allows `handover()` only when `idle()` is true. `Inv_HandoverOnlyToLoadableVersion` allows `handover()` only when the version confirmed by the final `current()` check loads. |

## Known limits

- Bounds: `remote-backlog` uses two streams, `MAX_CLOSED_STREAMS = 1`, `MAX_MESSAGE = 4`, `MAX_SEQ = 2`, one-frame and two-segment messages, and a binary idle clock; `remote-shutdown` uses two streams and two enqueued messages; `daemon-handover` uses two daemons, one lock retry, atomic POSIX lock operations, and no PID reuse; `daemon-retirement` assumes monotonic disk versions from v1 to v2 to v3, where v3 fails `loads()`.
- Exclusions: external disk updates after the final `await current()` samples disk and before its continuation calls `handover()`, an uneliminable user-space filesystem TOCTOU, as well as base64 chunk reassembly, HTTP `enroll` and `pair` errors, relay refusal backoff and `reconnect()`/`run()` retry scheduling, `protocol.mjs` and `sessions.mjs` internals, and real timer or socket I/O timing.

## Triage a counterexample

1. Compare the sync-commit diff against `scripts/remote-model.mjs` and `scripts/daemon-model.mjs`.
2. Trace each printed step in `src/remote.mjs` or `src/daemon.mjs`. If the source allows the sequence, fix the source and add a regression test. If a guard in the source blocks a step, update the model.
3. After an intentional behavior change, update the model, run `verify.mjs --mutations` and the source regression tests, and advance the sync commit in this file and `scripts/verify.mjs`.
