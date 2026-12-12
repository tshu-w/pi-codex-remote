---
name: verify-codex-remote-turns
description: "Model-check pi-codex-remote turn, steer, notice/external turn, and durable queue state machines in src/handlers/turns.mjs, src/handlers/queue.mjs, and src/protocol.mjs. Use when changing turn/steer, turn/interrupt, startTurn, event() handling of message_end, agent_start, agent_settled, or compaction, startExternalTurn, readPriorEntries, nextTurn, reconcileEntries, recordUsers, finish, finishNotification, the thread/queue/* handlers, dispatchQueue, scheduleQueue, queueFinished, queuePause, queueResume, acquireThreadMutation, or handle()'s mutating-method list."
---

# Verify Codex Remote turns, steers, notices, and the durable queue

`scripts/verify.mjs` runs a breadth-first model check over hand-written models of the turn code. It explores every interleaving within small bounds and prints the shortest counterexample for each invariant that fails. The models do not run production code.

## Run

The models match sync commit `22e0513`. Check for drift first:

```bash
git diff 22e0513 -- src/handlers/turns.mjs src/handlers/queue.mjs src/protocol.mjs src/handlers/threads.mjs src/sessions.mjs
node .pi/skills/verify-codex-remote-turns/scripts/verify.mjs
node .pi/skills/verify-codex-remote-turns/scripts/verify.mjs --mutations
```

`verify.mjs` exits `0` only when no run is truncated, every run without findings has zero violations, and each run with findings fails exactly on the invariants listed for it under `FINDINGS` in `verify.mjs`. `--mutations` injects 20 single-point faults. Since commit `29e1d2f` added `await active.rpc.refresh()` between the steering chain's `interrupted` check and sending `steer`/`prompt`, `turn/interrupt`'s `await active.inputs` is now the single guard keeping a steer from reaching Pi after `abort` (`dropInterruptInputsWait`). A fault counts as caught only when it breaks its target invariant in a run whose baseline keeps that invariant, so an old finding cannot count. Then run the source tests with `npm test`.

## Models

A Pi step is one stdout record together with the synchronous `event()` call it triggers. A Remote step is the synchronous code between two awaits, with these folds:

- an `rpcEntries()` read is one step together with the code that uses its result;
- `finish()`'s `rpc.refresh()` is folded into its next step;
- Pi's receipt of a `steer` or `prompt` is part of `turn/steer`'s synchronous send (while the preceding `active.rpc.refresh()` is its own step);
- awaits that settle in microtasks are part of the step around them, such as `requireQueue()` on a cached thread.

The folds hide interleavings inside those reads. Records in one stdout chunk run before pending continuations, so Pi records may arrive between any two Remote steps. A task that acquires the thread mutation runs its first step before any Pi record.

