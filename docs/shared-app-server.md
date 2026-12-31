# Connect to an existing local Codex App Server

Shared mode lets an ACP client work on the same Codex thread as another client attached to an existing local App Server. An independently paired Codex Remote client can use the daemon's normal thread controls. The adapter leaves ownership and lifecycle of the daemon with its operator.

## Setup

This is an experimental mode for the Node distribution on Unix. Use Codex App Server 0.180.0 for the configuration verified on macOS with Node 24. Use a separate ACP agent entry for shared mode. The normal dedicated App Server connection remains the default and keeps its existing minimum version.

1. Select the absolute path of an existing local Codex App Server Unix socket. The adapter checks the owner and Unix permissions of the socket and its private directory.
2. Create a private directory owned by the current user for the session registry. Place it outside directories writable by workspace tools and use a separate registry for each daemon.
3. Set both variables on the ACP agent entry and start a new session.

```json
{
  "command": "codex-acp",
  "args": [],
  "env": {
    "CODEX_ACP_SHARED_SOCKET": "/absolute/path/to/codex.sock",
    "CODEX_ACP_SHARED_SESSIONS": "/absolute/path/to/session-registry"
  }
}
```

In IDEs that can expose their own MCP servers to ACP agents, leave that option off for this entry. Set up any remote pairing through the native Codex workflow, using the same daemon.

## Session ownership

- The adapter registers threads it creates or forks. Lists and direct thread operations use that registry before any history reaches ACP. A new registry starts empty. Existing threads remain available through their native clients. Enrollment of an existing thread is a separate workflow for a specific thread approved by its owner.
- The daemon supplies the permissions and tools. A client can choose the working directory when it creates a thread. On resume and fork the daemon supplies the existing workspace. IDE-provided MCP servers, runtime roots, system instructions, and approval and sandbox overrides are omitted in shared mode.
- ACP v2 receives peer user messages, model output and turn activity for attached sessions. Closing an ACP session detaches it while work held by another client can continue. Live user messages added to a turn that began before the ACP client attached can be absent until history is replayed.
- Legacy IDE steering leaves a follow-up queued with the IDE when the adapter has no observed running turn. Live child events are delivered after Codex confirms the child belongs to an admitted parent. See [session steering](steering.md) for the fallback behavior.
- [Async question forms](async-questions.md#shared-sessions) close when the shared thread records an answer from another client. Native clients handle daemon-initiated permission requests and blocking tool questions. End-to-end permission routing to a paired phone is still to be verified.
- Set `CODEX_ACP_SHARED_STEER_CANCEL_TOOL_APPROVALS=1` on the shared agent to let an explicit legacy IDE steer skip an ordinary MCP tool approval. After Codex accepts the steer, the bridge sends a cancellation only for a single permission-only form that was already open on that turn and still awaits a response. An answer already recorded by Codex takes precedence. Requests for information, identity verification, sensitive approvals and multiple pending decisions stay open. Clients with session notices can show that the steer is queued until a decision is made.

The registry limits what the adapter exposes to ACP. An independently authorized client still has the access that the daemon grants it. Socket checks verify filesystem ownership and Unix permission bits. Checking daemon identity and isolating unrestricted processes under the same OS user require separate host controls.

[Codex App Server](https://developers.openai.com/codex/app-server)
