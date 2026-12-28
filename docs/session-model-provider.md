# Session model provider

A Codex chat stays on the model provider it was created with. Codex does not move a saved thread to another
provider, and it needs that provider configured to continue the thread.

A new session gets the provider that the adapter routes to at that moment:

- after `providers/set`, or with the `gateway` auth method: `custom-gateway`, the client's gateway;
- otherwise: `MODEL_PROVIDER`, the `model_provider` of the Codex config, or `openai`.

## Resume and load

`session/resume` and `session/load` (v1), and `session/resume` (v2), continue the thread on the current provider.
When the saved provider matches, Codex can restore the thread's [model and reasoning effort](session-options.md#preview-a-session).
If the adapter cannot read the saved provider, it explicitly requests the current provider. In that case Codex
can use the workspace defaults for the model and effort.

When Codex refuses the provider, the request fails with `-32600` and installs no session. `data` holds:

| Field | Value |
|---|---|
| `reason` | Why the chat cannot continue, see below. |
| `sessionId` | The session ID of the request. |
| `modelProvider` | The provider of the chat. |
| `currentModelProvider` | `model_provider_mismatch` only: the provider the adapter routes to now. |
| `requiredModelProvider` | `model_provider_policy_conflict` only: the provider that the managed requirements allow. |
| `details` | The Codex error text. |

| `reason` | When |
|---|---|
| `model_provider_mismatch` | The adapter routes to another provider than the chat's. |
| `model_provider_not_configured` | The chat's provider is not configured in this agent, for example a `custom-gateway` chat without `providers/set`. |
| `model_provider_policy_conflict` | Managed requirements allow another provider than the chat's. |

To continue the chat, the client restores the chat's routing first: `providers/set` for a `custom-gateway` chat, and
`providers/disable` for another chat. The routing applies to every session of the agent process.

Otherwise the client starts a new session. `session/fork` also works across providers: the fork keeps the history,
runs on the current provider, and gets a new session ID.
