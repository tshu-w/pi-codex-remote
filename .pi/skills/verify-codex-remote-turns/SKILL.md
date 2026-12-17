---
name: verify-codex-remote-turns
description: "Model-check pi-codex-remote turn, steer, notice/external turn, durable queue, message_user answers, join watermark replay, quiet-turn folding, and history projection/search state machines in src/handlers/turns.mjs, src/handlers/queue.mjs, src/handlers/history.mjs, src/protocol.mjs, src/history.mjs, src/pages.mjs, src/codex.mjs, and src/sessions.mjs. Use when changing turn/steer, turn/interrupt, startTurn, event() handling, startExternalTurn, joinExternalTurn, readPriorEntries, nextTurn, reconcileEntries, recordUsers, finish, finishNotification, showTurn, quietTarget, foldTurn, message_user/loadout handling, projectHistory, mergeTurns, foldQuietTurns, historyPage, searchOccurrences, searchableText, or the thread/queue/* handlers."
---

# Verify Codex Remote turns, steers, notices, joins, quiet folding, and projections

`scripts/verify.mjs` runs breadth-first model checks over the turn, queue, `message_user`, join, quiet-turn, and projection state machines. It explores every interleaving within small bounds and prints the shortest counterexample for each invariant that fails. `answers-model.mjs`, `quiet-model.mjs`, and `projection-model.mjs` also exercise production pure helpers (`toUserText`, `completedTextPhase`, `messageUserLoadout`, `projectHistory`, `searchableText`, `foldQuietTurns`, `quietHost`, `canFoldQuietTurn`, `historyPage`, `summaryAnswers`, `turnView`) directly inside their checks.

## Run

The models match sync point `948b135`. Check for drift first:

```bash
git diff 948b135 -- src/codex.mjs src/handlers/turns.mjs src/handlers/queue.mjs src/handlers/history.mjs src/protocol.mjs src/history.mjs src/pages.mjs src/sessions.mjs
node .pi/skills/verify-codex-remote-turns/scripts/verify.mjs
node .pi/skills/verify-codex-remote-turns/scripts/verify.mjs --mutations
```

`verify.mjs` exits `0` only when no run is truncated, every run without findings has zero violations, and each run with findings fails exactly on the invariants listed for it under `FINDINGS` in `verify.mjs`. `--mutations` injects 60 single-point faults across all 7 models. A fault counts as caught only when it breaks its target invariant in a run whose baseline keeps that invariant, so an old finding cannot count. Then run the source tests with `npm test`.

## Models

A Pi step is one stdout record together with the synchronous `event()` call it triggers. A Remote step is the synchronous code between two awaits, with these folds:

- an `rpcEntries()` read is one step together with the code that uses its result;
- `finish()`'s `rpc.refresh()` is folded into its next step;
- awaits that settle in microtasks are part of the step around them, such as `requireQueue()` on a cached thread.

Records in one stdout chunk run before pending continuations, so Pi records may arrive between any two Remote steps (including in the same stdout chunk immediately after a `get_entries` response in `join-external`). A task that acquires the thread mutation runs its first step before any Pi record.

