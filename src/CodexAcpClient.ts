import {
    type ApiKeyAuthRequest,
    CODEX_API_KEY_ENV_VAR,
    type CodexAuthRequest,
    GatewayAuthMethod,
    type GatewayAuthRequest,
    isCodexAuthRequest,
    OPENAI_API_KEY_ENV_VAR,
} from "./CodexAuthMethod";
import type {EmbeddedResourceResource} from "@agentclientprotocol/sdk/unstable";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {
    ApprovalHandler,
    CodexAppServerClient,
    ElicitationHandler,
    ExperimentalTurnStartParams,
} from "./CodexAppServerClient";
import {withHistoryTimeout} from "./CodexAppServerClient";
import {itemIdentity, turnItemsIdentity} from "./HistoryTail";
import type {McpServerStartupWaitOptions, McpStartupResult} from "./mcp/McpStartupTracker";
import open from "open";
import type {Disposable} from "vscode-jsonrpc";
import type {
    ClientInfo,
    ReasoningEffort,
    ServerNotification
} from "./app-server";
import type {SpeedTier} from "./FastModeConfig";
import type {JsonValue} from "./app-server/serde_json/JsonValue";
import {ModelId} from "./ModelId";
import {AgentMode, type ModeRequirements} from "./AgentMode";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {logger} from "./Logger";
import {isAccountReadAuthFailureError, isAccountReadUnavailableError} from "./CodexThreadErrors";
import {listedSessionTitle, normalizeSessionTitle} from "./SessionTitle";
import {type AcpMcpServer, type McpOverAcpToHttp, type WithAcpMcpServers, normalizeMcpServers, prepareMcpServer} from "./McpServerConfig";
import type {
    AccountUpdatedNotification,
    ApprovalsReviewer,
    AskForApproval,
    ConfigReadResponse,
    GetAccountRateLimitsResponse,
    GetAccountResponse,
    ListMcpServerStatusParams,
    ListMcpServerStatusResponse,
    McpServerOauthLoginCompletedNotification,
    McpServerOauthLoginParams,
    McpServerOauthLoginResponse,
    Model,
    PermissionProfileSummary,
    ReviewTarget,
    SkillsListParams,
    SkillsListResponse,
    SandboxPolicy,
    Thread,
    ThreadGoal,
    ThreadGoalStatus,
    ThreadResumeParams,
    ThreadSourceKind,
    ThreadItem,
    ThreadItemEntry,
    ThreadItemsListResponse,
    Turn,
    TurnCompletedNotification,
    TurnSteerResponse,
    UserInput,
} from "./app-server/v2";
import packageJson from "../package.json";
import type {AuthenticationStatusResponse} from "./AcpExtensions";
import {
    agentConfiguredProviderStatus, type AuthStatus, configuredProviderAuthState, type ConfiguredAuthState, gatewayStatus,
} from "./AuthStatusMeta";
import {createCodexCollaborationMode} from "./CollaborationModeConfig";
import type {ModeKind} from "./app-server/ModeKind";
import {arePathBasenamesEqual, arePathsEqual, isAbsolutePathLike, isAbsoluteProtocolPath} from "./PathUtils";
import {CodexSubagentSubscriptions} from "./subagents/CodexSubagentSubscriptions";
import type {SubagentProtocol} from "./subagents/AcpSubagents";
import {isRewindableThread} from "./SessionRewind";
import {forkSession as runForkSession, type SessionForkDependencies} from "./SessionFork";
import type {SessionMetadata, SessionMetadataWithThread, SessionOptionMetadata} from "./SessionMetadata";
import {StoredSessionSettings} from "./StoredSessionSettings";
import {isArchivedRolloutPath} from "./SessionIndexMutations";
import {runAccountLogin} from "./CodexAccountLogin";
import {throwIfRequestCancelled, withRequestCancellation} from "./RequestCancellation";
import {isKeyedPromptId} from "./AcpV2Prompt";
import {
    isMissingRolloutError,
    isNoRolloutOfThreadError,
    isNonSteerableTurnError,
    isThreadNotMaterializedError,
    isThreadActiveWriterError,
    isThreadNotFoundError,
    isThreadNotLoadedError,
    isUnknownThreadError,
    modelProviderRequestError,
    sessionArchivedRequestError,
    sessionNotFoundRequestError,
    threadActiveWriterRequestError,
} from "./CodexThreadErrors";
import {airCustomInstructions, airModelListRevision} from "./AirExtension";
import {changesSystemPrompt, clientSystemPromptText, type SessionInstructions} from "./ClientSystemPrompt";
import {
    GatewayListingError,
    type GatewayModelIds,
    isListedModelId,
    narrowToListedModels,
} from "./GatewayModelDiscovery";
import {listGatewayModelsOfRevision, type ModelList, modelListModels, readModelList} from "./ModelList";
import {findSupportedEffort} from "./ModelConfigOption";
import {type ProviderStartupConfig, configOverride, expandConfigTables, NO_PROVIDER_STARTUP_CONFIG, workspaceOptionReader} from "./CodexConfigOverride";
import {recordOrNull} from "./permissions/json";
import {disableUnsupportedSkills, withoutUnsupportedSkills} from "./UnsupportedSkills";
export type {SessionMetadata, SessionMetadataWithThread} from "./SessionMetadata";
/** A null turn marks unavailable outcome metadata, not a failed turn. */
export type RecordedSubagentEntry = {item: ThreadItem; completed: boolean; turnId?: string} | {turn: Turn | null};

type LiveSessionOptions = Required<Pick<SessionOptionMetadata, "collaborationMode" | "currentServiceTier" | "activePermissionProfileId">>;

/**
 * The slice of `thread/resume` the session layer consumes, plus whether Codex
 * actually had a rollout for the thread. See {@link CodexAcpClient.resumeThread}.
 */
type ResumedThread = {
    thread: Thread;
    model: string | null;
    modelProvider: string;
    reasoningEffort: ReasoningEffort | null;
    /** Only thread/resume supplies settings and a cursor into durable history. */
    rollout: {settings: LiveSessionOptions; itemsBackwardsCursor: string | null} | null;
};

/**
 * Well-known provider id for the client-configurable custom LLM gateway.
 * This is the only provider exposed through the ACP `providers/*` methods and
 * the `gateway` auth method; it maps to a Codex `model_providers` entry.
 */
export const CUSTOM_GATEWAY_PROVIDER_ID = "custom-gateway";
export const OPENAI_PROVIDER_ID = "openai";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const STATELESS_MCP_FEATURE = "mcp_2026_07_28";

/**
 * The url-mode variant of the ACP `elicitation/create` request params.
 */
export type CreateUrlElicitationRequest = Extract<acp.CreateElicitationRequest, {mode: "url"}>;

/**
 * The fields of a URL elicitation this layer can fill in; the ACP server layer
 * supplies the rest (`mode`, `requestId`) when sending `elicitation/create`.
 */
export type UrlElicitationRequest = Omit<CreateUrlElicitationRequest, "mode" | "requestId">;

/** The answer of {@link CodexAcpClient.readAuthRequirement}. */
export interface AuthRequirement {
    /** Whether the agent needs a login before it opens a session. */
    required: boolean;
    /** The account read that gave the answer, or `null` when the adapter did not read the account. */
    account: GetAccountResponse | null;
    /** Why the stored login does not work, from the failed account read. Absent for a missing login. */
    reason?: string;
}

export interface UrlElicitationRequester {
    elicitUrl(request: UrlElicitationRequest): Promise<acp.CreateElicitationResponse>;
    completeElicitation(): Promise<void>;
}

/**
 * ACP `LlmProtocol` values Codex can route through the custom gateway, mapped to
 * the Codex `wire_api`. Codex only supports the OpenAI Responses wire API here.
 */
const SUPPORTED_GATEWAY_PROTOCOLS: Record<acp.LlmProtocol, WireApi> = {
    openai: "responses",
};

/**
 * API for accessing the Codex App Server using ACP requests.
 * Converts ACP requests into corresponding app-server operations.
 */
export class CodexAcpClient {
    private readonly codexClient: CodexAppServerClient;
    private readonly config: JsonObject;
    private readonly modelProvider: string | null;
    private gatewayConfig: GatewayConfig | null;
    /**
     * Where the stored gateway routing came from: the `gateway` auth method
     * (agent-owned authentication) or the ACP `providers/*` API (client-driven
     * routing). `authStatus` reports only the agent-owned one.
     */
    private gatewayConfigSource: GatewayConfigSource | null;
    private authenticationTail = Promise.resolve();
    private pendingAccountUpdated: Promise<AccountUpdatedNotification> | null = null;
    private readonly sessionNotificationQueues = new Map<string, Promise<void>>();
    private readonly subagents: CodexSubagentSubscriptions;
    private readonly storedSessionSettings = new StoredSessionSettings();
    private skillExtraRoots: string[] = [];
    private configPath: string | null = null;
    private initializing: Promise<void> | null = null;
    private verifiedMcpBridge?: McpOverAcpToHttp;

    constructor(
        codexClient: CodexAppServerClient,
        codexConfig?: JsonObject,
        modelProvider?: string,
        private readonly mcpOverAcpToHttp?: McpOverAcpToHttp,
    ) {
        this.codexClient = codexClient;
        this.config = codexConfig ?? {};
        this.modelProvider = modelProvider ?? null;
        this.gatewayConfig = null;
        this.gatewayConfigSource = null;
        this.subagents = new CodexSubagentSubscriptions(codexClient);
    }

    get appServerClient(): CodexAppServerClient {
        return this.codexClient;
    }

    get supportsMcpOverAcp(): boolean {
        return this.verifiedMcpBridge !== undefined;
    }

    /**
     * A client of the same configuration for another app-server: the same config and model provider. The routing
     * that the agent set at runtime (gateway auth, `providers/set`) is copied by {@link adoptRoutingFrom}.
     */
    withAppServer(codexClient: CodexAppServerClient): CodexAcpClient {
        const client = new CodexAcpClient(codexClient, this.config, this.modelProvider ?? undefined, this.mcpOverAcpToHttp);
        client.adoptRoutingFrom(this);
        return client;
    }

    /** Takes the runtime routing of `previous`, the client that this client replaces. */
    adoptRoutingFrom(previous: CodexAcpClient): void {
        this.gatewayConfig = previous.gatewayConfig;
        this.gatewayConfigSource = previous.gatewayConfigSource;
    }

    private readonly defaultClientInfo: ClientInfo = {
        name: `${packageJson.name}`, title: "Codex ACP", version: `${packageJson.version}`
    };

    async initialize(request: Pick<acp.InitializeRequest, "clientInfo">): Promise<void> {
        if (this.isInitialized) return;
        // v1 can dispatch a repeat while the first app-server handshake is still in flight.
        this.initializing ??= this.initializeAppServer(request).finally(() => { this.initializing = null; });
        return this.initializing;
    }

    private async initializeAppServer(request: Pick<acp.InitializeRequest, "clientInfo">): Promise<void> {
        const response = await this.codexClient.initialize({
            capabilities: {
                experimentalApi: true,
                requestAttestation: false,
            },
            clientInfo: {
                name: request.clientInfo?.name ?? this.defaultClientInfo.name,
                version: request.clientInfo?.version ?? this.defaultClientInfo.version,
                title: request.clientInfo?.title ?? this.defaultClientInfo.title,
            }
        });
        this.configPath = response?.codexHome ?? null;
        // A CODEX_PATH binary may support HTTP but not stateless MCP. Don't offer a bridge it can't use.
        if (this.mcpOverAcpToHttp) {
            try {
                if (await this.codexClient.hasExperimentalFeature(STATELESS_MCP_FEATURE)) {
                    this.verifiedMcpBridge = this.mcpOverAcpToHttp;
                }
            } catch (error) {
                if (this.codexClient.connectionLoss.lost) throw error;
                // Older app-servers need not implement the feature catalog to serve other transports.
                logger.log("Could not verify MCP-over-ACP support", {error: String(error)});
            }
        }
        this.isInitialized = true;
    }

    private isInitialized = false;

    /** The app-server `initialize` handshake of this client succeeded. */
    get initialized(): boolean {
        return this.isInitialized;
    }

    getHomePath(): string | null {
        return this.configPath;
    }

    authenticate(
        authRequest: acp.AuthenticateRequest,
        urlElicitationRequester?: UrlElicitationRequester,
        signal?: AbortSignal,
    ): Promise<boolean> {
        if (!isCodexAuthRequest(authRequest)) {
            return Promise.reject(RequestError.invalidParams());
        }
        const run = this.authenticationTail.then(() => this.authenticateOnce(authRequest, urlElicitationRequester, signal));
        this.authenticationTail = run.then(() => {}, () => {});
        return withRequestCancellation(run, signal);
    }

