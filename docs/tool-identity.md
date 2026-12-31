# Tool identity in reports and approvals

The table covers command and file-change names shared by ACP v1 and v2. See the [Codex item and ACP field table](air-extensions.md#codex-items-and-acp-fields) for other reports. The adapter sends `name` on initial tool reports, including session replay, and on approval requests when it has a name for the operation. Clients can use `name` for programmatic identification and `title` for display.

| Operation | `toolCall.name` | Details |
| --- | --- | --- |
| Command execution | `exec_command` | `rawInput` carries the command and working directory when available. |
| Unified-exec interaction | `write_stdin` | A stdin approval uses Codex's distinct `approvalId` as its own `toolCallId` when available. The adapter sends `tool_call_update` for that ID with `completed` on allowance or `failed` on denial, cancellation, or request error. If there is no distinct ID, the approval uses the command's ID and retains any name already reported for it. The adapter reports the command context supplied by Codex. |
| File change | `apply_patch` | The report carries diffs in `content`. The approval includes affected paths in `locations` when the adapter has the matching file-change item. |

On ACP v2, when a stdin approval blocks all foreground work, the session reports `requires_action`. A stdin approval for a terminal listed in [`background`](background-work.md) leaves the root session's foreground state unchanged.

If the adapter drops a stdin approval before handing it to the ACP connection, for example after its child turn ends, it sends no update for the approval ID.

## Correlated MCP tool approvals

MCP calls carry the server, tool, and arguments in `rawInput` and omit `name`. Codex does not include the exact programmatic name exposed to the model.

A correlated MCP tool approval is a message-only elicitation form marked as a tool approval that matches exactly one started, still-pending MCP call from the same server in the same Codex thread. It reuses that call's `toolCallId` and includes `rawInput: {server, tool, arguments}` and `_meta.is_mcp_tool_call: true`, even if the client has yet to see the original report. It leaves `toolCall.title` unset. When there is no unique match, the approval has a standalone ID and the elicitation input `{serverName, description, schema}`.

Plan reviews, standalone MCP questions, and MCP URL authorizations use `kind` and `rawInput` to describe the requested decision. They omit `name`.
