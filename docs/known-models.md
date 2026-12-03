# Known models

AIR offers the known models of each agent as the `behavesAs` choices of its model list. AIR asks the
agent for these models with the extension request `_providers/models`. The adapter answers from the running Codex
app-server.

## Capability

The adapter advertises the agent capability `knownModels` in `_meta.jetbrains.air.capabilities` of the `initialize`
response, on ACP v1 and v2. Only an AIR client gets it, as the other AIR capabilities. The client does not declare it.

## Request

AIR sends `_providers/models` after `initialize`, with no session:

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "_providers/models",
  "params": {"candidateModels": ["openai/gpt-5.5", "my-model"]}
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `candidateModels` | array of strings, optional | The model names that AIR wants to match to a Codex model. |

- The adapter reads absent or `null` parameters as `{}`, and an absent or `null` `candidateModels` as `[]`.
- The adapter ignores the other fields.
- The request needs no `providers/set`, no session, and no sign-in.
- The request does not change the routing, and it does not restart a running app-server. When the app-server has
  exited, the request starts it again, as the other requests do.
- When a `providers/set` runs, the request waits for it to finish. It answers even when that `providers/set` fails.

## Answer

```json
{
  "knownModels": [
    {"id": "gpt-6.2-sol", "name": "6.2 Sol"},
    {"id": "gpt-5.5", "name": "5.5"}
  ],
  "knownCandidates": [
    {"id": "openai/gpt-5.5", "name": "5.5", "knownId": "gpt-5.5"}
  ]
}
```

| Field | Type | Meaning |
| --- | --- | --- |
| `knownModels` | array of `{id, name}` | The models of the app-server `model/list`, in its order. |
| `knownCandidates` | array of `{id, name, knownId}` | The candidates that match a Codex model. |

`knownModels` lists the models that Codex shows in its model list:

- Each entry is a model that Codex can run. `id` is the model name that Codex runs, and `name` is the name that the
  session `model` option shows for it. Each `id` occurs once.
- Hidden Codex models, such as `codex-auto-review`, are not in the list, even though Codex can run them. A candidate
  that names a hidden model gets no match.
- The list is the one Codex gives for the current sign-in and provider. It is not narrowed to the models of a
  gateway. It can change after a sign-in, a sign-out or a `providers/set`, so the client should ask again after
  those.

In `knownCandidates`:

- `id` is the candidate exactly as AIR sent it.
- `knownId` is the `id` of the entry of `knownModels` whose settings Codex uses for the candidate. It is always an
  `id` of `knownModels`.
- `name` is the `name` of that entry of `knownModels`.
- The order is the order of `candidateModels`. Each candidate occurs once. A candidate without a match is not in the
  answer.

AIR can send `knownId` as the `behavesAs` of a model list entry.

## Match rule

A candidate matches the first Codex model whose `id` or `model` is equal to it. Else, it matches the first Codex
model with the same id in lowercase, without a vendor prefix and without a date suffix. For example,
`openai/gpt-5.5` and `GPT-5.5-2026-01-01` both match `gpt-5.5`. Else, the candidate has no match.

## Errors

| Case | Error |
| --- | --- |
| The parameters are not an object, or `candidateModels` is present, not `null`, and not an array of strings. | `invalid_params` (`-32602`). The adapter sends no `model/list`. |
| The Codex process exited during the request, or it could not be started again. | The error of an exited Codex process, as for the other requests, for example the code `1001`. |
| A `providers/set` that ran at the same time failed, for example because a session could not be resumed. | No error. The adapter answers from the app-server that runs after it. |
| The `model/list` request failed. | `internal_error` (`-32603`). The `details` of the error data hold the error of the app-server. |
