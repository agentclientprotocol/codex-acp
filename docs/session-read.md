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
    "sessionRead": { "supported": true, "replayFromCursor": {} }
  }
}
```

Check for `replayFromCursor` before sending `replayFrom`. Earlier adapters can ignore the
parameter and replay the entire session. An ACP v1 client using read cursors also advertises
`clientCapabilities.session.cursors: {}` during initialization.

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
- Omit `replayFrom` or send `null` for the original full read and empty result. To follow the
  session, use `{"type":"start"}` once, then `{"type":"cursor","cursorId":"…"}` on later reads.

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

Start with `{"sessionId":"s","replayFrom":{"type":"start"}}`. After the last anchorable
root entity, the adapter can announce a read cursor. For example, these are the parameters
of a `session/update` after the client receives message `m7`:

```json
{
  "sessionId": "s",
  "update": {
    "sessionUpdate": "cursor_update",
    "cursorId": "c7",
    "capabilities": { "read": {} },
    "anchor": { "type": "agent_message", "messageId": "m7", "position": "after" }
  }
}
```

The successful RPC result selects the cursor for the delivered history, including recorded
child sessions: `{"cursorId":"c7"}`. Store the transcript and this ID together. An empty
history has no entity to anchor to and yields `{}`. Ask from `start` again in that case.

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "_session/read",
  "params": { "sessionId": "s", "replayFrom": { "type": "cursor", "cursorId": "c7" } }
}
```

Use the same session and rendering options and pass the opaque ID unchanged. Updates arrive
through ordinary notifications. A quiet poll returns the same ID. When retained history
advances, the result covers the updates just delivered. A child can advance while its parent
is quiet. A tool result can arrive for a previously seen call. If the adapter cannot express
the change against the saved view, it rejects the cursor.

The read cursor can survive an adapter restart. Keep using the same Codex home, adapter
version and client rendering capabilities. Clients whose SDK omits extension fields from
typed `cursor_update` notifications can use the ID selected by the successful read response.

The adapter checks the retained root and child entries even on a quiet poll. Codex exposes
page cursors and item IDs, but no revision covering the whole replay. An unchanged view takes
one storage scan and sends no transcript content. An initial or changed view takes two scans
and renders the history once. Local verification time grows with the retained history.

Stage each read until its RPC succeeds, including on v2 where metadata can follow
`replay_complete`. On `invalid_cursor`, read from `start` into a fresh view and replace the old
transcript on success. On cancellation, disconnect, or a temporary read failure, discard the
attempt's updates and keep the last committed transcript and cursor for retry.

The request uses the shape of v2 `replayFrom` and the session cursor's opaque `cursorId`.
The `cursor` variant and its `read` capability belong to this extension. They apply to
`_session/read`; v2 `session/resume` continues to use its own negotiated replay behavior.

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
