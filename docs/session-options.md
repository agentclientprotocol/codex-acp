# Session options

Use `session/options` to populate a settings picker before opening a session. Check the capability in the initialize response before calling the method or sending initial values. For JetBrains 2026.1 clients, the adapter disables session config options, omits the capability and returns `-32601` (Method not found) for `session/options`.

| | ACP v1 | ACP v2 |
| --- | --- | --- |
| Agent capability | `agentCapabilities.sessionCapabilities.options: {}` | `capabilities.session.options: {}` |
| Preview result | `configOptions`, `modes` | `configOptions`, advisory `availableCommands` |
| Setup methods accepting initial values | `session/new`, `session/load`, `session/resume`, `session/fork` | `session/new`, `session/resume`, `session/fork` |

The setup options and `session/options` are part of the stable schema in both versions. `session/fork` remains experimental.

## Preview a session

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "session/options",
  "params": {"cwd": "/work/project", "additionalDirectories": ["/work/shared"]}
}
```

`cwd` is required. It and every entry in `additionalDirectories` must be absolute paths. Omit `additionalDirectories` or send `[]` to use only `cwd`. Omit `sessionId` or pass null for a new session. To preview a restore or fork, pass the existing session's ID and workspace.

The adapter reads workspace configuration, the model catalog, and available thread settings. A preview leaves session history and `session/list` unchanged and emits no `session/update`. Supply MCP servers on the setup request only. The v2 preview includes built-in commands. Use the setup response and subsequent command updates for the session's full command list.

The preview and setup use the same project settings. For a working directory or additional directory with no recorded trust decision, the adapter trusts that directory for the session, including in read-only mode. This default does not write to the user's Codex configuration. Codex honors existing decisions, including trust inherited from the project root or the main Git checkout. A project marked `untrusted` contributes no project-local settings.

Codex exposes collaboration mode, permissions, and service tier on live threads. For a detached thread, its read-only API omits those fields, so the adapter reads them from the local rollout and reuses the result while the file is unchanged. The preview uses the same [mode selection](permissions.md#initial-and-restored-modes) as setup. The adapter never uses the rollout to grant permissions.

When you reopen a session on the [same provider](session-model-provider.md), the preview and setup use the saved model and reasoning effort, even if the workspace defaults have changed. Codex can read these values from its index even when the local rollout is missing. Setting `model` or `model_reasoning_effort` in `CODEX_CONFIG` tells Codex to resolve both values from configuration on a cold resume. You can still change either value with `configOptions`.

A session whose reasoning effort its model does not offer takes the default effort of the model. This covers a restored thread whose saved effort the model lacks, and a session whose model offers other efforts after a `providers/set`, for example for a new [model list](model-list.md) revision.

If Codex can identify the thread but its saved settings are missing, unreadable, or unrecognized, the preview uses workspace defaults for the affected settings. A later preview picks up the saved settings when they become available again. If Codex itself cannot read the thread metadata, workspace configuration, or model catalog, the preview returns an error. The client can retry the preview or attempt setup directly. Sending only choices the user changed preserves the other values Codex restores. The setup response contains the actual values.

An invalid path returns `-32602` (Invalid params). An unknown session returns `-32002` (Resource not found). An archived session also returns `-32002` unless the client negotiated the AIR session index. With that capability, an archived session returns `-32600` (Invalid request) with `data.reason` set to `archived`. A `providers/set` provider that serves no Codex model returns `-32012`; see [model list](model-list.md).

## Apply initial values

Send the chosen entries in the order shown by the preview. This example uses ACP v2.

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "session/new",
  "params": {
    "cwd": "/work/project",
    "configOptions": [
      {"configId": "model", "type": "id", "value": "gpt-5"},
      {"configId": "reasoning_effort", "type": "id", "value": "high"}
    ]
  }
}
```

Use each option's `id` in v1 or `configId` in v2 as the entry's `configId`. For a select option, send a string value ID. V1 lets you omit `type: "id"`.

When sending `configOptions`, use an array. Omit it or send `[]` to keep the setup defaults. Restore requests apply entries on top of the restored settings, before any v2 history replay. Fork requests apply them to the new fork. The requesting client receives the final values in the setup response without a separate `config_option_update` for these entries.

- The adapter applies entries in order. Selecting a model can change the reasoning efforts and speed settings available to the next entry.
- The adapter skips unknown options, stale values and mismatched value types. Later entries still apply.
- If Codex refuses a value, the adapter skips it. The exception is an available [permission mode](permissions.md#initial-and-restored-modes), which the adapter keeps for the next turn even if Codex cannot save it.
- A malformed entry, a duplicate `configId`, or an unsupported v2 value type fails the setup request with `-32602`.
- If the Codex process exits while applying initial values, setup returns the process error and the adapter releases the incomplete session's local state.

## Speed

The adapter offers one select, `fast-mode`, with name `Speed` and category `speed`. It is a select for every client, v1 and v2, whatever boolean support the client advertises. The option keeps the id of the former Fast mode toggle. The catalog is per account, so a speed that the plan does not include is not listed. When the model offers neither speed, the option is omitted.

| Value | Name | Shown when the model offers | Turn `serviceTier` |
| --- | --- | --- | --- |
| `off` | Standard | always | cleared |
| `fast` | Fast | Fast (`priority`) | `fast` |
| `ultrafast` | Ultrafast | `ultrafast` | `ultrafast` |

Setting the option accepts only the listed values, `off`, `fast`, and `ultrafast`. The values of the former toggle (`on`, `true`, `false`) are not accepted: a set request with them fails with `-32602`, and an initial `configOptions` entry with them is ignored.

A selected speed stays selected while the current model does not offer it. The option then shows Standard and turns clear the service tier until the user picks a model that offers it again. Without a selection, a session starts with the tier Codex reports for the thread or the configured `service_tier`. A preview ignores a configured Fast tier when `features.fast_mode = false`, and Ultrafast when `features.ultrafast_mode = false`.

See the upstream [Session options RFD](https://agentclientprotocol.com/rfds/session-options).
