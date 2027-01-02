import {expect, onTestFinished, vi} from 'vitest';
import * as acp from '@agentclientprotocol/sdk/unstable';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {createAcpAgentRouter} from '../../AcpAgentRouter';
import {CodexAcpServer} from '../../CodexAcpServer';
import {CodexAcpClient, type JsonObject} from '../../CodexAcpClient';
import {CodexAppServerClient} from '../../CodexAppServerClient';
import type {CursorUpdate} from '../../SessionCursors';
import {ZERO_TOKEN_COUNT} from '../../TokenCount';
import type {ServerNotification} from '../../app-server';
import type {Thread, ThreadGoal, ThreadItem, Turn, TurnStatus} from '../../app-server/v2';
import type {CodexConnection} from '../../CodexJsonRpcConnection';
import type {McpStartupResult} from '../../mcp/McpStartupTracker';
import type {McpOverAcpToHttp} from '../../McpServerConfig';
import {createTestModel} from '../acp-test-utils';
import {createMockConnections} from './test-utils';
import {checkV2SessionUpdate} from './v2-session-update-guard';

export const sessionId = "thread-1";
export const turnId = "turn-1";
export const cwd = "/workspace";
export const titleThreadId = "title-thread";

export function createThread(): Thread {
    return {
        id: sessionId,
        sessionId,
        parentThreadId: null,
        threadSource: null,
        originator: null,
        forkedFromId: null,
        preview: "",
        ephemeral: false,
        modelProvider: "openai",
        model: null,
        reasoningEffort: null,
        createdAt: 100,
        updatedAt: 200,
        recencyAt: null,
        status: {type: "idle"},
        path: null,
        cwd,
        cliVersion: "0.0.0",
        section: null,
        sectionEnteredAt: null,
        projectId: null,
        historyMode: "legacy",
        source: "cli",
        agentNickname: null,
        agentRole: null,
        gitInfo: null,
        name: null,
        turns: [],
    };
}

export function createThreadGoal(overrides?: Partial<ThreadGoal>): ThreadGoal {
    return {
        threadId: sessionId,
        objective: "Ship it",
        status: "active",
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: 0,
        updatedAt: 0,
        ...overrides,
    };
}

export function createTurn(status: TurnStatus, id = turnId, error: Turn["error"] = null): Turn {
    return {
        id,
        items: [],
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "notLoaded",
        status,
        error,
        startedAt: null,
        completedAt: null,
        durationMs: null,
    };
}

function titleGenerationResponse(method: string, params?: {ephemeral?: boolean; sandbox?: string; threadId?: string}) {
    if (method === "thread/start" && params?.ephemeral && params.sandbox === "read-only") {
        return {thread: {...createThread(), id: titleThreadId, ephemeral: true}};
    }
    if (method === "turn/start" && params?.threadId === titleThreadId) {
        return {turn: createTurn("inProgress", "title-turn")};
    }
    return null;
}

/** Canned Codex app-server responses, keyed by method. */
export function codexResponse(method: string, params?: {ephemeral?: boolean}): unknown {
    switch (method) {
        case "thread/start":
        case "thread/resume":
            return {
                thread: {...createThread(), ephemeral: params?.ephemeral === true},
                ...(method === "thread/start" && {
                    activePermissionProfile: {id: ":workspace"}, approvalPolicy: "on-request", approvalsReviewer: "auto_review",
                }),
                model: "gpt-5",
                modelProvider: "openai",
                reasoningEffort: "medium",
                serviceTier: null,
                turnsBackwardsCursor: null,
            };
        case "model/list":
            return {data: [createTestModel({id: "gpt-5"})], nextCursor: null};
        case "skills/list":
            return {data: []};
        case "config/read":
            return {config: {}, origins: {}, layers: []};
        case "thread/goal/get":
            return {goal: null};
        case "thread/list":
        case "thread/backgroundTerminals/list":
            return {data: [], nextCursor: null};
        case "thread/read":
            return {thread: createThread()};
        default:
            return {};
    }
}