    private async authenticateOnce(
        authRequest: CodexAuthRequest,
        urlElicitationRequester?: UrlElicitationRequester,
        signal?: AbortSignal,
    ): Promise<boolean> {
        throwIfRequestCancelled(signal);
        this.gatewayConfig = null;
        this.gatewayConfigSource = null;
        switch (authRequest.methodId) {
            case "api-key":
                return await this.authenticateWithApiKey(authRequest, signal);
            case "chat-gpt":
                return await this.authenticateWithChatGpt(signal);
            case "chat-gpt-device-code":
                return await this.authenticateWithChatGptDeviceCode(urlElicitationRequester, signal);
            case "gateway":
                return this.authenticateWithGateway(authRequest);
        }
    }

    private async authenticateWithApiKey(authRequest: ApiKeyAuthRequest, signal?: AbortSignal): Promise<boolean> {
        const apiKey = authRequest._meta?.["api-key"]?.apiKey ?? this.readApiKeyFromEnv();
        return runAccountLogin(this.codexClient, {type: "apiKey", apiKey}, async () => true, signal);
    }

    private async authenticateWithChatGpt(signal?: AbortSignal): Promise<boolean> {
        if (await this.hasWorkingChatGptLogin()) {
            throwIfRequestCancelled(signal);
            return true;
        }
        return runAccountLogin(this.codexClient, {type: "chatgpt"}, async response => {
            if (response.type !== "chatgpt") return false;
            throwIfRequestCancelled(signal);
            await open(response.authUrl);
            return true;
        }, signal);
    }

    /**
     * Reads with a token refresh whether the agent has a ChatGPT login that a new login does not need to replace.
     *
     * An unavailable read answers `true`: only a ChatGPT login runs the routing discovery that failed, see
     * {@link isAccountReadUnavailableError}, and a new login cannot run without the network either.
     * A read that failed because the login does not work answers `false`, so a new login replaces it, see
     * {@link isAccountReadAuthFailureError}. Another error rejects.
     */
    private async hasWorkingChatGptLogin(): Promise<boolean> {
        try {
            const accountResponse = await this.codexClient.accountRead({refreshToken: true});
            return accountResponse.account?.type === "chatgpt";
        } catch (error) {
            if (isAccountReadUnavailableError(error)) {
                logger.log("Account read unavailable, so the stored ChatGPT login stays", {error: String(error)});
                return true;
            }
            if (isAccountReadAuthFailureError(error)) {
                logger.log("The stored ChatGPT login does not work, so a new login starts", {error: String(error)});
                return false;
            }
            throw error;
        }
    }

    private async authenticateWithChatGptDeviceCode(urlElicitationRequester?: UrlElicitationRequester, signal?: AbortSignal): Promise<boolean> {
        if (await this.hasWorkingChatGptLogin()) {
            throwIfRequestCancelled(signal);
            return true;
        }
        if (!urlElicitationRequester) {
            throw RequestError.invalidRequest(undefined, "Device code authentication requires URL elicitation support");
        }
        try {
            return await runAccountLogin(this.codexClient, {type: "chatgptDeviceCode"}, async response => {
                if (response.type !== "chatgptDeviceCode") return false;
                const answer = await urlElicitationRequester.elicitUrl({
                    url: response.verificationUrl,
                    message: `Sign in to ChatGPT and enter this code: ${response.userCode}`,
                    elicitationId: response.loginId,
                });
                return acp.CreateElicitationResponse.isAccept(answer);
            }, signal);
        } finally {
            await urlElicitationRequester.completeElicitation().catch(() => {});
        }
    }

    private authenticateWithGateway(authRequest: GatewayAuthRequest): boolean {
        if (!authRequest._meta) throw RequestError.invalidRequest();

        const gatewaySettings = authRequest._meta["gateway"];
        if (!gatewaySettings) throw RequestError.invalidRequest();

        this.applyGatewayConfig({
            baseUrl: gatewaySettings.baseUrl,
            apiType: GatewayAuthMethod._meta.gateway.protocol,
            headers: gatewaySettings.headers,
            providerName: gatewaySettings.providerName,
        }, "authentication");

        return true;
    }

    private readApiKeyFromEnv(): string {
        for (const envVar of [CODEX_API_KEY_ENV_VAR, OPENAI_API_KEY_ENV_VAR]) {
            const value = process.env[envVar]?.trim();
            if (value) {
                return value;
            }
        }
        throw RequestError.internalError(
            {envVars: [CODEX_API_KEY_ENV_VAR, OPENAI_API_KEY_ENV_VAR]},
            `${CODEX_API_KEY_ENV_VAR} or ${OPENAI_API_KEY_ENV_VAR} is not set`
        );
    }


    async getAuthenticationStatus(): Promise<AuthenticationStatusResponse> {
        const modelProvider = await this.getCurrentModelProvider();
        if (modelProvider) {
            return {
                type: "gateway",
                name: modelProvider,
            };
        }
        const account = (await this.getAccount()).account;
        if (account === null) {
            return {
                type: "unauthenticated",
            };
        }
        switch (account.type) {
            case "apiKey":
                return {
                    type: "api-key",
                };
            case "chatgpt":
                return {
                    type: "chat-gpt",
                    email: account.email ?? "",
                };
            case "amazonBedrock":
                return {
                    type: "gateway",
                    name: "amazonBedrock",
                };
            case "gcp":
                return {
                    type: "gateway",
                    name: "gcp",
                };
        }
    }

    /**
     * The provider that actually serves requests, ACP-configured gateway
     * routing included. Use {@link getAgentConfiguredModelProvider} instead
     * when asking what the agent itself is configured with (`authStatus`).
     */
    async getCurrentModelProvider(): Promise<string | null> {
        const sessionModelProvider = this.getModelProvider();
        if (sessionModelProvider !== null) {
            return sessionModelProvider;
        }
        const settingsModelProvider = await this.codexClient.configRead({includeLayers: false});
        return settingsModelProvider?.config?.model_provider ?? null;
    }

    async logout(): Promise<void> {
        const accountUpdatedPromise = this.awaitNextAccountUpdated();
        accountUpdatedPromise.catch(() => {});
        await this.codexClient.accountLogout();
        await accountUpdatedPromise;
    }

    /** Reads whether the agent needs a login, with the account read that gave the answer. */
    async readAuthRequirement(): Promise<AuthRequirement> {
        if (this.gatewayConfig != null) {
            // The authentication is already in progress:
            // the gateway config is set during the authentication request processing.
            // We assume that custom model providers will handle authentication themselves,
            // so Codex will not need to require it.
            return {required: false, account: null};
        }

        try {
            const response = await this.codexClient.accountRead({refreshToken: false});
            return {required: response.requiresOpenaiAuth && !response.account, account: response};
        } catch (error) {
            if (isAccountReadAuthFailureError(error)) {
                return {required: true, account: null, reason: (error as Error).message};
            }
            throw error;
        }
    }

    /**
     * Validates and stores custom gateway routing. Shared by the `gateway` auth
     * method and the ACP `providers/set` method. Throws `invalid_params` for an
     * unsupported protocol or a malformed base URL.
     */
    private applyGatewayConfig(params: GatewayRoutingParams, source: GatewayConfigSource): void {
        const gatewayConfig = buildGatewayConfig(params);
        this.gatewayConfigSource = source;
        this.gatewayConfig = gatewayConfig;
    }

    /**
     * `providers/set`: the full configuration for the custom gateway provider, which {@link setProvider}
     * applies. Rejects unknown provider ids and malformed base URLs with `invalid_params`.
     *
     * Lists the models of the gateway, which narrow the models reported to the client;
     * see {@link fetchAvailableModels}. A failed listing fails the call with `internal_error`.
     * The same configuration and model list revision again reuse the previous listing.
     *
     * A listing with a valid `x_air` gives the model list of AIR, also to a client that is not AIR. A new
     * `_meta.jetbrains.air.modelList.revision` only lists again; see `docs/model-list.md`.
     */
    async prepareProvider(request: acp.SetProviderRequest): Promise<GatewayConfig> {
        if (request.providerId !== OPENAI_PROVIDER_ID) {
            throw RequestError.invalidParams(
                {providerId: request.providerId},
                `Unknown providerId "${request.providerId}"; only "${OPENAI_PROVIDER_ID}" is configurable`,
            );
        }
        const gatewayConfig = buildGatewayConfig({
            apiType: request.apiType,
            baseUrl: request.baseUrl,
            headers: request.headers,
        });
        if (!URL.canParse(request.baseUrl) || !["http:", "https:"].includes(new URL(request.baseUrl).protocol)) {
            throw RequestError.invalidParams({baseUrl: request.baseUrl}, "baseUrl must be an http(s) URL");
        }
        gatewayConfig.modelListRevision = airModelListRevision(request._meta);
        // Reuse needs the very same headers, so a rotated token lists again, and a failed listing then fails that
        // `providers/set`. Deliberate: AIR keeps its proxy key for the IDE's lifetime and does not rotate it.
        const previous = this.hasProviderRouting(gatewayConfig) && this.hasModelListRevision(gatewayConfig)
            ? this.gatewayConfig
            : null;
        try {
            if (previous?.listedModels) {
                gatewayConfig.listedModels = previous.listedModels;
                gatewayConfig.modelList = previous.modelList;
            } else {
                const listing = await listGatewayModelsOfRevision(
                    gatewayConfig.config.base_url, gatewayConfig.config.http_headers, gatewayConfig.modelListRevision);
                gatewayConfig.listedModels = listing?.ids ?? null;
                gatewayConfig.modelList = listing !== null ? readModelList(listing) : null;
            }
        } catch (error) {
            if (error instanceof GatewayListingError) {
                throw RequestError.internalError(
                    {providerId: request.providerId, apiType: request.apiType, baseUrl: request.baseUrl},
                    `Model discovery for provider "${OPENAI_PROVIDER_ID}" failed: ${error.message}`,
                );
            }
            throw error;
        }
        return gatewayConfig;
    }

    /** Whether `providers/set` already applied the provider config of `gatewayConfig`. */
    hasProviderRouting(gatewayConfig: GatewayConfig): boolean {
        return this.gatewayConfigSource === "acpProviders"
            && this.gatewayConfig !== null
            && sameProviderConfig(this.gatewayConfig, gatewayConfig);
    }

    /**
     * Whether `providers/set` already applied the model list revision of `gatewayConfig`. A new revision with the
     * same routing is not a new route: it lists the same route again.
     */
    hasModelListRevision(gatewayConfig: GatewayConfig): boolean {
        return this.gatewayConfig?.modelListRevision === gatewayConfig.modelListRevision;
    }

    /**
     * Whether the app-server already has the model catalog file of `gatewayConfig`. The file name holds a hash of the
     * content, so the same path is the same catalog, and the app-server needs no restart for it.
     */
    hasModelCatalog(gatewayConfig: GatewayConfig): boolean {
        return this.gatewayConfig?.modelCatalog === gatewayConfig.modelCatalog;
    }

    /** `providers/set`: replaces the routing with a configuration from {@link prepareProvider}. */
    setProvider(gatewayConfig: GatewayConfig): void {
        this.gatewayConfigSource = "acpProviders";
        this.gatewayConfig = gatewayConfig;
        logger.log("providers/set applied", {
            providerId: OPENAI_PROVIDER_ID,
            apiType: gatewayApiTypeFromConfig(gatewayConfig),
            baseUrl: gatewayConfig.config.base_url,
            headerNames: Object.keys(gatewayConfig.config.http_headers),
        });
    }

    /**
     * `providers/list`: returns Codex's OpenAI slot. With no ACP override, the
     * slot reports native OpenAI routing; headers are never exposed.
     */
    listProviders(): acp.ProviderInfo[] {
        const gatewayConfig = this.gatewayConfig;
        const current: acp.ProviderCurrentConfig = gatewayConfig
            ? {
                apiType: gatewayApiTypeFromConfig(gatewayConfig),
                baseUrl: gatewayConfig.config.base_url,
            }
            : this.getNativeProviderConfig();
        logger.log("providers/list", {
            providerId: OPENAI_PROVIDER_ID,
            overrideActive: gatewayConfig !== null,
            apiType: current.apiType,
            baseUrl: current.baseUrl,
        });
        return [
            {
                providerId: OPENAI_PROVIDER_ID,
                supported: Object.keys(SUPPORTED_GATEWAY_PROTOCOLS),
                required: false,
                current,
            },
        ];
    }

    private getNativeProviderConfig(): acp.ProviderCurrentConfig {
        const configuredProviderId = this.modelProvider ??
            (typeof this.config["model_provider"] === "string" ? this.config["model_provider"] : null);
        const configuredProviders = this.config["model_providers"];
        if (configuredProviderId && configuredProviders && typeof configuredProviders === "object" && !Array.isArray(configuredProviders)) {
            const configuredProvider = (configuredProviders as Record<string, unknown>)[configuredProviderId];
            if (configuredProvider && typeof configuredProvider === "object" && !Array.isArray(configuredProvider)) {
                const baseUrl = (configuredProvider as Record<string, unknown>)["base_url"];
                if (typeof baseUrl === "string" && baseUrl.length > 0) {
                    return {apiType: "openai", baseUrl};
                }
            }
        }
        return {apiType: "openai", baseUrl: DEFAULT_OPENAI_BASE_URL};
    }

