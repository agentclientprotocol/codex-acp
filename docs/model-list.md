# Model list of a `providers/set` gateway

AIR owns one model list for each API key source. The LLM proxy of AIR renders it into its model listing. The proxy
sends the same listing to every agent. The adapter reads the model list from the listing. It finds the Codex model of
each entry with its own match, and it applies the rules of the body. It has no provider knowledge.

Without a model list, the adapter narrows the Codex models to the listed ones, as
[Models of a `providers/set` gateway](../readme-dev.md#models-of-a-providersset-gateway) describes.

## Capability

The adapter advertises the agent capability `modelList` in `_meta.jetbrains.air.capabilities` of the `initialize`
response, on ACP v1 and v2. Only an AIR client gets it, as the other AIR capabilities. The client does not declare it.

The capability tells the client two things:

- The adapter reads `x_air` of the listing body and of the listing entries.
- The adapter lists the models again when `providers/set` gives a new revision.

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
  restart the app-server.
- A `providers/set` with the same routing and another revision is not a new route. The adapter lists the same route
  again, and the sessions get the new models. The app-server restarts only for a new model catalog, see
  [The model catalog of the app-server](#the-model-catalog-of-the-app-server).
- The adapter reads the revision from every client.
- The revision only starts a new listing. It is not a condition for the model list.

## The listing

The adapter lists `GET {baseUrl}/models`, as without a model list. The proxy answers a route with a model list with the
header `X-Air-Model-List-Revision: N`. The proxy adds `x_air` to the body. Each entry keeps every field of the upstream
record, and the proxy also adds `x_air` to it:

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
| `rank` | The place of the entry in the model list, from 0. An agent that joins two routes of a source sorts by it. The adapter reads one route, so it keeps the array order and ignores `rank`. |
| `behavesAs` | Optional. The id of the model whose settings the entry takes, set by the user. Codex may not know it. |

The adapter reads the details of an entry from these fields of the OpenRouter model listing, not from `x_air`:

| Detail | Field |
| --- | --- |
| `label`, the name | `name` |
| `contextWindow`, in tokens | `context_length`, else `top_provider.context_length` |
| `efforts` | `reasoning.supported_efforts` |
| `defaultEffort` | `reasoning.default_effort` |

A detail field that is absent or of a wrong type gives no value. A window of `null` or `0` is unknown. An entry of
another format, such as an Anthropic entry, has none of these fields, so its details have no value.

The gating rule: the listing has a model list when the `x_air` of the body has `v: 1`. A body without `x_air`, or with
another `v`, has no model list. Then the adapter narrows the models as without a model list. The client and the
revision do not change this rule.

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

When Codex does not know a `behavesAs`, the adapter logs the entry `id` and the value. This is not an error: the user
can choose a model of another agent.

The Codex models are the ones that Codex shows in its model list. Hidden Codex models, such as `codex-auto-review`,
are not among them, even though Codex can run them. So a `behavesAs` or a listed `id` that names a hidden model gets
no known model.

The model picker and the model catalog of the app-server give an entry the same known model, so a session runs an
entry with the settings that the picker shows for it.

### The body flags

After the match, the resolver applies the flags of the body. They select the entries and give their order:

| | `onlyCompatible: true` | `onlyCompatible: false` |
| --- | --- | --- |
| `keepOrder: false` | Only the entries with a known model, in the order of the Codex `model/list` | Every entry, in the listing order |
| `keepOrder: true` | Only the entries with a known model, in the listing order | Every entry, in the listing order |

`keepOrder` has an effect only with `onlyCompatible`. Without `onlyCompatible`, the resolver always keeps the listing
order. The sort by `model/list` is stable, so the entries of one known model keep the listing order.

### The model picker

- The picker offers the entries of the resolver, in its order. The first model is the default model.
- Each model has the listed `id`. The requests use it.
- The name is `label`, else the listed `id`.
- An entry with a known model has the settings of that Codex model.
- An entry without a known model has the settings of an unknown model.
- With `efforts`, a known model keeps its efforts that `efforts` also has. When it keeps none, or the entry has no
  known model, the efforts are `efforts`, from the lowest to the highest.
- The default effort is `defaultEffort`, else the default of the known model, else `medium`, else the lowest effort.
- An entry without a known model and without `efforts` has no effort option. ACP v1 offers it with the effort `medium`.
- A new session starts on the default model. A resumed thread whose model is not one of the listed ids takes the
  default model too.
- A model list without entries offers no model option. So does a model list with `onlyCompatible` and no
  compatible entry.

### The model catalog of the app-server

Codex runs a model with the settings of its model catalog. So the adapter starts the app-server with a model catalog
for the model list (`-c model_catalog_json=<file>`). It is the bundled catalog of Codex with an entry for each listed
model:

- An entry with a known model runs with the settings of that Codex model: its instructions and its reasoning levels.
- An entry without a known model runs with the Codex default settings for an unknown model.
- A smaller `contextWindow` lowers the context window of the known model. An entry without a known model has
  `contextWindow`, else 272000 tokens.
- `efforts` give the reasoning levels, as in the picker.
- The catalog adds no model to the Codex model list, so `_providers/models` does not list the models of the model list.

A `model_catalog_json` of `CODEX_CONFIG` wins: the adapter then adds no catalog. The adapter adds none either when
the model list changes no setting.

Codex reads the catalog only at startup. When a new revision changes the model list:

- When the catalog stays the same, the app-server stays. Each open session gets the new models in place, with a
  `config_option_update`. A new order of the model list, or a new `label`, is such a change.
- When the catalog changes, the adapter restarts the app-server, and it resumes the open sessions with their models.
  A new or a removed model, or a new detail, is such a change. The ACP process stays.

## Errors

| Case | Outcome |
| --- | --- |
| The listing fails: a network error, a status other than 2xx or 4xx, a malformed body, or the timeout. | `providers/set` fails with `internal_error` (`-32603`). The previous routing stays. |
| An entry has no valid `x_air`, or its `key` repeats. | No error. The entry is not offered, and the adapter logs a warning. |
| The bundled catalog of Codex cannot be read. | No error. The app-server starts without a catalog, and Codex runs each model that it does not know with its default settings. |
| The sessions cannot get the models of a new revision in place. | `providers/set` fails. The same `providers/set` again restarts the app-server and resumes the sessions with the new models. |

## A listing without a model list

A listing without `x_air` in the body, or with a `v` other than `1`, keeps the behavior of a gateway without a model
list.
