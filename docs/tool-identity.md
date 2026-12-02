# Tool identity in reports and approvals

All ACP v1 and v2 clients receive the same tool identities. The adapter sends `name` on initial tool reports, including session replay, and on approval requests when it has a name for the operation. Clients can use `name` for programmatic identification and `title` for display.

| Operation | `toolCall.name` | Details |
| --- | --- | --- |
| Command execution | `exec_command` | `rawInput` carries the command and working directory when available. |
| Unified-exec interaction | `write_stdin` | A stdin approval uses Codex's `approvalId` as its own `toolCallId`. If that ID is missing, the approval uses the command's ID and retains any name already reported for it. The adapter reports the command context supplied by Codex. |
| File change | `apply_patch` | The report carries diffs in `content`. The approval includes affected paths in `locations` when the adapter has the matching file-change item. |

On ACP v2, the running command supplies the session state while its stdin approval awaits an answer.

MCP calls carry the server, tool, and arguments in `rawInput` and omit `name`. Codex does not include the exact programmatic name exposed to the model. A correlated approval uses the same `toolCallId` and includes `rawInput: {server, tool, arguments}` and `_meta.is_mcp_tool_call: true`, even if the client has not seen the original report. When there is no unique match, the approval has a standalone ID and the elicitation input `{serverName, description, schema}`.

Plan reviews, standalone MCP questions, and MCP URL authorizations use `kind` and `rawInput` to describe the requested decision. They omit `name`.
