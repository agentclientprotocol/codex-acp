import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as acp from '@agentclientprotocol/sdk/unstable';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {z} from 'zod';
import {createAcpAgentRouter} from '../../AcpAgentRouter';
import {toV1ClientCapabilitiesView} from '../../AcpV2ClientCapabilities';
import {AIR_NATIVE_SUBAGENT_SESSIONS_KEY, clientSupportsAirCapability} from '../../AirExtension';
import {AcpV2Connection} from '../../ACPSessionConnection';
import {CodexAcpServer} from '../../CodexAcpServer';
import {CodexAcpClient, type JsonObject} from '../../CodexAcpClient';
import {CodexAppServerClient} from '../../CodexAppServerClient';
import {clientSupportsFormElicitation, clientSupportsUrlElicitation} from '../../ElicitationCapabilities';
import {ClientCapabilities} from '../../tool-calls/ClientCapabilities';
import {clientSupportsCompaction} from '../../CodexSessionCompactions';
import {clientSupportsNotices} from '../../SessionNotice';
import {clientSupportsCursors} from '../../SessionCursors';
import {createMockConnections, rawClient} from './test-utils';

const v2ClientCapabilities: acpV2.ClientCapabilities = {
    auth: {
        terminal: {},
        _meta: {gateway: true},
    },
    elicitation: {form: {}, url: {}},
    _meta: {
        jetbrains: {
            air: {
                version: 1,
                capabilities: [AIR_NATIVE_SUBAGENT_SESSIONS_KEY],
            },
        },
    },
};

const localProvider = {model_provider: "local", model_providers: {
    local: {name: "Local model", base_url: "http://127.0.0.1:8000/v1", requires_openai_auth: false},
}};

function connectRouter(hasModernMcp = true, config?: JsonObject) {
    const mocks = createMockConnections();
    mocks.mockCodexConnection.sendRequest.mockImplementation(async (method: string, params: {cursor?: string}) => {
        if (method !== "experimentalFeature/list") return {};
        if (!params.cursor) return {data: [], nextCursor: "next"};
        return {data: hasModernMcp ? [{name: "mcp_2026_07_28", enabled: false, stage: "underDevelopment"}] : [], nextCursor: null};
    });
    let agent: CodexAcpServer;
    let codexClient: CodexAcpClient;
    const router = createAcpAgentRouter((connection, toHttp) => {
        codexClient = new CodexAcpClient(new CodexAppServerClient(mocks.mockCodexConnection as any), config, undefined, toHttp);
        vi.spyOn(codexClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: true});
        agent = new CodexAcpServer(connection, codexClient);
        return agent;
    });
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    router.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable));
    return {
        mocks,
        agent: () => agent,
        codexClient: () => codexClient,
        clientStream: acp.ndJsonStream(clientToAgent.writable, agentToClient.readable),
    };
}

/** The agent version changes on every release; keep snapshots stable. */
function withStableVersion<T extends object>(response: T, infoKey: "info" | "agentInfo"): T {
    const info = (response as Record<string, any>)[infoKey];
    return {...response, [infoKey]: {...info, version: "<version>"}};
}

function dump(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
}

