# MCP startup await timeout

Status: Experimental

By default, `session/new`, `session/resume`, and `session/fork` return without waiting for MCP startup.
Set `_meta.mcpStartupAwaitTimeoutMs` to wait for the requested servers to report `ready`, `failed`, or `cancelled`.

Requests that replay history ignore this field. This includes v1 `session/load` and v2 `session/resume` with `replayFrom`.

## Wire format

```json
{
  "cwd": "/workspace",
  "mcpServers": [
    {
      "type": "stdio",
      "name": "docs",
      "command": "/usr/local/bin/docs-mcp",
      "args": [],
      "env": []
    }
  ],
  "_meta": {
    "mcpStartupAwaitTimeoutMs": 3000
  }
}
```

A positive value sets the maximum wait in milliseconds. Omit the field or send zero or a negative value to skip the wait.
If the timeout expires first, the adapter returns and continues tracking startup in the background.

If Codex exits during the wait, the request fails. If the session was active before `session/resume`, the adapter restores
it on the next prompt. If it was inactive, retry `session/resume` before sending a prompt.

## Behavior after the request completes

By default, a server defined in Codex takes precedence over a requested server of the same name, even if it is
disabled. The adapter reports the requested server as skipped and excludes it from the wait.

A `CODEX_CONFIG` entry without a `command` or `url` supplies settings for the requested server. For example,
`mcp_servers.files.tools.echo.approval_mode` sets the approval policy for `echo` while the client supplies the
`files` server's transport.

An active project configuration takes precedence over a client server of the same name, including in an unmarked
read-only workspace. When the project configuration is disabled, for example because the project is marked
`untrusted`, the client can use the name for its own server.

When the requested servers reach a terminal state, the adapter reports each of them that failed or was cancelled.
Each report is a `session/update` with a new `tool_call` in the `failed` status and the title `mcp__<server>__startup`.
A server that starts successfully gets no report. When a server fails because it needs authentication and the client
supports URL elicitation, the adapter first starts the MCP OAuth sign-in. It reports the server only if the sign-in fails.
`session/new`, `session/resume`, v1 `session/load`, and v2 `session/fork` get these reports.
If an MCP-over-ACP listener cannot open, setup continues with the other servers. The failed server is
reported through the same startup report (also on v1 fork) and is not included in the startup wait.
Invalid v2 declarations fail `session/new`, `session/resume`, or `session/fork` with `-32602`:
a repeated server name reports `{name}`, an unadvertised transport reports `{type}`, and a relative
`stdio` command reports `{name, command}`. Use an absolute executable path, such as `/usr/bin/server`,
`C:\tools\server.exe`, or `\\host\share\server.exe`. The adapter also rejects NUL, Windows paths
relative to the current drive, and server names that collide after whitespace is replaced with `_`.
Untagged v1 stdio declarations can still use a command on `PATH`.

On ACP connections, reports and OAuth sign-in for a newly created session wait until its `session/new` response
has been written. The optional startup wait does not wait for the sign-in.

For MCP sign-in, the adapter matches the native completion by `loginId` on the same connection.
An older Codex binary without login attempt IDs cannot complete sign-in through the adapter.
A URL elicitation forwarded from an MCP server is different: accepting it consents to open the URL.
Codex's `serverRequest/resolved` is not proof that the external interaction finished, so the adapter
does not send `elicitation/complete` on that event.

To see the live status of every MCP server, send the `/mcp` command. `/mcp reconnect` reloads the MCP configuration and
restarts the servers that failed, stopped, or changed.

## Compatibility

The timeout applies only to the request that includes it. Clients that omit it keep the default behavior.