| Model | Covers | Invariants |
| --- | --- | --- |
| `turn-steer` (`steer-model.mjs`) | `startTurn` (run or `handled` command with `dropInitial()`), `turn/steer` guard, `active.inputs` chain (`get_commands` + `rpc.refresh()`, post-refresh gate + `active.answerItem && !hasPendingSteer()` recheck, idle pending check, `users.push`, in-flight `steer` vs `prompt({ streamingBehavior: 'steer' })`, `owner()` turn ID tracking across split, `committed` steer notice preservation, `drop()`), Scenario X answered-turn split (`active.answerItem && !hasPendingSteer()` pre/post-refresh -> `closeAnsweredTurnForStart(T1)` -> reject steer -> `steerSplits` fallback `turn/start(T2)` sending `steer` while streaming with `!t2.sent` pre-send foreign-user exclusion and first post-send user binding `T2`, or `prompt` once settled, or abandoned fallback recovering `scheduleQueue()` on `agent_settled`; 2-steer `answer-split` verifies a committed pending steer keeps `T1` open), `turn/interrupt` (`interruptRequested`, `await active.inputs`, busy/terminal check), decomposed notice split + pending-steer transfer to `T2` (`gate-split`, `endEntries`), `reconcileEntries`, `recordUsers`, `finish`, `finishNotification`. | `Inv_UserItemOnce`, `Inv_UserClientId`, `Inv_SteerStaysInTurn`, `Inv_InputHasOneOwner` (request-returned turn, `clientId`, item ID, and persistent mapping agree; old turns never claim new-turn entries; `T2` never starts before answered `T1` closes; `awaitingSteerUser` excludes `!t2.sent` external users without emitting or mapping them), `Inv_CompletedAfterOwnRecording` (`turn/completed` follows all own user items/mappings and no writeback occurs after completion), `Inv_NoSteerAfterAbort`, `Inv_SteerResultHonest` (includes `steerSplits` fallback not rejected as busy and `scheduleQueue()` recovery on abandoned settle). |
| `notice-turns` (`notice-model.mjs`) | `event()` for notices (plain and Agent results), `agent_start`, user, assistant, `agent_settled`, `compaction_start`, and `compaction_end`; `startOperationTurn`, `startExternalTurn` and Pi-started compaction turns (`readPriorEntries`), `nextTurn` with `turnHolds`/`releaseTurn`, `mapCompaction`/`persistCompaction`, `finish`, `finishNotification`. | `Inv_ShownOnce`, `Inv_NoItemAfterTurnCompleted`, `Inv_TurnsInOrder`, `Inv_CompactionCompletesBeforeTurn`, `Inv_PriorEntriesExcludeOwn`, `Inv_LiveMatchesHistory`. |
| `durable-queue` (`queue-model.mjs`) | `thread/queue/add`, `update`, `delete`, `reorder`, `start`; `dispatchQueue`, `scheduleQueue`, `queueFinished` (`queuePausing`), `queuePause`, `queueResume`, `saveQueue`; `handle()`'s FIFO thread mutation; `turn/interrupt`; `close()` (`queueClosing`); one crash and restart. | `Inv_AtMostOnceSend`, `Inv_NoSilentLoss`, `Inv_SentStaysUncertain`, `Inv_IntentNamesQueuedItem`, `Inv_NoAutoDispatchAfterHalt`. |
| `message-user-answers` (`answers-model.mjs`) | Scenario Y `message_user` in-place merging and `projection.answers` + `mapping.steer` turn-boundary alignment across live events, reconnect `joinExternalTurn`, `full` view, `summary` view (`turnView`/`summaryAnswers`), and timeline entries against independent static oracles. Scenarios: A/B without steer (`A\n\nB` in `muA`), steer-mapped A/B across `stop` (same turn), non-steer user split after `message_user(A)` (`u1 -> muA:A`, `u2 -> muB:B`), parallel out-of-order `tool_execution_end`, join between A and B, failed/non-string/whitespace `message_user` results, and mixed plain `final_answer` + `message_user`. | `Inv_AnswerOnceInRecordOrder`: consecutive valid `message_user` results in one turn merge in record order into the turn's first `message_user` `itemId` (`A\n\nB`), while non-steer user messages after `message_user` split into a new turn; live, join, `full`, `summary`, and timeline match; invalid results stay tool cards. |
| `join-external` (`join-model.mjs`) | `RpcSession` `eventSeq`/`eventSeqAt` watermarks and `joinExternalTurn()` (`joining` buffer, `streamingAtSnap`, `history.branch[history.start]` vs `native`, restoring completed & in-flight tools for both visible and deferred joins, pre-watermark `extension_ui_request` cancellation, unpersisted `openMessage` prefix delta replay, post-watermark replay, error cleanup + `cleanupJoined` + `cancelUi` on both `get_entries` failure and replay-loop throw). Scenarios: same-chunk `get_entries` + tool end/delta/message/settle, hidden notice empty projection, visible/deferred in-flight tools, pre-watermark `extension_ui_request`, unpersisted assistant prefix delta, replay-loop error with trailing UI request, and `get_entries` failure with buffered UI request. | `Inv_JoinNoGapOrReplay`: snapshot-prior items restore once, pre-watermark and failure/replay-error buffered `extension_ui_request` always cancel once, unpersisted assistant prefix deltas are preserved, post-watermark events replay once, and join or replay failure leaves no `joining`/`active`/`waiting` residue. |
| `quiet-turns` (`quiet-model.mjs`) | Deferred quiet turns (`startOperationTurn({ defer, startCapable })`, `showTurn`, `quietTarget`, `dropText`, `foldTurn`, `readPriorEntries` cold-join loadout resolution and withdrawing provisionally held plain text in `message_user` mode, hiding empty quiet turns with no host, mid-turn loadout add/remove, host eligibility, `startTurn` takeover while running vs finishing, `handled` command without user item, `turn/interrupt` across `stop`, and `joinExternalTurn` after `stop` followed by `toolsRemoved` before `agent_settled`). | `Inv_QuietDispositionStable`: a deferred turn reveals only after a confirmed public answer, user join, or confirmed `!startCapable`; plain assistant text in `message_user` mode stays hidden (visible non-answer steps use `reasoning`); live disposition, fold host, and cold re-read (`foldQuietTurns`) match. |
| `projection-anchors` (`projection-model.mjs`) | Real `projectHistory` (incremental `previous` vs cold), `mergeTurns` + `foldQuietTurns`, `historyPage` cursors, shared `markdownText()` + `matches()` + `summaryAnswers()` in `searchOccurrences`, and global `searchableText` across appends, steer/turn mapping updates (`metaRevision`), quiet folds, reconnects, and `pi-agents-agent` entries. | `Inv_ProjectionAndAnchorsStable`: cold read equals incremental read after every append/mapping/reconnect; still-visible unchanged turns keep pagination anchors; `searchOccurrences` and global `searchableText` agree on markdown-rendered text (e.g. `[hello](https://example.com) world`) and target real cards without leaking hidden internal assistant text. |