describe('CodexACPAgent - initialize over ACP v2', () => {
    let closeClient: (() => void) | null = null;

    beforeEach(() => {
        closeClient = null;
    });

    afterEach(() => {
        closeClient?.();
        vi.clearAllMocks();
    });

    it('routes a v2 initialize to the v2 chain and returns the v2 capability shape', async () => {
        const {clientStream} = connectRouter(true, localProvider);
        const authStatusUpdates: unknown[] = [];
        const standardUpdates: acpV2.AuthStatusUpdateNotification[] = [];
        const connection = acpV2.client({name: "test-client"})
            .onNotification(acpV2.methods.client.auth.statusUpdate, ({params}) => { standardUpdates.push(params); })
            .onNotification("_auth/status_update", z.object({}).passthrough(), (ctx) => {
                authStatusUpdates.push(ctx.params);
            })
            .connect(clientStream);
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.initialize, {
            protocolVersion: 2,
            info: {name: "test-client", version: "1.0.0"},
            capabilities: v2ClientCapabilities,
        });

        await expect(dump(withStableVersion(response, "info"))).toMatchFileSnapshot(
            'data/initialize-v2-response.json'
        );
        await vi.waitFor(() => expect(standardUpdates).toEqual([{state: "not_required"}]));
        expect(authStatusUpdates).toHaveLength(1);
        await expect(connection.agent.request(acpV2.methods.agent.auth.status, {})).resolves.toEqual(standardUpdates[0]);
    });

    it('advertises only the auth methods the v2 client capabilities allow', async () => {
        const {clientStream} = connectRouter();
        const connection = acpV2.client({name: "test-client"}).connect(clientStream);
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.initialize, {
            protocolVersion: 2,
            info: {name: "test-client", version: "1.0.0"},
        });

        const methodIds = response.authMethods?.map((method) => method.methodId);
        expect(methodIds).not.toContain("gateway");
        expect(methodIds).not.toContain("chat-gpt-device-code");
    });

    it('repeats initialize without reinitializing Codex and retains the last success after a failed repeat', async () => {
        const h = connectRouter();
        const connection = acpV2.client({name: "test-client"}).connect(h.clientStream);
        closeClient = () => connection.close();
        const initialize = (capabilities: acpV2.ClientCapabilities) => connection.agent.request("initialize", {
            protocolVersion: 2, info: {name: "test-client", version: "1"}, capabilities,
        });
        for (const capabilities of [{}, v2ClientCapabilities, {}]) {
            const response = await initialize(capabilities);
            expect(response.authMethods?.some(method => method.methodId === "gateway"))
                .toBe(capabilities === v2ClientCapabilities);
        }
        expect(h.mocks.mockCodexConnection.sendRequest.mock.calls.filter((call: unknown[]) => call[0] === "initialize")).toHaveLength(1);
        vi.spyOn(h.codexClient(), "initialize").mockRejectedValueOnce(acp.RequestError.internalError("Unavailable"));
        await expect(initialize(v2ClientCapabilities)).rejects.toMatchObject({code: -32603});
        // Failed initialization must not enable the AIR or elicitation handlers from the rejected request.
        // @ts-expect-error - inspect the committed capability view after a failed repeat
        expect(clientSupportsFormElicitation(h.agent().clientCapabilities)).toBe(false);
        await expect(initialize(v2ClientCapabilities)).resolves.toHaveProperty("protocolVersion", 2);
    });

    it('keeps the negotiated v2 connection after a failed v1 retry', async () => {
        const h = connectRouter();
        const raw = rawClient(h.clientStream);
        closeClient = raw.close;
        const info = {name: "test-client", version: "1"};
        await raw.send({jsonrpc: "2.0", id: 1, method: "initialize", params: {protocolVersion: 3, info}});
        expect(await raw.nextResponse()).toMatchObject({id: 1, result: {protocolVersion: 2}});
        vi.spyOn(h.codexClient(), "initialize").mockRejectedValueOnce(acp.RequestError.internalError("Unavailable"));
        await raw.send({jsonrpc: "2.0", id: 2, method: "initialize", params: {protocolVersion: 1, clientInfo: info}});
        expect(await raw.nextResponse()).toMatchObject({id: 2, error: {code: -32603}});
        expect(h.agent().protocolVersion).toBe(2);

        vi.mocked(h.codexClient().getAccount).mockResolvedValue({account: {type: "apiKey"}, userId: null, requiresOpenaiAuth: true});
        await raw.send({jsonrpc: "2.0", id: 3, method: "auth/status", params: {}});
        const status = {state: "authenticated", accounts: [{label: "OpenAI API key", active: true}]};
        expect(await raw.nextResponse()).toMatchObject({id: 3, result: status});
        expect(raw.notifications).toContainEqual({jsonrpc: "2.0", method: "auth/status_update", params: status});
    });

    it.each([1, 2] as const)('does not advertise ACP transport over v%i if Codex lacks modern MCP', async version => {
        const {clientStream} = connectRouter(false);
        if (version === 1) {
            const connection = acp.client().connect(clientStream);
            closeClient = () => connection.close();
            const response = await connection.agent.request(acp.methods.agent.initialize, {protocolVersion: 1});
            expect(response.agentCapabilities?.mcpCapabilities).toMatchObject({http: true, acp: false});
        } else {
            const connection = acpV2.client().connect(clientStream);
            closeClient = () => connection.close();
            const response = await connection.agent.request(acpV2.methods.agent.initialize, {
                protocolVersion: 2, info: {name: "test", version: "1"},
            });
            expect(response.capabilities?.session?.mcp).toEqual({http: {}, stdio: {}});
        }
    });

    it('still routes a v1 initialize to the v1 chain', async () => {
        const {clientStream} = connectRouter(true, localProvider);
        const standardUpdates: acp.AuthStatusUpdateNotification[] = [];
        const connection = acp.client({name: "test-client"})
            .onNotification(acp.methods.client.auth.statusUpdate, ({params}) => { standardUpdates.push(params); })
            .connect(clientStream);
        closeClient = () => connection.close();

        const response = await connection.agent.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {auth: {_meta: {gateway: true}}},
        });

        await expect(dump(withStableVersion(response, "agentInfo"))).toMatchFileSnapshot(
            'data/initialize-v1-routed-response.json'
        );
        await vi.waitFor(() => expect(standardUpdates).toEqual([{state: "not_required"}]));
        await expect(connection.agent.request(acp.methods.agent.auth.status, {})).resolves.toEqual(standardUpdates[0]);
    });
});