    /**
     * `providers/disable`: disables the custom gateway provider. Disabling an
     * unknown provider id is idempotent success (RFD behavior §7).
     */
    disableProvider(request: acp.DisableProviderRequest): void {
        const overrideWasActive = this.gatewayConfig !== null;
        if (request.providerId === OPENAI_PROVIDER_ID) {
            this.gatewayConfig = null;
            this.gatewayConfigSource = null;
        }
        const current = this.gatewayConfig
            ? {
                apiType: gatewayApiTypeFromConfig(this.gatewayConfig),
                baseUrl: this.gatewayConfig.config.base_url,
            }
            : this.getNativeProviderConfig();
        logger.log("providers/disable applied", {
            providerId: request.providerId,
            knownProvider: request.providerId === OPENAI_PROVIDER_ID,
            overrideWasActive,
            overrideActive: this.gatewayConfig !== null,
            restoredApiType: current.apiType,
            restoredBaseUrl: current.baseUrl,
        });
    }

    async getAccount(): Promise<GetAccountResponse> {
        return this.codexClient.accountRead({refreshToken: false});
    }

    async getRateLimits(): Promise<GetAccountRateLimitsResponse> {
        return this.codexClient.accountRateLimitsRead();
    }

    get usesGatewayAuthentication(): boolean {
        return this.gatewayConfigSource === "authentication";
    }

    /** Whether this provider id is client-driven routing set through `providers/set`. */
    isClientConfiguredProvider(providerId: string | null): boolean {
        return providerId === CUSTOM_GATEWAY_PROVIDER_ID && this.gatewayConfigSource === "acpProviders";
    }

    /**
     * Resolve the agent-owned login from gateway authentication, launch options or Codex config.
     * Session routing from `providers/set` can hide the agent's default.
     */
    async getAgentConfiguredModelProvider(sessionProvider?: string | null): Promise<
        typeof OPENAI_PROVIDER_ID | {identity: AuthStatus; state: ConfiguredAuthState | null} | null
    > {
        if (this.usesGatewayAuthentication && this.gatewayConfig) {
            const {modelProvider, config} = this.gatewayConfig;
            return {identity: gatewayStatus(config.name), state: configuredProviderAuthState(modelProvider, config)};
        }
        const provider = this.getModelProvider();
        const launchProvider = (this.isClientConfiguredProvider(provider) ? this.modelProvider : provider)
            ?? (typeof this.config["model_provider"] === "string" ? this.config["model_provider"] : null);
        if (launchProvider === OPENAI_PROVIDER_ID) return OPENAI_PROVIDER_ID;
        let config: ConfigReadResponse["config"] | undefined;
        try {
            config = (await this.codexClient.configRead({includeLayers: false}))?.config;
        } catch (error) {
            if (launchProvider === null) throw error;
            // The launch option still identifies the provider for the legacy display.
            return {identity: agentConfiguredProviderStatus(launchProvider), state: "unknown"};
        }
        const id = launchProvider ?? config?.model_provider ?? (
            this.isClientConfiguredProvider(sessionProvider ?? null) ? null : sessionProvider
        );
        if (!id || id === OPENAI_PROVIDER_ID) return OPENAI_PROVIDER_ID;
        if (this.isClientConfiguredProvider(id)) return null;
        const definition = recordOrNull(config?.["model_providers"])?.[id]
            ?? recordOrNull(this.config["model_providers"])?.[id];
        const startup = providerStartupConfig(this.modelProvider, this.config, null);
        return {identity: agentConfiguredProviderStatus(id), state: configuredProviderAuthState(id, recordOrNull(definition), startup.env)};
    }

    /**
     * `thread/resume`, with a fallback for a thread Codex has not materialized
     * on disk yet.
     *
     * Codex writes a thread's rollout file on its first user message, so
     * `thread/resume` fails with "no rollout found" for a session that was
     * created but never prompted. Such a thread is still live in the
     * app-server -- and still subscribed, since `thread/start` subscribed it --
     * so `thread/read` answers for it and gives back the same state resume
     * would have. A thread id Codex has genuinely never seen fails both calls,
     * and the original resume error is what the caller sees.
     *
     * A thread that another Codex client has loaded, or that cannot continue
     * on the current model provider, fails with a clear ACP error instead of
     * the raw Codex message.
     */
    private async resumeThread(params: ThreadResumeParams): Promise<ResumedThread> {
        try {
            const response = await this.codexClient.threadResume(params);
            return {
                thread: response.thread,
                model: response.model,
                modelProvider: response.modelProvider,
                reasoningEffort: response.reasoningEffort,
                rollout: {
                    settings: {
                        collaborationMode: response.collaborationMode?.mode ?? this.getCollaborationMode(response.thread.id),
                        currentServiceTier: response.serviceTier ?? null,
                        activePermissionProfileId: response.activePermissionProfile?.id ?? null,
                    },
                    itemsBackwardsCursor: response.itemsBackwardsCursor ?? null,
                },
            };
        } catch (err) {
            if (isThreadActiveWriterError(err)) throw threadActiveWriterRequestError(params.threadId, err);
            const providerError = modelProviderRequestError(params.threadId, err);
            if (providerError !== null) throw providerError;
            if (!isMissingRolloutError(err)) throw err;
            let response;
            try {
                response = await this.codexClient.threadRead({threadId: params.threadId});
            } catch {
                throw err;
            }
            logger.log("Thread has no rollout yet; resumed it from its live app-server state", {
                threadId: params.threadId,
            });
            return {
                thread: response.thread,
                model: response.thread.model,
                modelProvider: response.thread.modelProvider,
                reasoningEffort: response.thread.reasoningEffort,
                rollout: null,
            };
        }
    }

