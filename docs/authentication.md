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
| `chat-gpt` | Unless `NO_BROWSER` is set, or when the client supports remote browser authentication | Opens the sign-in page locally, or delegates it to the client as described below. |
| `chat-gpt-device-code` | When the client supports URL [elicitation](https://agentclientprotocol.com/protocol/v2/elicitation) | Shows the verification page and a one-time code in a URL elicitation scoped to the login request. |
| `gateway` | When the client sets `auth._meta.gateway: true` | Routes model requests to the client's gateway: `_meta.gateway` holds `baseUrl`, `headers`, and an optional `providerName`. See [session model provider](session-model-provider.md). |

Both ChatGPT methods succeed at once when Codex already has a working ChatGPT login. Otherwise the request stays
pending until the user finishes the sign-in. For device-code and remote browser login, the adapter sends
`elicitation/complete` when the login ends.

## Remote browser authentication

The adapter implements the [remote browser authentication proposal](https://github.com/JetBrains/acp-remote-auth-proposal).
The client opts in with these capabilities:

```json
{
  "elicitation": { "url": {} },
  "_meta": {
    "user-colocated": false,
    "loopback-ports": true
  }
}
```

Send these under `clientCapabilities` in v1, or `capabilities` in v2.
All three capabilities are required. Without them, the existing local browser flow remains in use.
With them, `chat-gpt` remains available even when `NO_BROWSER` is set.

The client starts `authenticate` (v1) or `auth/login` (v2) with `methodId: "chat-gpt"`.
The adapter starts Codex login and sends a request-scoped `elicitation/create` with:

- `mode: "url"` and the owning authentication `requestId`.
- A new `elicitationId` for each attempt.
- The authorization URL returned by Codex.
- `_meta["loopback-ports"]` containing the actual callback port from that URL's `redirect_uri`.

Codex binds its listener before returning the URL. The adapter checks for a literal loopback address and a valid port.
It reads the assigned port, including Codex's fallback port, instead of assuming port 1455.

The client prepares forwarding and opens the browser before returning `accept`.
Authentication stays pending until Codex reports the result. Acceptance alone does not mean success.
Codex retains OAuth, token exchange, and credential storage. Existing cancellation and login cleanup remain in use.
Internal logins without a request ID retain the local browser flow.

## Outcomes

| Result | When |
| --- | --- |
| `{}` | The login succeeded. The agent then sends `auth/status_update`. |
| `-32602` | v2: the method is not advertised. v1: the method ID is unknown. |
| `-32000` | The login failed, the user declined or dismissed the URL dialog, or a newer login replaced this one. |
| `-32800` | The client cancelled the request with `$/cancel_request`. |
| `-32600` | `gateway` without `_meta.gateway`, or a v1 `chat-gpt-device-code` request from a client without URL elicitation. |
| `-32603` | `api-key` with no key, an unsupported browser callback URL, or a client forwarding failure. |

When a login ends without success, the adapter cancels the Codex login and withdraws a URL dialog that is still
open before it answers the request.

## One login at a time

Logins never overlap. A new login replaces a pending one: the adapter cancels the earlier login and its dialog, and
the earlier request fails with `-32000`. The new login starts after that cleanup. A client that stops waiting for a
login should still cancel it with `$/cancel_request`.

`DEFAULT_AUTH_REQUEST` runs a login when a session needs one. That login waits for a pending client login and is
never replaced.

## Logout

`logout` (v1) and `auth/logout` (v2) sign Codex out of its account. The agent then sends `auth/status_update`.
