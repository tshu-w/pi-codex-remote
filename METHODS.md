# Codex app-server methods

Generated from the Codex 0.179.0 schema and `src/methods.mjs`. 60 implemented, 9 empty, 128 unimplemented. Full definitions and experimental markers are in [vendor/](vendor/).
Empty methods return no resources; unimplemented requests return -32601. Wildcards cover methods not already listed above them.

## Sessions and history

| Methods | Status | Limits and behavior |
| --- | --- | --- |
| `thread/start`, `thread/unsubscribe` | implemented | Config overrides Pi cannot honor are rejected; unknown config overrides are ignored |
| `thread/resume` | implemented | Sessions open in another Pi are read-only, unless a pi-agents host has them; path must match threadId; history overrides are unsupported. developerInstructions and unknown config overrides are ignored, and a Side Chat keeps the instructions it was opened with; config overrides Pi cannot honor are rejected |
| `thread/fork` | implemented | Whole thread, through a turn, or before a turn. A Side Chat (attachToSource or ephemeral) copies what the thread's model sees on the branch last written to its file, from its latest compaction on, also while it runs, into a Pi of its own outside pi-agents, with developerInstructions added to its system prompt; attached ones are kept in Codex Remote's state directory, ephemeral ones in a temporary directory removed when they close |
| `thread/archive`, `thread/unarchive`, `thread/delete` | implemented | Moves the session file to the macOS Trash; its Side Chats stay, hidden; Restores the session file from the Trash; Moves the session file to the macOS Trash and removes the thread from Codex Remote, with its Side Chats |
| `thread/name/set` | implemented |  |
| `thread/list`, `thread/loaded/list`, `thread/read`, `thread/turns/list`, `thread/items/list`, `thread/items/read` | implemented | thread/list shows Side Chats only with attachedToThreadId, or with includeAttachedThreads when searching by searchTerm |
| `thread/search`, `thread/search/*` | implemented | Session names and message text on the active branch |
| `thread/searchOccurrences` | implemented | Visible user messages and final assistant messages, with UTF-16 match ranges and turn cursors |
| `thread/timeline/list` | implemented | Ordinary history only; newest page first, chronological order within each page |
| `thread/metadata/*`, `thread/readState/update`, `thread/images/*`, `fuzzyFileSearch`, `fuzzyFileSearch/*` | unimplemented |  |

## Conversation, queues and organization

| Methods | Status | Limits and behavior |
| --- | --- | --- |
| `turn/start`, `turn/steer`, `turn/interrupt` | implemented | additionalContext is ignored; include needed context in the message. Default collaborationMode maps model and effort; conflicts, plan mode, custom instructions and nonempty disabledPluginIds are unsupported |
| `thread/settings/update` | implemented | Model and thinking level only |
| `thread/inject_items` | implemented | User message items with input_text content, and what a visualization sends, its follow-up or saved state (`untrusted_input` call and output), which the model gets as untrusted input; the model sees them from the next model call on, also while Pi works, and they do not show as turns |
| `thread/compact/start`, `thread/revert` | implemented | Keeps the abandoned branch in the Pi session file |
| `thread/queue/*` | implemented | Loaded Remote-owned threads automatically consume queued input; interrupt pauses consumption; Durable pending submissions; text and base64 data URL images only; Loaded Remote-owned threads only; resumes a paused queue. Uncertain dispatches are not retried: inspect history before deleting and resubmitting the entry |
| `thread/goal/get`, `collaborationMode/list` | empty |  |
| `threadSection/list` | unimplemented |  |
| `thread/goal/*`, `threadSection/*`, `thread/section/move`, `project/*` | unimplemented |  |
| `thread/realtime/*`, `thread/sample`, `thread/sample/cancel`, `thread/prediction/request` | unimplemented |  |
| `turn/settings/update`, `review/start`, `thread/prepareApprovedPlan` | unimplemented |  |
| `thread/increment_elicitation`, `thread/decrement_elicitation`, `thread/approveGuardianDeniedAction`, `thread/guardianReview` | unimplemented |  |

