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

The adapter reads the Codex models from the app-server of the ACP process:

- It sends `model/list` with no `modelProvider` and no `includeHidden`, and it follows `nextCursor` to the last page.
- The list is the Codex `model/list` as it is. It is not narrowed to a gateway listing.

In `knownModels`, `id` is the `model` of a record, and `name` is its `displayName` as the session `model` option shows it. Each `id` occurs once. The first
record of an `id` gives the `name`.

In `knownCandidates`:

- `id` is the candidate exactly as AIR sent it.
- `knownId` is the `id` of the entry of `knownModels` whose settings Codex uses for the candidate. It is the `model`
  of the matched Codex model. It is always an `id` of `knownModels`.
- `name` is the `name` of that entry of `knownModels`.
- The order is the order of `candidateModels`. Each candidate occurs once. A candidate without a match is not in the
  answer.

AIR can send `knownId` as the `behavesAs` of a model list entry.

## Match rule

The adapter matches a candidate with `knownModelOf` in `src/KnownModels.ts`. The names of a Codex model are its `id`
and its `model`.

1. The match is the first Codex model with a name that is equal to the candidate.
2. Else, the match is the first Codex model with a name that has the same `normalizeModelId` form as the candidate.
   This form is in lowercase, and it has no vendor prefix and no date suffix. For example, `openai/gpt-5.5` and
   `gpt-5.5-2026-01-01` have the form `gpt-5.5`.
3. Else, the candidate has no match.

## Errors

| Case | Error |
| --- | --- |
| The parameters are not an object, or `candidateModels` is present, not `null`, and not an array of strings. | `invalid_params` (`-32602`). The adapter sends no `model/list`. |
| The Codex process exited during the request, or it could not be started again. | The error of an exited Codex process, as for the other requests, for example the code `1001`. |
| A `providers/set` that ran at the same time failed, for example because a session could not be resumed. | No error. The adapter answers from the app-server that runs after it. |
| The `model/list` request failed. | `internal_error` (`-32603`). The `details` of the error data hold the error of the app-server. |
