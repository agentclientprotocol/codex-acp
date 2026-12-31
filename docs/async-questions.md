# Async questions

Codex's `request_user_input_async` tool lets the agent ask the user questions without waiting for
an answer. Unlike the blocking `request_user_input` of Plan mode, it is not an app-server request:
Codex emits an `agentMessage` item with `delivery: "async"` and `questions`, tells the model that
the questions were accepted, and the turn goes on.

## What the client sees

- The message text (the questions and their options) is sent as an ordinary agent message.
- If the client supports form elicitation, the adapter also sends a session-scoped
  `elicitation/create` with one field per question. Its `message` is the first question. A batch
  includes a count, as in “Which environment? (+1 more)”. The form description explains that Codex
  keeps working while the user answers. Questions with suggested choices also accept free text.
  Each field is optional. The request carries `_meta.codex.delivery: "async"`.
- The adapter does not wait for the elicitation. On ACP v2 it does not count as a user action, so
  the session state stays `running` while the form is open.

## Answers

- An accepted answer joins the current turn through `turn/steer`.
  Review and compact turns hold the answer until they finish.
  If the session is idle, the adapter starts one new turn with the reply.
  The form summary shows the answer, without a second live user message.
- Both protocol versions stream that turn's output through `session/update`.
  On v1, no new `session/prompt` request owns its completion or usage response.
  On v2, standard `state_update` notifications report its running state and completion.
- Declining or cancelling sends an explicit result for each question only into a running turn.
  The answer text says that the user declined or cancelled. The adapter does not interrupt the turn.
  If the turn has ended, the adapter ignores the dismissal and does not start a new turn.
- The form stays open after its turn ends. Closing the session or losing its app-server cancels it.
  These cancellations do not send a reply or start a new turn.
  A late accepted answer produces a warning notice if the session remains open.
- A rejected answer produces a warning notice where the client supports notices.
- On ACP v2, request metadata lists Air's companion field IDs under
  `_meta.jetbrains.air.customAnswerFields`. The note stays part of its choice.

## Shared sessions

Attached ACP clients that support forms show new async questions from the shared thread.
When Codex broadcasts a recorded reply from another client, the adapter closes the form
that contains its question ID. Unrelated forms stay open. Replies from a closed form
are discarded. A reply already sent before the peer's reply arrives may reach the shared
host too.

This works through the ordinary thread events described below. Daemon-initiated tool
questions and permission requests continue through the shared host's native clients.

### Experimental peer-answer status

When a matching nonempty answer is recorded by the shared host, the single `$/cancel_request`
for the original `elicitation/create` request carries `_meta` with a namespaced outcome:

```json
{
  "jsonrpc": "2.0",
  "method": "$/cancel_request",
  "params": {
    "requestId": 42,
    "_meta": {"io.github.biggerpan/elicitationResolution": {"outcome": "answered"}}
  }
}
```

A client that understands the key identifies the pending card by the original `requestId` on its
connection and can show a localized “Answered in another client” state. Withdrawing the request
does not submit a second answer. The answer uses the existing transcript or history replay path.
Clients that ignore the optional metadata still receive standard cancellation. There is no
initialization capability or separate notification for the status.

The current Codex reply envelope carries text without a separate action. The adapter excludes
the dismissal text it emits for a decline or cancellation. Closing the session also withdraws
requests without answer metadata.

## Reply format and replay

Answers use the envelope that the Codex TUI and desktop app send, so Codex reads them the same way:

```
<send_user_message_question_reply>
[{"answer":"Staging","question":"Which environment?","questionItemId":"[\"request_user_input_async\",\"call_1\",0]"}]
</send_user_message_question_reply>
```

Codex stores this text as an ordinary user message. When the whole message is a reply envelope,
ACP v2 replays it as a completed tool call titled with the first answered question and a count of
any others. ACP v1 replays it as text. Both show each question in a quote followed by its answer.

```
> Which environment?

Staging
```

The format follows Codex's `codex-rs/context-fragments/src/answered_question.rs`, and its parsing
follows `codex-rs/tui/src/async_question_reply.rs`.
