# Session rewind

Experimental in ACP v2

Use `session/rewind` to edit an earlier message in place. Rewind to the [cursor](session-cursors.md) before the message, then send a new prompt. The session keeps its id.

On ACP v1, the standard method returns method not found (`-32601`). AIR clients can use [`_session/rewind`](air-extensions.md#session-rewind), which refuses the request if work is running.

## Capability

- The v2 client opts in with `capabilities.session.rewind: {}` at initialization.
- The agent advertises `rewind: {}` on each eligible cursor. There is no separate agent capability. Only cursors before a turn (`before:<turnId>`) in a session with paginated, persistent history qualify. An end cursor has no `rewind`.

## Request

```json
{ "sessionId": "0f7c…", "cursorId": "before:<turn id>" }
```

A successful response is `{}`. A replay or a fork sees the rewound history. Before responding, the agent performs these steps in order.

1. It cancels the foreground work, as `session/cancel` does. A running prompt ends with the `cancelled` stop reason, and queued prompts fail with `-32800`. This also stops turns that Codex started on its own, such as a goal continuation.
2. It stops the background work of the session, also work that the remaining history started. Codex cannot keep it running across the cut. It interrupts the turn of every [subagent session](subagent-sessions.md) that still runs and waits for those turns to end, so each child is `idle` with the `cancelled` stop reason. Then it stops the background terminals of the session and of its subagents and reports their end.
3. It removes the cursor's turn and every later turn from the Codex thread.
4. It sends `session_rewound` with the `cursorId`. The client removes every entity after the cursor's position.

## During a rewind

- A prompt sent while the rewind runs waits for it, and runs on the rewound thread.
- `_session/goal` `set` and `resume` can start a turn, so while the rewind runs they fail with `-32600` (`Session <id> is being rewound: retry after the rewind`).
- The agent clears the predicted follow-up prompt for the removed turns.
- The last reported [token usage](token-usage.md) remains visible. The next prompt counts only its own calls, even if it costs the same as the removed turn.
- The reload of the thread that Codex makes for the cut sends the client no update.
- File changes are not reverted. The files stay as the removed turns left them.

## Cursors after a rewind

- The cursor of the rewind and every cursor that the session announced after it are gone. A request that names one fails with `-32602`.
- The client drops the cursors anchored to removed entities when it applies `session_rewound`.

## Subagents after a rewind

- The client removes the [subagent sessions](subagent-sessions.md) announced after the cursor, with their descendants. The agent forgets them too, so a later resume or replay does not announce them.
- Codex keeps a removed subagent. If the model gives it new work, the agent announces it again with the same session ID.
- A subagent announced before the cursor stays, also when a removed turn gave it more work.

## Errors

| Code | When |
| --- | --- |
| `-32601` | The request uses ACP v1 or the v2 client did not declare `capabilities.session.rewind`. |
| `-32602` | The cursor is unknown, expired, or ineligible. This includes the first turn and turns without an initial visible user message. A child session or a thread that Codex cannot revert also gets this error. |
| `-32002` | The agent does not hold the session. |
| `-32600` | A system prompt update or MCP server reload is in progress. Retry after session setup. |
| `-32603` | The cut did not happen, and a retry can succeed. See below. |

The cursor can refer to the running turn. The agent therefore cancels foreground work before resolving the cursor. An invalid cursor can interrupt a turn, but leaves background terminals running.

The adapter returns `-32603` in the following cases.

- A subagent's turn did not end within 10 seconds of its interrupt. Try again.
- Codex started a turn on its own while the rewind was waiting. Try again when the turn ends.
- `thread/revert` failed and the turn is still in the thread. A `thread/revert` that fails after the cut, which the thread shows by no longer listing the turn, counts as done.

## Codex mapping

The adapter calls `thread/revert` with `{ threadId, beforeTurnId }`, where `beforeTurnId` is the turn of the cursor. Codex persists the cut.
Every `thread/revert` call, even a failing one, reloads the thread: that interrupts a running turn and kills the background terminals.
So the adapter ends that work itself before it calls, and the client learns how each piece ended.
