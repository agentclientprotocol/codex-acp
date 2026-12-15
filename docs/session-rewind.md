# Session rewind

Status: Experimental

`session/rewind` removes the history after a [session cursor](session-cursors.md) from a session, as the unstable ACP session rewind RFD defines.
The session keeps its id. A client uses it to let the user edit an earlier message: it rewinds to the cursor before the message, then sends the new prompt.

AIR clients can still call the older [`_session/rewind`](air-extensions.md#session-rewind) extension, which refuses where this method stops work.

## Capability

- The client opts in with `session.rewind` in its capabilities: `clientCapabilities.session.rewind` on ACP v1, together with `session.cursors`, and `capabilities.session.rewind` on ACP v2.
- The agent has no capability of its own. For a client that opted in, it adds `rewind` to the `capabilities` of each cursor that the method accepts: the cursor before a turn (`before:<turnId>`) of a session whose thread has paginated, non-ephemeral history. Codex cannot revert another thread. An end cursor has no `rewind`.
- Every other client gets no `rewind` on its cursors, and the method not found (`-32601`).

## Request

```json
{ "sessionId": "0f7c…", "cursorId": "before:<turn id>" }
```

The response is `{}`. The cut is then live and persisted: a replay and a fork see the rewound history.
The agent does these steps in order before it answers:

1. It cancels the foreground work, as `session/cancel` does. A running prompt ends with the `cancelled` stop reason, and on v2 the prompts queued behind it fail with `-32800`. A turn that Codex started on its own, such as a goal continuation, ends too, also on v1.
2. It stops the background work of the session, also work that the remaining history started. Codex cannot keep it running across the cut. It interrupts the turn of every [subagent session](subagent-sessions.md) that still runs and waits for those turns to end, so each child is `idle` with the `cancelled` stop reason. Then it stops the background terminals of the session and of its subagents and reports their end.
3. It removes the cursor's turn and every later turn from the Codex thread.
4. It sends `session_rewound` with the `cursorId`. The client removes every entity after the cursor's position. For a v1 cursor that is anchored `after` an entity, that includes the client's own copy of the prompt that followed and of every later one.

Also:

- A prompt sent while the rewind runs waits for it, and runs on the rewound thread.
- `_session/goal` `set` and `resume` can start a turn, so while the rewind runs they fail with `-32600` (`Session <id> is being rewound: retry after the rewind`).
- The agent clears the predicted follow-up prompt of the session: it was for the removed turns.
- The reload of the thread that Codex makes for the cut sends the client no update.
- File changes are not reverted. The files stay as the removed turns left them.

## Cursors after a rewind

- The cursor of the rewind and every cursor that the session announced after it are gone. A request that names one fails with `-32602`.
- The client drops the cursors that are anchored to a removed entity when it applies `session_rewound`. On v1, a turn that reported nothing leaves the cursor of the next turn anchored `after` an entity that stays. The agent clears such a cursor with a `cursor_update` whose `capabilities` is `null`, right after `session_rewound`.
- On v1, the cursor of the next prompt is anchored `after` the entity that the client held before the removed message. If the agent holds no such record, for example after the session was resumed without a replay, the next prompt gets no cursor.

## Errors

| Code     | When                                                                                                                                                                                                                                                                              |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-32601` | The client did not declare `session.rewind`, or on v1 did not declare `session.cursors` with it.                                                                                                                                                                                  |
| `-32602` | The `cursorId` is not a rewind cursor of the session: an unknown id, an id that is no cursor, the cursor of the first turn, or of a turn that does not start with a visible user message. Also a session whose thread cannot be reverted, and a native subagent's child session.  |
| `-32002` | The agent does not hold the session.                                                                                                                                                                                                                                              |
| `-32600` | A system prompt update or MCP server reload is in progress. Retry after session setup.                                                                                                                                                                                            |
| `-32603` | The cut did not happen, and a retry can succeed. See below.                                                                                                                                                                                                                       |

The agent resolves the cursor after it cancelled the foreground work, because the cursor's turn can be the one that runs.
So a request that fails with `-32602` for its cursor has cancelled the foreground work, as a `session/cancel` would have. It has stopped no background terminal.

`-32603` means one of:

- A subagent's turn did not end within 10 seconds of its interrupt. Try again.
- Codex started a turn on its own while the rewind was waiting. Try again when the turn ends.
- `thread/revert` failed and the turn is still in the thread. A `thread/revert` that fails after the cut, which the thread shows by no longer listing the turn, counts as done.

## Codex mapping

The adapter calls `thread/revert` with `{ threadId, beforeTurnId }`, where `beforeTurnId` is the turn of the cursor. Codex persists the cut.
Every `thread/revert` call, even a failing one, reloads the thread: that interrupts a running turn and kills the background terminals.
So the adapter ends that work itself before it calls, and the client learns how each piece ended.
