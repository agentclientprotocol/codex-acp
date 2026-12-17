# Read-only session history

`_session/read` streams a stored Codex session's history as ordinary `session/update`
notifications without calling `thread/resume`, acquiring the thread's exclusive writer lock,
starting MCP servers, or leaving the session open on the adapter.

Clients can use `_session/read` to preview a session that is currently open in another Codex
client (such as the Codex desktop app, CLI, or another IDE), where `session/load` and
`session/resume` fail with `thread_active_writer`, or to inspect stored/archived sessions
without taking ownership.

## Capability

The adapter advertises `_session/read` in the `initialize` response on both ACP v1 and v2:

```json
{
  "_meta": {
    "sessionRead": { "supported": true }
  }
}
```

On v1, clients opt in to cursors with `clientCapabilities.session.cursors: {}`. V2 clients
receive cursors automatically. A cursor can be used with `_session/read` when its
`cursor_update` has `capabilities.read` or a successful read returns it as `cursorId`.

## Request

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "_session/read",
  "params": {
    "sessionId": "019c6e27-e55b-73d1-87d8-4e01f1f75043",
    "cwd": "/work/project"
  }
}
```

- `sessionId` is required and must be a non-empty string. Subagent child session IDs are
  rejected with `-32602` (`Invalid params`), matching `session/load` and `session/resume`;
  recorded child histories are replayed as part of their parent session.
- `cwd` is optional (and may be `null`). When provided, it must be an absolute path; relative
  paths fail with `-32602` (`Invalid params`). When omitted or `null`, the adapter uses the
  `cwd` recorded on the Codex thread for file-citation link resolution.
- `_meta` is optional and may be `null`.
- Omit `replayFrom` or send `null` for a full read with an empty result. To follow the session,
  use `{"type":"start"}` once, then `{"type":"cursor","cursorId":"…"}` on later reads. On v1
  without cursor opt-in, `start` performs a full read with an empty result and a cursor
  request fails with `invalid_cursor`.

## Replay behavior

The adapter reads the thread metadata and items through the read-only Codex App Server API
(`thread/read` and `thread/items/list` for paginated history, or `thread/read` with
`includeTurns: true` for legacy history) and replays them through the same item renderer used by
`session/load` and `session/resume`:

- User messages, assistant messages, reasoning, tool calls, plans, compactions, review boundaries,
  session title (`session_info_update`), and recorded subagent histories are emitted as
  `session/update` notifications for `sessionId` (and any replayed child sessions).
- Clients that support session cursors receive fork positions during replay. A read with
  `replayFrom` can also announce a root cursor with the `read` capability.
- On ACP v2, `replay_complete` ends the history replay. Session metadata can follow before the response resolves.
- Live runtime state (`state_update`, `available_commands_update`, live background terminal
  recovery, and live subagent subscriptions) is not attached. When the response arrives,
  all replay delivery state on the connection is cleared, so a later `session/load` or
  `session/resume` starts cleanly.

## Following a session

Start with `{"sessionId":"s","replayFrom":{"type":"start"}}`. The adapter announces a
root `cursor_update` with `capabilities: {"read":{}}` anchored after the last root entity.
On success, save the response's `cursorId` together with the transcript. This also works
with typed SDKs that omit `read` when decoding cursor capabilities. An empty history
has no anchor. Read from `start` again if the response contains no ID.

```json
{"sessionId":"s","replayFrom":{"type":"cursor","cursorId":"c7"}}
```

Pass the opaque ID unchanged, including after a reader restart. Stage the updates until
the response arrives. If a cursor request succeeds with `cursorId`, append the new updates
to the saved transcript and save the returned ID. Updates can include additions to
recorded child sessions. A quiet poll returns the same ID.

On v2 the root title is current session info. A rename keeps the history cursor and
delivers the current title in `session_info_update` after `replay_complete`. Apply
this update even when the response returns the same cursor. A quiet poll repeats the
title so a client can retry after losing a response. On v1 the replayed title
is part of the transcript, so a rename can invalidate its cursor.

The `disconnected` state of an unfinished native subagent session is also current state. A read
sends it after the history and the cursor, for each such state that the saved cursor does not have.
It does not change the history prefix, so a later root item does not invalidate a saved cursor.
The outcome of the last turn of a standard subagent is part of the transcript, so a new turn
of that child can invalidate a saved cursor.

Earlier adapters can ignore `replayFrom` and return `{}` after a full replay. If a request
with a saved cursor returns `{}`, replace the transcript with the full replay and clear
the saved cursor. A cursor-aware adapter either succeeds with `cursorId` or returns an
error for a cursor request.

If an earlier update changed, for example when a stored pending tool call was replaced
by its final result, the adapter can return `invalid_cursor`. Read from `start` and replace
the old transcript only after the new read succeeds. On a cancelled or failed read,
discard staged updates and keep the last committed cursor.

For a cached paginated session with a persisted latest item and no pending items, a quiet
poll checks thread metadata and the newest persisted item without paging through history.
For each recorded subagent that the replay read, it also checks the metadata, the newest
item and the newest turn of the child. A replay that reads the stored messages between standard subagent
sessions gives no such checkpoint. This relies on Codex's paginated store
writing each completed item once. The adapter compares ordinary replayed
updates on a cache miss, after a restart, or when the storage checks detect a change.
A new or changed view is checked a second time before delivery so a rewind during paging
cannot silently combine old and new messages. The adapter skips this second check when the
thread metadata and the newest persisted item are the same after the read as before it.

## Outcomes and errors

| Outcome | Meaning |
| --- | --- |
| `{}` | A full read completed. A read from `start` also returns this when there is no usable root anchor. |
| `{"cursorId":"…"}` | The read completed. Save this cursor with the transcript for the next poll. |
| `-32002` (`Resource not found`) | Codex has no thread with `sessionId` (unless the AIR `sessionIndex` capability is enabled and the error explicitly reports an archived restriction). |
| `-32600` (`Invalid request`, `data.reason: "session_already_open"`) | `sessionId` is already open, opening, closing, or being read on this ACP connection, or was opened/closed concurrently during the read. |
| `-32602` (`Invalid params`) | `sessionId` is empty, refers to a restricted subagent child session, `cwd` is not an absolute path, or `replayFrom` has an unsupported form. |
| `-32602` (`Invalid params`, `data.reason: "invalid_cursor"`) | The ID cannot continue this read. This can happen after a rewind, when earlier retained content changes, or when the ID belongs to another operation or session. |
| `-32603` (`Internal error`) | The verification scans disagreed. Retry the request with the last committed cursor, or from `start` if this was the first read. |
| `-32800` (`Request cancelled`) | The request was cancelled by the client before replay completed. |
