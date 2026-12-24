# Model list of a `providers/set` gateway

AIR keeps one model list for each API key source. With a model list, the adapter offers the models of the list in
the model picker, and runs each one with the settings of a Codex model. Without one, the adapter narrows the Codex
models to the listed ones, as [Models of a `providers/set` gateway](../readme-dev.md#models-of-a-providersset-gateway)
describes.

## Overview

1. AIR sends `providers/set` with the URL and headers of its LLM proxy, plus `_meta.jetbrains.air.modelList.revision`.
   The request carries no models.
2. During `providers/set`, the adapter sends `GET {baseUrl}/models` to the proxy, as it does for every gateway. The
   proxy adds `x_air` fields and the `X-Air-Model-List-Revision` header to its answer. This answer is "the listing".
3. The adapter matches each entry of the listing to a Codex model of `model/list`, see [The resolver](#the-resolver),
   and offers the entries in the model picker.
4. Codex reads model settings only from a catalog file, at startup. So the adapter builds one from
   `codex debug models --bundled` plus the listed models, writes it to a temp file, and starts the app-server with
   `-c model_catalog_json=<file>`. See [The model catalog of the app-server](#the-model-catalog-of-the-app-server).

The model picker is the `model` config option of a session (`models` on ACP v1). It is in the responses to
`session/new`, `session/load` and `session/resume`, and in `config_option_update`.

## Capability

The adapter advertises the agent capability `modelList` in `_meta.jetbrains.air.capabilities` of the `initialize`
response, on ACP v1 and v2. Only an AIR client gets it, as the other AIR capabilities. The client does not declare it.

The capability only tells AIR to send the revision in `providers/set`. The adapter never checks it: any client gets
the model list of a listing, by [the gating rule](#the-gating-rule). Without a revision, an edit of the model list
with the same routing does not make the adapter list again.

## `providers/set`

AIR sends the revision of the model list only to an agent with the capability:

```json
{
  "providerId": "openai",
  "apiType": "openai",
  "baseUrl": "http://127.0.0.1:4711/byok.cfg-1.openai/v1",
  "headers": {"Authorization": "Bearer <proxy key>"},
  "_meta": {"jetbrains": {"air": {"modelList": {"revision": 7}}}}
}
```

- `revision` is a whole number, 0 or more. The adapter ignores another value, as an absent one. It never rejects the
  request for it.
- A `providers/set` with the same routing and the same revision is unchanged. It does not list again, and it does not
  restart the app-server, unless the last provider update failed; then the app-server restarts, see [Errors](#errors).
- A `providers/set` with the same routing and another revision is not a new route. The adapter lists the same route
  again, and the sessions get the new models. The app-server restarts only for a new model catalog, see
  [The model catalog of the app-server](#the-model-catalog-of-the-app-server).
- The adapter reads the revision from every client.

## The listing

The proxy answers a route with a model list with the header `X-Air-Model-List-Revision: N`. The proxy adds `x_air` to
the body. Each entry keeps every field of the upstream record, and the proxy also adds `x_air` to it:

```json
{
  "object": "list",
  "data": [
    {
      "id": "anthropic/claude-opus-5-5",
      "object": "model",
      "name": "Anthropic: Claude Opus 5.5",
      "context_length": 922000,
      "top_provider": {"context_length": 922000},
      "reasoning": {"supported_efforts": ["high", "max"], "default_effort": "max"},
      "x_air": {"v": 1, "key": "claude-opus-5-5", "rank": 0, "behavesAs": "gpt-5.5"}
    },
    {
      "id": "mistral/devstral-3",
      "object": "model",
      "name": "Mistral: Devstral 3",
      "x_air": {"v": 1, "key": "devstral-3", "rank": 1}
    }
  ],
  "x_air": {"v": 1, "onlyCompatible": false, "keepOrder": false}
}
```

`x_air` holds only the decisions of AIR. The `x_air` of the body has these fields:

| Field | Meaning |
| --- | --- |
| `v` | The version of `x_air`. The adapter reads version `1` only. |
| `onlyCompatible` | `true` when the agent gets only the models it is compatible with. See [The body flags](#the-body-flags). |
| `keepOrder` | `true` when the order of the model list is set by the user. See [The body flags](#the-body-flags). |

AIR always sends both flags. The adapter reads a flag as `true` only when its value is `true`. A missing flag, `null`,
or another value is `false`.

The `x_air` of an entry has these fields:

| Field | Meaning |
| --- | --- |
| `v` | The version of `x_air`, `1`. |
| `key` | The same for one entry on every route of the source. The keys of a listing are unique. |
| `rank` | The place of the entry in the model list, from 0. The adapter keeps the array order and ignores `rank`. |
| `behavesAs` | Optional. The id of the model whose settings the entry takes, set by the user. Codex may not know it. |

The adapter reads the details of an entry from these fields of the OpenRouter model listing, not from `x_air`:

| Detail | Field |
| --- | --- |
| `label`, the name | `name` |
| `contextWindow`, in tokens | `context_length`, else `top_provider.context_length` |
| `efforts` | `reasoning.supported_efforts` |
| `defaultEffort` | `reasoning.default_effort` |

A detail field that is absent or of a wrong type gives no value. A window of `null` or `0` is unknown.

### The gating rule

The listing has a model list when the `x_air` of the body has `v: 1`. A body without `x_air`, or with another `v`,
has no model list. Then the adapter narrows the models as without a model list. The client and the revision do not
change this rule.

In a listing with a model list:

- An entry without a valid `x_air` is not in the model list, and the adapter logs a warning. These values make the
  `x_air` of an entry invalid: a value that is not an object, a `v` that is not `1`, and no `key`.
- When a key repeats, the first entry keeps it. The adapter leaves out the other entries and logs a warning.
- The adapter ignores a `behavesAs` that is not a string, or that is empty, as an absent one.
- A malformed `x_air` never makes the listing malformed.

### Retry rule

The header can be lower than the revision of `providers/set`, because the proxy can still serve the previous model list.
Then the adapter lists once more after 500 ms, and uses the result that it gets. A listing without the header does
not cause a retry.

## The resolver

The adapter gives each entry a known model, or none:

1. The Codex model whose id is exactly `behavesAs`. The adapter does not change the case, the vendor prefix or the
   date suffix of `behavesAs`.
2. Else the first Codex model whose id is equal to the listed `id`, else the first one with the same id in lowercase,
   without a vendor prefix and without a date suffix. `knownCandidates` of `_providers/models` matches a candidate
   the same way; see [Known models](known-models.md#match-rule).
3. Else no known model. The entry then gets the settings of an unknown model.

The Codex models are the ones that Codex shows in its model list. Hidden Codex models, such as `codex-auto-review`,
are not among them, even though Codex can run them. So a `behavesAs` or a listed `id` that names a hidden model gets
no known model.

### The body flags

After the match, the resolver applies the flags of the body. They select the entries and give their order:

| | `onlyCompatible: true` | `onlyCompatible: false` |
| --- | --- | --- |
| `keepOrder: false` | Only the entries with a known model, in the order of the Codex `model/list` | Every entry, in the listing order |
| `keepOrder: true` | Only the entries with a known model, in the listing order | Every entry, in the listing order |

The sort by `model/list` is stable, so the entries of one known model keep the listing order.

### The model picker

- The picker offers the entries of the resolver, in its order. The first model is the default model.
- Each model has the listed `id`. The requests use it.
- The name is `label`, else the listed `id`.
- An entry with a known model has the settings of that Codex model.
- An entry without a known model has the settings of an unknown model.
- With `efforts`, a known model keeps its efforts that `efforts` also has. When it keeps none, or the entry has no
  known model, the efforts are `efforts`, from the lowest to the highest.
- With `efforts`, the default effort is the first of `defaultEffort`, the default of the known model, and `medium` that
  the efforts contain, else the lowest effort. Without `efforts`, a known model keeps its own efforts and default.
- An entry without a known model and without `efforts` has no effort option. ACP v1 offers it with the effort `medium`.
- A new session starts on the default model, and `session/options` without a session previews it. A resumed thread
  whose model is not one of the listed ids takes the default model too.
- A session whose effort its model does not offer, for example after a new revision, takes the default effort of the
  model.
- A model list without entries leaves no model. So does a model list with `onlyCompatible` and no compatible
  entry, and a listing without a model list that names none of the Codex models.
- With no model, `session/new`, `session/load`, `session/resume`, `session/fork` and `session/options` fail with the
  code `-32012` and the `data` `{providerId}`. The Claude agent refuses its session setup with
  [the same code](https://github.com/agentclientprotocol/claude-agent-acp/blob/main/docs/model-configuration.md).
  Without the refusal, Codex would run a model that the provider does not list: its own default for a new session,
  else the model of the thread. The refusal comes before Codex opens a thread, so a refused session or fork leaves no
  thread.
- An open session that a provider update left without a model stays open: its prompt, also a slash command,
  `session/load`, `session/resume` and the actions `set` and `resume` of `_session/goal` fail with the same error and
  leave the session as it was. A later `providers/set` with a provider that serves a Codex model makes the session
  usable again.
- The adapter does not stop a goal that is already active or a turn that already runs in such a session. A running
  turn still takes new input from `_session/steering`. An ordinary v2 `session/prompt` joins the live turn of a running
  prompt. A slash command, and a prompt during `/compact`, `/review` or a plan approval, waits for the running prompt
  to end and then fails with the same error. During a turn that Codex started itself, such as the continuation of a
  goal, `session/prompt` fails with the same error: it could start a turn when that turn has just ended.
  `_session/steering` without a running turn fails the same way, unless the client asked for `promptRequired`.
- A goal can still be stopped: the actions `pause` and `clear` of `_session/goal` and the prompts `/goal pause` and
  `/goal clear` still work. So does a `/goal` prompt that only answers with its usage.
- Known limit: when an update in place empties the model list while a plan waits for approval, the approval still
  starts the implementation turn, with the model that the prompt started with.
- A listing that answers 4xx narrows nothing, so it refuses nothing.

### The model catalog of the app-server

Codex runs a model with the settings of its model catalog. So the app-server starts with a catalog for the model list,
and each listed model runs with these settings:

- An entry with a known model runs with the settings of that Codex model: its instructions and its reasoning levels.
  A smaller `contextWindow` lowers its context window.
- An entry without a known model runs with the Codex default settings for an unknown model, and its `contextWindow`.
- `efforts` give the reasoning levels, as in the picker.
- A listed id that Codex does not know is hidden in the catalog, so it does not show up in the Codex `model/list`.
  A listed id that Codex knows changes the Codex entry of that id, so the Codex `model/list` reports its listed
  details. `_providers/models` stays the same either way, because it returns only ids and names.

A `model_catalog_json` of `CODEX_CONFIG` wins: the adapter then adds no catalog. A `model_catalog_json` of the user's
`config.toml` or of a profile does not: the catalog of the adapter replaces it.

Codex reads the catalog only at startup. So for a new revision, the app-server restarts when the content of the catalog
changes, and only then:

- When the catalog stays the same, the app-server stays. Each open session gets the new models in place, with a
  `config_option_update`. A new order of the model list, or a new `label`, keeps the catalog.
- When the catalog changes, the adapter restarts the app-server, as for a new routing. The ACP process stays. The
  restart first waits for every running prompt. Then it resumes the open sessions with the new models. A session
  without a turn yet was never saved by Codex, so it is lost: its next use fails, see
  [App-server recovery](../readme-dev.md#app-server-recovery).

## Errors

| Case | Outcome |
| --- | --- |
| The listing fails: a network error, a status other than 2xx or 4xx, a malformed body, or the timeout. | `providers/set` fails with `internal_error` (`-32603`). The previous routing stays. |
| The bundled catalog of Codex cannot be read. | No error. The app-server starts without a catalog, and Codex runs each model that it does not know with its default settings. |
| The sessions cannot get the models of a new revision in place. | `providers/set` fails. The same `providers/set` again restarts the app-server, as for a new catalog. |