describe('ACP v2 client capability normalization', () => {
    it('keeps the fields existing readers probe at the same relative path', async () => {
        const view = toV1ClientCapabilitiesView(v2ClientCapabilities);

        await expect(dump(view)).toMatchFileSnapshot('data/initialize-v2-client-capabilities-view.json');
        expect(clientSupportsFormElicitation(view)).toBe(true);
        expect(clientSupportsUrlElicitation(view)).toBe(true);
        expect(view?.auth?._meta?.["gateway"]).toBe(true);
        expect(clientSupportsAirCapability(view, AIR_NATIVE_SUBAGENT_SESSIONS_KEY)).toBe(true);
    });

    it('reports only the capability-free v2 features when the v2 client sends no capabilities', () => {
        const view = toV1ClientCapabilitiesView(undefined);

        expect(ClientCapabilities.from(view).planUpdates).toBe(true);
        expect(clientSupportsCompaction(view)).toBe(true);
        expect(clientSupportsNotices(view)).toBe(true);
        expect(clientSupportsCursors(view)).toBe(true);
        expect(clientSupportsFormElicitation(view)).toBe(false);
        expect(clientSupportsUrlElicitation(view)).toBe(false);
        expect(clientSupportsAirCapability(view, AIR_NATIVE_SUBAGENT_SESSIONS_KEY)).toBe(false);
    });
});

describe('ACP v2 connection before the v2 send path exists for other standard methods', () => {
    it('forwards extension methods and rejects v1-shaped standard methods without a v2 send path', async () => {
        const client = {notify: vi.fn().mockResolvedValue(undefined), request: vi.fn().mockResolvedValue({})};
        const view = new AcpV2Connection(client as any).extensionOnlyV1View();

        await view.notify("_auth/status_update", {authStatus: {kind: "none"}});
        // `session/request_permission` now has a v2 send path (see permissions-v2.test.ts);
        // other standard methods without one yet still reject.
        await expect(view.request(acp.methods.client.fs.readTextFile, {
            sessionId: "session",
            path: "/workspace/a.ts",
        })).rejects.toThrow("'fs/read_text_file' is not supported on an ACP v2 connection yet");

        expect(client.notify.mock.calls).toEqual([["_auth/status_update", {authStatus: {kind: "none"}}]]);
    });
});
