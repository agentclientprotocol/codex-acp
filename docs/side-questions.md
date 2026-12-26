# Side questions

Use `_session/side_question` to ask about an open conversation while its main turn keeps running.
On ACP v1 and v2, check for `_meta.sideQuestion.supported` in the initialize response.
This is a codex-acp extension. Clients can map `/btw` to the request and show the result in a separate view.

```json
{"jsonrpc":"2.0","id":7,"method":"_session/side_question","params":{"sessionId":"thread-1","question":"Which test failed?"}}
```

```json
{"jsonrpc":"2.0","id":7,"result":{"answer":"The session resume test failed."}}
```

The adapter forks the current Codex history into a temporary read-only thread.
It asks the selected model to use that history as context and answer only the new question.
The answer is returned once, without streaming it to the parent. Neither the question nor the answer is appended to the parent thread.
Each request starts a fresh fork and releases its subscription when done.

Send a nonblank text question and the ID of an open, persistent root session.
Invalid parameters, missing or unavailable sessions, and fork failures return an error.
If Codex cannot confirm an ephemeral read-only fork with approvals disabled, the adapter does not send the question.
A failed turn or missing answer also returns an error. Cancelling the request targets only its side turn.

Clients that use ordinary `session/prompt` can send `/btw Which test failed?` when the session is idle.
This follows normal prompt scheduling and displays the answer in the session as a command reply.
A bare `/btw` shows usage. Use the extension for concurrent questions.
