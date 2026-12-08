import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {McpOverAcpHttpBridge} from "@agentclientprotocol/sdk/experimental/mcp-http";
import {z} from "zod";
import {isRecord} from "./permissions/json";
import {validateInitialConfigOptions} from "./SessionConfigOptions";
import type {CodexAcpServer} from "./CodexAcpServer";
import {type AcpClientConnection, AcpV2Connection} from "./ACPSessionConnection";
import {normalizeMcpServer, type McpOverAcpToHttp} from "./McpServerConfig";
import packageJson from "../package.json";
import {AcpResponseDelivery} from "./AcpResponseDelivery";
import {isAbsoluteProtocolPath} from "./PathUtils";
import {storedSessionError} from "./CodexThreadErrors";
import {
    GOAL_CONTROL_METHOD, LEGACY_SET_SESSION_MODEL_METHOD, PROVIDERS_MODELS_METHOD,
    SESSION_STEERING_METHOD,
} from "./AcpExtensions";
import {ASYNC_TASK_STOP_METHOD} from "./async-tasks/AsyncTaskExtension";
import {SESSION_REWIND_METHOD} from "./SessionRewind";
import {HISTORY_TAIL_METHOD, historyTailParamsParser} from "./HistoryTail";
import {SESSION_READ_METHOD, sessionReadParamsParser} from "./SessionRead";
import {CODEX_HOOKS_LIST_METHOD, CODEX_HOOKS_TRUST_METHOD} from "./CodexHookTrust";
import {
    SESSION_ARCHIVE_METHOD,
    SESSION_BATCH_GET_METHOD,
    sessionBatchGetParamsParser,
    SESSION_LIST_SUBSCRIBE_METHOD,
    SESSION_LIST_UNSUBSCRIBE_METHOD,
    SESSION_RENAME_METHOD,
    SESSION_UNARCHIVE_METHOD,
    sessionArchiveParamsParser,
    sessionListSubscriptionParamsParser,
    sessionRenameParamsParser,
} from "./SessionIndex";

const emptyExtensionParamsParser = z.preprocess(
    (params) => params ?? {},
    z.object({}).passthrough()
);

const providersModelsParamsParser = z.preprocess(
    (params) => params ?? {},
    z.object({candidateModels: z.array(z.string()).nullish()}).passthrough()
);

const legacySetSessionModelParamsParser = z.object({
    sessionId: z.string(),
    modelId: z.string(),
}).passthrough();

const sessionSteerParamsParser = z.object({
    sessionId: z.string(),
    prompt: z.array(z.any()),
}).passthrough();

const sessionRewindParamsParser = z.object({
    sessionId: z.string(),
    cursorId: z.string(),
}).passthrough();

const goalControlParamsParser = z.discriminatedUnion("action", [
    z.object({
        sessionId: z.string(),
        action: z.literal("set"),
        objective: z.string().trim().min(1),
    }).passthrough(),
    z.object({
        sessionId: z.string(),
        action: z.enum(["pause", "resume", "clear"]),
    }).passthrough(),
]);

const asyncTaskStopParamsParser = z.object({
    sessionId: z.string().trim().min(1),
    asyncTaskId: z.string().trim().min(1),
}).passthrough();

const hooksListParamsParser = z.object({cwd: z.string().trim().min(1)});
const hooksTrustParamsParser = z.object({
    cwd: z.string().trim().min(1),
    hooks: z.array(z.object({key: z.string().min(1), currentHash: z.string().min(1)})).min(1),
});

type CreateAgent = (connection: AcpClientConnection | AcpV2Connection, toHttp: McpOverAcpToHttp) => CodexAcpServer;

/**
 * Builds the ACP router. It picks the v1 or v2 handler chain from the first `initialize`
 * request, and only the selected chain's `onConnect` runs for the connection.
 */
