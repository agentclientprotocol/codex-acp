import {once} from "node:events";
import {chmod, mkdir, mkdtemp, rm, symlink} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PassThrough} from "node:stream";
import {expect, it} from "vitest";
import {WebSocketServer} from "ws";
import {runSharedAppServerBridge, SHARED_STEER_PAST_TOOL_APPROVAL_METHOD} from "../SharedAppServerBridge";

interface BridgeFixture {
    incoming: unknown[];
    sent: unknown[];
    write: (value: object) => void;
    receive: (...messages: object[]) => void;
}

async function withBridge(exercise: (bridge: BridgeFixture) => Promise<void>): Promise<void> {
    const directory = await mkdtemp(join(tmpdir(), "acp-ws-"));
    const socket = join(directory, "s");
    const rendezvous = join(directory, "rendezvous");
    const server = createServer();
    const peers = new WebSocketServer({server});
    peers.on("error", () => {});
    const input = new PassThrough();
    const output = new PassThrough();
    const incoming: unknown[] = [];
    output.on("data", (chunk: Buffer) => incoming.push(...chunk.toString().trim().split("\n").map(line => JSON.parse(line))));
    const write = (value: object) => input.write(JSON.stringify(value) + "\n");
    try {
        server.listen(socket);
        await once(server, "listening");
        await chmod(socket, 0o600);
        await symlink(socket, rendezvous);
        const connected = once(peers, "connection");
        const bridge = runSharedAppServerBridge(rendezvous, input, output);
        const [peer] = await Promise.race([connected, bridge.then(() => { throw new Error("Bridge disconnected"); })]);
        const sent: unknown[] = [];
        peer.on("message", (data: Buffer) => sent.push(JSON.parse(data.toString())));
        const receive = (...messages: object[]) => {
            for (const message of messages) peer.send(JSON.stringify(message));
        };
        await exercise({incoming, sent, write, receive});
        const closed = once(peer, "close");
        input.end();
        await bridge;
        await closed;
        expect(server.listening).toBe(true);
    } finally {
        input.end();
        for (const client of peers.clients) client.terminate();
        peers.close();
        server.close();
        await rm(directory, {recursive: true, force: true});
    }
}

it("keeps the existing server alive and leaves server requests to the paired client", async () => {
    await withBridge(async ({incoming, sent, write, receive}) => {
        const init = {method: "initialize", id: 1};
        write(init);
        await expect.poll(() => sent).toEqual([init]);

        const ignored = {id: 20, method: "item/tool/call"};
        const first = {id: 21, method: "item/commandExecution/requestApproval"};
        const second = {id: 22, method: "item/commandExecution/requestApproval"};
        const resolved = {method: "serverRequest/resolved", params: {threadId: "fixture", requestId: 21}};
        const initialized = {id: 1, result: {}};
        receive(ignored, first, second, resolved, initialized);
        await expect.poll(() => incoming).toEqual([resolved, initialized]);

        const next = {method: "thread/read", id: 2, params: {threadId: "fixture"}};
        write({id: 20, error: {code: -32601}});
        write({id: 21, result: {decision: "accept"}});
        write({id: 22, error: {code: -32600}});
        write(next);
        await expect.poll(() => sent).toEqual([init, next]);
    });
});

