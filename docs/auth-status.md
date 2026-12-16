# Authentication status

After `initialize`, check for `auth.status: {}` in the agent's capabilities (`agentCapabilities` in v1, `capabilities` in v2). Send `auth/status` with `{}` to check the agent's default configuration before opening a session. The query also works after a session is open. See the [ACP v1 authentication guide](https://agentclientprotocol.com/protocol/v1/authentication) and the [ACP v2 authentication guide](https://agentclientprotocol.com/protocol/v2/authentication).

| `state` | Meaning |
| --- | --- |
| `authenticated` | Codex reports an account or the agent's provider has a configured credential. |
| `unauthenticated` | A required login or provider key is missing, or Codex reports that the credential failed. |
| `not_required` | The agent can use its default provider without credentials, for example a local model. |
| `unknown` | The check is slow, its source is unavailable, or the configuration gives insufficient evidence about credentials. |

The query shares an in-flight check with initialization or another query. If the check takes more than 100 ms, the query returns `unknown` and the check continues. When the result changes, including after login, logout, or recovery from `unknown`, the agent sends the full snapshot in `auth/status_update`.

```json
{"state":"authenticated","accounts":[{"label":"ChatGPT Plus","active":true}]}
```

Use `state` to decide whether to offer sign-in. `accounts` is for display only. A ChatGPT account may include an email and workspace (`organization`), and a gateway may include its display name (`description`). The query describes agent-owned credentials. Older clients can use `_auth/status_update` for the provider label and the v1 `authentication/status` extension for the legacy login type.