## Commands and files

| Methods | Status | Limits and behavior |
| --- | --- | --- |
| `thread/shellCommand` | implemented | Pi `!` command: runs Pi user_bash hooks without a sandbox and adds the output to the session context |
| `command/exec`, `command/exec/write`, `command/exec/terminate` | implemented | Official Codex Seatbelt sandbox via `codex sandbox`, with process/spawn's read limits; readOnly or workspaceWrite only, no network, no PTY |
| `thread/backgroundTerminals/list` | empty | Pi has no background terminal registry |
| `process/spawn`, `process/writeStdin`, `process/kill` | implemented | Commands run in Codex's read-only Seatbelt sandbox (no network; no reads of credential files or Codex Remote's state; no writes) in a folder `fs/getMetadata` answers; `cat <file>` from `/` reads as `fs/readFile`; no PTY; For processes Codex Remote runs |
| `thread/backgroundTerminals/*`, `command/exec/resize`, `process/resizePty` | unimplemented |  |
| `fs/watch`, `fs/unwatch`, `fs/createUniqueDirectory` | unimplemented |  |
| `fs/*` | implemented | Private attachment cache, image previews, and read-only regular files at normalized absolute paths, except blocked credential paths; Optional visualization setup returns EACCES; Metadata of regular files and folders at normalized absolute paths, except blocked credential paths and Codex Remote's own state directory, where only the folders and files of thread visualizations answer |
| `thread/attachment/list` | empty |  |
| `thread/attachment/add`, `thread/attachment/remove`, `thread/attachmentOwner/list` | unimplemented |  |

## Models, configuration and extensions

| Methods | Status | Limits and behavior |
| --- | --- | --- |
| `model/list` | implemented | Pi scope plus current/subscribed models; includeHidden or no scope returns all available models |
| `modelProvider/capabilities/read` | implemented | Codex provider capability flags are false; this does not restrict Pi tools |
| `modelProvider/*` | unimplemented |  |
| `permissionProfile/list`, `configRequirements/read` | implemented | Only :danger-full-access; Pi permission hooks still apply; Only Pi execution without a Codex sandbox |
| `config/read` | implemented | Current Pi model and thinking level; no Codex config layers |
| `config/batchWrite` | implemented | Validates model and model_reasoning_effort only; Pi settings stay unchanged |
| `skills/list` | implemented | Pi skills, read-only |
| `mcpServerStatus/list` | implemented | Empty unless the MCP Apps switch is on (README); then only the server pi, without tools |
| `experimentalFeature/list`, `hooks/list`, `plugin/list`, `plugin/installed`, `app/list` | empty |  |
| `config/*`, `experimentalFeature/*`, `windowsSandbox/*` | unimplemented |  |
| `mcpServer/resource/read` | implemented | Only with the MCP Apps switch on (README), otherwise -32601: a visual of the server pi, read from the conversation's visualization folder as fs/readFile reads it |
| `skills/*`, `plugin/*`, `app/*`, `marketplace/*`, `mcpServer/oauth/login`, `mcpServer/event/stream/start`, `mcpServer/event/stream/stop`, `mcpServer/tool/call` | unimplemented |  |

## Connection, accounts and other requests

| Methods | Status | Limits and behavior |
| --- | --- | --- |
| `initialize` | implemented |  |
| `account/read` | implemented | Returns no account information; Pi manages model authentication |
| `getAuthStatus` | implemented | Legacy handshake; Pi manages authentication, no token is returned |
| `remoteControl/*`, `account/*`, `accountSession/*`, `userVerification/*` | unimplemented |  |
| `rollout/*` | implemented | Acknowledged; Pi keeps no rollouts to compress |
| `thread/memoryMode/set`, `thread/memory/read`, `memory/*` | unimplemented |  |
| `environment/*`, `thread/environment/*`, `externalAgentConfig/*` | unimplemented |  |
| `server/diagnostics`, `feedback/upload`, `feedback/save`, `mock/*` | unimplemented |  |
