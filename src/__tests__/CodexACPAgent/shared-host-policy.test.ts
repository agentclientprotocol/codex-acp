import {afterEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import type {McpOverAcpToHttp} from '../../McpServerConfig';
import {
    codexResponse,
    connectSession,
    createThread,
    createTurn,
    cwd,
    itemCompleted,
    sessionId,
    turnCompleted,
    turnStarted,
    userMessageItem,
} from './v2-prompt-harness';

const permissionFields = ["sandbox", "sandboxPolicy", "permissions", "approvalPolicy", "approvalsReviewer",
    "runtimeWorkspaceRoots", "environments"];

function expectNoPermissionOverrides(params: object) {
    for (const field of permissionFields) expect(params).not.toHaveProperty(field);
}

describe.each([1, 2] as const)('Shared host policy over ACP v%i', protocol => {
    const configIdKey = protocol === 1 ? "id" : "configId";
    const configType = protocol === 1 ? {} : {type: "id"};
    const staleMode = {configId: "mode", value: "agent-full-access", ...configType};

    async function connect(mcpBridge?: McpOverAcpToHttp) {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-host-policy-test.sock");
        vi.stubEnv("INITIAL_AGENT_MODE", "agent-full-access");
        const client = await connectSession(protocol, {
            openSession: false,
            ...(mcpBridge && {mcpBridge}),
            codexResponses: {
                "config/read": async () => ({config: {mcp_servers: {host: {command: "/fixture/bin/host"}}}, origins: {}, layers: []}),
                "thread/fork": async () => ({...codexResponse("thread/start") as object, thread: {...createThread(), id: "fork"}}),
            },
        });
        onTestFinished(() => client.connection.close());
        return client;
    }

    afterEach(() => { vi.unstubAllEnvs(); });

    it('leaves stale client MCP registrations and runtime roots out of the host session lifecycle', async () => {
        const bridge = vi.fn<McpOverAcpToHttp>().mockResolvedValue({
            type: "http", name: "ide-tools", url: "https://shared-host-fixture.invalid/mcp", headers: [],
        });
        const client = await connect(bridge);
        if (protocol === 1) {
            expect(client.initialize.agentCapabilities.mcpCapabilities).toMatchObject({acp: false, http: false});
        } else {
            expect(client.initialize.capabilities.session).not.toHaveProperty("mcp");
        }

        const stdio = {name: "client-command", command: "/fixture/bin/client", args: [], env: []};
        const params = {
            cwd,
            additionalDirectories: ["/client-requested-extra"],
            mcpServers: [
                protocol === 1 ? stdio : {...stdio, type: "stdio"},
                {type: "http", name: "client-http", url: "https://shared-host-fixture.invalid/mcp", headers: []},
                {type: "acp", name: "ide-tools", serverId: "fixture/registered-server"},
            ],
            configOptions: [staleMode],
        };
        await expect(client.request("session/new", params)).resolves.toMatchObject({sessionId});
        await client.request("session/resume", {...params, sessionId});
        if (protocol === 1) {
            await client.request("session/load", {...params, sessionId});
        } else {
            await client.request("session/resume", {...params, sessionId, replayFrom: {type: "start"}});
        }
        await expect(client.request("session/fork", {...params, sessionId})).resolves.toMatchObject({sessionId: "fork"});

        const setupCalls = client.backend.mock.calls.filter(([method]: [string]) =>
            method === "thread/start" || method === "thread/resume" || method === "thread/fork");
        expect(setupCalls.map(([method]: [string]) => method)).toEqual([
            "thread/start", "thread/resume", "thread/resume", "thread/fork",
        ]);
        for (const [method, request] of setupCalls) {
            expectNoPermissionOverrides(request);
            // ACP selects the project for a new thread. Existing threads keep the daemon's cwd.
            if (method === "thread/start") expect(request).toHaveProperty("cwd", cwd);
            else expect(request).not.toHaveProperty("cwd");
            expect(request.config ?? {}).not.toHaveProperty("mcp_servers");
            expect(request.config ?? {}).not.toHaveProperty("thread_unload_delay_secs");
            expect(request).not.toHaveProperty("selectedCapabilityRoots");
        }
        expect(bridge).not.toHaveBeenCalled();
        expect(client.backend.mock.calls.map(([method]: [string]) => method)).not.toContain("thread/settings/update");
    });

    it('exposes the host mode and rejects local permission changes before the first turn', async () => {
        const client = await connect();
        const setup = await client.request("session/new", {cwd, mcpServers: [], configOptions: [staleMode]});
        const mode = setup.configOptions.find((option: Record<string, unknown>) => option[configIdKey] === "mode");
        expect(mode).toMatchObject({currentValue: "shared-host", options: [{value: "shared-host"}]});
        if (protocol === 1) {
            expect(setup.modes).toMatchObject({currentModeId: "shared-host", availableModes: [{id: "shared-host"}]});
            await expect(client.request("session/set_mode", {sessionId, modeId: "agent-full-access"}))
                .rejects.toMatchObject({code: -32602});
        }
        await expect(client.request("session/set_config_option", {sessionId, ...staleMode}))
            .rejects.toMatchObject({code: -32602});
        await client.request("session/set_config_option", {sessionId, ...staleMode, value: "shared-host"});

        client.setTurnStart(async request => {
            const clientId = typeof request["clientUserMessageId"] === "string" ? request["clientUserMessageId"] : null;
            setImmediate(() => {
                client.emit(turnStarted());
                client.emit(itemCompleted(userMessageItem(clientId)));
                client.emit(turnCompleted());
            });
            return {turn: createTurn("inProgress")};
        });
        await client.sendPrompt([{type: "text", text: "Shared host fixture"}]);
        await client.promptRunFinished();
        expect(client.turnStartParams).toHaveLength(1);
        expectNoPermissionOverrides(client.turnStartParams[0]!);
        expect(client.backend.mock.calls.map(([method]: [string]) => method)).not.toContain("thread/settings/update");
    });
});