/** The client-visible transcript of a prompt, in wire order. */
export type TranscriptEntry =
    | {codexRequest: string, params: unknown}
    | {codexResponse: string}
    | {codexNotification: string}
    | {sessionUpdate: acpV2.SessionUpdate}
    | {promptResponse: unknown}
    | {promptError: unknown}
    | {permissionRequest: acpV2.RequestPermissionRequest}
    | {elicitationRequest: acpV2.CreateElicitationRequest}
    | {elicitationComplete: acpV2.CompleteElicitationNotification};

export type PromptSession = {
    wireMessages: acpV2.AnyMessage[];
    scopedUpdates: Array<{sessionId: string; update: acpV2.SessionUpdate | acp.SessionUpdate}>;
    connection: {close(): void};
    transcript: TranscriptEntry[];
    /** Updates published while the session was being set up, before `transcript` starts recording. */
    setupUpdates: acpV2.SessionUpdate[];
    turnStartParams: Array<Record<string, unknown>>;
    setTurnStart(handler: (params: Record<string, unknown>) => Promise<unknown>): void;
    /** Overrides the canned Codex response for a request method other than `turn/start`. */
    setCodexResponse(method: string, handler: (params: unknown) => Promise<unknown>): void;
    appServer: CodexAppServerClient;
    emit(notification: ServerNotification): void;
    /** `signal`, if given, sends `$/cancel_request` for this specific `session/prompt` on abort. */
    sendPrompt(prompt: acpV2.ContentBlock[], signal?: AbortSignal): Promise<any>;
    /** Sends any other agent-bound request (e.g. `session/set_config_option`) on the same connection. */
    request(method: string, params: unknown, signal?: AbortSignal): Promise<any>;
    /** Sends `session/cancel` (a notification, not a request) for this session. */
    cancel(targetSessionId?: string): Promise<void>;
    /** Resolves when the n-th internal prompt run (including its background turn) has finished. */
    promptRunFinished(index?: number): Promise<void>;
    /**
     * Simulates the app-server calling back for a command/file-change/permissions approval, by
     * invoking the handler `CodexAppServerClient` registered for it (e.g.
     * `CommandExecutionApprovalRequest.method`).
     */
    triggerApproval(method: string, params: unknown): Promise<unknown>;
    /** The `{threadId, turnId}` params of every `turn/interrupt` sent to Codex so far, in order. */
    turnInterruptCalls(): Array<{threadId: string, turnId: string}>;
    /** The agent instance behind the connection, for spying on private methods (e.g. `restartCodexClient`). */
    agent: CodexAcpServer;
    waitForNotifications(): Promise<void>;
    /** The `initialize` response the client got. */
    initialize: any;
    /** The raw app-server request mock. Its calls are cleared once setup ends. */
    backend: any;
};

