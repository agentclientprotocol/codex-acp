import { vi, expect, onTestFinished } from 'vitest';
import * as acp from '@agentclientprotocol/sdk/unstable';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import { createAcpAgentRouter } from '../../AcpAgentRouter';
import { CodexAcpServer } from '../../CodexAcpServer';
import { CodexAcpClient } from '../../CodexAcpClient';
import { CodexAppServerClient } from '../../CodexAppServerClient';

export interface MockConnections {
    mockAcpConnection: any;
    mockCodexConnection: any;
    notificationHandlers: Map<string, Function>;
    getUnhandledNotificationHandler: () => Function | null;
    /** The handler `CodexAppServerClient` registered for a `vscode-jsonrpc` `RequestType` (by its `.method`). */
    getRequestHandler: (method: string) => Function | null;
}

export function createMockConnections(): MockConnections {
    const notificationHandlers = new Map<string, Function>();
    const requestHandlers = new Map<string, Function>();
    let unhandledNotificationHandler: Function | null = null;

    const mockAcpConnection = {
        sessionUpdate: vi.fn().mockResolvedValue(undefined),
        readTextFile: vi.fn().mockResolvedValue({ content: 'file content' }),
    };

    const mockCodexConnection = {
        sendRequest: vi.fn(),
        onUnhandledNotification: vi.fn((handler: Function) => {
            unhandledNotificationHandler = handler;
        }),
        onNotification: vi.fn((method: string, handler: Function) => {
            notificationHandlers.set(method, handler);
            return {dispose: () => {
                if (notificationHandlers.get(method) === handler) notificationHandlers.delete(method);
            }};
        }),
        onRequest: vi.fn((type: {method: string}, handler: Function) => {
            requestHandlers.set(type.method, handler);
        }),
        end: vi.fn(),
    };

    return {
        mockAcpConnection,
        mockCodexConnection,
        notificationHandlers,
        getUnhandledNotificationHandler: () => unhandledNotificationHandler,
        getRequestHandler: (method: string) => requestHandlers.get(method) ?? null,
    };
}

/**
 * Connects an ACP client of the given protocol version over ndjson streams, through the router,
 * to a server whose app-server answers with `backend`. The client sends `initialize` with the given
 * AIR capabilities, and the backend mock is cleared after it. The connection closes when the test ends.
 */
export async function connectAirClient(
    version: 1 | 2,
    backend: (method: string, params: any) => Promise<unknown>,
    capabilities: string[] = [],
) {
    const mocks = createMockConnections();
    mocks.mockCodexConnection.sendRequest.mockImplementation(async (method: string, params: any) =>
        method === "initialize" ? {} : backend(method, params));
    const client = new CodexAcpClient(new CodexAppServerClient(mocks.mockCodexConnection));
    vi.spyOn(client, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(client, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
    vi.spyOn(client, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    const router = createAcpAgentRouter(connection => new CodexAcpServer(connection, client));
    const incoming = new TransformStream<Uint8Array, Uint8Array>();
    const outgoing = new TransformStream<Uint8Array, Uint8Array>();
    router.connect(acp.ndJsonStream(outgoing.writable, incoming.readable));
    const protocol = version === 1 ? acp : acpV2;
    const connection = protocol.client({name: "wire-test"}).connect(acp.ndJsonStream(incoming.writable, outgoing.readable));
    onTestFinished(() => connection.close());
    // The extension requests and their answers have the same shape on both ACP protocol versions.
    const request = (method: string, params?: unknown) => (connection.agent.request as any)(method, params);
    const air = {_meta: {jetbrains: {air: {version: 1, capabilities}}}};
    const initialize = await request("initialize", version === 1
        ? {protocolVersion: 1, clientCapabilities: air}
        : {protocolVersion: 2, info: {name: "wire-test", version: "1"}, capabilities: air});
    mocks.mockCodexConnection.sendRequest.mockClear();
    return {request, initialize, backend: mocks.mockCodexConnection.sendRequest};
}

export async function startPromptForEventHandlers(
    agent: CodexAcpServer,
    sessionId: string,
    mocks: MockConnections
): Promise<() => Promise<void>> {
    mocks.mockCodexConnection.sendRequest.mockResolvedValue(undefined);

    const promptPromise = agent.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'test' }],
    });

    // wait for handlers to be registered
    await vi.waitFor(() => {
        expect(mocks.getUnhandledNotificationHandler()).not.toBeNull();
    }, { timeout: 1000 });

    return async () => {
        const taskCompleteHandler = mocks.notificationHandlers.get('codex/event/task_complete');
        if (taskCompleteHandler) {
            taskCompleteHandler({ type: 'task_complete' });
        }
        await promptPromise;
    };
}

export async function triggerEvent(mocks: MockConnections, event: any): Promise<void> {
    const handler = mocks.getUnhandledNotificationHandler();
    if (!handler) {
        throw new Error('No unhandled notification handler registered. Did you call startPromptForEventHandlers?');
    }
    await handler({ params: { msg: event } });
}

export async function testEventHandling(
    agent: CodexAcpServer,
    sessionId: string,
    mocks: MockConnections,
    events: any | any[]
): Promise<void> {
    const completePrompt = await startPromptForEventHandlers(agent, sessionId, mocks);

    const eventArray = Array.isArray(events) ? events : [events];
    for (const event of eventArray) {
        await triggerEvent(mocks, event);
    }

    await completePrompt();
}
