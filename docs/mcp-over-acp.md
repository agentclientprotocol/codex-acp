# MCP-over-ACP

A client can serve MCP tools over its existing ACP connection. Check `agentCapabilities.mcpCapabilities.acp: true`
on ACP v1 or `capabilities.session.mcp.acp: {}` on v2. Register the server on that connection **before**
sending a session setup request: Codex can discover tools before the request returns.

```json
{
  "cwd": "/workspace",
  "mcpServers": [
    {"type": "acp", "name": "project-tools", "serverId": "project-tools:7a72"}
  ]
}
```

`name` is the server name in Codex. The provider chooses the opaque `serverId`. Sessions on the same
connection can share it if they share the same tools. Use a separate ID when tools depend on the session.
Discovery can run before the session has an ID, and a shared server can have a cached tool list.
The same declaration works on new, resume, fork, and v1 load. The usual rules for
[name conflicts, startup failures, and `/mcp` status](mcp-startup-await-timeout.md) apply.

Codex speaks HTTP to the ACP SDK's authenticated loopback bridge. The client does not need an HTTP listener.
Each operation arrives at the client as an `mcp/message` request with the `serverId`, a fresh logical `requestId`,
and the MCP method and parameters. Return `{ "result": ... }` or `{ "error": ... }` for the MCP outcome;
outer ACP errors indicate binding failures. Request-scoped `mcp/message` notifications go back to Codex.
The listener closes with the ACP connection, not with an individual session.

An unregistered or released `serverId` gets ACP `-32002`. A provider at capacity returns `-32004`, and a backend failure without an MCP outcome gets `-32603`. The SDK bridge translates these to `-33001`, `-33000`, and `-33002` respectively on the HTTP connection to Codex. An inner MCP error keeps its original code.

## Resuming a session

Send the full set of client servers on `session/resume` or v1 `session/load`. An empty list or an omitted
`mcpServers` removes the client servers. Servers configured in Codex remain available.

If the session has client servers or the request supplies any, the adapter reloads an open thread
under the same session ID. This lets Codex discover changed tools even when the declaration is identical.
Keep the old registration until the request succeeds and no other session uses it.

The adapter returns `-32602` if a turn, subagent, or background terminal is running, if Codex has yet to
save the first user message, or if Codex keeps the old thread loaded. Retry when the session is idle
and saved, or create a new session. The usual [startup reporting](mcp-startup-await-timeout.md) still applies.

## Session and tool call

A `tools/call` request also names the ACP session and tool call it was sent for. The adapter takes them from
the thread and call IDs that Codex puts in the MCP request's `_meta`.

| Request | `sessionId` | `toolCallId` |
| --- | --- | --- |
| Tool call of the root agent | The root session | The tool call's ID on that session |
| Tool call of a subagent with a [child session](subagent-sessions.md) | The child session | The tool call's ID on the child session |
| Tool call of a subagent without a child session ([fallback](subagent-sessions.md#fallback)) | The root session | Omitted |
| Any other request, such as `server/discover` and `tools/list` | Omitted | Omitted |

- The adapter holds the request until it has reported the tool call on that session (`tool_call` on v1,
  `tool_call_update` on v2), so the client can look the tool call up.
- If the report has not been sent 500 ms after the request reached the adapter, the request goes out without
  `toolCallId`. A request of a subagent with a child session then also goes out without `sessionId`: the adapter
  does not name the root session in place of a child session.
- A request for a root session that is closing or closed names neither.
- Codex sends discovery and listing requests when a thread starts, without saying which thread. A client that
  needs the session for a tool call must still answer them.

## Discovery and limits

Codex starts with `server/discover`. Include the [discovery result](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)
cache fields: for example, `ttlMs: 0` and `cacheScope: "private"` for an uncached result.
The bridge uses the ACP SDK defaults: 64 concurrent HTTP requests per connection, 1 MiB per request body,
and 1 MiB of buffered stream output for a slow reader.

Only `type: "acp"` servers must support MCP **2026-07-28**; the bridge does not accept legacy `initialize`.
You can use legacy stdio and HTTP servers alongside them. Codex's `mcp_2026_07_28` setting applies to
the whole thread, so Codex may try `server/discover` on ordinary HTTP servers too. A legacy server that
answers `Method not found` can then use `initialize`; an unresponsive discovery request may fail instead.
Threads without a bridged server keep their existing MCP setting. The adapter checks the running
Codex binary's feature list at initialization. If it cannot confirm `mcp_2026_07_28` support
(for example with an older `CODEX_PATH`), it does not advertise the ACP transport.

See the [MCP-over-ACP draft](https://agentclientprotocol.com/rfds/mcp-over-acp.md) for the wire contract.