const captureApproval = {
    id: 21,
    method: "mcpServer/elicitation/request",
    params: {
        threadId: "fixture",
        turnId: "active-turn",
        mode: "form",
        serverName: "cua_repl",
        environmentId: null,
        message: "Allow computer use?",
        requestedSchema: {type: "object", properties: {}},
        _meta: {
            codex_approval_kind: "mcp_tool_call",
            connector_id: "computer-use",
            tool_name: "get_app_state",
            tool_params: {app: "com.apple.screencaptureui"},
        },
    },
};
const normalToolApproval = {
    ...captureApproval,
    params: {
        ...captureApproval.params,
        serverName: "fixture_tasks",
        message: "Allow the tool to list tasks?",
        _meta: {codex_approval_kind: "mcp_tool_call", tool_name: "list_tasks"},
    },
};
const {threadId, turnId, serverName, environmentId} = normalToolApproval.params;
const mcpScope = {threadId, turnId, serverName, environmentId};
const steer = {
    id: 7,
    method: SHARED_STEER_PAST_TOOL_APPROVAL_METHOD,
    params: {
        threadId: "fixture",
        expectedTurnId: "active-turn",
        clientUserMessageId: "fixture-steer",
        input: [{type: "text", text: "Change direction", text_elements: []}],
    },
};
const nativeSteer = {...steer, method: "turn/steer"};
const acceptedSteer = {id: steer.id, result: {turnId: "active-turn"}};
const blockedSteer = {id: steer.id, result: {turnId: "active-turn", pendingApproval: true}};
const resumeProbe = {id: 8, method: "thread/read", params: {threadId: "fixture"}};
const status = {method: "thread/status/changed", params: {threadId: "fixture", status: {
    type: "active", activeFlags: ["waitingOnApproval"],
}}};
const resolvedApproval = {method: "serverRequest/resolved", params: {threadId: "fixture", requestId: normalToolApproval.id}};
const protectedCommandApproval = {
    id: 22,
    method: "item/commandExecution/requestApproval",
    params: {threadId: "fixture", turnId: "active-turn"},
};
const protectedUserInput = {
    id: 23,
    method: "item/tool/requestUserInput",
    params: {threadId: "fixture", turnId: "active-turn", isBlocking: true},
};
const asyncUserInput = {...protectedUserInput, params: {...protectedUserInput.params, isBlocking: false}};

it.each([
    {description: "macOS capture", approval: captureApproval},
    {description: "another application", approval: {
        ...captureApproval, params: {...captureApproval.params, _meta: {
            ...captureApproval.params._meta,
            tool_params: {app: "com.apple.finder"},
        }},
    }},
    {description: "ordinary MCP tool with a separate non-blocking question", approval: normalToolApproval, alsoPending: [asyncUserInput]},
])("cancels the blocked $description approval only after its turn accepts the steer", async ({approval, alsoPending = []}) => {
    await withBridge(async ({incoming, sent, write, receive}) => {
        receive(approval, ...alsoPending, status);
        await expect.poll(() => incoming).toEqual([status]);
        write(steer);
        await expect.poll(() => sent).toEqual([nativeSteer]);

        receive(acceptedSteer);
        await expect.poll(() => incoming).toEqual([status, acceptedSteer]);
        await expect.poll(() => sent).toEqual([
            nativeSteer,
            {jsonrpc: "2.0", id: approval.id, result: {action: "cancel", content: null, _meta: null}},
        ]);
    });
});

