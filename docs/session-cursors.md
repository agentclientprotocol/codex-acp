# Session cursors

Status: Experimental

A session cursor is a position of a session that a method can act at, as the unstable ACP session cursors RFD defines.
The adapter announces them with `cursor_update` and accepts them in `session/fork` and, for AIR, in [`_session/rewind`](air-extensions.md#session-rewind).

## Cursors

The adapter announces two kinds: the position before a turn, and the [end of the session](#the-end-of-the-session).
Codex cuts whole turns, so a cursor lies at a turn boundary.

- Each `cursorId` identifies a position in one session. Pass the opaque ID from that session’s `cursor_update`. The ID includes the session because Codex preserves turn IDs when it copies history. The same position has the same ID live, on replay and after a restart.
- ACP v1 clients opt in with `clientCapabilities.session.cursors`. A client that does not declare it gets none. ACP v2 clients always get them.
- `capabilities` is `{ "fork": {} }`. A declared v1 AIR client with `sessionRewind` gets `{ "fork": {}, "rewind": {} }` on the cursors before a turn of a session whose thread has paginated, non-ephemeral history. An end cursor has no `rewind`, and neither has ACP v2.

A turn gets a cursor before it when it starts with a visible user message and is not the first turn. These turns get none:

- the first turn of the session: nothing is before it. A session that is resumed without a replay counts as new until its first prompt or until a turn that Codex starts itself completes, so a prompt before either gets no cursor on v1 and v2, whatever the thread holds;
- a steer: a user message inside a turn, or a prompt that joins a turn that already runs, starts no turn;
- a command turn, such as `/compact`;
- a turn whose first message the client does not see: a hidden message (such as the plan implementation prompt), or a turn that starts with something else than a user message, such as a goal continuation that Codex starts on its own.

## Where the adapter announces them

- Replay (`session/load` on v1, `session/resume` with a replay on v2): right after the first visible user message of the turn, anchored `before` that message.
- Live, v1: v1 does not report the prompt that the client sent, so the cursor is anchored `after` the last entity that the client holds: an agent message or thought, a tool call, a compaction or a user message with an id. If the client holds none, the prompt gets no cursor. A replay resets the entities, so after a load the anchor is the last replayed entity.
  When a turn reports no entity (it was cancelled or failed before any output), the next prompt's cursor has the same `after <entity>` anchor, with a different `cursorId`: the client uses the latest.
- Live, v2: when the user message is inserted, anchored `before` it.

## The end of the session

The end cursor lies after the newest turn that ended. A fork at it contains every turn up to and including that turn, also when later turns ran or run.

The adapter announces it, anchored `after` the last entity that the client holds:

- when a prompt ends: before the `session/prompt` response on v1, and before the `idle` state on v2;
- on v2, when a turn that Codex started itself ends, before its `idle` state;
- at the end of a replay.

It announces none when the client got no entity since the last end cursor, such as after a v1 turn without output: nothing places the new end. A `_session/read` gets none either.

## Fork at a cursor

`session/fork` takes the `cursorId` of the standard request. A cursor before a turn copies everything up to that turn. An end cursor also includes the turn that ended.
The request fails with `-32602` for:

- a `cursorId` that is not a cursor of the session: an unknown id, an id that is no cursor, the cursor of the first turn, of a turn without a visible first user message, or of a turn that is still running (or follows one that is);
- an end cursor of a turn that the session does not have or that is still running;
- a `cursorId` together with a `jetbrains.air.fork` [fork point](air-extensions.md#session-fork-point);
- a session id that names a native subagent's child session.

To copy the session through a particular position, send the cursor that advertises `fork` there. To copy through the last completed turn, use its end cursor. If you have no cursor for the position, omit `cursorId` or send `null`. Codex then chooses the latest history it can copy. The response gives the new session ID and its settings. The new session is ready for prompts immediately. The source session keeps its history and cursors.

To display the copied history and learn the fork’s own cursors, call `session/load` on v1 or `session/resume` with `replayFrom: {"type":"start"}` on v2. An unknown source session returns `-32002`.

Older adapter releases issued IDs containing only a turn ID. These still work on the original session and for turns known to have started after a fork was created. For older cursors that could refer to copied history, replay the fork to get its current IDs.
