# ACP adapter for Codex CLI

[![npm version](https://img.shields.io/npm/v/%40agentclientprotocol%2Fcodex-acp)](https://www.npmjs.com/package/@agentclientprotocol/codex-acp)

Use [OpenAI Codex](https://github.com/openai/codex) from [Agent Client Protocol](https://agentclientprotocol.com/) clients.

`codex-acp` is a stdio ACP agent server. It translates ACP requests into Codex operations and maps Codex events back into the client. By default, it starts a dedicated Codex App Server.

## Features

- ChatGPT, API key, and client-provided custom gateway authentication.
- Connection-wide [account quotas and spend limits](docs/account-quota.md) in ACP v1 and v2.
- Preview and select model, reasoning effort, speed (Standard, Fast, or Ultrafast), approval, sandbox mode, and configured [Codex permission profiles](docs/permissions.md) through [session options](docs/session-options.md).
- Concrete recommended model and reasoning-effort values through the opt-in [AIR recommended config values](docs/air-extensions.md#recommended-config-values) capability.
- Text prompts, embedded context, images, resource links, and additional workspace directories.
- Shell command, file change, [permission request](docs/air-extensions.md#permission-presentation), MCP tool call, terminal output, reasoning, [plan](docs/plans.md), web search, image generation, image view, [token usage](docs/token-usage.md), and review events.
- Compact file changes through the negotiated [AIR diff patch extension](docs/air-extensions.md#diff-patch).
- For AIR, one tool call shape with each fact in one field, as the [tool call contract](docs/air-extensions.md#tool-call-contract) defines. Other clients keep the earlier fields.
- [Native ACP subagent sessions](docs/subagent-sessions.md) with separate child histories and permissions. ACP v2 selects the standard route without capability negotiation.
- [Ephemeral sessions](docs/ephemeral-sessions.md) for multi-turn work that stays out of Codex history.
- [Session cursors](docs/session-cursors.md): `cursor_update` positions and `session/fork` at a cursor.
- Editing a user message in place with [`session/rewind`](docs/session-rewind.md) in ACP v2 and [`_session/rewind`](docs/air-extensions.md#session-rewind) for AIR on ACP v1.
- Mid-turn input through the [_session/steering extension](docs/steering.md), with an opt-in host-owned fallback when no turn can accept it.
- Read-only session history replay through [`_session/read`](docs/session-read.md), without acquiring the Codex writer lock or opening the session.
- [Async Codex questions](docs/async-questions.md) as non-blocking form elicitations, with answers steered into the turn that asked them.
- [Background terminal tasks](docs/background-work.md) with standard ACP v2 state and terminal Stop. ACP v1 retains the Air extension.
- Session-scoped long-running goals in AIR through the [goal extension](docs/air-extensions.md#goal).
- Typed warnings and errors through the opt-in [AIR session failure extension](docs/air-extensions.md#session-failure).
- All AIR extensions, capabilities, and `_meta` keys: [AIR extensions](docs/air-extensions.md).
- For AIR, the [model list](docs/model-list.md) of an API key source: which models a session offers, in which order, and as which Codex model.
- A per-turn [agent file-change report](docs/air-extensions.md#agent-file-change-report) after capability negotiation.
- Client-provided MCP servers over stdio, HTTP, or the existing ACP connection ([MCP-over-ACP](docs/mcp-over-acp.md)).
- [Skills of additional directories](docs/additional-directory-skills.md): each session gets the skills of the directories it was created with.
- Slash commands: `/status`, `/mcp` (with `/mcp reconnect`), `/skills`, `/goal`, `/review`, `/review-branch`, `/review-commit`, `/compact`, and `/logout`, as well as configured skills.

## Share a session with Codex Remote

A dedicated App Server keeps IDE sessions separate from the daemon paired to the ChatGPT mobile app. The experimental shared mode lets an ACP client such as JetBrains Air connect to that daemon, so you can start a task in your IDE and continue the same thread on your phone.

The original prototype was tested on an iPhone. Android uses the same [Codex Remote workflow](https://developers.openai.com/codex/remote-connections) and still needs an end-to-end test with this integration.

Shared mode is opt-in. The selected daemon manages permissions and tools, and the adapter exposes sessions from its local registry. See the [shared App Server guide](docs/shared-app-server.md) for setup and current limitations.

## Installation

Run the published package directly:

```bash
npx -y @agentclientprotocol/codex-acp
```

Or install it globally:

```bash
npm install -g @agentclientprotocol/codex-acp
codex-acp --version
```

The npm package includes a compatible `@openai/codex` dependency. Set `CODEX_PATH` only when you want the adapter to run a different Codex binary. It must be at least the `minimumCodexVersion` in the adapter's [`package.json`](package.json).

```bash
CODEX_PATH=/path/to/codex npx -y @agentclientprotocol/codex-acp
```

To try changes that have landed on `main` but are not released yet, install from the
`preview` channel. Pushes to `main` trigger preview publishing without waiting
for CI or release-please; release commits are excluded, and newer pushes can
replace queued previews. See
[docs/RELEASES.md](docs/RELEASES.md#preview-releases).

```bash
npx -y @agentclientprotocol/codex-acp@preview
```

### Reuse an installed Codex with npm

If you already have a compatible Codex, you can skip the adapter's Codex download. Run this in a dedicated directory:

```bash
npm install --omit=optional @agentclientprotocol/codex-acp
```

Run `node_modules/.bin/codex-acp` with `CODEX_PATH` set to the path of your Codex executable. Leave the executable where it is installed, because Codex finds its bundled tools relative to it. To switch back to the adapter's copy, run `npm install --include=optional` there and unset `CODEX_PATH`.

## Authentication

The adapter advertises ACP auth methods during initialization. Clients can authenticate with:

- ChatGPT login. Set `NO_BROWSER=1` to hide this method in remote or browserless environments.
- API key via `CODEX_API_KEY` or `OPENAI_API_KEY`.
- A custom OpenAI-compatible gateway, when the client opts in to the gateway auth capability.

See [authentication](docs/authentication.md) for each method's flow and outcomes.

Clients can [query authentication status](docs/auth-status.md) before starting a session.

A chat stays on the model provider it was created with. Resuming it on another provider fails with a [typed error](docs/session-model-provider.md).

## Runtime options

- `CODEX_API_KEY` - API key used when the API-key auth method is selected. Takes precedence over `OPENAI_API_KEY`.
- `OPENAI_API_KEY` - fallback API key used when the API-key auth method is selected.
- `CODEX_PATH` - run a specific Codex executable instead of the bundled package dependency.
- `CODEX_CONFIG` - JSON object merged into the Codex session config.
- `MODEL_PROVIDER` - model provider to pass to Codex for new sessions.
- `DEFAULT_AUTH_REQUEST` - ACP auth request JSON used when Codex requires authentication.
- `INITIAL_AGENT_MODE` - initial mode id: `read-only`, `workspace-write`, `agent`, `agent-full-access`, or `permission-profile:<profile-id>`.
- `NO_BROWSER` - hide browser-based ChatGPT auth when set.
- `APP_SERVER_LOGS` - directory for adapter logs.

## Development

```bash
npm install
npm run start
npm run typecheck
npm test
```

Build standalone binaries in `dist/bin` with:

```bash
npm run bundle:all
```

See [readme-dev.md](readme-dev.md) for local client configuration, binary packaging, and Codex type regeneration.

### Subagent sessions

Codex subagents are reported as [ACP child sessions](https://agentclientprotocol.com/protocol/v2/subagents). A v1 client opts in with `clientCapabilities.subagents: {}` during `initialize`. A v2 client gets them without negotiation. The adapter announces each child with `subagent_update`, reports delegated tasks as `session_message`, and references children from collaboration tool calls with `session` content. A client can cancel a child's current work with `session/cancel`.

Air v1 clients can use an older private contract. ACP v2 always uses the standard contract.
Without either contract, the subagent lifecycle stays an ordinary ACP tool call.

See [docs/subagent-sessions.md](docs/subagent-sessions.md) for both contracts, `session/load` replay, and the fallback.

### Background work

ACP v2 shows detached children and background terminals in the session's `background` list. Clients can stop a listed terminal without cancelling the foreground turn.

See [Background work](docs/background-work.md) for the v2 lifecycle and cancel methods, or [AIR async tasks](docs/air-extensions.md#async-tasks) for the existing AIR extension.

## License

By contributing, you agree that your contributions will be licensed under the Apache 2.0 License.
