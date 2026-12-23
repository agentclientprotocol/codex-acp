# Authentication

The adapter advertises its login methods in the `initialize` response (`authMethods`). The client signs in with
`authenticate` (v1) or `auth/login` (v2). Both take the same params and behave the same way. See the
[ACP v1 authentication guide](https://agentclientprotocol.com/protocol/v1/authentication) and the
[ACP v2 authentication guide](https://agentclientprotocol.com/protocol/v2/authentication).
To check the login without signing in, use [`auth/status`](auth-status.md).

## Methods

| `methodId` | Advertised | Flow |
| --- | --- | --- |
| `api-key` | Always | Uses `_meta["api-key"].apiKey`, or `CODEX_API_KEY`, then `OPENAI_API_KEY`. |
| `chat-gpt` | Unless `NO_BROWSER` is set | Opens the ChatGPT sign-in page in the local browser. |
| `chat-gpt-device-code` | When the client supports URL [elicitation](https://agentclientprotocol.com/protocol/v2/elicitation) | Shows the verification page and a one-time code in a URL elicitation scoped to the login request. |
| `gateway` | When the client sets `auth._meta.gateway: true` | Routes model requests to the client's gateway: `_meta.gateway` holds `baseUrl`, `headers`, and an optional `providerName`. See [session model provider](session-model-provider.md). |

Both ChatGPT methods succeed at once when Codex already has a working ChatGPT login. Otherwise the request stays
pending until the user finishes the sign-in. For the device code, the adapter sends `elicitation/complete` when the
login ends.

## Outcomes

| Result | When |
| --- | --- |
| `{}` | The login succeeded. The agent then sends `auth/status_update`. |
| `-32602` | v2: the method is not advertised. v1: the method ID is unknown. |
| `-32000` | The login failed, the user declined or dismissed the device-code dialog, or a newer login replaced this one. |
| `-32800` | The client cancelled the request with `$/cancel_request`. |
| `-32600` | `gateway` without `_meta.gateway`, or a v1 `chat-gpt-device-code` request from a client without URL elicitation. |
| `-32603` | `api-key` with no key in `_meta` or the environment. |

When a login ends without success, the adapter cancels the Codex login and withdraws a device-code dialog that is still
open before it answers the request.

## One login at a time

Logins never overlap. A new login replaces a pending one: the adapter cancels the earlier login and its dialog, and
the earlier request fails with `-32000`. The new login starts after that cleanup. A client that stops waiting for a
login should still cancel it with `$/cancel_request`.

`DEFAULT_AUTH_REQUEST` runs a login when a session needs one. That login waits for a pending client login and is
never replaced.

## Logout

`logout` (v1) and `auth/logout` (v2) sign Codex out of its account. The agent then sends `auth/status_update`.