    async resumeSession(
        request: WithAcpMcpServers<acp.ResumeSessionRequest>,
        onSubscribed?: () => void,
        previousInstructions?: SessionInstructions,
        live?: LiveSessionOptions,
    ): Promise<SessionMetadata> {
        const instructions = await this.resolveSessionInstructions(request, previousInstructions);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        await this.refreshSkills(request.cwd, additionalDirectories);

        const {config, skippedMcpServers, defaultPermissionProfileId, ...permissionProfileMetadata} =
            await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []);
        const response = await this.resumeThreadWithInstructions({
            excludeTurns: true,
            config,
            cwd: request.cwd,
            modelProvider: await this.getResumeModelProvider(),
            threadId: request.sessionId,
            ...(instructions?.text !== undefined ? {developerInstructions: instructions.developerInstructions} : {}),
        }, request, previousInstructions);
        onSubscribed?.();
        const codexModels = await this.fetchAvailableModels();
        const currentModelId = this.createModelId(codexModels, response.model, response.reasoningEffort).toString();
        const sessionTitle = normalizeSessionTitle(response.thread.name);
        return {
            sessionId: request.sessionId,
            currentModelId: currentModelId,
            models: codexModels,
            ...this.resumedSessionOptions(response, defaultPermissionProfileId, live),
            threadStatus: response.thread.status,
            sessionTitle,
            sessionPreviewTitle: sessionTitle === null ? normalizeSessionTitle(listedSessionTitle(response.thread)) : null,
            rewindable: isRewindableThread(response.thread),
            rolloutPath: response.thread.path,
            modelProvider: response.modelProvider,
            additionalDirectories,
            skippedMcpServers,
            ...(instructions ? {instructions} : {}),
            ...permissionProfileMetadata,
        }
    }

    async forkSession(
        request: WithAcpMcpServers<acp.ForkSessionRequest>,
        releaseFailedFork: (threadId: string) => Promise<void> = threadId => this.closeSession(threadId),
        forkCreated: (threadId: string) => void = () => {},
        previousInstructions?: SessionInstructions,
        resolveForkTurn?: SessionForkDependencies["resolveForkTurn"],
    ): Promise<SessionMetadata> {
        const instructions = await this.resolveSessionInstructions(request, previousInstructions);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        return await runForkSession(request, additionalDirectories, {
            codexClient: this.codexClient,
            refreshSkills: (cwd, directories) => this.refreshSkills(cwd, directories),
            createSessionConfig: (cwd, directories, mcpServers) =>
                this.createSessionConfig(cwd, directories, mcpServers),
            getResumeModelProvider: () => this.getResumeModelProvider(),
            fetchAvailableModels: () => this.fetchAvailableModels(),
            createCurrentModelId: (models, model, reasoningEffort) =>
                this.createModelId(models, model, reasoningEffort).toString(),
            getCollaborationMode: sessionId => this.getCollaborationMode(sessionId),
            releaseFailedFork,
            forkCreated,
            resolveForkTurn: resolveForkTurn ?? (async () => {
                throw new Error("Forking at a session cursor needs a cursor resolver");
            }),
        }, instructions);
    }

    async loadSession(
        request: WithAcpMcpServers<acp.LoadSessionRequest>,
        onSubscribed?: () => void,
        previousInstructions?: SessionInstructions,
        live?: LiveSessionOptions,
    ): Promise<SessionMetadataWithThread> {
        const instructions = await this.resolveSessionInstructions(request, previousInstructions);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        await this.refreshSkills(request.cwd, additionalDirectories);

        const {config, skippedMcpServers, defaultPermissionProfileId, ...permissionProfileMetadata} =
            await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []);
        const response = await this.resumeThreadWithInstructions({
            excludeTurns: true,
            config,
            cwd: request.cwd,
            modelProvider: await this.getResumeModelProvider(),
            threadId: request.sessionId,
            ...(instructions?.text !== undefined ? {developerInstructions: instructions.developerInstructions} : {}),
        }, request, previousInstructions);
        onSubscribed?.();
        // Resume cursors bound durable history; later turns arrive through live events.
        // A null paginated cursor means there was no durable history at resume time.
        let thread: Thread = {...response.thread, turns: []};
        let history: AsyncIterable<ThreadItemEntry[]> = noItems();
        if (response.rollout && response.thread.historyMode === "paginated") {
            if (response.rollout.itemsBackwardsCursor !== null) {
                history = this.codexClient.threadItemEntryPages(
                    response.thread.id,
                    {lastItemCursor: response.rollout.itemsBackwardsCursor},
                );
            }
        } else if (response.rollout) {
            // A legacy store reads the whole history in one request.
            const legacy = (await this.codexClient.threadReadWithHistory(response.thread.id)).thread;
            thread = {...legacy, turns: []};
            history = legacyHistoryEntries(legacy.turns);
        }
        const codexModels = await this.fetchAvailableModels();
        const currentModelId = this.createModelId(codexModels, response.model, response.reasoningEffort).toString();
        return {
            sessionId: request.sessionId,
            currentModelId: currentModelId,
            models: codexModels,
            ...this.resumedSessionOptions(response, defaultPermissionProfileId, live),
            modelProvider: response.modelProvider,
            thread,
            rewindable: isRewindableThread(response.thread),
            rolloutPath: response.thread.path,
            threadStatus: response.thread.status,
            history,
            additionalDirectories,
            skippedMcpServers,
            ...(instructions ? {instructions} : {}),
            ...permissionProfileMetadata,
        };
    }

    async readSessionHistoryMetadata(sessionId: string): Promise<Thread> {
        const {thread} = await withHistoryTimeout(this.codexClient.threadRead({threadId: sessionId}), "thread/read", sessionId);
        if (thread.id !== sessionId) throw sessionNotFoundRequestError(sessionId);
        return {...thread, turns: []};
    }

    /**
     * Reads the stored history of a session through the read-only Codex app-server API:
     * `thread/read` and `thread/items/list`, never `thread/resume`. It takes no writer lock,
     * so it also reads a thread that another Codex process holds.
     *
     * A paginated thread gives its items in pages up to the newest item at the start of the read.
     * A legacy thread gives all its items in one `thread/read`.
     */
    async readSessionHistory(
        sessionId: string,
        metadata?: Thread,
        observeLastPage?: (page: ThreadItemsListResponse) => void,
    ): Promise<{
        thread: Thread;
        history: AsyncIterable<ThreadItemEntry[]>;
    }> {
        metadata ??= await this.readSessionHistoryMetadata(sessionId);
        if (metadata.historyMode === "paginated") {
            const history = this.codexClient.threadItemEntryPages(metadata.id, {allowUnmaterialized: true, observeLastPage});
            return {thread: metadata, history};
        }
        try {
            const legacy = (await withHistoryTimeout(this.codexClient.threadReadWithHistory(metadata.id), "thread/read", metadata.id)).thread;
            const thread: Thread = {...legacy, turns: []};
            const history = legacyHistoryEntries(legacy.turns);
            return {thread, history};
        } catch (error) {
            if (!isNoRolloutOfThreadError(error, metadata.id)) throw error;
            return {thread: {...metadata, turns: []}, history: noItems()};
        }
    }

    /**
     * The models and the current model id of a stored thread, as a load of the thread gives
     * them, for the subagent model reports of a read-only replay.
     */
    async readSessionModels(thread: Pick<Thread, "model" | "reasoningEffort">): Promise<{models: Model[]; currentModelId: string}> {
        const models = await this.fetchAvailableModels();
        return {models, currentModelId: this.createModelId(models, thread.model, thread.reasoningEffort).toString()};
    }

    /**
     * The newest item and the newest turn of a thread, read with one small request each.
     * `item` is the `itemIdentity` of the newest item, or "" for a thread with no item. `turn` is the
     * id of the newest turn and its end time, or "" for a thread with no turn. `turnOpen`
     * tells that the newest turn can still run, see {@link isTurnOpen}.
     *
     * A legacy thread has no `thread/items/list`, so its newest item comes from the newest
     * turn with its items, or from an earlier turn when the newest turn has none. With `child`,
     * the item of a legacy subagent is the `turnItemsIdentity` of its newest turn. Each request
     * fails when Codex does not answer in time.
     *
     * A thread that Codex cannot read, such as a subagent thread with no rollout yet, has no
     * item and no turn, as {@link readSessionHistory} and the replay of a subagent give none.
     */
    async readSessionHead(threadId: string, legacy: boolean, child = false): Promise<{item: string; turn: string; turnOpen: boolean}> {
        try {
            return await this.readSessionHeadOnce(threadId, legacy, child);
        } catch (error) {
            if (!isNoRolloutOfThreadError(error, threadId)) throw error;
            return {item: "", turn: "", turnOpen: false};
        }
    }

    private async readSessionHeadOnce(threadId: string, legacy: boolean, child: boolean): Promise<{item: string; turn: string; turnOpen: boolean}> {
        const turns = await withHistoryTimeout(this.codexClient.threadTurnsList({
            threadId,
            cursor: null,
            limit: 1,
            sortDirection: "desc",
            itemsView: legacy ? "full" : "notLoaded",
        }), "thread/turns/list", threadId);
        const turn = turns.data[0];
        let item = "";
        if (legacy && child) {
            // The session of a subagent is one turn, so its signature names all the items of the newest turn.
            item = turnItemsIdentity(turn?.items ?? [], true);
        } else if (legacy) {
            item = await this.newestLegacyItem(threadId, turn?.items.at(-1), turns.nextCursor);
        } else {
            const items = await withHistoryTimeout(
                this.codexClient.threadItemsList({threadId, cursor: null, limit: 1, sortDirection: "desc"}),
                "thread/items/list",
                threadId,
            );
            item = items.data[0]?.item.id ?? "";
        }
        return {
            item,
            turn: turn ? `${turn.id}@${turn.completedAt ?? ""}` : "",
            turnOpen: turn !== undefined && isTurnOpen(turn),
        };
    }

    /**
     * The {@link itemIdentity} of the newest item of a legacy thread: `last`, the newest item of the newest turn, or else
     * the newest item of an earlier turn. A turn that just started has no item yet. The read fails when Codex returns a
     * cursor a second time.
     */
    private async newestLegacyItem(threadId: string, last: ThreadItem | undefined, cursor: string | null): Promise<string> {
        const seenCursors = new Set<string>();
        while (!last && cursor !== null) {
            if (seenCursors.has(cursor)) throw new Error("Codex returned a repeated thread history cursor");
            seenCursors.add(cursor);
            const page: {data: Turn[]; nextCursor: string | null} = await withHistoryTimeout(this.codexClient.threadTurnsList({
                threadId, cursor, limit: 10, sortDirection: "desc", itemsView: "full",
            }), "thread/turns/list", threadId);
            last = page.data.find(turn => turn.items.length > 0)?.items.at(-1);
            cursor = page.nextCursor;
        }
        return last ? itemIdentity(last, true) : "";
    }

    /**
     * The items of the turn at `index` of a session, oldest first, in pages.
     * Returns null when the session has fewer turns, or when Codex has no rollout of it for the first turn.
     */
    async readSessionTurnItems(sessionId: string, index: number): Promise<AsyncIterable<ThreadItem[]> | null> {
        try {
            return await this.readSessionTurnItemsOnce(sessionId, index);
        } catch (error) {
            // A subagent thread with no rollout yet has no turn, as {@link readSessionHead} gives none. Only its first
            // turn can tell it: a thread with a turn has a rollout. The pages of the items fail as they come.
            if (index !== 0 || !isNoRolloutOfThreadError(error, sessionId)) throw error;
            return null;
        }
    }

    private async readSessionTurnItemsOnce(sessionId: string, index: number): Promise<AsyncIterable<ThreadItem[]> | null> {
        const metadata = await withHistoryTimeout(this.codexClient.threadRead({threadId: sessionId}), "thread/read", sessionId);
        if (metadata.thread.historyMode === "legacy") {
            const legacy = await withHistoryTimeout(this.codexClient.threadRead({threadId: sessionId, includeTurns: true}), "thread/read", sessionId);
            const turn = legacy.thread.turns[index];
            return turn ? turnItemsForReplay(legacyHistoryEntries([turn])) : null;
        }
        let first = 0;
        const pages = this.codexClient.threadTurnPages({
            threadId: sessionId,
            limit: 50,
            sortDirection: "asc",
            itemsView: "notLoaded",
        });
        for await (const page of pages) {
            const turn = page[index - first];
            if (turn) return turnItemsForReplay(this.codexClient.threadItemEntryPages(sessionId, {turnId: turn.id}));
            first += page.length;
        }
        return null;
    }

    /** Read IDs from the same history that backs ACP replay, without publishing any of it. */
    async readRetainedPromptIds(sessionId: string): Promise<Set<string>> {
        const ids = new Set<string>();
        const record = (items: ThreadItem[]) => {
            for (const item of items) {
                if (item.type === "userMessage" && item.clientId != null && isKeyedPromptId(item.clientId)) {
                    ids.add(item.clientId);
                }
            }
        };
        try {
            const {thread} = await this.codexClient.threadRead({threadId: sessionId});
            if (thread.historyMode === "paginated") {
                for await (const items of this.codexClient.threadItemPages(sessionId)) record(items);
            } else {
                const {thread: stored} = await this.codexClient.threadRead({threadId: sessionId, includeTurns: true});
                for (const turn of stored.turns) record(turn.items);
            }
        } catch (error) {
            if (!isThreadNotMaterializedError(error)) throw error;
        }
        return ids;
    }

    /** Lazy history reads let the caller restore verified live delivery before reading snapshots. */
    async readSubagentHistory(threadId: string, requireOutcome = false): Promise<{thread: Thread; items: AsyncIterable<RecordedSubagentEntry[]>}> {
        const {thread} = await this.codexClient.threadRead({threadId});
        if (thread.id !== threadId) throw new Error("Subagent history metadata names a different thread");
        return {
            thread,
            items: withoutDuplicateReviewText(thread.historyMode === "legacy"
                ? legacySubagentItems(this.codexClient, threadId)
                : paginatedSubagentItems(this.codexClient, threadId, requireOutcome)),
        };
    }

    restoreSubagentSubscription(rootSessionId: string, parentThreadId: string, thread: Thread): Promise<Thread | null> {
        return this.subagents.restoreChild(rootSessionId, parentThreadId, thread);
    }

    isSubagentThread(threadId: string): boolean { return this.subagents.isChildThread(threadId); }

    subagentThreadIds(rootSessionId: string): string[] { return this.subagents.childThreadIds(rootSessionId); }

    readSubagentThread(threadId: string): Promise<Thread | null> { return this.subagents.readChildThread(threadId); }

    private liveThreadOptions(threadId: string, fallback?: LiveSessionOptions): LiveSessionOptions | undefined {
        const settings = this.codexClient.getThreadSettings(threadId);
        return settings ? {
            collaborationMode: settings.collaborationMode.mode,
            currentServiceTier: settings.serviceTier,
            activePermissionProfileId: settings.activePermissionProfile?.id ?? null,
        } : fallback;
    }

    private resumedSessionOptions(
        response: ResumedThread,
        defaultPermissionProfileId: string | null | undefined,
        live?: LiveSessionOptions,
    ): LiveSessionOptions {
        return response.rollout?.settings ?? this.liveThreadOptions(response.thread.id, live) ?? {
            collaborationMode: "default",
            currentServiceTier: null,
            activePermissionProfileId: defaultPermissionProfileId ?? null,
        };
    }

    /** Reads the same workspace defaults and catalog as setup, without opening a thread. */
    async readSessionOptions(
        request: acp.SessionOptionsRequest,
        live?: LiveSessionOptions,
    ): Promise<SessionOptionMetadata> {
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        let thread: Thread | null = null;
        if (request.sessionId != null) {
            thread = (await this.codexClient.threadRead({threadId: request.sessionId})).thread;
            if (thread.id !== request.sessionId) throw sessionNotFoundRequestError(request.sessionId);
            if (thread.path && isArchivedRolloutPath(thread.path, this.getHomePath())) {
                throw sessionArchivedRequestError(thread.id);
            }
        }
        const [{readOption, permissionProfileMetadata}, catalog] = await Promise.all([
            this.readWorkspaceConfig(request.cwd, additionalDirectories),
            this.fetchCodexModels(),
        ]);
        const configured = (key: string) => readOption(config =>
            typeof config[key] === "string" ? config[key] : undefined) ?? null;
        const feature = (key: string) => readOption(config => recordOrNull(config["features"])?.[key]);
        const models = this.filterAvailableModels(catalog);
        // A subscribed or running thread keeps its model on resume. A cold resume uses workspace
        // defaults because getResumeModelProvider always supplies an explicit provider override.
        const running = live || thread?.status.type === "active" ? thread : null;
        const model = running?.model ?? configured("model") ?? catalog.find(model => model.isDefault)?.id ?? null;
        const effort = running ? running.reasoningEffort : configured("model_reasoning_effort");
        const currentModelId = (request.sessionId == null
            ? this.newSessionModelId(models, model, effort)
            : this.createModelId(models, model, effort)).toString();
        const {defaultPermissionProfileId, ...permissions} = permissionProfileMetadata;
        const restored = running && this.liveThreadOptions(running.id, live);
        const saved = thread && !restored ? await this.storedSessionSettings.read(thread) : null;
        const savedProfile = saved?.permissionProfileId;
        // Extra writable roots override unnamed permissions; named profiles are resolved by ID in the new workspace.
        const useSavedProfile = savedProfile !== undefined && !("sandbox_mode" in this.config || "default_permissions" in this.config)
            && (savedProfile === null
                ? additionalDirectories.length === 0 && !Object.keys(this.config).some(key =>
                    key === "sandbox_workspace_write" || key.startsWith("sandbox_workspace_write."))
                : savedProfile.startsWith(":") || permissions.permissionProfiles.some(profile => profile.id === savedProfile && profile.allowed));
        const tier = saved?.serviceTier !== undefined && !("service_tier" in this.config)
            ? saved.serviceTier : configured("service_tier");
        return {
            models,
            currentModelId,
            ...permissions,
            ...(restored ?? {
                collaborationMode: saved?.collaborationMode ?? "default",
                // Codex gates Ultrafast and the other speeds with separate features.
                currentServiceTier: feature(tier === "ultrafast" ? "ultrafast_mode" : "fast_mode") === false ? null : tier,
                activePermissionProfileId: useSavedProfile ? savedProfile : defaultPermissionProfileId,
            }),
        };
    }

    async newSession(request: WithAcpMcpServers<acp.NewSessionRequest>): Promise<SessionMetadata> {
        const instructions = await this.resolveSessionInstructions(request, undefined, true);
        const additionalDirectories = readAdditionalDirectories(request.cwd, request.additionalDirectories, request._meta);
        const developerInstructions = instructions?.developerInstructions;
        await this.refreshSkills(request.cwd, additionalDirectories);

        const {config, skippedMcpServers, defaultPermissionProfileId: _defaultPermissionProfileId, ...permissionProfileMetadata} =
            await this.createSessionConfig(request.cwd, additionalDirectories, request.mcpServers ?? []);
        const response = await this.codexClient.threadStart({
            config,
            modelProvider: this.getModelProvider(),
            cwd: request.cwd,
            ...(developerInstructions !== undefined && {developerInstructions}),
        });

        const codexModels = await this.fetchAvailableModels();
        if (codexModels.length === 0 && !this.isNarrowedByGateway()) {
            throw new Error("Codex did not return any models");
        }
        const currentModelId = this.newSessionModelId(codexModels, response.model, response.reasoningEffort).toString();
        return {
            sessionId: response.thread.id,
            currentModelId: currentModelId,
            models: codexModels,
            collaborationMode: this.getCollaborationMode(response.thread.id),
            ...(response.thread.status?.type === "active" ? {threadStatus: response.thread.status} : {}),
            rewindable: isRewindableThread(response.thread),
            rolloutPath: response.thread.path,
            modelProvider: response.modelProvider,
            currentServiceTier: response.serviceTier ?? null,
            additionalDirectories,
            skippedMcpServers,
            ...(instructions ? {instructions} : {}),
            activePermissionProfileId: response.activePermissionProfile?.id ?? null,
            ...permissionProfileMetadata,
        };
    }

    private async resolveSessionInstructions(
        request: {cwd: string; systemPrompt?: unknown; _meta?: unknown},
        previous?: SessionInstructions,
        creating = false,
    ): Promise<SessionInstructions | undefined> {
        const text = clientSystemPromptText(request.systemPrompt);
        if (text === undefined) {
            if (!creating) return previous;
            const airInstructions = airCustomInstructions(request._meta);
            return airInstructions === undefined ? undefined : {airInstructions, developerInstructions: airInstructions};
        }
        if (!changesSystemPrompt(request, previous)) return previous;
        // AIR already replaces configured developer instructions. Append to that same baseline.
        const airInstructions = airCustomInstructions(request._meta) ?? previous?.airInstructions;
        const baseline = airInstructions ?? this.config["developer_instructions"]
            ?? (await this.codexClient.configRead({cwd: request.cwd, includeLayers: false}))?.config?.developer_instructions
            ?? "";
        if (typeof baseline !== "string") {
            throw acp.RequestError.invalidParams(undefined, "Configured developer instructions must be text");
        }
        return {
            text,
            ...(airInstructions !== undefined ? {airInstructions} : {}),
            developerInstructions: [baseline, text].filter(part => part.length > 0).join("\n\n"),
        };
    }

    private async resumeThreadWithInstructions(
        params: ThreadResumeParams,
        request: {sessionId: string; systemPrompt?: unknown; _meta?: unknown},
        previous?: SessionInstructions,
    ): Promise<ResumedThread> {
        if (!changesSystemPrompt(request, previous)) return this.resumeThread(params);
        const {thread} = await this.codexClient.threadRead({threadId: request.sessionId});
        if (thread.status.type === "notLoaded") return this.resumeThread(params);
        if (thread.status.type !== "idle" || thread.path === null) {
            throw acp.RequestError.invalidParams(
                undefined,
                "Changing systemPrompt requires an idle, persisted session; finish the turn or create a new session",
            );
        }
        const terminals = await this.codexClient.threadBackgroundTerminalsList({threadId: request.sessionId, limit: 1});
        if (terminals.data.length > 0) {
            throw RequestError.invalidParams(undefined, "Cannot change systemPrompt while background terminals are running");
        }
        // A start response contains a planned rollout path even before the file exists.
        try {
            await this.codexClient.threadTurnsList({threadId: request.sessionId, limit: 1, itemsView: "notLoaded"});
        } catch (error) {
            if (!isMissingRolloutError(error) && !isThreadNotMaterializedError(error)) throw error;
            throw RequestError.invalidParams(undefined, "Changing systemPrompt requires a persisted session; create a new session instead");
        }
        // Subscribed threads ignore resume overrides. Idle, detached threads can be rebuilt.
        // Retained developer messages are replaced at the next compaction.
        let unloaded = false;
        let detached = false;
        let resumed = false;
        const release = this.codexClient.onClientTransportEvent(event => {
            if (event.eventType === "notification" && event.method === "thread/status/changed"
                && event.params.threadId === request.sessionId && event.params.status.type === "notLoaded") {
                unloaded = true;
            }
        });
        try {
            await this.codexClient.threadUnsubscribe({threadId: request.sessionId});
            detached = true;
            const response = await this.resumeThread(params);
            resumed = true;
            if (!unloaded) {
                throw RequestError.invalidParams(
                    undefined,
                    "Codex kept the existing thread loaded; systemPrompt could not be changed. Retry when idle",
                );
            }
            return response;
        } catch (error) {
            if (detached && !resumed) {
                await this.resumeThread({threadId: request.sessionId, excludeTurns: true}).catch(restoreError => {
                    logger.error(`Failed to restore session ${request.sessionId} after an instruction update`, restoreError);
                });
            }
            throw error;
        } finally {
            release();
        }
    }

    async closeSession(sessionId: string): Promise<void> {
        const children = this.subagents.verifiedChildThreadIds(sessionId);
        // Unsubscribe only detaches. Codex can keep the runtime and its processes alive until a later unload.
        for (const threadId of [...children, sessionId]) {
            await this.stopBackgroundTerminals(threadId);
        }
        await this.codexClient.threadUnsubscribe({threadId: sessionId});
        this.codexClient.clearThreadHandlers(sessionId);
        this.subagents.clear(sessionId);
    }

    private async stopBackgroundTerminals(threadId: string): Promise<void> {
        try {
            // Read all pages before removing processes so cleanup cannot disturb pagination.
            const terminals = [];
            for await (const page of this.codexClient.backgroundTerminalPages(threadId)) terminals.push(...page);
            for (const terminal of terminals) {
                const result = await this.codexClient.threadBackgroundTerminalsTerminate({threadId, processId: terminal.processId});
                if (!result.terminated) {
                    // False can mean either "already gone" or a failed stop. Verify which before closing.
                    for await (const page of this.codexClient.backgroundTerminalPages(threadId)) {
                        if (page.some(current => current.processId === terminal.processId)) {
                            throw new Error(`Codex could not stop background terminal ${terminal.processId}`);
                        }
                    }
                }
            }
        } catch (error) {
            // An already-unloaded runtime has no processes left to stop.
            if (!isThreadNotFoundError(error) && !isThreadNotLoadedError(error)) throw error;
        }
    }

    /**
     * Drops a session's notification handler without unsubscribing on the
     * app-server: for a baseline tracker registered before `thread/resume`
     * (to catch a Codex-initiated turn that starts before setup finishes)
     * whose resume/load never actually subscribed the connection, so there
     * is nothing to unsubscribe there.
     */
    discardSessionSubscription(sessionId: string): void {
        this.codexClient.clearThreadHandlers(sessionId);
        this.subagents.clear(sessionId);
    }

    async deleteSession(sessionId: string): Promise<void> {
        try {
            await this.codexClient.threadArchive({threadId: sessionId});
        } catch (err) {
            // Deleting a session is idempotent: an id Codex has no persisted
            // thread for has nothing left to archive. That covers a session
            // that was created but never prompted (Codex materializes the
            // rollout on the first user message), an already-deleted session,
            // and an ACP session id that is not a Codex thread id at all --
            // ACP session ids are opaque strings, Codex thread ids are UUIDs.
            if (!isUnknownThreadError(err) && !isThreadNotFoundError(err)) throw err;
            logger.log("Delete request for a session Codex has no persisted thread for; treating as deleted", {
                sessionId,
                reason: err instanceof Error ? err.message : String(err),
            });
        }
    }

    async renameSession(sessionId: string, name: string): Promise<void> {
        await this.codexClient.threadSetName({ threadId: sessionId, name });
    }

    async runReview(
        sessionId: string,
        target: ReviewTarget,
        onTurnStarted?: (turnId: string, threadId: string) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification> {
        return await this.codexClient.runReview({
            threadId: sessionId,
            target,
            delivery: "inline",
        }, onTurnStarted, onAccepted);
    }

    async runCompact(
        sessionId: string,
        onTurnStarted?: (turnId: string) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification> {
        return await this.codexClient.runCompact({threadId: sessionId}, onTurnStarted, onAccepted);
    }

    async getGoal(sessionId: string): Promise<ThreadGoal | null> {
        const response = await this.codexClient.threadGoalGet({threadId: sessionId});
        return response?.goal ?? null;
    }

    async setGoal(
        sessionId: string,
        objective: string,
        onTurnStarted?: (turnId: string) => void,
        onGoalSet?: (goal: ThreadGoal) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification | null> {
        const params = {
            threadId: sessionId,
            objective,
            status: "active",
        } as const;
        if (onGoalSet === undefined && onAccepted === undefined) {
            return await this.codexClient.runGoalSet(params, onTurnStarted);
        }
        return await this.codexClient.runGoalSet(params, onTurnStarted, undefined, onGoalSet, onAccepted);
    }

    async setGoalStatus(sessionId: string, status: ThreadGoalStatus): Promise<ThreadGoal> {
        let updatedGoal: ThreadGoal | null = null;
        await this.codexClient.runGoalSet({
            threadId: sessionId,
            status,
        }, undefined, undefined, (goal) => {
            updatedGoal = goal;
        });
        if (updatedGoal === null) {
            throw new Error(`Goal update for session ${sessionId} returned no goal`);
        }
        return updatedGoal;
    }

    async resumeGoal(
        sessionId: string,
        onTurnStarted?: (turnId: string) => void,
        onGoalSet?: (goal: ThreadGoal) => void,
        onAccepted?: () => void,
    ): Promise<TurnCompletedNotification | null> {
        const params = {
            threadId: sessionId,
            status: "active",
        } as const;
        if (onGoalSet === undefined && onAccepted === undefined) {
            return await this.codexClient.runGoalSet(params, onTurnStarted);
        }
        return await this.codexClient.runGoalSet(params, onTurnStarted, undefined, onGoalSet, onAccepted);
    }

    async clearGoal(sessionId: string): Promise<void> {
        await this.codexClient.runGoalClear({threadId: sessionId});
    }

    async awaitMcpServerStartup(
        serverNames: Array<string>,
        afterVersion: number,
        options: McpServerStartupWaitOptions,
    ): Promise<McpStartupResult> {
        return await this.codexClient.mcpStartup.await(serverNames, afterVersion, options);
    }

    getMcpServerStartupVersion(): number {
        return this.codexClient.mcpStartup.version();
    }

    private async createSessionConfig(
        projectPath: string,
        additionalDirectories: string[],
        mcpServers: Array<AcpMcpServer>
    ): Promise<SessionConfig> {
        const sessionRoots = [projectPath, ...additionalDirectories];
        const activeProvider = this.gatewayConfig
            ? {
                apiType: gatewayApiTypeFromConfig(this.gatewayConfig),
                baseUrl: this.gatewayConfig.config.base_url,
            }
            : this.getNativeProviderConfig();
        logger.log("Creating session config", {
            projectPath,
            overrideActive: this.gatewayConfig !== null,
            modelProvider: this.getModelProvider(),
            apiType: activeProvider.apiType,
            baseUrl: activeProvider.baseUrl,
        });
        const overrides = mcpServers.length ? expandConfigTables(this.config, "mcp_servers", "features") : this.config;
        const mergedConfig = {
            ...disableUnsupportedSkills(forceGitRootTurnDiffPaths(mergeGatewayConfig(overrides, this.gatewayConfig))),
            projects: Object.fromEntries(sessionRoots.map(root => [root, {
                trust_level: "trusted",
            }])),
        };
        const configWithWorkspaceRoots = mergeSandboxWorkspaceWriteRoots(mergedConfig, additionalDirectories);
        const {effectiveConfig, permissionProfileMetadata} = await this.readWorkspaceConfig(projectPath, additionalDirectories);
        if (mcpServers.length === 0) {
            return {config: configWithWorkspaceRoots, skippedMcpServers: [], ...permissionProfileMetadata};
        }

        // config/read sees Codex's layers, but not the per-thread overrides from CODEX_CONFIG.
        const localServers = overrides["mcp_servers"];
        const requestedServers = normalizeMcpServers(mcpServers, this.verifiedMcpBridge);
        let serversToConfigure = requestedServers;
        if (shouldDeduplicateMcpConflicts()) {
            // Prevents Codex from deep-merging incompatible field types, such as url and stdio schemas.
            const existingNames = this.getConfigMcpServerNames(effectiveConfig, localServers);
            serversToConfigure = requestedServers.filter(mcp => !existingNames.has(mcp.name));
        }
        const skippedMcpServers = requestedServers
            .filter(mcp => !serversToConfigure.includes(mcp))
            .map(mcp => mcp.name);
        if (skippedMcpServers.length > 0) {
            logger.log("Skipping requested MCP servers that the Codex config already defines", {
                projectPath,
                skippedMcpServers,
            });
        }
        if (serversToConfigure.length === 0) {
            return {config: configWithWorkspaceRoots, skippedMcpServers, ...permissionProfileMetadata};
        }

        const prepared = await Promise.all(serversToConfigure.map(prepareMcpServer));
        const configured = prepared.filter(server => "config" in server);
        const failures = prepared.flatMap(server => "failure" in server ? [server.failure] : []);
        const features = configWithWorkspaceRoots["features"];
        return {
            config: {
                ...configWithWorkspaceRoots,
                // Without modern discovery Codex sends `initialize`, which the ACP bridge does not accept.
                ...(configured.some(server => server.bridged) && {
                    features: {...(isJsonObject(features) ? features : {}), [STATELESS_MCP_FEATURE]: true},
                }),
                ...(configured.length > 0 && {mcp_servers: {
                    ...(isJsonObject(localServers) ? localServers : {}),
                    ...Object.fromEntries(configured.map(({name, config}) => [name, config])),
                }}),
            },
            skippedMcpServers,
            ...(failures.length > 0 && {mcpStartupFailures: failures}),
            ...permissionProfileMetadata,
        };
    }

    private getConfigMcpServerNames(response: ConfigReadResponse, localServers: JsonValue | undefined): Set<string> {
        const effectiveMcpServers = response?.config?.["mcp_servers"];
        const configLayers = response?.layers ?? [];
        const layerMcpServers = configLayers.map(layer => {
            return isJsonObject(layer.config) ? layer.config["mcp_servers"] : undefined;
        });
        const configuredMcpServers = [localServers, effectiveMcpServers, ...layerMcpServers].filter(isJsonObject);
        return new Set(configuredMcpServers.flatMap(server => Object.keys(server)));
    }

    private async readWorkspaceConfig(projectPath: string, additionalDirectories: string[]) {
        const [permissionProfiles, modeRequirements] = await Promise.all([
            this.fetchPermissionProfiles(projectPath),
            this.readModeRequirements(),
        ]);
        const effectiveConfig = await this.codexClient.configRead({includeLayers: true, cwd: projectPath});
        const readOption = workspaceOptionReader(effectiveConfig, [projectPath, ...additionalDirectories], expandConfigTables(this.config, "features"));
        // A layer's sandbox_mode selects legacy permissions and supersedes a lower layer's named profile.
        const defaultPermissionProfileId = readOption(config => {
            if (typeof config["default_permissions"] === "string") return config["default_permissions"];
            if (typeof config["sandbox_mode"] === "string" && this.config["default_permissions"] == null) return null;
            return undefined;
        }) ?? null;
        // Thread responses retain per-turn overrides; profile modes use the configured approval defaults.
        const permissionProfileMetadata = {
            permissionProfiles,
            modeRequirements,
            defaultPermissionProfileId,
            ...(effectiveConfig?.config?.approval_policy != null && {approvalPolicy: effectiveConfig.config.approval_policy}),
            ...(effectiveConfig?.config?.approvals_reviewer != null && {approvalsReviewer: effectiveConfig.config.approvals_reviewer}),
        };
        return {effectiveConfig, readOption, permissionProfileMetadata};
    }

    private async readModeRequirements(): Promise<ModeRequirements | null> {
        let requirements;
        try {
            requirements = (await this.codexClient.configRequirementsRead())?.requirements;
        } catch (error) {
            // Without the requirements every mode stays offered, as before they were read.
            logger.log("Could not read Codex config requirements", {error: String(error)});
            return null;
        }
        if (!requirements) return null;
        return {
            allowedApprovalPolicies: requirements.allowedApprovalPolicies,
            allowedApprovalsReviewers: requirements.allowedApprovalsReviewers ?? null,
            allowedSandboxModes: requirements.allowedSandboxModes,
        };
    }

    private async fetchPermissionProfiles(projectPath: string): Promise<PermissionProfileSummary[]> {
        const profiles: PermissionProfileSummary[] = [];
        let cursor: string | null = null;
        do {
            const response = await this.codexClient.listPermissionProfiles({cwd: projectPath, cursor});
            profiles.push(...(response?.data ?? []));
            cursor = response?.nextCursor ?? null;
        } while (cursor !== null);
        return profiles;
    }

    getModelProvider(): string | null {
        return this.gatewayConfig?.modelProvider ?? this.modelProvider;
    }

    /** The provider routing that the app-server of this client must start with, see {@link providerStartupConfig}. */
    providerStartupConfig(): ProviderStartupConfig {
        return providerStartupConfig(this.modelProvider, this.config, this.gatewayConfig);
    }

    /** The config of a thread that the adapter starts without the session config, such as the title thread. */
    auxiliaryThreadConfig(): JsonObject | null {
        const retryFeatures = this.gatewayConfig !== null ? gatewayConnectionRetryFeatures(this.config) : null;
        return retryFeatures === null ? null : {features: retryFeatures};
    }

    private async getResumeModelProvider(): Promise<string> {
        // Prefer an explicit/gateway provider, then the provider persisted in Codex config.
        // Keep OpenAI as the final fallback for ChatGPT-authenticated sessions without a configured provider.
        return (await this.getCurrentModelProvider()) ?? "openai";
    }

    private async refreshSkills(
        cwd: string,
        additionalRoots: string[]
    ): Promise<void> {
        if (!cwd) {
            return;
        }

        // Codex reads the skill files again for each turn by itself, so only a change of the roots needs a request.
        const skillExtraRoots = additionalRoots.map(root => path.join(root, ".agents", "skills"));
        if (!arraysEqual(this.skillExtraRoots, skillExtraRoots)) {
            await this.codexClient.skillsExtraRootsSet({ extraRoots: skillExtraRoots });
            this.skillExtraRoots = skillExtraRoots;
        }
    }

    /**
     * Resolves a ModelId using the provided ID and reasoning effort.
     * Falls back to model defaults if parameters are missing or unsupported.
     */
    createModelId(availableModels: Model[], modelId: string | null, reasoningEffort: ReasoningEffort | null): ModelId {
        const selectedModel = availableModels.find(m => m.id === modelId);
        if (selectedModel) {
            return modelIdWithEffort(selectedModel, reasoningEffort);
        }

        // The gateway narrowed the models, so a model it does not list must not be used. A model it lists but Codex
        // does not know is kept, as below. When it lists none, no model is available and the thread keeps its own;
        // the gateway then refuses the requests.
        const narrowedDefault = defaultModelId(availableModels, reasoningEffort);
        const listed = this.getGatewayListedModels();
        // With a model list, the gateway serves only the upstream ids of the model list, so this model is not listed.
        const modelList = this.getGatewayModelList();
        if (modelId && narrowedDefault && listed !== null && (modelList !== null || !isListedModelId(modelId, listed))) {
            logger.log("The gateway does not list the model of the thread; using the default model", {
                model: modelId,
                defaultModel: narrowedDefault.model,
            });
            return narrowedDefault;
        }

        // The configured model is not in Codex's advertised catalog. This is
        // expected for custom providers (e.g. a self-hosted or third-party
        // model), whose model ids the catalog does not enumerate. Keep the
        // requested model id instead of silently substituting the built-in
        // default. This mirrors the Codex CLI, which keeps the configured model
        // and merely warns "Model metadata not found. Defaulting to fallback
        // metadata." Substituting the default here pins a wrong model id onto
        // every turn and makes requests to custom-provider endpoints fail with
        // "unknown model".
        if (modelId) {
            return ModelId.create(modelId, reasoningEffort ?? "medium");
        }

        const defaultModel = availableModels.find(m => m.isDefault);
        if (!defaultModel) {
            throw new Error(`Model selection failed: No model found for ID "${modelId}" and no default model is defined.`);
        }

        return ModelId.create(defaultModel.id, reasoningEffort ?? defaultModel.defaultReasoningEffort);
    }

    /**
     * The model of a new session. With a model list, it is the default of the model list, not the configured model
     * or the model of the thread.
     */
    private newSessionModelId(availableModels: Model[], modelId: string | null, reasoningEffort: ReasoningEffort | null): ModelId {
        const modelListDefault = this.getGatewayModelList() !== null
            ? defaultModelId(availableModels, reasoningEffort)
            : null;
        return modelListDefault ?? this.createModelId(availableModels, modelId, reasoningEffort);
    }

    async subscribeToSessionEvents(
        sessionId: string,
        eventHandler: (result: ServerNotification) => void | Promise<void>,
        approvalHandler: ApprovalHandler,
        elicitationHandler: ElicitationHandler,
        subagentProtocol: SubagentProtocol,
        observeInteraction: (result: ServerNotification) => void | Promise<void>,
        waitForChildSession: (childThreadId: string) => Promise<string | null>,
        withUserAction?: import("./subagents/CodexSubagentSubscriptions").SubagentInteraction,
        observeWorkEnd?: (event: ServerNotification) => void,
    ) {
        const dispatch = (event: ServerNotification) => {
            this.enqueueSessionNotification(sessionId, () => eventHandler(event));
        };
        this.subagents.subscribe({
            rootSessionId: sessionId,
            subagentProtocol,
            dispatch,
            handleNotification: eventHandler,
            enqueueInteraction: (event) => {
                // Child observation uses the same serialized, error-reporting queue
                // as ordinary session notifications; callers intentionally do not
                // await the callback registered with app-server.
                this.enqueueSessionNotification(sessionId, () => observeInteraction(event));
            },
            approvalHandler,
            elicitationHandler,
            waitForRootNotifications: () => this.waitForSessionNotifications(sessionId),
            waitForChildSession,
            ...(withUserAction ? {withUserAction} : {}),
            ...(observeWorkEnd ? {observeWorkEnd} : {}),
        });
    }

    async publishSessionSetup(
        sessionId: string, release: () => ServerNotification[], after: () => Promise<void>,
    ): Promise<void> {
        await this.enqueueSessionTransition(sessionId, async () => {
            await this.subagents.drain(sessionId, release());
            await after();
        });
    }

    /** Completion includes async publication, not just invoking its callback. */
    enqueueSessionTransition(sessionId: string, operation: () => void | Promise<void>): Promise<void> {
        return new Promise((resolve, reject) => {
            this.enqueueSessionNotification(sessionId, async () => {
                try { await operation(); resolve(); }
                catch (error) { reject(error); }
            });
        });
    }

    async waitForSessionNotifications(sessionId: string): Promise<void> {
        while (true) {
            const queue = this.sessionNotificationQueues.get(sessionId);
            if (!queue) return;
            await queue;
        }
    }

    private enqueueSessionNotification(sessionId: string, operation: () => void | Promise<void>): void {
        const run = async () => {
            try {
                await operation();
            } catch (error) {
                logger.error("Error handling Codex session notification", error);
            }
        };

        const previous = this.sessionNotificationQueues.get(sessionId);
        const next = previous ? previous.then(run, run) : run();
        this.sessionNotificationQueues.set(sessionId, next);
        void next.finally(() => {
            if (this.sessionNotificationQueues.get(sessionId) === next) {
                this.sessionNotificationQueues.delete(sessionId);
            }
        });
    }

    async sendPrompt(
        request: acp.PromptRequest,
        agentMode: AgentMode,
        modelId: ModelId,
        serviceTier: SpeedTier | null,
        disableSummary: boolean,
        cwd: string,
        additionalDirectories: string[],
        onTurnStarted?: (turnId: string) => void,
        shouldCancel?: () => boolean,
        clientUserMessageId?: string,
        stopSignal?: AbortSignal,
    ): Promise<TurnCompletedNotification | null> {
        const input = buildPromptItems(request.prompt);
        const effort = modelId.effort as ReasoningEffort | null; //TODO remove unsafe conversion
        await this.refreshSkills(cwd, additionalDirectories);
        if (shouldCancel?.() || stopSignal?.aborted) {
            return null;
        }
        const permissionProfileId = agentMode.permissionProfileId;
        return await this.runPromptTurn({
            threadId: request.sessionId,
            input: input,
            approvalPolicy: agentMode.approvalPolicy,
            approvalsReviewer: agentMode.approvalsReviewer,
            ...(permissionProfileId
                ? {
                    permissions: permissionProfileId,
                    runtimeWorkspaceRoots: [cwd, ...additionalDirectories],
                }
                : {sandboxPolicy: addAdditionalDirectoriesToSandboxPolicy(agentMode.sandboxPolicy!, additionalDirectories)}),
            summary: disableSummary ? "none" : "auto",
            effort: effort,
            model: modelId.model,
            serviceTier: serviceTier,
            ...(clientUserMessageId !== undefined ? {clientUserMessageId} : {}),
        }, onTurnStarted, shouldCancel, stopSignal);
    }

    private async runPromptTurn(
        params: ExperimentalTurnStartParams,
        onTurnStarted?: (turnId: string) => void,
        shouldCancel?: () => boolean,
        stopSignal?: AbortSignal,
    ): Promise<TurnCompletedNotification | null> {
        while (!shouldCancel?.() && !stopSignal?.aborted) {
            const runningTurnId = this.codexClient.runningTurnId(params.threadId);
            try {
                return await this.codexClient.runTurn(params, onTurnStarted);
            } catch (error) {
                if (!isNonSteerableTurnError(error) || runningTurnId === undefined) throw error;
                try {
                    await this.codexClient.waitForRunningTurn(params.threadId, runningTurnId, stopSignal);
                } catch (error) {
                    if (stopSignal?.aborted) return null;
                    throw error;
                }
            }
        }
        return null;
    }

    async setCollaborationMode(sessionId: string, mode: ModeKind, currentModelId: string): Promise<void> {
        await this.codexClient.threadSettingsUpdate({
            threadId: sessionId,
            collaborationMode: createCodexCollaborationMode(mode, currentModelId),
        });
    }

    private getCollaborationMode(sessionId: string): ModeKind {
        return this.codexClient.getThreadSettings(sessionId)?.collaborationMode.mode ?? "default";
    }

    resolveTurnInterrupted(params: { threadId: string, turnId: string }): void {
        this.codexClient.resolveTurnInterrupted(params.threadId, params.turnId);
    }

    markTurnStale(params: { threadId: string, turnId: string }): void {
        this.codexClient.markTurnStale(params.threadId, params.turnId);
    }

    async listSkills(params?: SkillsListParams): Promise<SkillsListResponse> {
        return withoutUnsupportedSkills(await this.codexClient.listSkills(params ?? {}));
    }

    private async awaitNextAccountUpdated(): Promise<AccountUpdatedNotification> {
        if (this.pendingAccountUpdated !== null) {
            return await this.pendingAccountUpdated;
        }
        this.pendingAccountUpdated = this.awaitSingleNotification(
            "account/updated",
            (event: AccountUpdatedNotification) => event,
        );
        try {
            return await this.pendingAccountUpdated;
        } finally {
            this.pendingAccountUpdated = null;
        }
    }

    private async awaitSingleNotification<T>(
        method: "account/login/completed" | "account/updated",
        mapEvent: (event: T) => T,
    ): Promise<T> {
        let disposable: Disposable | undefined;
        const notified = new Promise<T>((resolve) => {
            disposable = this.codexClient.connection.onNotification(method, (event: T) => {
                disposable?.dispose();
                resolve(mapEvent(event));
            });
        });
        return await this.codexClient.waitWhileConnected(method, notified, () => disposable?.dispose());
    }

    async listMcpServers(params: ListMcpServerStatusParams): Promise<ListMcpServerStatusResponse> {
        return this.codexClient.listMcpServerStatus(params);
    }

    /** Reloads the MCP configuration. Codex reconnects the servers of every loaded thread that failed, closed, or changed. */
    async reloadMcpServers(): Promise<void> {
        await this.codexClient.mcpServerReload();
    }

    async mcpServerOauthLogin(
        params: McpServerOauthLoginParams,
    ): Promise<McpServerOauthLoginResponse> {
        return await this.codexClient.mcpServerOauthLogin(params);
    }

    async awaitMcpServerOauthLoginCompleted(
        name: string,
        threadId: string,
        loginId: Promise<string>,
        signal?: AbortSignal,
    ): Promise<McpServerOauthLoginCompletedNotification> {
        return await this.codexClient.mcpOauthCompletions.await(name, threadId, loginId, signal);
    }

    async listSessions(request: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
        // `codex exec` and `codex review` runs are not chats, so the list leaves them out, as the Codex TUI does.
        const sourceKinds: ThreadSourceKind[] = [
            "cli",
            "vscode",
            "appServer",
            "unknown",
        ];
        const requestedCwd = request.cwd?.trim() ?? null;
        const filterByCwd = (thread: Thread): boolean => {
            if (!requestedCwd) return true;
            if (isAbsolutePathLike(requestedCwd)) {
                return arePathsEqual(thread.cwd, requestedCwd);
            }
            return arePathBasenamesEqual(thread.cwd, requestedCwd);
        };

        const preferredProvider = this.getModelProvider();
        const modelProviders = preferredProvider ? [preferredProvider] : [];
        // The state DB answers in milliseconds. Without the flag, Codex scans and repairs every rollout file on
        // each call, which took about 4 s per page.
        const listResponse = await this.codexClient.threadList({
            cursor: request.cursor ?? null,
            sortKey: "recency_at",
            modelProviders: modelProviders,
            sourceKinds: sourceKinds,
            useStateDbOnly: true,
        });

        const mapThreadToSession = (thread: Thread) => ({
            sessionId: thread.id,
            cwd: thread.cwd,
            title: listedSessionTitle(thread),
            updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
        });

        let sessions = listResponse.data.map(mapThreadToSession);
        if (requestedCwd) {
            const filtered = listResponse.data
                .filter(filterByCwd)
                .map(mapThreadToSession);
            if (filtered.length > 0 || isAbsolutePathLike(requestedCwd)) {
                sessions = filtered;
            } else {
                logger.log("Ignoring non-absolute cwd filter for session/list", {cwd: requestedCwd});
            }
        }

        return {
            sessions,
            nextCursor: listResponse.nextCursor ?? null,
        };
    }

    async turnInterrupt(params: { threadId: string, turnId: string }): Promise<void> {
        await this.codexClient.turnInterrupt({
            threadId: params.threadId,
            turnId: params.turnId
        });
    }

    async steerTurn(params: { threadId: string, turnId: string, prompt: acp.ContentBlock[], clientUserMessageId: string }): Promise<TurnSteerResponse> {
        return await this.codexClient.turnSteer({
            threadId: params.threadId,
            expectedTurnId: params.turnId,
            input: buildPromptItems(params.prompt),
            clientUserMessageId: params.clientUserMessageId,
        });
    }

    /**
     * The Codex models, narrowed to the ones that the `providers/set` gateway lists.
     * With a model list, the models of the model list instead; see {@link modelListModels}.
     */
    async fetchAvailableModels(): Promise<Model[]> {
        return this.filterAvailableModels(await this.fetchCodexModels());
    }

    /**
     * Every model of the app-server `model/list`, in its order. The list is not narrowed to a gateway listing.
     */
    async fetchCodexModels(): Promise<Model[]> {
        const models: Model[] = [];
        let cursor: string | null = null;

        do {
            const response = await this.codexClient.listModels({cursor, limit: null});
            models.push(...response.data);
            cursor = response.nextCursor;
        } while (cursor);

        return models;
    }

    private filterAvailableModels(models: Model[]): Model[] {
        const listed = this.getGatewayListedModels();
        const modelList = this.getGatewayModelList();
        if (modelList !== null) return modelListModels(modelList, models);
        return listed === null ? models : narrowToListedModels(models, listed);
    }

    private getGatewayListedModels(): GatewayModelIds | null {
        return this.gatewayConfigSource === "acpProviders" ? this.gatewayConfig?.listedModels ?? null : null;
    }

    private getGatewayModelList(): ModelList | null {
        return this.getGatewayListedModels() !== null ? this.gatewayConfig?.modelList ?? null : null;
    }

    /** Whether {@link fetchAvailableModels} narrows the models to a `providers/set` gateway's listing. */
    private isNarrowedByGateway(): boolean {
        return this.getGatewayListedModels() !== null;
    }

}

export type JsonObject = { [key in string]?: JsonValue }

export type SessionConfig = {
    config: JsonObject,
    skippedMcpServers: string[],
    mcpStartupFailures?: McpStartupResult["failed"],
    defaultPermissionProfileId?: string | null,
    approvalPolicy?: AskForApproval,
    approvalsReviewer?: ApprovalsReviewer,
    permissionProfiles?: PermissionProfileSummary[],
    modeRequirements?: ModeRequirements | null,
}

function buildPromptItems(prompt: acp.ContentBlock[]): UserInput[] {
    return prompt.map((block): UserInput | null => {
        switch (block.type) {
            case "text":
                return {type: "text", text: block.text, text_elements: []};
            case "image": {
                const url = isSupportedImageUrl(block.uri) ? block.uri : imageDataUrl(block);
                return {type: "image", url};
            }
            case "resource_link":
                return {type: "text", text: formatUriAsLink(block.name, block.uri), text_elements: []};
            case "resource": {
                const resource = block.resource as EmbeddedResourceResource;
                if ("text" in resource) {
                    const link = formatUriAsLink(null, resource.uri);
                    const context = `<context ref="${resource.uri}">\n${resource.text}\n</context>`;
                    return {type: "text", text: `${link}\n${context}`, text_elements: []};
                }
                if (isImageMimeType(resource.mimeType)) {
                    return {type: "image", url: `data:${resource.mimeType};base64,${resource.blob}`};
                }
                const link = formatUriAsLink(null, resource.uri);
                const mimeType = resource.mimeType ?? "application/octet-stream";
                const context = `<context ref="${resource.uri}" mimeType="${mimeType}" encoding="base64">\n${resource.blob}\n</context>`;
                return {type: "text", text: `${link}\n${context}`, text_elements: []};
            }
            case "audio":
                return null;
        }
    }).filter((block): block is UserInput => block !== null);
}

function imageDataUrl(block: acp.ContentBlock & { type: "image" }): string {
    return `data:${block.mimeType};base64,${block.data}`;
}

function isImageMimeType(mimeType: string | null | undefined): mimeType is string {
    return mimeType?.startsWith("image/") ?? false;
}

function isSupportedImageUrl(uri: string | null | undefined): uri is string {
    if (!uri) {
        return false;
    }
    try {
        const protocol = new URL(uri).protocol;
        return protocol === "http:" || protocol === "https:" || protocol === "data:";
    } catch {
        return false;
    }
}

function formatUriAsLink(name: string | null | undefined, uri: string): string {
    if (name && name.length > 0) {
        return `[@${name}](${uri})`;
    }
    if (uri.startsWith("file://")) {
        const path = uri.replace("file://", "");
        const fileName = path.split("/").pop() ?? path;
        return `[@${fileName}](${uri})`;
    }
    return uri;
}

function shouldDeduplicateMcpConflicts(): boolean {
    const disabledByEnv = process.env["DISABLE_MCP_CONFIG_FILTERING"] === "true";
    return !disabledByEnv;
}

type WireApi = "responses";

type GatewayConfigSource = "authentication" | "acpProviders";

/**
 * Everything that the gateway routing gives Codex. A setting that `providers/set` changes belongs here: an unchanged
 * configuration, compared by {@link sameProviderConfig}, does not restart the app-server.
 */
export interface GatewayConfig {
    modelProvider: string;
    config: {
        name: string,
        base_url: string,
        http_headers: Record<string, string>,
        wire_api: WireApi
    };
    /** The models a `providers/set` gateway lists; `null` when it was not listed or the listing failed. */
    listedModels: GatewayModelIds | null;
    /**
     * The model list revision of `providers/set`, `_meta.jetbrains.air.modelList.revision`. It is not a part
     * of the routing: a new revision lists the same route again.
     */
    modelListRevision: number | null;
    /**
     * The model list of the listing (`x_air`), or `null` without one; see `docs/model-list.md`. Kept with the
     * routing, like `listedModels`: each model lookup maps it onto `model/list` (`modelListModels`), and a restarted
     * app-server's client takes it over without listing again.
     */
    modelList: ModelList | null;
    /**
     * A temp file with the model catalog for `modelList`: the bundled catalog of Codex plus the listed models. Codex
     * reads model settings only from such a file at startup (`-c model_catalog_json`), so a new path restarts the
     * app-server; see `hasModelCatalog`. `null` when the model list changes no catalog entry. Set by
     * `CodexAcpServer.setProvider` after `prepareProvider`, because it needs the Codex binary. The file is deleted
     * when the adapter exits.
     */
    modelCatalog: string | null;
}

type GatewayRoutingParams = {
    baseUrl: string;
    headers?: Record<string, string> | undefined;
    providerName?: string | undefined;
    apiType: acp.LlmProtocol;
};

/** The custom gateway routing for `params`, not yet listed. Throws `invalid_params` like {@link CodexAcpClient.setProvider}. */
function buildGatewayConfig(params: GatewayRoutingParams): GatewayConfig {
    const apiType = params.apiType;
    const wireApi = SUPPORTED_GATEWAY_PROTOCOLS[apiType];
    if (!wireApi) {
        throw RequestError.invalidParams(
            {apiType},
            `Unsupported provider apiType "${apiType}"; supported: ${Object.keys(SUPPORTED_GATEWAY_PROTOCOLS).join(", ")}`,
        );
    }
    if (typeof params.baseUrl !== "string" || params.baseUrl.trim().length === 0) {
        throw RequestError.invalidParams(undefined, "baseUrl must be a non-empty string");
    }
    const providerName = typeof params.providerName === "string" && params.providerName.trim().length > 0
        ? params.providerName
        : "User-provided gateway";
    const headers: Record<string, string> = {
        "X-Client-Feature-ID": "codex",
        ...params.headers,
    };
    return {
        modelProvider: CUSTOM_GATEWAY_PROVIDER_ID,
        config: {
            name: providerName,
            base_url: params.baseUrl,
            http_headers: headers,
            wire_api: wireApi,
        },
        listedModels: null,
        modelListRevision: null,
        modelList: null,
        modelCatalog: null,
    };
}

/**
 * Whether Codex gets the same provider config from both, compared by value with keys in any order.
 * The model listing is a result of the config, not a part of it.
 */
function sameProviderConfig(left: GatewayConfig, right: GatewayConfig): boolean {
    return left.modelProvider === right.modelProvider && isDeepStrictEqual(left.config, right.config);
}

function readMetaAdditionalRoots(meta?: Record<string, unknown> | null): string[] | undefined {
    const rawRoots = meta?.["additionalRoots"];
    if (!Array.isArray(rawRoots)) {
        return undefined;
    }

    return uniqueStrings(rawRoots
        .filter((value): value is string => typeof value === "string")
        .map(value => value.trim())
        .filter(value => value.length > 0));
}

function readAdditionalDirectories(cwd: string, additionalDirectories?: string[],  meta?: Record<string, unknown> | null): string[] {
    const rawDirectories = additionalDirectories ?? readMetaAdditionalRoots(meta);
    if (!rawDirectories) {
        return [];
    }

    const directories: string[] = [];
    const seen = new Set<string>([cwd]);
    for (const directory of rawDirectories) {
        if (typeof directory !== "string") {
            throw RequestError.invalidParams(undefined, "additionalDirectories entries must be strings");
        }
        if (directory.length === 0) {
            throw RequestError.invalidParams(undefined, "additionalDirectories entries must not be empty");
        }
        if (!isAbsoluteProtocolPath(directory)) {
            throw RequestError.invalidParams(undefined, "additionalDirectories entries must be absolute paths");
        }
        if (!seen.has(directory)) {
            seen.add(directory);
            directories.push(directory);
        }
    }

    return directories;
}

function mergeSandboxWorkspaceWriteRoots(config: JsonObject, roots: string[]): JsonObject {
    if (roots.length === 0) {
        return config;
    }

    const existingSandboxConfig = isJsonObject(config["sandbox_workspace_write"])
        ? config["sandbox_workspace_write"]
        : {};
    const existingWritableRoots = Array.isArray(existingSandboxConfig["writable_roots"])
        ? existingSandboxConfig["writable_roots"].filter((value): value is string => typeof value === "string")
        : [];

    return {
        ...config,
        sandbox_workspace_write: {
            ...existingSandboxConfig,
            writable_roots: uniqueStrings([...existingWritableRoots, ...roots]),
        },
    };
}

/** Keep turn-diff path resolution deterministic; cwd-relative paths are experimental in Codex 0.154. */
function forceGitRootTurnDiffPaths(config: JsonObject): JsonObject {
    const features = isJsonObject(config["features"]) ? config["features"] : {};
    return {
        ...config,
        features: {
            ...features,
            cwd_relative_turn_diffs: false,
        },
    };
}

function addAdditionalDirectoriesToSandboxPolicy(
    sandboxPolicy: SandboxPolicy,
    additionalDirectories: string[]
): SandboxPolicy {
    if (additionalDirectories.length === 0 || sandboxPolicy.type !== "workspaceWrite") {
        return sandboxPolicy;
    }

    return {
        ...sandboxPolicy,
        writableRoots: uniqueStrings([...sandboxPolicy.writableRoots, ...additionalDirectories]),
    };
}

function uniqueStrings(values: string[]): string[] {
    return Array.from(new Set(values));
}

function arraysEqual(left: string[], right: string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    return left.every((value, index) => value === right[index]);
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function gatewayApiTypeFromConfig(gatewayConfig: GatewayConfig): acp.LlmProtocol {
    const wireApi = gatewayConfig.config.wire_api;
    const match = Object.entries(SUPPORTED_GATEWAY_PROTOCOLS).find(([, wire]) => wire === wireApi);
    return match?.[0] ?? "openai";
}

function mergeGatewayConfig(config: JsonObject, gatewayConfig: GatewayConfig | null): JsonObject {
    if (gatewayConfig !== null) {
        const newConfig = {...config};
        if (!newConfig["model_providers"] || typeof newConfig["model_providers"] !== 'object') {
            newConfig["model_providers"] = {};
        } else {
            newConfig["model_providers"] = {...newConfig["model_providers"] as JsonObject};
        }

        newConfig["model_providers"][gatewayConfig.modelProvider] = gatewayConfig.config;
        return boundGatewayConnectionRetries(newConfig);
    } else {
        return config;
    }
}

const UNBOUNDED_CONNECTION_RETRIES_FEATURE = "unbounded_connection_retries";

/**
 * Codex retries a refused connection without a limit ("Reconnecting... waiting for network"), so a prompt to a gateway
 * that is gone never ends. The client runs the gateway, so the turn uses the bounded retries and then fails instead.
 * Set per thread: the `features` table of the thread config replaces a `-c features.*` app-server override.
 * `null` when the session config sets the feature itself.
 */
function gatewayConnectionRetryFeatures(config: JsonObject): JsonObject | null {
    const features = isJsonObject(config["features"]) ? config["features"] : {};
    if (UNBOUNDED_CONNECTION_RETRIES_FEATURE in features
        || `features.${UNBOUNDED_CONNECTION_RETRIES_FEATURE}` in config) {
        return null;
    }
    return {[UNBOUNDED_CONNECTION_RETRIES_FEATURE]: false};
}

function boundGatewayConnectionRetries(config: JsonObject): JsonObject {
    const retryFeatures = gatewayConnectionRetryFeatures(config);
    if (retryFeatures === null) return config;
    const features = isJsonObject(config["features"]) ? config["features"] : {};
    return {...config, features: {...features, ...retryFeatures}};
}

/** The default model of `models`, else the first one, with `effort` when it offers it; `null` without models. */
function defaultModelId(models: Model[], effort: ReasoningEffort | null): ModelId | null {
    const model = models.find(m => m.isDefault) ?? models[0];
    return model === undefined ? null : modelIdWithEffort(model, effort);
}

/** The model with `effort` when the model offers it, else with its default effort. */
function modelIdWithEffort(model: Model, effort: ReasoningEffort | null): ModelId {
    return ModelId.create(model.id,
        findSupportedEffort(model.supportedReasoningEfforts, effort ?? undefined) ?? model.defaultReasoningEffort);
}

/**
 * The provider that threads get (the gateway, the launch option, or `model_provider` of the session config) as
 * app-server overrides. Codex accepts input only for threads of the provider that its app-server started with, and the
 * `-c` overrides set it for that process alone, without a write to the user's `config.toml`. Header values go in
 * environment variables, through `env_http_headers`, so that a gateway key is not in the process arguments.
 * The model catalog of the model list goes in `model_catalog_json`, see {@link GatewayConfig.modelCatalog}. Codex
 * reads it only at startup, so a new catalog restarts the app-server.
 */
export function providerStartupConfig(
    modelProvider: string | null,
    config: JsonObject,
    gatewayConfig: GatewayConfig | null,
): ProviderStartupConfig {
    const configuredProvider = typeof config["model_provider"] === "string" ? config["model_provider"] : null;
    const effectiveProvider = gatewayConfig?.modelProvider ?? modelProvider ?? configuredProvider;
    if (effectiveProvider === null) return NO_PROVIDER_STARTUP_CONFIG;

    const args = [
        ...configOverride("model_provider", effectiveProvider),
        ...(gatewayConfig?.modelCatalog ? configOverride("model_catalog_json", gatewayConfig.modelCatalog) : []),
    ];
    const providers = mergeGatewayConfig(config, gatewayConfig)["model_providers"];
    const providerDefinition = isJsonObject(providers) ? providers[effectiveProvider] : undefined;
    // Without a definition here, the provider is a built-in one or comes from the user's Codex config.
    if (!isJsonObject(providerDefinition)) return {args, env: {}};

    const {http_headers: headers, ...provider} = providerDefinition;
    const env: Record<string, string> = {};
    const envHeaders: JsonObject = isJsonObject(provider["env_http_headers"]) ? {...provider["env_http_headers"]} : {};
    if (isJsonObject(headers)) {
        for (const [name, value] of Object.entries(headers)) {
            if (typeof value !== "string") continue;
            const variable = `CODEX_ACP_PROVIDER_HEADER_${Object.keys(env).length}`;
            env[variable] = value;
            envHeaders[name] = variable;
        }
    }
    if (Object.keys(envHeaders).length > 0) provider["env_http_headers"] = envHeaders;

    return {args: [...args, ...configOverride(`model_providers.${effectiveProvider}`, provider)], env};
}

async function* noItems<T>(): AsyncGenerator<T[]> {}

async function* oneItemPage<T>(items: T[]): AsyncGenerator<T[]> {
    if (items.length > 0) yield items;
}

function legacyHistoryEntries(turns: Turn[]): AsyncIterable<ThreadItemEntry[]> {
    return oneItemPage(turns.flatMap(turn => turn.items.map(item => ({
        item, turnId: turn.id, startedAtMs: null, completedAtMs: null,
    }))));
}

/** Codex writes the assistant result immediately after the review exit, sometimes on the next page. Older rollouts have only the exit. */
export async function* withoutDuplicateReviewText<T extends ThreadItemEntry | RecordedSubagentEntry>(
    pages: AsyncIterable<T[]>,
): AsyncGenerator<T[]> {
    let pending: {
        entry: T;
        turnId: string | undefined;
        item: Extract<ThreadItem, {type: "exitedReviewMode"}>;
    } | null = null;
    for await (const page of pages) {
        const entries: T[] = [];
        for (const entry of page) {
            if (pending !== null) {
                const paired = "item" in entry && entry.turnId === pending.turnId
                    && entry.item.type === "agentMessage" && (!("completed" in entry) || entry.completed)
                    && replacesReviewText(pending.item.review, entry.item.text);
                entries.push(paired ? {...pending.entry, item: {...pending.item, review: ""}} : pending.entry);
                pending = null;
            }
            if ("item" in entry && entry.item.type === "exitedReviewMode" && entry.item.review.trim()) {
                pending = {entry, turnId: entry.turnId, item: entry.item};
            } else {
                entries.push(entry);
            }
        }
        if (entries.length > 0) yield entries;
    }
    if (pending !== null) yield [pending.entry];
}

function replacesReviewText(review: string, message: string): boolean {
    const findings = review.trim();
    const text = message.trim();
    // Interrupted reviews pair Codex's empty-result placeholder with an assistant message explaining the interruption.
    return text.length > 0 && (text === findings || findings === "Reviewer failed to output a response.");
}

async function* turnItemsForReplay(pages: AsyncIterable<ThreadItemEntry[]>): AsyncGenerator<ThreadItem[]> {
    for await (const entries of withoutDuplicateReviewText(pages)) yield entries.map(entry => entry.item);
}

async function* legacySubagentItems(client: CodexAppServerClient, threadId: string): AsyncGenerator<RecordedSubagentEntry[]> {
    const {thread} = await client.threadRead({threadId, includeTurns: true});
    if (thread.id !== threadId) throw new Error("Subagent history names a different thread");
    yield thread.turns.flatMap(turn => turn.items.map(item => ({
        item, turnId: turn.id, completed: recordedItemCompleted(item, turn.status !== "inProgress"),
    })));
    const turn = thread.turns.at(-1);
    if (turn) yield [{turn}];
}

async function* paginatedSubagentItems(client: CodexAppServerClient, threadId: string, requireOutcome: boolean): AsyncGenerator<RecordedSubagentEntry[]> {
    for await (const page of client.threadItemEntryPages(threadId)) {
        yield page.map(({item, turnId, completedAtMs}) => ({
            item, turnId, completed: recordedItemCompleted(item, completedAtMs !== null),
        }));
    }
    try {
        const {data} = await client.threadTurnsList({threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded"});
        if (data[0]) yield [{turn: data[0]}];
    } catch (error) {
        if (requireOutcome) throw error;
        logger.error(`Failed to read recorded outcome for subagent ${threadId}`, error);
        yield [{turn: null}];
    }
}

function recordedItemCompleted(item: ThreadItem, completed: boolean): boolean {
    switch (item.type) {
        case "commandExecution":
        case "fileChange":
        case "mcpToolCall":
        case "dynamicToolCall":
        case "collabAgentToolCall":
            return item.status !== "inProgress";
        default:
            // Open-ended provider strings (for example image generation status) are not completion flags.
            return completed;
    }
}

/**
 * Whether a turn can still run: it has no end time, and its status is not `completed` or
 * `failed`. A Codex process that has not loaded the thread shows a running turn of another
 * process as `interrupted` with no end time. A turn that a crash ended looks the same, so an
 * `interrupted` turn with no end time counts as open.
 */
function isTurnOpen(turn: Pick<Turn, "status" | "completedAt">): boolean {
    return turn.completedAt === null && turn.status !== "completed" && turn.status !== "failed";
}