## Open findings

`verify.mjs` prints each finding's counterexample. Within a run, a finding hides later violations of the same invariant. The runs without findings still check those invariants in full.

- **F2** (`[N1,N2,CMP]`, `[RUN,CMP,N1]`): a compaction ends before the first `rpcEntries()` of an external turn returns. `startExternalTurn` counts only messages as its own entries, so the compaction entry becomes prior, `persistCompaction` fails, and the turn fails. The compaction is then shown live but never mapped, so these runs also break `Inv_LiveMatchesHistory` through F2. The run `[CMP,N1,RUN]` (ordered) starts with the compaction, so no external turn sees it, and checks Pi-started compaction turns in full.

Fixed, with regression tests and mutation guards:
- **F1**, **F3**, **F4** (`tests/hosted.test.mjs`).
- **F5** (`startTurn` now calls `dropInitial()` on `disposition: 'handled'`; guarded by `keepHandledInitialUser` mutation).
- **F6** (`turn/steer` now rechecks active state after `get_commands`/`rpc.refresh()` and rejects idle prompts when `pendingMessageCount > 0`; guarded by `skipIdlePendingCheck` and `skipPostRefreshGate` mutations).

When a fix lands, the run reports `FINDING NO LONGER REPRODUCES`. Remove the finding from `FINDINGS` and from its runs' `known` lists, mirror the fix in the model, and add a regression test.

## Limits

- Bounds: one thread; two steers, one interrupt, one gate split, and one tool call in `turn-steer`; at most five Pi actions per `notice-turns` run; two queued submissions, one crash, and one `close()` in `durable-queue`; bounded scripted scenarios in `answers-model`, `join-model`, `quiet-model`, and `projection-anchors`.
- Not modeled: host stops and reopens, `saveMetadata` disk I/O failures, `thread/shellCommand`, `entry_appended` hook compaction, image attachment rewriting, and Pi's real queue semantics beyond FIFO steering at turn boundaries.
- Queue runs never let `startTurn` fail before it prompts; such a failure leaves an intent for a prompt that never ran, which blocks the submission until the user deletes it.

## Triage a counterexample

1. Compare the drift diff with the model step named in the trace. Each step label names the code path it stands for.
2. If the source allows the sequence, it is a bug: report it, add it to `FINDINGS` if it is not fixed now, and add a regression test when it is fixed. If a source guard or the event loop's ordering blocks a step, fix the model.
3. After an intended behavior change, update the model and mutations, rerun `verify.mjs --mutations` and `npm test`, and advance the sync point here and in `verify.mjs` only after confirming that the models describe the new code.