export function createAcpAgentRouter(
    createAgent: CreateAgent,
): Pick<acpV2.AgentProtocolRouter, "connect"> {
    return {
        connect(stream, options) {
            const responses = new AcpResponseDelivery();
            const connection = createRouter(createAgent, responses).connect(responses.observe(stream), options);
            void connection.closed.then(() => responses.dispose());
            return connection;
        },
    };
}

function createRouter(
    createAgent: CreateAgent,
    responses: AcpResponseDelivery,
): acpV2.AgentProtocolRouter {
    let codexAcpServer: CodexAcpServer | null = null;
    const mcp = new acp.McpOverAcpCaller();
    const bridge = new McpOverAcpHttpBridge(mcp, {
        attribution: request => codexAcpServer?.mcpRequestAttribution(request.params, request.signal),
    });
    const getAgent = (params?: {sessionId?: unknown}): CodexAcpServer => {
        if (!codexAcpServer) {
            throw acp.RequestError.internalError("ACP agent is not connected");
        }
        if (typeof params?.sessionId === "string") codexAcpServer.assertSessionMutationAllowed(params.sessionId);
        return codexAcpServer;
    };
    const getAgentForPaths = (params: {sessionId?: string | null; cwd?: string | null; additionalDirectories?: string[] | null}): CodexAcpServer => {
        if (params.cwd != null && !isAbsoluteProtocolPath(params.cwd)) {
            throw acp.RequestError.invalidParams(undefined, "cwd must be an absolute path");
        }
        if (params.additionalDirectories?.some(directory => !isAbsoluteProtocolPath(directory))) {
            throw acp.RequestError.invalidParams(undefined, "additionalDirectories entries must be absolute paths");
        }
        return getAgent(params);
    };
    const forStoredSessionV2 = async <T>(
        params: {sessionId: string; cwd?: string | null; additionalDirectories?: string[] | null},
        operation: (agent: CodexAcpServer) => Promise<T>,
    ): Promise<T> => {
        const agent = getAgentForPaths(params);
        try { return await operation(agent); }
        catch (error) { throw storedSessionError(params.sessionId, error, agent.sessionIndex.enabled); }
    };
    type SetupState = {tail: Promise<void>; publication: Promise<void>; epoch: number; pending: number};
    const setups = new Map<string, SetupState>();
    const setup = <T>(params: {sessionId: string; configOptions?: unknown}, requestId: acpV2.JsonRpcId, operation: () => Promise<T>, signal: AbortSignal): Promise<T> => {
        const {sessionId} = params;
        const agent = getAgent({sessionId});
        validateInitialConfigOptions(params.configOptions, agent.protocolVersion);
        if (!agent.usesStandardSubagents()) {
            return operation().then(result => {
                const publish = agent.captureSessionSetupPublication(sessionId);
                responses.afterWrite(requestId, successful => { if (successful) void publish(); });
                return result;
            });
        }
        const assertCurrent = agent.captureSessionSetup(sessionId);
        const state = setups.get(sessionId) ?? {tail: Promise.resolve(), publication: Promise.resolve(), epoch: 0, pending: 0};
        setups.set(sessionId, state);
        state.pending++;
        // A newer queued setup already invalidates the previous attempt's child controls.
        const epoch = ++state.epoch;
        const finish = () => {
            if (--state.pending === 0 && setups.get(sessionId) === state) setups.delete(sessionId);
        };
        let resolve!: (response: T) => void;
        let reject!: (error: unknown) => void;
        const response = new Promise<T>((done, failed) => { resolve = done; reject = failed; });
        state.tail = state.tail.catch(() => {}).then(async () => {
            let registered = false;
            let publish: (() => Promise<void>) | null = null;
            try {
                for (;;) {
                    const publication = state.publication;
                    await publication;
                    if (publication === state.publication) break;
                }
                if (signal.aborted) throw new acp.RequestError(-32800, "Session setup was cancelled");
                assertCurrent();
                responses.afterWrite(requestId, successful => {
                    if (successful && epoch === state.epoch && publish) state.publication = publish();
                    void state.publication.then(finish, finish);
                });
                registered = true;
                const result = await operation();
                if (signal.aborted) throw new acp.RequestError(-32800, "Session setup was cancelled");
                publish = agent.captureSessionSetupPublication(sessionId);
                resolve(result);
            } catch (error) {
                reject(error);
                if (!registered) finish();
            }
        });
        // The next setup waits for delivery, not the request handler that produces the response.
        return response;
    };
    const createdSetup = async <T extends {sessionId: string}>(
        requestId: acpV2.JsonRpcId, operation: () => Promise<T>,
    ): Promise<T> => {
        const agent = getAgent();
        const result = await operation();
        const publish = agent.captureSessionCreationPublication(result.sessionId);
        responses.afterWrite(requestId, successful => { if (successful) publish(); });
        return result;
    };
    const attachAgent = (agent: CodexAcpServer, signal: AbortSignal) => {
        codexAcpServer = agent;
        agent.observeInitializeResponse();
        const stopSetupPublication = agent.observeSessionSetupResponses();
        signal.addEventListener("abort", () => {
            setups.clear();
            stopSetupPublication();
            agent.sessionIndex.dispose();
            agent.disposeHistoryTails();
            if (codexAcpServer === agent) {
                codexAcpServer = null;
            }
        });
    };

    const initialize = async <T>(requestId: acp.JsonRpcId, operation: () => Promise<T>): Promise<T> => {
        const agent = getAgent();
        const result = await operation();
        responses.afterWrite(requestId, successful => { if (successful) agent.afterInitializeResponse(); });
        return result;
    };

    const v1Agent = acp.agent({name: packageJson.name})
        .onConnect(({client, signal}) => attachAgent(createAgent(client, server => bridge.toHttp(client, server)), signal))
        .onNotification(acp.methods.agent.mcp.message, mcp.handleNotification)
        .onRequest(acp.methods.agent.initialize, (ctx) => initialize(ctx.requestId, () => getAgent().initialize(ctx.params)))
        .onRequest(acp.methods.agent.session.options, ctx => getAgentForPaths(ctx.params).sessionOptions(ctx.params))
        .onRequest(acp.methods.agent.session.new, (ctx) => createdSetup(ctx.requestId, () => getAgentForPaths(ctx.params).newSession(ctx.params)))
        .onRequest(acp.methods.agent.session.load, (ctx) => setup(ctx.params, ctx.requestId, () => getAgentForPaths(ctx.params).loadSession(ctx.params), ctx.signal))
        .onRequest(acp.methods.agent.session.fork, (ctx) => createdSetup(ctx.requestId, () => getAgentForPaths(ctx.params).forkSession(ctx.params)))
        .onRequest(acp.methods.agent.session.list, (ctx) => getAgentForPaths({cwd: ctx.params.cwd ?? null}).listSessions(ctx.params))
        .onRequest(acp.methods.agent.session.delete, (ctx) => getAgent(ctx.params).deleteSession(ctx.params))
        .onRequest(acp.methods.agent.session.resume, (ctx) => setup(ctx.params, ctx.requestId, () => getAgentForPaths(ctx.params).resumeSession(ctx.params), ctx.signal))
        .onRequest(acp.methods.agent.session.close, (ctx) => getAgent(ctx.params).closeSession(ctx.params))
        .onRequest(acp.methods.agent.session.setMode, (ctx) => getAgent(ctx.params).setSessionMode(ctx.params))
        .onRequest(acp.methods.agent.session.setConfigOption, (ctx) => getAgent(ctx.params).setSessionConfigOption(ctx.params))
        .onRequest(acp.methods.agent.session.setTitle, (ctx) => getAgent(ctx.params).sessionIndex.setTitle(ctx.params))
        .onRequest(acp.methods.agent.authenticate, (ctx) => getAgent().authenticate(ctx.params, ctx.requestId, ctx.signal))
        .onRequest(acp.methods.agent.logout, (ctx) => getAgent().logout(ctx.params))
        .onRequest(acp.methods.agent.auth.status, () => getAgent().authStatus())
        .onRequest(acp.methods.agent.providers.list, (ctx) => getAgent().listProviders(ctx.params))
        .onRequest(acp.methods.agent.providers.set, (ctx) => getAgent().setProvider(ctx.params))
        .onRequest(acp.methods.agent.providers.disable, (ctx) => getAgent().disableProvider(ctx.params))
        .onRequest(PROVIDERS_MODELS_METHOD, providersModelsParamsParser, (ctx) => getAgent().listKnownModels(ctx.params))
        .onRequest(acp.methods.agent.session.prompt, (ctx) => getAgent(ctx.params).prompt(ctx.params, ctx.signal))
        .onNotification(acp.methods.agent.session.cancel, (ctx) => getAgent().cancel(ctx.params))
        .onRequest("authentication/status", emptyExtensionParamsParser, (ctx) => getAgent().extMethod("authentication/status", ctx.params))
        .onRequest("authentication/logout", emptyExtensionParamsParser, (ctx) => getAgent().extMethod("authentication/logout", ctx.params))
        .onRequest(LEGACY_SET_SESSION_MODEL_METHOD, legacySetSessionModelParamsParser, (ctx) => getAgent(ctx.params).extMethod(LEGACY_SET_SESSION_MODEL_METHOD, ctx.params))
        .onRequest(SESSION_STEERING_METHOD, sessionSteerParamsParser, (ctx) => getAgent(ctx.params).extMethod(SESSION_STEERING_METHOD, ctx.params))
        .onRequest(SESSION_READ_METHOD, sessionReadParamsParser, (ctx) => getAgentForPaths({sessionId: ctx.params.sessionId, cwd: ctx.params.cwd ?? null}).readSession(ctx.params, ctx.signal))
        .onRequest(ASYNC_TASK_STOP_METHOD, asyncTaskStopParamsParser, (ctx) => getAgent(ctx.params).extMethod(ASYNC_TASK_STOP_METHOD, ctx.params))
        .onRequest(SESSION_REWIND_METHOD, sessionRewindParamsParser, (ctx) => getAgent(ctx.params).extMethod(SESSION_REWIND_METHOD, ctx.params))
        .onRequest(HISTORY_TAIL_METHOD, historyTailParamsParser, (ctx) => getAgentForPaths(ctx.params).historyTail(ctx.params, ctx.signal))
        .onRequest(CODEX_HOOKS_LIST_METHOD, hooksListParamsParser, (ctx) => getAgent().listHooks(ctx.params.cwd))
        .onRequest(CODEX_HOOKS_TRUST_METHOD, hooksTrustParamsParser, (ctx) => getAgent().trustHooks(ctx.params.cwd, ctx.params.hooks))
        .onRequest(GOAL_CONTROL_METHOD, goalControlParamsParser, (ctx) => getAgent(ctx.params).extMethod(GOAL_CONTROL_METHOD, ctx.params))
        .onRequest(SESSION_RENAME_METHOD, sessionRenameParamsParser, (ctx) => getAgent(ctx.params).sessionIndex.rename(ctx.params))
        .onRequest(SESSION_BATCH_GET_METHOD, sessionBatchGetParamsParser, (ctx) => getAgent().sessionIndex.batchGet(ctx.params, ctx.signal))
        .onRequest(SESSION_ARCHIVE_METHOD, sessionArchiveParamsParser, (ctx) => getAgent(ctx.params).sessionIndex.setArchived(ctx.params, true))
        .onRequest(SESSION_UNARCHIVE_METHOD, sessionArchiveParamsParser, (ctx) => getAgent(ctx.params).sessionIndex.setArchived(ctx.params, false))
        .onRequest(SESSION_LIST_SUBSCRIBE_METHOD, sessionListSubscriptionParamsParser, (ctx) => getAgent().sessionIndex.subscribeList(ctx.params))
        .onRequest(SESSION_LIST_UNSUBSCRIBE_METHOD, sessionListSubscriptionParamsParser, (ctx) => getAgent().sessionIndex.unsubscribeList(ctx.params));

    let advertisedMcp: acpV2.McpCapabilities | null = null;
    // Check transports and Codex constraints before setup can suspend child controls.
    const withSupportedMcpServers = <P extends Pick<acpV2.NewSessionRequest, "mcpServers">, R>(
        handle: acpV2.AgentRequestHandler<P, R>,
    ): acpV2.AgentRequestHandler<P, R> => ctx => {
        acpV2.assertSupportedMcpServers(ctx.params.mcpServers, advertisedMcp);
        for (const server of ctx.params.mcpServers ?? []) {
            if (server.type === "stdio") normalizeMcpServer(server);
        }
        return handle(ctx);
    };

    const v2Agent = acpV2.agent({name: packageJson.name})
        .onConnect(({client, signal}) => attachAgent(createAgent(new AcpV2Connection(client), server => bridge.toHttp(client, server)), signal))
        .onNotification(acpV2.methods.agent.mcp.message, mcp.handleNotification)
        .onRequest(acpV2.methods.agent.initialize, (ctx) => initialize(ctx.requestId, async () => {
            const response = await getAgent().initializeV2(ctx.params);
            advertisedMcp = response.capabilities?.session?.mcp ?? null;
            return response;
        }))
        // No `session/load`: v2 folds it into `session/resume` with `replayFrom`.
        .onRequest(acpV2.methods.agent.session.options, ctx => getAgentForPaths(ctx.params).sessionOptionsV2(ctx.params))
        .onRequest(acpV2.methods.agent.session.new, withSupportedMcpServers(ctx =>
            createdSetup(ctx.requestId, () => getAgentForPaths(ctx.params).newSessionV2(ctx.params))))
        .onRequest(acpV2.methods.agent.session.list, (ctx) => getAgentForPaths({cwd: ctx.params.cwd ?? null}).listSessions(ctx.params))
        .onRequest(acpV2.methods.agent.session.delete, (ctx) => getAgent(ctx.params).deleteSession(ctx.params))
        .onRequest(acpV2.methods.agent.session.resume, withSupportedMcpServers(ctx =>
            setup(ctx.params, ctx.requestId, () => forStoredSessionV2(ctx.params, agent => agent.resumeSessionV2(ctx.params, ctx.signal)), ctx.signal)))
        .onRequest(acpV2.methods.agent.session.fork, withSupportedMcpServers(ctx =>
            createdSetup(ctx.requestId, () => forStoredSessionV2(ctx.params, agent => agent.forkSessionV2(ctx.params)))))
        .onRequest(acpV2.methods.agent.session.close, (ctx) => getAgent(ctx.params).closeSession(ctx.params))
        .onRequest(acpV2.methods.agent.terminal.cancel, (ctx) => getAgent().cancelTerminalV2(ctx.params))
        // No `session/set_mode`: v2 removed the modes API; modes are config options.
        .onRequest(acpV2.methods.agent.session.setConfigOption, (ctx) => getAgent(ctx.params).setSessionConfigOptionV2(ctx.params))
        .onRequest(acpV2.methods.agent.session.setTitle, (ctx) => forStoredSessionV2(ctx.params, agent => agent.sessionIndex.setTitle(ctx.params)))
        // The v1-only `authentication/status|logout` extensions are not registered on v2.
        .onRequest(acpV2.methods.agent.auth.login, (ctx) => getAgent().authenticateV2(ctx.params, ctx.requestId, ctx.signal))
        .onRequest(acpV2.methods.agent.auth.logout, (ctx) => getAgent().logoutV2(ctx.params))
        .onRequest(acpV2.methods.agent.auth.status, () => getAgent().authStatus())
        .onRequest(acpV2.methods.agent.session.prompt, (ctx) => getAgent(ctx.params).promptV2(ctx.params, ctx.signal))
        .onNotification(acpV2.methods.agent.session.cancel, (ctx) => getAgent().cancel(ctx.params))
        .onRequest(acpV2.methods.agent.providers.list, (ctx) => getAgent().listProviders(ctx.params))
        .onRequest(acpV2.methods.agent.providers.set, (ctx) => getAgent().setProvider(ctx.params))
        .onRequest(acpV2.methods.agent.providers.disable, (ctx) => getAgent().disableProvider(ctx.params))
        .onRequest(PROVIDERS_MODELS_METHOD, providersModelsParamsParser, (ctx) => getAgent().listKnownModels(ctx.params))
        .onRequest(SESSION_STEERING_METHOD, sessionSteerParamsParser, (ctx) => getAgent(ctx.params).extMethod(SESSION_STEERING_METHOD, ctx.params))
        .onRequest(SESSION_READ_METHOD, sessionReadParamsParser, (ctx) => getAgentForPaths({sessionId: ctx.params.sessionId, cwd: ctx.params.cwd ?? null}).readSession(ctx.params, ctx.signal))
        .onRequest(GOAL_CONTROL_METHOD, goalControlParamsParser, (ctx) => getAgent(ctx.params).extMethod(GOAL_CONTROL_METHOD, ctx.params))
        .onRequest(ASYNC_TASK_STOP_METHOD, asyncTaskStopParamsParser, (ctx) => getAgent(ctx.params).extMethod(ASYNC_TASK_STOP_METHOD, ctx.params))
        .onRequest(SESSION_RENAME_METHOD, sessionRenameParamsParser, (ctx) => getAgent(ctx.params).sessionIndex.rename(ctx.params))
        .onRequest(SESSION_BATCH_GET_METHOD, sessionBatchGetParamsParser, (ctx) => getAgent().sessionIndex.batchGet(ctx.params, ctx.signal))
        .onRequest(SESSION_ARCHIVE_METHOD, sessionArchiveParamsParser, (ctx) => getAgent(ctx.params).sessionIndex.setArchived(ctx.params, true))
        .onRequest(SESSION_UNARCHIVE_METHOD, sessionArchiveParamsParser, (ctx) => getAgent(ctx.params).sessionIndex.setArchived(ctx.params, false))
        .onRequest(SESSION_LIST_SUBSCRIBE_METHOD, sessionListSubscriptionParamsParser, (ctx) => getAgent().sessionIndex.subscribeList(ctx.params))
        .onRequest(SESSION_LIST_UNSUBSCRIBE_METHOD, sessionListSubscriptionParamsParser, (ctx) => getAgent().sessionIndex.unsubscribeList(ctx.params));

    const v1Connector: acp.AgentConnector = v1Agent;
    return acpV2.agentProtocolRouter().withV1({
        connect(stream, options) {
            const readable = stream.readable.pipeThrough(new TransformStream<acp.AnyMessage, acp.AnyMessage>({
                transform(message, controller) {
                    controller.enqueue(validateV1SetupMessage(message));
                },
            }));
            return v1Connector.connect({...stream, readable}, options);
        },
    }).withV2(v2Agent);
}

const setupMethods = new Set<string>(["session/new", "session/load", "session/resume", "session/fork"]);

function validateV1SetupMessage(message: acp.AnyMessage): acp.AnyMessage {
    if (!isRecord(message) || !("method" in message) || !setupMethods.has(message.method)
        || !isRecord(message.params)) return message;
    const entries = message.params["configOptions"];
    // SDK 2.9 treats a string on a boolean entry as an ID. Keep the request invalid
    // through SDK parsing so its normal dispatcher reports Invalid params.
    if (Array.isArray(entries) && entries.some(entry =>
        isRecord(entry) && entry["type"] === "boolean" && typeof entry["value"] === "string")) {
        return {...message, params: {...message.params, configOptions: false}};
    }
    return message;
}
