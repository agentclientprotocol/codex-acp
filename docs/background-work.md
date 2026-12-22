# Background work

On ACP v2, every live `state_update` includes a `background` snapshot. An
empty list means nothing is running independently. The adapter sends `null`
while synchronizing a resume or when it cannot tell which terminals are
detached. It sends the verified list when available. The final resume snapshot
follows any requested `replay_complete` and the announcements for listed items.

An active [child session](subagent-sessions.md) appears in its immediate parent's
list once the parent releases it. An explicit Codex wait removes the child for
the duration of the wait. The child's `state_update` and the parent's
`subagent_update` report its progress.

Codex's process inventory includes foreground commands. When the tools in a
model step return, Codex sends a token-usage update. The adapter checks which
commands survived and lists each by its existing display `terminalId`. A turn-end
check catches missed launches. If a listed process disappears before Codex reports
its exit, the adapter reports an unknown exit status. Codex reports a later
`write_stdin` wait when it returns, so the terminal can stay listed through that wait.

On ACP v1 and v2, `session/cancel` stops foreground commands before reporting
cancellation. A command that kept running after its tool call returned stays
in the background. On v2, all listed work and its pending approvals continue.

`session/close` stops the session's work, including background terminals and
descendants. A listed child can also be stopped with `session/cancel` on the
child if the parent has reported `capabilities.cancel` for it.

## Stop one terminal

The agent advertises `capabilities.cancel: {}` on the `terminal_update` for a
background process that Codex can terminate. To stop it, use the session that
reported the terminal, including the child's ACP session ID for a child
terminal:

```json
{
  "jsonrpc": "2.0",
  "id": 12,
  "method": "terminal/cancel",
  "params": {"sessionId": "session-1", "terminalId": "command-1"}
}
```

- `{}` means the stop was accepted. A `terminal_update` with `exitStatus`
  confirms exit and clears `capabilities.cancel`. The terminal stays in the
  transcript.
- `-32602` means the terminal is unknown, has exited, or is not independently
  cancellable. `-32002` with `data.sessionId` means the session is unknown or
  inactive. A runtime failure returns a request error, not a successful stop.
- This request does not interrupt the turn or another terminal. The adapter
  does not advertise `tool_call/cancel`; Codex does not expose an independent
  stop operation for arbitrary model tool calls.

ACP v1 does not have these updates or this method. The [AIR async task
extension](air-extensions.md#async-tasks) remains available on ACP v1.
On ACP v2, its Stop method remains an alias for standard terminal cancellation.
