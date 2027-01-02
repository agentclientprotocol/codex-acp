# Native subagent sessions

`codex-acp` reports Codex subagents as ACP child sessions through one of two contracts. A connection gets one contract, never both.

- The **standard contract** follows the ACP [subagent sessions specification](https://agentclientprotocol.com/protocol/v2/subagents): `subagent_update`, `session_message`, and `session` tool call content.
- The **AIR legacy contract** serves Air v1 clients with `subagent_spawned` and `subagent_state_update`.

ACP v2 always uses the standard contract, including for Air clients.

Without either contract, a subagent stays an ordinary tool call on the root session. See [Fallback](#fallback).

On ACP v1, cancelling the root prompt interrupts active descendants and their foreground commands, even when the client displays them as ordinary tool calls. Commands already running in the background continue.

## Standard contract

### Capability negotiation

- A v1 Client opts in with `clientCapabilities.subagents: {}`. Without it, the adapter sends none of the updates below.
- A v2 Client needs no capability. Subagent updates are part of the v2 session model.
- There is no Agent-side capability. The `initialize` response to a standard Client does not contain `agentCapabilities.sessionCapabilities.subagents`.

### Cancellation

- On ACP v2, `session/cancel` stops the selected child and its foreground descendants. It preserves listed background work and its requests.
- On ACP v1, child `session/cancel` also stops descendant work. Both versions preserve parent and sibling work.
- On ACP v2, root `session/cancel` stops foreground work, including foreground descendants. It preserves listed background work and its requests.
- Root `session/close` stops child work and withdraws child requests.

### Association updates

- The adapter sends `subagent_update` on the immediate parent before any update, permission request, or elicitation that bears the child's session ID. Ancestors are announced before descendants.
- A child keeps one session ID across assignments, idle periods, and replay. When Codex identifies a spawned thread and its immediate parent in `thread/started`, the adapter can deliver child output before the parent's activity item arrives.
- The parent's `title` for the child comes from the Codex agent path. A thread rename updates `session_info_update.title` on the child. History replay restores the child's saved conversation title, including an explicit clear when Codex reports it as `null`.
- `description` is the role that Codex assigned to the child (`agentRole`). It is omitted when Codex reports no role. It never holds the task prompt.
- `capabilities.cancel` is advertised only while the child's current turn can be interrupted. `session/cancel` with the child's ID interrupts that work. On v2 it skips listed [background work](background-work.md); a child terminal with its own `capabilities.cancel` can be stopped with `terminal/cancel` without interrupting the child turn. Other client-initiated requests for a child session are rejected.
- `state` reports `running`, `requires_action`, `idle` with a `stopReason`, or `unknown` when observability is lost. A v2 Client also gets the same `state_update` on the child session. There is no terminal child state.
- `cwd` is reported as described in [Directories](#directories).

### Messages between sessions

Codex reports a delegation, follow-up, or delivered reply as a `session_message` in the transcript where the adapter observed it. The message IDs are stable across live updates and replay.

- A completed `subAgentActivity` of kind `started` or `interacted` identifies the sender and recipient of a task or message. The sender gets an outgoing entry with ID `<item id>:to:<receiver thread id>`. A completed `spawnAgent`, `sendInput`, `sendMessage`, or `followupTask` collaboration call with a prompt also supplies an outgoing entry. Failed or interrupted calls supply none.
- Codex's multi-agent runtime records addressed messages in the recipient's local rollout. A received task, follow-up, or final answer gets an incoming entry with its recorded ID and the known participant IDs. For example, the parent sees the worker's delivered answer in its own transcript. An older child `userMessage` supplies an incoming entry on the child using the Codex item ID. Its sender is known only if a matching outgoing view was observed.
- Plaintext bodies appear in `content`. Codex can encrypt the task or a follow-up. Both views can still identify the participants and link to each other, with the body omitted. The adapter reports a delivery only for the thread that received it.
- The adapter links matching observed views with `senderMessageId` and `recipientMessageId`. It leaves ambiguous matches unlinked. Codex omits addressed messages from the app-server item history, so the adapter reads the local `.jsonl` or `.jsonl.zst` rollout when available. With an unavailable rollout, the sender still gets the delegation or interaction reported by Codex, and the child still streams its ordinary output.

On a large plain rollout, live delivery can start at the current turn when its start is recorded near the end of the file. Otherwise the adapter scans from the beginning. A full replay needs the entire index. Replays on the same attachment reuse it and read newly appended bytes. Replacing the file or changing a compressed rollout rebuilds the index.

### Collaboration tool calls

- The child announcement and any observed task message represent a successful `spawnAgent` that identifies its child. If Codex reports a failed or interrupted spawn, the sender's transcript shows the failed tool call, including when no child was created.
- Other collaboration calls (`wait`, `sendInput`, `closeAgent`, and so on) stay visible on the sender's session. Their `content` holds one `{ "type": "session", "sessionId": ... }` entry for each known receiver, including the root. `rawInput` still holds the Codex thread IDs.
- Codex can wait for any activity without naming a receiver. This call appears as **Wait for agent activity** and carries no session reference.

### Session load

`session/load`, and v2 `session/resume` with `replayFrom`, replay each recorded child conversation once, before the response. Replay reports the same announcements, session messages, and session references as the live path. The latest recorded turn outcome is historical state on the parent's `subagent_update`, not a live `state_update` for the child. Replay grants no cancel capability.

On v2, the root and each announced child get exactly one `replay_complete`, including children with no retained content. A parent's marker separates historical child associations from current child state and capabilities reported on that parent. Live updates, state snapshots, and requests follow the boundary for their session. Root activation and child controls still wait for the successful resume response. A resume without `replayFrom` sends no replay boundary. V1 `session/load` uses the response as the freshness boundary.

V2 replay omits historical child configuration. Only a restored child's current configuration is reported. V1 load keeps recorded child configuration in history.

A missing or incomplete child transcript adds one advisory on the root session. On v1 this is a thought. On v2 it is a live notice after `replay_complete`, not retained history.

### Directories

Directory information is part of `subagent_update` on the immediate parent, on both ACP versions.

The adapter reports an absolute `cwd` from the child's verified thread start, settings, or loaded-thread read. Settings received before the child is announced are applied before its buffered output. Relative file citations resolve in the child's known working directory and otherwise inherit the immediate parent's directory. Replay resolves citations using the directory saved with each thread.

Announcements do not reset directory fields while readback is pending. Omission preserves a retained override. `null` would explicitly restore inheritance from the immediate parent, not report an unknown directory. Readback does not block child output, and a superseded read cannot replace newer settings.

The adapter verifies the child's ID, parent, and loaded state before accepting readback. It does not report relative paths or infer directories from provider IDs. Codex does not expose an authoritative ACP additional-directory list for children, so the adapter omits that field. It does not copy parent roots or treat writable sandbox paths as workspace roots. `[]` would mean explicitly no additional directories, not unknown directories.

## AIR legacy contract

This contract applies only to an ACP v1 client that declares `_meta.jetbrains.air`.
It does not use `subagent_update`, `session_message`, or `session` tool call content.
See [AIR extensions](air-extensions.md#native-subagent-sessions).

### Capability negotiation

- Air v1 opts in with `nativeSubagentSessions` in `_meta.jetbrains.air.capabilities`, or with `clientCapabilities.subagents: {}`.
- The adapter answers an AIR Client with `agentCapabilities.sessionCapabilities.subagents: {}` on v1 and lists `nativeSubagentSessions` in its own `_meta.jetbrains.air.capabilities`.

### Lifecycle events

- The adapter sends `subagent_spawned` before any child output. Its `task` field holds the prompt.
- It uses the child session ID for later messages, thoughts, plans, tools, permissions, and elicitations.
- It sends one `subagent_state_update` on the immediate parent, with `completed`, `failed`, `cancelled`, or `disconnected`.
- The adapter advertises an empty child capability object. It does not support targeted child cancel or close operations.

### Turn end

A completed parent turn waits for its child sessions before the adapter answers `session/prompt`.
With `backgroundSubagents` in `_meta.jetbrains.air.capabilities`, the adapter answers at once.
The child sessions continue: their output, permission requests, elicitations and `subagent_state_update` arrive after the response.

### Session load

`session/load` reconstructs the child tree from Codex history. It reports an orphan as `disconnected` when the history does not prove an outcome. Live timeout, `shutdown`, and `notFound` fallbacks use `failed`.

## Fallback

Without either contract, the subagent lifecycle stays an ordinary ACP tool call. Child permission and elicitation requests stay on the root session.