/** Connects a client (v2 by default) to the agent through the router, over a mocked Codex app-server, and opens a session. */
export async function connectSession(protocolVersion: 1 | 2 = 2, options: {
    openSession?: boolean,
    mcpServers?: acpV2.McpServer[],
    mcpStartup?: McpStartupResult,
    mcpBridge?: McpOverAcpToHttp,
    codexConfig?: JsonObject,
    /** Sent on `initialize` (v2 only). */
    clientCapabilities?: acpV2.ClientCapabilities,
    v1ClientCapabilities?: acp.ClientCapabilities,
    /** The Codex process exit code the agent sees (`null` = still running). */
    exitCode?: () => number | null,
    /** Answers `session/request_permission` (v2 only). Required by tests that trigger one. */
    onRequestPermission?: (request: acpV2.RequestPermissionRequest, signal: AbortSignal) => acpV2.RequestPermissionResponse | Promise<acpV2.RequestPermissionResponse>,
    /** Answers `elicitation/create` (v2 only). Required by tests that trigger one. */
    onElicitation?: (request: acpV2.CreateElicitationRequest, signal: AbortSignal) => acpV2.CreateElicitationResponse | Promise<acpV2.CreateElicitationResponse>,
    /**
     * Overrides canned Codex responses from the start, unlike `setCodexResponse` (only available
     * once `connectSession` has returned). Needed for responses a fire-and-forget background task
     * (e.g. MCP OAuth re-auth) sends before the caller gets a chance to call `setCodexResponse`.
     */
    codexResponses?: Record<string, (params: unknown) => Promise<unknown>>,
    beforeInitializeResponseWrite?: () => Promise<void>,
    beforeSetupResponseWrite?: () => Promise<void>,
    newSessionMeta?: {mcpStartupAwaitTimeoutMs: number},
    onAgent?: (agent: CodexAcpServer) => void,
    /** The app-server process. With it the agent notices the process exit, as `codex-acp` does when it runs Codex. */
    codexProcess?: CodexConnection["process"],
} = {}): Promise<PromptSession> {
    const mocks = createMockConnections();
    const transcript: TranscriptEntry[] = [];
    const wireMessages: acpV2.AnyMessage[] = [];
    const scopedUpdates: PromptSession["scopedUpdates"] = [];
    const turnStartParams: Array<Record<string, unknown>> = [];
    const codexResponseOverrides = new Map<string, (params: unknown) => Promise<unknown>>(
        Object.entries(options.codexResponses ?? {}),
    );
    let turnStart: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
        turn: createTurn("inProgress", `turn-${turnStartParams.length}`),
    });
    mocks.mockCodexConnection.sendRequest.mockImplementation(async (method: string, params?: any) => {
        const titleResponse = titleGenerationResponse(method, params);
        if (titleResponse) return titleResponse;
        if (method !== "turn/start") {
            const override = codexResponseOverrides.get(method);
            return override ? await override(params) : codexResponse(method, params);
        }
        turnStartParams.push(params as Record<string, unknown>);
        transcript.push({codexRequest: method, params});
        const response = await turnStart(params as Record<string, unknown>);
        transcript.push({codexResponse: method});
        return response;
    });
    if (options.codexProcess) {
        // As in vscode-jsonrpc, `dispose()` fires `onDispose`. The exit of the Codex process disposes the connection.
        const disposeListeners = new Set<() => void>();
        mocks.mockCodexConnection.onDispose = (listener: () => void) => {
            disposeListeners.add(listener);
            return {dispose: () => disposeListeners.delete(listener)};
        };
        mocks.mockCodexConnection.dispose = () => [...disposeListeners].forEach(listener => listener());
    }
    const appServer = new CodexAppServerClient(mocks.mockCodexConnection as any);
    const codexAcpClient = new CodexAcpClient(appServer, options.codexConfig, undefined, options.mcpBridge);
    if (options.mcpBridge) vi.spyOn(appServer, "hasExperimentalFeature").mockResolvedValue(true);
    vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(codexAcpClient, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
    if (!codexResponseOverrides.has("account/read")) {
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    }
    vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockResolvedValue(options.mcpStartup ?? {ready: [], failed: [], cancelled: []});
    let agent: CodexAcpServer | null = null;
    const router = createAcpAgentRouter((connection) => {
        agent = new CodexAcpServer(connection, codexAcpClient, undefined, options.exitCode, undefined,
            options.codexProcess && {
                connection: {connection: mocks.mockCodexConnection, process: options.codexProcess},
                codexPath: undefined, config: undefined, appServerStartupArgs: ["app-server"],
                modelProvider: undefined, stderr: "",
            });
        options.onAgent?.(agent);
        return agent;
    });
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const disconnected = new AbortController();
    const rawServerStream = acp.ndJsonStream(agentToClient.writable, clientToAgent.readable);
    const serverStream = {
        ...rawServerStream,
        readable: rawServerStream.readable.pipeThrough(new TransformStream<acp.AnyMessage, acp.AnyMessage>(), {signal: disconnected.signal}),
    };
    router.connect(options.beforeSetupResponseWrite || options.beforeInitializeResponseWrite ? {
        readable: serverStream.readable,
        writable: new WritableStream<acpV2.AnyMessage>({
            async write(message) {
                if ("result" in message && message.result !== null && typeof message.result === "object"
                    && "protocolVersion" in message.result) await options.beforeInitializeResponseWrite?.();
                if ("result" in message && message.result !== null && typeof message.result === "object"
                    && "sessionId" in message.result) await options.beforeSetupResponseWrite?.();
                const writer = serverStream.writable.getWriter();
                try { await writer.write(message); }
                finally { writer.releaseLock(); }
            },
        }),
    } : serverStream);

    let recordUpdates = false;
    const setupUpdates: acpV2.SessionUpdate[] = [];
    const onUpdate = (update: acpV2.SessionUpdate | acp.SessionUpdate, scope: string) => {
        if (protocolVersion === 2) {
            checkV2SessionUpdate(update as acpV2.SessionUpdate);
        }
        if (recordUpdates) {
            scopedUpdates.push({sessionId: scope, update});
            transcript.push({sessionUpdate: update as acpV2.SessionUpdate});
        } else {
            setupUpdates.push(update as acpV2.SessionUpdate);
        }
    };
    const stream = acpV2.ndJsonStream(clientToAgent.writable, agentToClient.readable);
    const clientStream = {writable: stream.writable,
        readable: stream.readable.pipeThrough(new TransformStream<acpV2.AnyMessage, acpV2.AnyMessage>({
            transform(message, controller) { wireMessages.push(message); controller.enqueue(message); },
        }))};
    let connection: {close(): void};
    let request: (method: string, params: unknown, signal?: AbortSignal) => Promise<any>;
    let notifyCancel: (targetSessionId: string) => Promise<void>;
    let initialize: any;
    if (protocolVersion === 2) {
        const v2Connection = acpV2.client({name: "test-client"})
            .onNotification(acpV2.methods.client.session.update, (ctx) => onUpdate(ctx.params.update, ctx.params.sessionId))
            .onRequest(acpV2.methods.client.session.requestPermission, async (ctx) => {
                transcript.push({permissionRequest: ctx.params});
                if (!options.onRequestPermission) {
                    throw new Error("Received a permission request with no onRequestPermission handler configured");
                }
                return await options.onRequestPermission(ctx.params, ctx.signal);
            })
            .onRequest(acpV2.methods.client.elicitation.create, async (ctx) => {
                transcript.push({elicitationRequest: ctx.params});
                if (!options.onElicitation) {
                    throw new Error("Received an elicitation request with no onElicitation handler configured");
                }
                return await options.onElicitation(ctx.params, ctx.signal);
            })
            .onNotification(acpV2.methods.client.elicitation.complete, (ctx) => {
                transcript.push({elicitationComplete: ctx.params});
            })
            .connect(clientStream);
        initialize = await v2Connection.agent.request(acpV2.methods.agent.initialize, {
            protocolVersion: 2,
            info: {name: "test-client", version: "1.0.0"},
            ...(options.clientCapabilities ? {capabilities: options.clientCapabilities} : {}),
        });
        if (options.openSession !== false) {
            await v2Connection.agent.request(acpV2.methods.agent.session.new, {
                cwd, ...(options.mcpServers ? {mcpServers: options.mcpServers} : {}),
                ...(options.newSessionMeta ? {_meta: options.newSessionMeta} : {}),
            });
        }
        connection = v2Connection;
        request = (method, params, signal) => v2Connection.agent.request(
            method as typeof acpV2.methods.agent.session.prompt,
            params as acpV2.PromptRequest,
            signal ? {cancellationSignal: signal} : undefined,
        );
        notifyCancel = targetSessionId => v2Connection.agent.notify(acpV2.methods.agent.session.cancel, {sessionId: targetSessionId});
    } else {
        const v1Connection = acp.client({name: "test-client"})
            .onNotification(acp.methods.client.session.update, (ctx) => onUpdate(ctx.params.update, ctx.params.sessionId))
            .onRequest(acp.methods.client.session.requestPermission, async ctx => {
                const request = ctx.params as unknown as acpV2.RequestPermissionRequest;
                transcript.push({permissionRequest: request});
                if (!options.onRequestPermission) throw new Error("No permission handler configured");
                return await options.onRequestPermission(request, ctx.signal) as acp.RequestPermissionResponse;
            })
            .onRequest(acp.methods.client.elicitation.create, async ctx => {
                const request = ctx.params as unknown as acpV2.CreateElicitationRequest;
                transcript.push({elicitationRequest: request});
                if (!options.onElicitation) throw new Error("No elicitation handler configured");
                return await options.onElicitation(request, ctx.signal) as acp.CreateElicitationResponse;
            })
            .onNotification(acp.methods.client.elicitation.complete, ctx => { transcript.push({elicitationComplete: ctx.params}); })
            .connect({...clientStream, readable: clientStream.readable as ReadableStream<acp.AnyMessage>});
        initialize = await v1Connection.agent.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            ...(options.v1ClientCapabilities ? {clientCapabilities: options.v1ClientCapabilities} : {}),
        });
        if (options.openSession !== false) {
            await v1Connection.agent.request(acp.methods.agent.session.new, {
                cwd, mcpServers: options.mcpServers ?? [],
                ...(options.newSessionMeta ? {_meta: options.newSessionMeta} : {}),
            });
        }
        connection = v1Connection;
        request = (method, params, signal) => v1Connection.agent.request(
            method as typeof acp.methods.agent.session.prompt,
            params as acp.PromptRequest,
            signal ? {cancellationSignal: signal} : undefined,
        );
        notifyCancel = targetSessionId => v1Connection.agent.notify(acp.methods.agent.session.cancel, {sessionId: targetSessionId});
    }
    const promptSpy = vi.spyOn(agent!, "prompt");
    // V1 sends initial commands asynchronously; v2 includes them in the setup response.
    if (protocolVersion === 1 && options.openSession !== false) {
        await vi.waitFor(() => expect(setupUpdates.map(update => update.sessionUpdate)).toContain("available_commands_update"));
    }
    mocks.mockCodexConnection.sendRequest.mockClear();
    recordUpdates = true;

    const emit = (notification: ServerNotification) => {
        transcript.push({codexNotification: notification.method});
        const handler = mocks.notificationHandlers.get(notification.method);
        if (handler) handler(notification.params);
        else mocks.getUnhandledNotificationHandler()!(notification);
    };

    const sendPrompt = (prompt: acpV2.ContentBlock[], signal?: AbortSignal) => {
        const response = request("session/prompt", {sessionId, prompt}, signal).then(
            (result) => {
                transcript.push({promptResponse: result});
                return result;
            },
            (error) => {
                transcript.push({promptError: {code: error.code, message: error.message, data: error.data}});
                throw error;
            },
        );
        response.catch(() => {});
        return response;
    };

    return {
        connection: {close: () => { connection.close(); disconnected.abort(); }},
        wireMessages,
        scopedUpdates,
        transcript,
        setupUpdates,
        turnStartParams,
        setTurnStart: (handler: typeof turnStart) => {
            turnStart = handler;
        },
        setCodexResponse: (method, handler) => {
            codexResponseOverrides.set(method, handler);
        },
        appServer,
        emit,
        sendPrompt,
        request,
        cancel: (targetSessionId = sessionId) => notifyCancel(targetSessionId),
        promptRunFinished: async (index = 0) => {
            await vi.waitFor(() => expect(promptSpy.mock.results.length).toBeGreaterThan(index));
            await promptSpy.mock.results[index]!.value.catch(() => {});
        },
        triggerApproval: async (method, params) => {
            const handler = mocks.getRequestHandler(method);
            if (!handler) {
                throw new Error(`No handler registered for '${method}'`);
            }
            return await handler(params);
        },
        turnInterruptCalls: () => mocks.mockCodexConnection.sendRequest.mock.calls
            .filter(([method]: [string]) => method === "turn/interrupt")
            .map(([, params]: [string, {threadId: string, turnId: string}]) => params),
        agent: agent!,
        waitForNotifications: () => codexAcpClient.waitForSessionNotifications(sessionId),
        initialize,
        backend: mocks.mockCodexConnection.sendRequest,
    };
}