| Model | Covers | Invariants |
| --- | --- | --- |
| `turn-steer` (`steer-model.mjs`) | `startTurn` (a prompt Pi runs, or one it handles as a command and then `finish()`), `turn/steer` guard, `active.inputs` chain (`rpc.refresh()` choosing `steer` vs `prompt({ streamingBehavior: 'steer' })` and `drop()`), `turn/interrupt` stopping, `event()` for user, assistant, and `agent_settled`, `reconcileEntries`, `recordUsers`, `finish`, `finishNotification`. One Codex turn, up to two steers (each queued, prompted when idle, or handled), one interrupt, one tool call. | `Inv_UserItemOnce`: each Pi user entry is shown once, with the item ID its mapping records. `Inv_UserClientId`: live items and mappings carry the clientId of the request that sent the input. `Inv_SteerStaysInTurn`: a steer stays in the turn that `turn/steer` returned, with `steer: true` in its mapping. `Inv_CompletedAfterRecording`: `turn/completed` follows every user item and mapping of its turn. `Inv_NoSteerAfterAbort`: no steer reaches Pi after `abort`. `Inv_SteerResultHonest`: a failed steer was not taken, and a successful one is taken unless interrupted. |
| `notice-turns` (`notice-model.mjs`) | `event()` for notices (plain and Agent results), `agent_start`, user, assistant, `agent_settled`, `compaction_start`, and `compaction_end`; `startOperationTurn`, `startExternalTurn` and a compaction turn Pi starts (`readPriorEntries`: `priorEntries` from `messageEndsAt`, without a compaction turn's compaction entries), `nextTurn` (the ended turn completes once its `active.inputs` land) with `notify()`'s `turnHolds` and `releaseTurn`, `mapCompaction` (latest match)/`persistCompaction`, `finish` with `busy()` and `finishAfterCompaction`, `finishNotification`. Hosted Pi with no Codex turn. Action sets: notices `N1` and `N2`, Agent result `AG`, terminal run `RUN`, and Pi-started compaction `CMP`; an `ordered` run takes its actions in the listed order only. | `Inv_ShownOnce`. `Inv_NoItemAfterTurnCompleted`: no item of a turn after its `turn/completed`. `Inv_TurnsInOrder`: the client gets nothing of a turn, its `turn/started` included, before every earlier turn completed. `Inv_CompactionCompletesBeforeTurn`. `Inv_PriorEntriesExcludeOwn`: a turn never counts entries it shows as prior. `Inv_LiveMatchesHistory`: once idle, every entry is shown live and mapped to the same item ID and turn, so history matches what was shown live. |
| `durable-queue` (`queue-model.mjs`) | `thread/queue/add`, `update`, `delete`, `reorder`, `start`; `dispatchQueue`, `scheduleQueue`, `queueFinished` (`queuePausing`), `queuePause` (keeps `paused: true` in memory when its write fails), `queueResume`, `saveQueue`; `handle()`'s FIFO thread mutation and its `queueResume` after `turn/start`; `turn/interrupt`; `close()` (`queueClosing`); one crash and restart, which keeps only `threads.json`. Prompt responses may fail after Pi ran them. | `Inv_AtMostOnceSend`: no submission is prompted twice, across restarts. `Inv_NoSilentLoss`: an acknowledged submission leaves the queue only by being sent or deleted. `Inv_SentStaysUncertain`: a sent submission still in the queue carries the intent and its sent content, so it cannot be resent or edited. `Inv_IntentNamesQueuedItem`. `Inv_NoAutoDispatchAfterHalt`: after a Codex turn fails or is interrupted, `scheduleQueue()` dispatches nothing until the user sends `turn/start` or `thread/queue/start`. A restart keeps this obligation only if `paused: true` reached `threads.json`. |

## Open findings

`verify.mjs` prints each finding's counterexample. Within a run, a finding hides later violations of the same invariant. The runs without findings still check those invariants in full.

- **F2** (`[N1,N2,CMP]`, `[RUN,CMP,N1]`): a compaction ends before the first `rpcEntries()` of an external turn returns. `startExternalTurn` counts only messages as its own entries, so the compaction entry becomes prior, `persistCompaction` fails, and the turn fails. The compaction is then shown live but never mapped, so these runs also break `Inv_LiveMatchesHistory` through F2. The run `[CMP,N1,RUN]` (ordered) starts with the compaction, so no external turn sees it, and checks Pi-started compaction turns in full.
- **F5** (`turn-steer [1 steer]`): `startTurn()` keeps its initial user entry in `active.users` when Pi handles the prompt as a command (`disposition: 'handled'`). Since `29e1d2f`, a steer already chained on `active.inputs` sees `!isStreaming` in `rpc.refresh()` and sends `prompt({ streamingBehavior: 'steer' })`; Pi runs it as a user message, which consumes `active.users[0]` (`startTurn`'s `clientId`, without `steer: true`), breaking `Inv_UserClientId` and `Inv_SteerStaysInTurn`.
- **F6** (`turn-steer [prompt-only]`): when a steer `S1` races with Pi settling after `rpc.refresh()`, fails on `!isStreaming && pendingMessageCount > 0`, and `drop()`s itself while remaining in Pi's steering queue, a second steer `S2` already chained on `active.inputs` sees `!isStreaming` and (since `29e1d2f`) sends `prompt({ streamingBehavior: 'steer' })`. Pi starts a new run in the same turn and consumes the failed, dropped `S1`, breaking `Inv_SteerResultHonest`, `Inv_UserClientId`, `Inv_SteerStaysInTurn`, `Inv_UserItemOnce`, and `Inv_CompletedAfterRecording`. `turn-steer [1 steer, prompt-only]` checks all six invariants and all five `turn-steer` mutations without F5 or F6.

Fixed, with regression tests in `tests/hosted.test.mjs`: F1 (an Agent card shown after `turn/completed` when `nextTurn()` ended its turn first; `nextTurn()` now completes that turn after its `active.inputs`, even if they fail, and only there (`active.split`); the new turn's notifications wait for it, and steers still waiting for its inputs fail), F3 (a Pi-started compaction turn without `priorEntries`, whose joining notices and user input were never mapped; `mapCompaction` takes the latest match, as such a turn does not count older compactions as prior), and F4 (an earlier `scheduleQueue()` dispatching before `queueFinished()`'s pause was written, or after that write failed).

When a fix lands, the run reports `FINDING NO LONGER REPRODUCES`. Remove the finding from `FINDINGS` and from its runs' `known` lists, mirror the fix in the model, and add a regression test.

## Limits

- Bounds: one thread; two steers, one interrupt, and one tool call; at most five Pi actions per notice run; two queued submissions, one crash, and one `close()`.
- Not modeled: host stops and reopens. pi-agents resends pending reads after it reopens a session, and a failed reopen ends in `process_exit`.
- Abstractions: entry and item IDs are deterministic stand-ins for UUIDs; `rpcEntries()` is one atomic read; `saveMetadata` failures, `thread/shellCommand`, `entry_appended` hook compaction, history projection internals (`projectHistory`), `message_user` answer/loadout tracking (`rpc.loadout`, `active.told`, `joinExternalTurn`), sub-agent bookkeeping, and Pi's real queue semantics beyond FIFO steering at turn boundaries are not modeled. After a split, `turn-steer` stops tracking the next turn; only a broken steer flag or F6 splits a turn there, so a steer that waits for a turn input split (`active.split`) and failing `active.inputs` or `rpc.refresh()` are covered by `tests/hosted.test.mjs` only.
- Queue runs never let `startTurn` fail before it prompts; such a failure leaves an intent for a prompt that never ran, which blocks the submission until the user deletes it.

## Triage a counterexample

1. Compare the drift diff with the model step named in the trace. Each step label names the code path it stands for.
2. If the source allows the sequence, it is a bug: report it, add it to `FINDINGS` if it is not fixed now, and add a regression test when it is fixed. If a source guard or the event loop's ordering blocks a step, fix the model.
3. After an intended behavior change, update the model and mutations, rerun `verify.mjs --mutations` and `npm test`, and advance the sync commit here and in `verify.mjs` only after confirming that the models describe the new code.