it.each([
    {description: "plain steer", request: nativeSteer},
    {description: "rejected steer", response: {id: steer.id, error: {code: -32600, message: "Turn ended"}}},
    {description: "steer acknowledged for a different turn", response: {id: steer.id, result: {turnId: "another-turn"}}},
    {description: "approval in another thread", approvals: [{
        ...normalToolApproval, params: {...normalToolApproval.params, threadId: "another-thread"},
    }]},
    {description: "approval in another turn", approvals: [{
        ...normalToolApproval, params: {...normalToolApproval.params, turnId: "another-turn"},
    }]},
    {description: "approval with an unknown turn", approvals: [{
        ...normalToolApproval, params: {...normalToolApproval.params, turnId: null},
    }], blocked: true},
    {description: "approval resolved by another client before the steer returns", afterSteer: [resolvedApproval]},
    {description: "turn completed before the steer returns", afterSteer: [{
        method: "turn/completed",
        params: {threadId: "fixture", turn: {id: "active-turn", status: "completed"}},
    }]},
    {description: "user verification", approvals: [{
        ...normalToolApproval, params: {
            ...mcpScope, mode: "openai/userVerification", _meta: null,
            title: "Verify your identity", description: "Fixture verification", challenge: "fixture-challenge",
        },
    }], blocked: true},
    {description: "URL authentication", approvals: [{
        ...normalToolApproval, params: {
            ...mcpScope, mode: "url", _meta: null, message: "Authenticate",
            url: "https://example.invalid/auth", elicitationId: "fixture-auth",
        },
    }], blocked: true},
    {description: "an elicitation asking for user input", approvals: [{
        ...normalToolApproval, params: {...normalToolApproval.params, requestedSchema: {
            type: "object", properties: {answer: {type: "string"}}, required: ["answer"],
        }},
    }], blocked: true},
    {description: "an unclassified form", approvals: [{
        ...normalToolApproval, params: {...normalToolApproval.params, _meta: {}},
    }], blocked: true},
    ...["codex_sensitive_action", "codex_strict_auto_review", "codex_requires_user_input", "openai/preserveOnSteer"].map(marker => ({
        description: `protected approval marked ${marker}`,
        approvals: [{
            ...normalToolApproval, params: {...normalToolApproval.params, _meta: {
                ...normalToolApproval.params._meta, [marker]: true,
            }},
        }],
        blocked: true,
    })),
    ...["high", "critical", "unrecognized"].map(riskLevel => ({
        description: `tool approval with ${riskLevel} risk`,
        approvals: [{
            ...normalToolApproval, params: {...normalToolApproval.params, _meta: {
                ...normalToolApproval.params._meta, riskLevel,
            }},
        }],
        blocked: true,
    })),
    {description: "a command approval", approvals: [protectedCommandApproval], blocked: true},
    {description: "a blocking user question", approvals: [protectedUserInput], blocked: true},
    {description: "a non-blocking user question", approvals: [asyncUserInput]},
    {description: "two pending MCP tool approvals", approvals: [normalToolApproval, {...normalToolApproval, id: 22}], blocked: true},
    {description: "mixed tool and command approvals", approvals: [normalToolApproval, protectedCommandApproval], blocked: true},
    {
        description: "an approval first seen after sending the steer",
        approvals: [], afterSteer: [normalToolApproval], blocked: true,
    },
    {description: "a command approval arriving during steering", afterSteer: [protectedCommandApproval], blocked: true},
])("leaves the pending approval to the paired client after $description", async ({
    request = steer,
    response = acceptedSteer,
    approvals = [normalToolApproval],
    afterSteer = [],
    blocked = false,
}) => {
    await withBridge(async ({incoming, sent, write, receive}) => {
        receive(...approvals, status);
        await expect.poll(() => incoming).toEqual([status]);
        write(request);
        await expect.poll(() => sent).toEqual([nativeSteer]);

        receive(...afterSteer, response);
        const notifications = afterSteer.filter(message => !("id" in message));
        await expect.poll(() => incoming).toEqual([status, ...notifications, blocked ? blockedSteer : response]);
        // A later outbound frame is a wire barrier for unwanted cancellation responses.
        write(resumeProbe);
        await expect.poll(() => sent).toEqual([nativeSteer, resumeProbe]);
    });
});

it("fails when the selected daemon socket does not exist", async () => {
    const directory = await mkdtemp(join(tmpdir(), "acp-ws-"));
    try {
        await expect(runSharedAppServerBridge(join(directory, "missing"))).rejects.toThrow("does not exist");
    } finally {
        await rm(directory, {recursive: true, force: true});
    }
});

it.each([
    {description: "a socket with group or other permissions", socketMode: 0o660, aliasParentMode: 0o700,
        error: "not a private Unix socket"},
    {description: "an alias in a directory writable by other users without the sticky bit", socketMode: 0o600,
        aliasParentMode: 0o777, error: "not protected from replacement"},
])("rejects $description before connecting", async ({socketMode, aliasParentMode, error}) => {
    const directory = await mkdtemp(join(tmpdir(), "acp-ws-"));
    const socket = join(directory, "s");
    const aliasParent = join(directory, "alias");
    const rendezvous = join(aliasParent, "rendezvous");
    const server = createServer();
    server.on("connection", peer => peer.destroy());
    try {
        await mkdir(aliasParent);
        await chmod(aliasParent, aliasParentMode);
        server.listen(socket);
        await once(server, "listening");
        await chmod(socket, socketMode);
        await symlink(socket, rendezvous);
        await expect(runSharedAppServerBridge(rendezvous)).rejects.toThrow(error);
    } finally {
        server.close();
        await rm(directory, {recursive: true, force: true});
    }
});