/**
 * Connects an AIR client with the given capabilities and no session. `codexResponses` answers the app-server requests.
 * The connection closes when the test ends.
 */
export async function connectAirSession(
    protocolVersion: 1 | 2,
    codexResponses: Record<string, (params: any) => Promise<unknown>>,
    capabilities: string[] = [],
): Promise<PromptSession> {
    const air = {_meta: {jetbrains: {air: {version: 1, capabilities}}}};
    const session = await connectSession(protocolVersion, {
        openSession: false, clientCapabilities: air, v1ClientCapabilities: air, codexResponses,
    });
    onTestFinished(() => session.connection.close());
    return session;
}

/**
 * Builds a standalone mocked `CodexAcpClient` (with its own mocked Codex connection), suitable as
 * the replacement `restartCodexClient()` resolves to in a provider-restart test. Spied the same
 * way `connectSession`'s own client is, plus an `emit` to fire notifications as if they came from
 * this replacement's (post-restart) app-server process.
 */
export function createReplacementCodexAcpClient(): {
    codexAcpClient: CodexAcpClient;
    appServer: CodexAppServerClient;
    emit(notification: ServerNotification): void;
    turnStartParams: Array<Record<string, unknown>>;
    /** Overrides the canned `turn/start` response, e.g. to run a prompt through this replacement. */
    setTurnStart(handler: (params: Record<string, unknown>) => Promise<unknown>): void;
} {
    const mocks = createMockConnections();
    const turnStartParams: Array<Record<string, unknown>> = [];
    let turnStart: (params: Record<string, unknown>) => Promise<unknown> = async () => ({
        turn: createTurn("inProgress", `replacement-turn-${turnStartParams.length}`),
    });
    mocks.mockCodexConnection.sendRequest.mockImplementation(async (method: string, params?: any) => {
        const titleResponse = titleGenerationResponse(method, params);
        if (titleResponse) return titleResponse;
        if (method !== "turn/start") {
            return codexResponse(method, params);
        }
        turnStartParams.push(params as Record<string, unknown>);
        return await turnStart(params as Record<string, unknown>);
    });
    const appServer = new CodexAppServerClient(mocks.mockCodexConnection as any);
    const codexAcpClient = new CodexAcpClient(appServer);
    vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(codexAcpClient, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
    vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    return {
        codexAcpClient,
        appServer,
        emit: (notification) => mocks.getUnhandledNotificationHandler()!(notification),
        turnStartParams,
        setTurnStart: (handler) => {
            turnStart = handler;
        },
    };
}

export function userMessageItem(clientId: string | null, text = "Hello"): ThreadItem {
    return {type: "userMessage", id: "item-user", clientId, content: [{type: "text", text, text_elements: []}]};
}

/** A long-running command (no single known action, so it uses a terminal) */
export function commandExecutionItem(id: string, status: "inProgress" | "completed" | "failed" = "inProgress"): Extract<ThreadItem, {type: "commandExecution"}> {
    return {
        type: "commandExecution",
        id,
        pluginId: null,
        scriptPath: null,
        command: "sleep 12",
        cwd,
        processId: null,
        source: "agent",
        status,
        commandActions: [],
        aggregatedOutput: status === "inProgress" ? null : "",
        exitCode: status === "inProgress" ? null : 0,
        durationMs: null,
    };
}

export function itemStarted(item: ThreadItem, id = turnId): ServerNotification {
    return {method: "item/started", params: {threadId: sessionId, turnId: id, item, startedAtMs: 0}};
}

export function itemCompleted(item: ThreadItem, id = turnId): ServerNotification {
    return {method: "item/completed", params: {threadId: sessionId, turnId: id, item, completedAtMs: 0}};
}

export function agentMessageDelta(delta: string, id = turnId, itemId = "item-1"): ServerNotification {
    return {method: "item/agentMessage/delta", params: {threadId: sessionId, turnId: id, itemId, delta}};
}

export function turnStarted(id = turnId): ServerNotification {
    return {method: "turn/started", params: {threadId: sessionId, turn: createTurn("inProgress", id)}};
}

export function tokenUsageUpdated(id = turnId): ServerNotification {
    return {method: "thread/tokenUsage/updated", params: {threadId: sessionId, turnId: id,
        tokenUsage: {last: ZERO_TOKEN_COUNT, total: ZERO_TOKEN_COUNT, modelContextWindow: null}}};
}

export function turnCompleted(id = turnId): ServerNotification {
    return {method: "turn/completed", params: {threadId: sessionId, turn: createTurn("completed", id)}};
}

/** Lets queued notifications and wire messages settle. */
export async function settle() {
    await new Promise(resolve => setTimeout(resolve, 20));
}

/** Foreground transitions in wire order. Background snapshots can repeat the foreground state. */
export function stateUpdates(transcript: TranscriptEntry[], includeSnapshots = false): Array<{state: string, stopReason?: unknown}> {
    const states = transcript.flatMap(entry => "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "state_update"
        ? [{...entry.sessionUpdate} as {state: string, stopReason?: unknown}]
        : [])
        .map(({state, stopReason}) => stopReason === undefined ? {state} : {state, stopReason});
    if (includeSnapshots) return states;
    return states.filter((state, index) => index === 0 || state.state !== states[index - 1]!.state
        || state.stopReason !== states[index - 1]!.stopReason);
}

/** Index of the first transcript entry matching the predicate. */
export function indexOf(transcript: TranscriptEntry[], predicate: (entry: TranscriptEntry) => boolean): number {
    return transcript.findIndex(predicate);
}

export const isState = (state: string) => (entry: TranscriptEntry) =>
    "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "state_update"
    && (entry.sessionUpdate as {state: string}).state === state;

export function turnFinished(status: TurnStatus, id = turnId, error: Turn["error"] = null): ServerNotification {
    return {method: "turn/completed", params: {threadId: sessionId, turn: createTurn(status, id, error)}};
}

/** Run a prompt through its reply, or interrupt the turn before it produces output. */
export async function runTurn(client: PromptSession, id: string, {output = true} = {}) {
    const from = client.transcript.length;
    const index = client.turnStartParams.length;
    const text = `Prompt ${index + 1}`;
    client.setTurnStart(async () => ({turn: createTurn("inProgress", id)}));
    const response = client.sendPrompt([{type: "text", text}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(index + 1));
    client.emit(turnStarted(id));
    const clientId = client.turnStartParams[index]!["clientUserMessageId"] as string | undefined;
    client.emit(itemCompleted(userMessageItem(clientId ?? null, text), id));
    if (output) client.emit(agentMessageDelta("Reply", id, `agent-${index + 1}`));
    client.emit(turnFinished(output ? "completed" : "interrupted", id));
    await response;
    if (client.agent.protocolVersion === 2) {
        await vi.waitFor(() => expect(client.transcript.slice(from).some(isState("idle"))).toBe(true));
    }
}

export function sessionUpdates(client: PromptSession): Array<acp.SessionUpdate | acpV2.SessionUpdate> {
    return client.scopedUpdates.map(({update}) => update);
}

export function cursorUpdates(client: PromptSession): CursorUpdate[] {
    return sessionUpdates(client).filter((update): update is CursorUpdate => update.sessionUpdate === "cursor_update");
}

export function dump(value: unknown, messageId?: string): string {
    const json = `${JSON.stringify(value, null, 2)}\n`;
    return messageId ? json.replaceAll(messageId, "<messageId>") : json;
}
