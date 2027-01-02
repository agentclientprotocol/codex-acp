import type {
    ServerNotification
} from "./app-server";
import type {
    SessionFailure,
    SessionFailureAction,
    SessionFailureCategory,
    SessionState,
} from "./CodexAcpServer";
import {type Error as AcpError, type PlanEntry, RequestError} from "@agentclientprotocol/sdk/unstable";
import {ACPSessionConnection, type AcpClientConnection, type UpdateSessionEvent} from "./ACPSessionConnection";
import {type AccountQuota, isQuotaExceeded, QuotaExceededError} from "./AccountQuota";
import {normalizeSessionTitle} from "./SessionTitle";
import type {
    AccountRateLimitsUpdatedNotification,
    AgentMessageDeltaNotification,
    CodexErrorInfo,
    ConfigWarningNotification,
    DeprecationNoticeNotification,
    ErrorNotification,
    HookCompletedNotification,
    HookEventName,
    ItemCompletedNotification,
    ItemStartedNotification,
    ThreadItem,
    ModelReroutedNotification,
    ReasoningSummaryPartAddedNotification,
    ReasoningSummaryTextDeltaNotification,
    ReasoningTextDeltaNotification,
    ThreadGoalClearedNotification,
    ThreadGoalUpdatedNotification,
    TokenUsageBreakdown,
    Turn,
    TurnDiffUpdatedNotification,
    TurnPlanUpdatedNotification,
    WarningNotification
} from "./app-server/v2";
import {ThreadTokenUsage, toAcpUsage, toTokenCount, ZERO_TOKEN_COUNT} from "./TokenCount";
import { stripShellPrefix } from "./CommandUtils";
import {AcpToolCallRenderer} from "./tool-calls/AcpToolCallRenderer";
import {commandUsesTerminal} from "./tool-calls/reporters/CommandReporter";
import {CompactionReporter} from "./tool-calls/reporters/CompactionReporter";
import {DynamicToolReporter} from "./tool-calls/reporters/DynamicToolReporter";
import {FileChangeReporter} from "./tool-calls/reporters/FileChangeReporter";
import {AgentMessageTextStream, renderAgentMessageText} from "./agent-message-text/AgentMessageText";
import {CodexItemStreamState} from "./CodexItemStreamState";
import {PLAIN_TOOL_CALL_ITEM_TYPES} from "./CodexSessionToolCalls";
import {ImageGenerationReporter} from "./tool-calls/reporters/ImageGenerationReporter";
import {ImageViewReporter} from "./tool-calls/reporters/ImageViewReporter";
import {McpToolReporter} from "./tool-calls/reporters/McpToolReporter";
import {SleepReporter} from "./tool-calls/reporters/SleepReporter";
import {WebSearchReporter} from "./tool-calls/reporters/WebSearchReporter";
import {CodexPlanStream, structuredPlanUpdate} from "./CodexPlanStream";
import {isWorkspaceRoutingUnavailableMessage} from "./CodexThreadErrors";
import {
    createMessagePhaseMeta,
    createAgentTextMessageChunk,
    createAgentTextThoughtChunk,
} from "./ContentChunks";
import {goalSessionInfoUpdate, sameThreadGoalSnapshot, toThreadGoalSnapshot} from "./ThreadGoalSnapshot";
import {logger} from "./Logger";
import {recordOrNull} from "./permissions/json";
import {
    AIR_EXTENSION_VERSION,
    AIR_EXTENSION_VERSION_KEY,
    AIR_META_KEY,
    AIR_SESSION_FAILURE_KEY,
    JETBRAINS_META_KEY,
    withAirMetadata,
} from "./AirExtension";
import type {SubagentEventRouter} from "./subagents/SubagentEventRouter";
import {StandardSubagentEventRouter} from "./subagents/StandardSubagentEventRouter";
import {CodexSubagentEventRouter} from "./subagents/CodexSubagentEventRouter";
import type {SubagentState} from "./subagents/AcpSubagents";
import {updateRateLimits} from "./RateLimitsMap";
import {AGENT_FILE_CHANGE_REPORT_MAX_DIFF_BYTES} from "./AgentFileChangeReport";
import {createSessionNotice} from "./SessionNotice";
import {isStaleAutomaticTitleEcho} from "./SessionIndexTitles";
import {readableServiceErrorMessage, userFacingFailureMessage} from "./ServiceErrorMessage";

export { stripShellPrefix };

export type CompletedPlan = {
    itemId: string;
    text: string;
};

type CodexFailureKind =
    | "transport_lost" | "auth_required" | "rate_limited" | "quota_exhausted" | "overloaded"
    | "context_exhausted" | "budget_exhausted" | "policy_denied" | "bad_request"
    | "provider_error" | "internal_error";

type SessionFailurePolicy = {
    category: SessionFailureCategory;
    actions: SessionFailureAction[];
};

const MAX_SESSION_FAILURE_TITLE_LENGTH = 240;

const SESSION_FAILURE_POLICY: Record<CodexFailureKind, SessionFailurePolicy> = {
    transport_lost: {
        category: "connection",
        actions: ["retry", "new_session"],
    },
    auth_required: {
        category: "access",
        actions: ["login"],
    },
    rate_limited: {
        category: "limit",
        actions: ["retry"],
    },
    quota_exhausted: {
        category: "limit",
        actions: [],
    },
    overloaded: {
        category: "service",
        actions: ["retry"],
    },
    context_exhausted: {
        category: "limit",
        actions: ["new_session"],
    },
    budget_exhausted: {
        category: "limit",
        actions: ["new_session"],
    },
    policy_denied: {
        category: "request",
        actions: [],
    },
    bad_request: {
        category: "request", actions: [],
    },
    provider_error: {
        category: "service",
        actions: ["retry"],
    },
    internal_error: {
        category: "service",
        actions: ["retry", "new_session"],
    },
};

/**
 * Records sharing an id form one logical banner whose revisions must increase; a new id restarts at 1.
 */
function nextSessionFailureRevision(previous: SessionFailure | undefined, id: string): number {
    return previous?.id === id ? previous.revision + 1 : 1;
}

type StringCodexErrorInfo = Extract<CodexErrorInfo, string>;
type StructuredCodexErrorInfo = Exclude<CodexErrorInfo, string>;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type StructuredCodexErrorKind = KeysOfUnion<StructuredCodexErrorInfo>;

/**
 * Known error codes map to ACP categories; extensible upstream codes fall back to provider_error.
 */
const STRING_CODEX_ERROR_CATEGORIES: Partial<Record<StringCodexErrorInfo, CodexFailureKind>> = {
    contextWindowExceeded: "context_exhausted",
    sessionBudgetExceeded: "budget_exhausted",
    usageLimitExceeded: "quota_exhausted",
    apiKeySpendLimitExceeded: "quota_exhausted",
    projectSpendLimitExceeded: "quota_exhausted",
    organizationSpendLimitExceeded: "quota_exhausted",
    rateLimitExceeded: "rate_limited",
    flexUnavailable: "provider_error",
    serverOverloaded: "overloaded",
    modelNotFound: "provider_error",
    cyberPolicy: "policy_denied",
    misalignmentPolicyViolation: "policy_denied",
    tooManyDenials: "provider_error",
    internalServerError: "internal_error",
    unauthorized: "auth_required",
    badRequest: "bad_request",
    threadRollbackFailed: "provider_error",
    sandboxError: "provider_error",
    other: "provider_error",
} satisfies Record<StringCodexErrorInfo, CodexFailureKind>;

const STRUCTURED_CODEX_ERROR_CATEGORIES: Partial<Record<StructuredCodexErrorKind, CodexFailureKind>> = {
    httpConnectionFailed: "transport_lost",
    responseStreamConnectionFailed: "transport_lost",
    responseStreamDisconnected: "transport_lost",
    responseTooManyFailedAttempts: "transport_lost",
    activeTurnNotSteerable: "provider_error",
} satisfies Record<StructuredCodexErrorKind, CodexFailureKind>;

/** Prompt failures whose text the client has already received as an agent message. */
const failuresShownAsMessages = new WeakSet<RequestError>();

/** Whether a prompt failure's text has already been sent to the client as an agent message. */
export function failureWasShownAsMessage(error: unknown): boolean {
    return error instanceof RequestError && failuresShownAsMessages.has(error);
}

/** What a hook of the event blocks, for the title of its notice. */
function hookBlockTarget(eventName: HookEventName): string {
    switch (eventName) {
        case "userPromptSubmit":
            return "the prompt";
        case "preToolUse":
        case "permissionRequest":
            return "the tool call";
        case "postToolUse":
            return "the tool result";
        case "preModelRequest":
            return "the model request";
        case "preCompact":
            return "the compaction";
        case "subagentStart":
            return "the subagent";
        case "postModelRequest":
        case "postCompact":
        case "sessionStart":
        case "sessionEnd":
        case "subagentStop":
        case "stop":
        case "interrupt":
            return "the request";
    }
}

/**
 * Numbers failure and advisory ids for the adapter process. Each prompt gets its own event handler, so the counter
 * must outlive a handler: otherwise the first advisory of every prompt gets the same id and revision.
 */
export class SessionFailureIds {
    private next = 1;

    constructor(private readonly epoch: string) {}

    allocate(): string {
        return `${this.epoch}:${this.next++}`;
    }
}

export class CodexEventHandler {

    private readonly sessionState: SessionState;
    private readonly supportsTypedSessionFailures: boolean;
    private readonly sessionFailureIds: SessionFailureIds;
    private readonly pendingErrors: ErrorNotification[] = [];
    private readonly failuresById = new Map<string, SessionFailure>();
    private readonly activeFailureIdByScope = new Map<string, string>();
    private readonly failureTurnIdById = new Map<string, string | undefined>();
    private readonly allocatedFailureScopes = new Set<string>();
    private lastSessionNotice: {key: string; failure: SessionFailure} | undefined;
    private failure: RequestError | null = null;
    private terminalTurnError: ErrorNotification | null = null;
    private completedPlan: CompletedPlan | null = null;
    private readonly session: ACPSessionConnection;
    private readonly renderer: AcpToolCallRenderer;
    private readonly itemStreams = new CodexItemStreamState();
    private readonly plans: CodexPlanStream;
    private disposed = false;
    private readonly turnDiffs = new Map<string, string>();
    private readonly oversizedTurnDiffs = new Set<string>();
    /** Latest diff of each subagent turn, keyed by child thread and turn; `null` marks an oversized diff. */
    private readonly childTurnDiffs = new Map<string, {rootTurnId: string; diff: string | null}>();
    /** The last root turn that ended, for subagent turns that outlive it. */
    private latestRootTurnId: string | null = null;
    private readonly collectTurnDiffs: boolean;
    private readonly subagents: SubagentEventRouter;

    constructor(
        connection: AcpClientConnection,
        sessionState: SessionState,
        supportsTypedSessionFailures: boolean,
        sessionFailureIds: SessionFailureIds,
        subagents: SubagentEventRouter,
        collectTurnDiffs: boolean,
        private readonly supportsCompaction: boolean,
        private readonly supportsNotices: boolean,
        private readonly accountQuota?: AccountQuota,
    ) {
        this.sessionState = sessionState;
        this.supportsTypedSessionFailures = supportsTypedSessionFailures;
        this.sessionFailureIds = sessionFailureIds;
        this.session = new ACPSessionConnection(connection, sessionState.sessionId);
        this.renderer = new AcpToolCallRenderer(sessionState.clientCapabilities);
        this.plans = new CodexPlanStream(this.session, sessionState.clientCapabilities);
        this.subagents = subagents;
        this.collectTurnDiffs = collectTurnDiffs;
        if (sessionState.sessionFailure !== undefined) {
            this.failuresById.set(sessionState.sessionFailure.id, sessionState.sessionFailure);
        }
    }

    private turnError(turn: Turn): Turn["error"] {
        return turn.error ?? (this.terminalTurnError?.turnId === turn.id ? this.terminalTurnError.error : null);
    }

    /** Runtime outcomes, not AIR capability negotiation, determine standard v2 failures. */
    getTurnFailure(turn: Turn): AcpError | null {
        if (turn.status !== "failed") return null;
        const error = this.turnError(turn);
        if (this.isAuthenticationRequiredError(error?.codexErrorInfo ?? null)) {
            return {code: -32000, message: "Authentication required"};
        }
        if (error && isQuotaExceeded(error.codexErrorInfo)) return this.quotaError(error).toAcpError();
        return {code: -32603, message: readableServiceErrorMessage(error?.message ?? "Codex turn failed.")};
    }

    private quotaError(error: ErrorNotification["error"], meta?: Record<string, unknown> | null): QuotaExceededError {
        const data = this.accountQuota?.exceededData(error.codexErrorInfo, this.sessionState.currentModelId);
        return new QuotaExceededError(error.message, data, meta);
    }

    // V2 reports background failures too. V1 records only the active turn's error in createErrorEvent.
    private recordV2TurnError(notification: ServerNotification): void {
        if (this.session.protocolVersion === 2 && notification.method === "error"
            && notification.params.threadId === this.sessionState.sessionId && !notification.params.willRetry) {
            this.terminalTurnError = notification.params;
        }
    }

    /** The root turn's diff followed by the diffs of the subagent turns that ran during it. */
    getTurnDiff(turnId: string): string {
        const diffs = [this.turnDiffs.get(turnId) ?? ""];
        for (const child of this.childTurnDiffs.values()) {
            if (child.rootTurnId === turnId && child.diff !== null) diffs.push(child.diff);
        }
        return diffs
            .filter(diff => diff.trim() !== "")
            .reduce((all, diff) => all === "" || all.endsWith("\n") ? all + diff : `${all}\n${diff}`, "");
    }

    isTurnDiffOversized(turnId: string): boolean {
        return this.oversizedTurnDiffs.has(turnId)
            || [...this.childTurnDiffs.values()].some(child => child.rootTurnId === turnId && child.diff === null);
    }

    getTerminalSessionFailureMeta(
        turnId: string | null,
        allowUnattributed = false,
    ): Record<string, unknown> | null {
        const failure = this.sessionState.sessionFailure;
        if (!this.supportsTypedSessionFailures
            || failure === undefined
            || (this.failureTurnIdById.get(failure.id) === undefined
                ? !allowUnattributed
                : turnId === null || this.failureTurnIdById.get(failure.id) !== turnId)) {
            return null;
        }
        return this.createSessionFailureMeta(failure);
    }

    /** Records a prompt failure that Codex did not report as a turn error, titled by {@link userFacingFailureMessage}. */
    recordSyntheticTerminalFailure(kind: "transport_lost" | "internal_error", turnId: string | null, error: unknown): void {
        this.recordSessionFailure(kind, turnId ?? undefined, "error", userFacingFailureMessage(error));
    }

    /**
     * Handles notifications after the prompt-local handler has been disposed. The app-server subscription
     * remains installed until the ACP session closes, so terminal errors need a durable session-level path
     * instead of entering a turn buffer that will never be flushed.
     */
    async handleSessionScopedNotification(notification: ServerNotification): Promise<void> {
        if (notification.method !== "error" || !this.supportsTypedSessionFailures
            || (this.subagents instanceof StandardSubagentEventRouter && notification.params.threadId !== this.sessionState.sessionId)) {
            return this.handleNotification(notification);
        }
        this.recordV2TurnError(notification);
        await this.finishCompactionsForNotification(notification);
        const {error, turnId, willRetry} = notification.params;
        if (this.isAuthenticationRequiredError(error.codexErrorInfo)) return;
        const failure = willRetry
            ? this.recordRetryWarning(notification.params, false)
            : this.recordTypedSessionFailure(turnId, error, false);
        await this.publishUpdate(this.createSessionFailureUpdate(failure));
    }

    async flushPendingErrors(): Promise<void> {
        if (this.sessionState.currentTurnId === null || this.pendingErrors.length === 0) {
            return;
        }
        const errors = this.pendingErrors.splice(0);
        for (const error of errors) {
            const update = await this.createErrorEvent(error);
            if (update) {
                await this.publishUpdate(update);
            }
        }
    }

    async flushPendingErrorsAsSessionScoped(): Promise<void> {
        if (!this.supportsTypedSessionFailures || this.pendingErrors.length === 0) {
            return;
        }
        const errors = this.pendingErrors.splice(0);
        for (const error of errors) {
            await this.handleSessionScopedNotification({method: "error", params: error});
        }
    }

    async clearSessionFailure(): Promise<void> {
        const failure = this.sessionState.sessionFailure;
        delete this.sessionState.sessionFailure;
        if (!failure || this.session.protocolVersion !== 2) return;
        await this.session.patchSessionMetadata(metadata => {
            const jetbrains = recordOrNull(metadata[JETBRAINS_META_KEY]);
            const air = recordOrNull(jetbrains?.[AIR_META_KEY]);
            const published = recordOrNull(air?.[AIR_SESSION_FAILURE_KEY]);
            if (!air || published?.["id"] !== failure.id || published?.["revision"] !== failure.revision) return null;
            const {[AIR_SESSION_FAILURE_KEY]: _failure, ...currentAir} = air;
            return {[JETBRAINS_META_KEY]: {...jetbrains, [AIR_META_KEY]: currentAir}};
        });
    }

    async completeSuccessfulTurn(turnId: string | null): Promise<void> {
        this.lastSessionNotice = undefined;
        if (!this.supportsTypedSessionFailures || turnId === null) return;
        const active = this.sessionState.sessionFailure;
        if (active?.id !== this.activeFailureIdByScope.get(turnId) || active?.severity !== "warning") return;
        this.activeFailureIdByScope.delete(turnId);
        await this.clearSessionFailure();
    }

    /** Resolve the request after notifications have drained, so a generic error cannot mask auth or quota. */
    finishPromptTurn(turn?: Turn): RequestError | null {
        const failed = turn?.status === "failed";
        const error = failed ? turn.error : null;
        if (error && this.isAuthenticationRequiredError(error.codexErrorInfo)) return RequestError.authRequired();
        if (!turn || this.failure) return this.failure;

        const v1 = this.session.protocolVersion === 1;
        if (error && isQuotaExceeded(error.codexErrorInfo) && (v1 || !this.supportsTypedSessionFailures)) {
            if (this.supportsTypedSessionFailures) this.recordTypedSessionFailure(turn.id, error);
            return this.quotaError(error, this.getTerminalSessionFailureMeta(turn.id));
        }
        if (!this.supportsTypedSessionFailures) {
            if (!v1 || (!failed && this.terminalTurnError?.turnId !== turn.id)) return null;
            const codexErrorInfo = this.safeErrorInfo(this.turnError(turn)?.codexErrorInfo ?? null);
            return RequestError.internalError({message: "Codex turn failed.", ...(codexErrorInfo && {codexErrorInfo})});
        }
        const activeFailure = this.sessionState.sessionFailure;
        if (failed && (activeFailure?.severity !== "error" || this.failureTurnIdById.get(activeFailure.id) !== turn.id)) {
            this.recordTypedSessionFailure(turn.id, error);
        }
        return null;
    }

    takeCompletedPlan(): CompletedPlan | null {
        const plan = this.completedPlan;
        this.completedPlan = null;
        return plan;
    }

    async handleNotification(notification: ServerNotification) {
        const commandCompleted = notification.method === "item/completed" && notification.params.item.type === "commandExecution";
        if (commandCompleted || notification.method === "item/commandExecution/outputDelta"
            || notification.method === "item/commandExecution/terminalInteraction") {
            const {threadId, turnId} = notification.params;
            const itemId = notification.method === "item/completed" ? notification.params.item.id : notification.params.itemId;
            if (this.sessionState.asyncTasks.isStoppedCommand(threadId, turnId, itemId, commandCompleted)
                && !this.openToolCalls(threadId).isOpen(itemId, turnId)) return;
        }
        const threadId = (notification.params as {threadId?: unknown}).threadId;
        if (this.subagents instanceof StandardSubagentEventRouter && this.subagents.isRetired()
            && typeof threadId === "string" && threadId !== this.sessionState.sessionId) return;
        this.recordV2TurnError(notification);
        // Before subagent routing, which drops updates of ended children and of spawns that never materialized.
        if (notification.method === "turn/diff/updated" && notification.params.threadId !== this.sessionState.sessionId) {
            this.recordChildTurnDiff(notification.params);
        }
        if (this.subagents instanceof StandardSubagentEventRouter && !await this.subagents.prepareNotification(notification)) {
            for (const event of this.subagents.takeBufferedNotifications()) await this.handleNotification(event);
            return;
        }
        if (notification.method === "item/started" && !NON_MODEL_OUTPUT_ITEM_TYPES.has(notification.params.item.type)) {
            this.threadTokenUsage(notification.params.threadId)?.observeModelOutput();
        }
        await this.flushPendingErrors();
        await this.reportCompactionUsage(notification);
        await this.finishCompactionsForNotification(notification);
        const closingChildren = this.subagents.closingChildSessions(notification);
        for (const child of closingChildren) {
            // Discover processes that outlived the child turn before finalizing its foreground tools.
            await this.sessionState.asyncTasks.reconcile(child.threadId, child.sessionId);
            if (this.subagents instanceof StandardSubagentEventRouter) {
                const turnId = notification.method === "turn/completed" ? notification.params.turn.id : undefined;
                for (const update of this.subagents.openToolCalls(child.threadId)?.finishOutstanding(
                    turnId, id => this.session.forSession(child.sessionId).hasBackgroundItem({type: "terminal", terminalId: id}),
                ) ?? []) {
                    await this.session.update(update, child.sessionId);
                }
            }
            await this.finishOutstandingCompactions(
                child.state === "cancelled" ? "cancelled" : "failed",
                child.sessionId,
            );
        }
        const handledBySubagents = await this.subagents.handle(notification);
        for (const buffered of this.subagents.takeBufferedNotifications()) {
            await this.handleNotification(buffered);
        }
        const ignoredBySubagents = !handledBySubagents && this.subagents.shouldIgnore(notification);
        let updateEvent: UpdateSessionEvent | null | undefined;
        if (!handledBySubagents
            && !ignoredBySubagents
            && notification.method === "item/started"
            && notification.params.item.type === "commandExecution") {
            updateEvent = await this.createUpdateEvent(notification);
        }
        const finishTerminal = this.session.protocolVersion === 2 && commandCompleted;
        if (!handledBySubagents && !finishTerminal) {
            await this.sessionState.asyncTasks.handleNotification(
                notification,
                this.subagents.notificationSessionId(notification),
                toolCallTitle(updateEvent),
            );
        }
        if (handledBySubagents) {
            if (notification.method === "item/completed") {
                await this.sessionState.asyncTasks.handleNotification(notification, this.subagents.notificationSessionId(notification));
            }
            return;
        }
        if (ignoredBySubagents) return;
        if (updateEvent === undefined) updateEvent = await this.createUpdateEvent(notification);
        if (updateEvent) {
            await this.publishUpdate(updateEvent, this.subagents.notificationSessionId(notification));
        }
        if (finishTerminal) {
            await this.sessionState.asyncTasks.handleNotification(notification, this.subagents.notificationSessionId(notification));
        }
    }

    async waitForNativeSubagentSession(childThreadId: string): Promise<string | null> {
        return await this.subagents.waitForMaterializedSession(childThreadId);
    }

    async waitForNativeSubagents(signal: AbortSignal): Promise<void> {
        if (await this.subagents.wait(signal) === "timed_out") {
            await this.finishOutstandingNativeSubagents("failed");
        }
    }

    async finishOutstandingNativeSubagents(state: SubagentState): Promise<void> {
        const background = this.subagents instanceof CodexSubagentEventRouter
            ? this.subagents.backgroundSessionIds() : undefined;
        await this.finishOutstandingCompactions(state === "cancelled" ? "cancelled" : "failed", undefined, background);
        await this.subagents.finishOutstanding(state, "foreground");
    }

    async finishOutstandingCompactions(
        status: "failed" | "cancelled",
        sessionId?: string,
        excluded?: ReadonlySet<string>,
    ): Promise<void> {
        if (!this.supportsCompaction) return;
        for (const {sessionId: targetSessionId, update} of this.sessionState.compactions.finishOutstanding(status, sessionId, excluded)) {
            await this.session.update(update, targetSessionId);
        }
    }

    private async finishCompactionsForNotification(notification: ServerNotification): Promise<void> {
        if (!this.supportsCompaction) return;
        let updates: UpdateSessionEvent[];
        const sessionId = this.subagents.notificationSessionId(notification);
        if (notification.method === "turn/completed") {
            const turn = notification.params.turn;
            if (turn.status === "inProgress") return;
            updates = this.sessionState.compactions.finishTurn(
                sessionId,
                turn.id,
                turn.status === "interrupted" ? "cancelled" : "failed",
                turn.error?.message ?? "Codex ended the turn before compaction completed.",
            );
        } else if (notification.method === "error" && !notification.params.willRetry) {
            updates = this.sessionState.compactions.finishTurn(
                sessionId,
                notification.params.turnId,
                "failed",
                notification.params.error.message,
            );
        } else {
            return;
        }
        for (const update of updates) await this.session.update(update, sessionId);
    }

    async flushPendingPlanUpdates(): Promise<void> {
        await this.plans.flush();
    }

    async dispose(): Promise<void> {
        if (this.disposed) return;
        await this.plans.dispose();
        if (this.pendingErrors.length > 0) {
            logger.log("Discarding app-server errors that arrived before a turn started", {
                sessionId: this.sessionState.sessionId,
                count: this.pendingErrors.length,
                turnIds: this.pendingErrors.map(error => error.turnId),
            });
            this.pendingErrors.splice(0);
        }
        this.disposed = true;
        this.turnDiffs.clear();
        this.oversizedTurnDiffs.clear();
        this.childTurnDiffs.clear();
    }

    /** Subagent threads report their own turn diffs; the root turn's file-change report must include them. */
    private recordChildTurnDiff(params: TurnDiffUpdatedNotification): void {
        if (this.disposed || !this.collectTurnDiffs) return;
        if (this.subagents instanceof CodexSubagentEventRouter && this.subagents.isBackgroundThread(params.threadId)) return;
        const key = `${params.threadId}\n${params.turnId}`;
        // A child turn stays with the root turn it started under, even if its diff updates arrive later.
        const rootTurnId = this.childTurnDiffs.get(key)?.rootTurnId
            ?? this.sessionState.currentTurnId
            ?? this.latestRootTurnId;
        if (rootTurnId === null) return;
        const oversized = Buffer.byteLength(params.diff, "utf8") > AGENT_FILE_CHANGE_REPORT_MAX_DIFF_BYTES;
        this.childTurnDiffs.set(key, {rootTurnId, diff: oversized ? null : params.diff});
    }

    private async createUpdateEvent(notification: ServerNotification): Promise<UpdateSessionEvent | null> {
        /*
        TODO split UpdateSessionEvent to improve completion
        createUpdateEvent({
            sessionUpdate: "" , <- completion of UpdateSessionEvent["sessionUpdate"]
            params: {}, <- quickfix to generate required fields (rest of)
        });
         */
        switch (notification.method) {
            case "item/agentMessage/delta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return await this.createTextEvent(notification.params);
            case "item/plan/delta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.plans.delta(notification.params.itemId, notification.params.delta);
            case "item/started": {
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                const update = await this.createItemEvent(notification.params);
                this.trackOpenToolCall(notification.params.item, notification.params.threadId, notification.params.turnId);
                return update;
            }
            case "item/completed":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                this.openToolCalls(notification.params.threadId).complete(notification.params.item.id);
                return await this.completeItemEvent(notification.params);
            case "turn/plan/updated": {
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                const update = this.updatePlan(notification.params);
                if (notification.params.plan.length !== 0 || update.sessionUpdate !== "plan_update") return update;
                // Older clients clear the checklist even if they don't act on plan_removed.
                await this.publishUpdate(update, this.subagents.notificationSessionId(notification));
                return {sessionUpdate: "plan_removed", planId: update.plan.planId};
            }
            case "turn/diff/updated":
                if (notification.params.threadId === this.sessionState.sessionId) {
                    this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                    if (!this.disposed && this.collectTurnDiffs) {
                        if (Buffer.byteLength(notification.params.diff, "utf8") > AGENT_FILE_CHANGE_REPORT_MAX_DIFF_BYTES) {
                            this.turnDiffs.delete(notification.params.turnId);
                            this.oversizedTurnDiffs.add(notification.params.turnId);
                        } else {
                            // Codex 0.154 emits an empty snapshot when its tracker transitions
                            // from a non-empty aggregate to no diff, which clears stale state here.
                            this.oversizedTurnDiffs.delete(notification.params.turnId);
                            this.turnDiffs.set(notification.params.turnId, notification.params.diff);
                        }
                    }
                }
                return null;
            case "error":
                return await this.createErrorEvent(notification.params);
            case "turn/started":
                this.sessionState.interruptTurnId = notification.params.turn.id;
                // A review's child turn starts under its own id, while the review's items, errors and
                // completion keep the parent id already set from the `review/start` response.
                this.sessionState.currentTurnId ??= notification.params.turn.id;
                await this.flushPendingErrors();
                return null;
            case "turn/completed":
                await this.plans.flush();
                this.plans.clearTurn();
                // Subagents can keep running after the root turn ends; their turns still belong to it.
                this.latestRootTurnId = this.sessionState.currentTurnId ?? this.latestRootTurnId;
                this.sessionState.currentTurnId = null;
                this.sessionState.interruptTurnId = null;
                if (this.session.protocolVersion === 2) {
                    for (const update of this.sessionState.openToolCalls.finishOutstanding(notification.params.turn.id,
                        id => this.session.hasBackgroundItem({type: "terminal", terminalId: id}))) {
                        await this.session.update(update, this.subagents.notificationSessionId(notification));
                    }
                } else {
                    this.sessionState.openToolCalls.clear();
                }
                this.sessionState.toolCallReports.releaseOpen(this.subagents.notificationSessionId(notification));
                return null;
            case "thread/tokenUsage/updated":
                return this.createUsageUpdate(notification);
            case "thread/name/updated": {
                const title = normalizeSessionTitle(notification.params.threadName);
                this.sessionState.titleGen?.observeRename();
                const explicitEcho = this.sessionState.sessionIndexExplicitTitle === title;
                if (isStaleAutomaticTitleEcho(this.sessionState, title)) return null;
                // session/set_title already sent this title before its response.
                if (this.session.protocolVersion === 2 && explicitEcho && this.sessionState.sessionTitle === title) {
                    return null;
                }
                this.sessionState.sessionTitle = title;
                this.sessionState.sessionTitleSource = notification.params.threadName == null
                    ? "unset"
                    : "explicit";
                return {sessionUpdate: "session_info_update", title};
            }
            case "thread/status/changed":
                // `thread/revert` reloads the thread: it reports `notLoaded`, then `idle`, as before the rewind.
                if (this.sessionState.rewinding && notification.params.threadId === this.sessionState.sessionId) return null;
                return this.createCodexSessionInfoUpdate({
                    threadStatus: notification.params.status,
                });
            case "thread/archived":
                return this.createCodexSessionInfoUpdate({
                    archived: true,
                });
            case "thread/unarchived":
                return this.createCodexSessionInfoUpdate({
                    archived: false,
                });
            case "thread/closed":
                return this.createCodexSessionInfoUpdate({
                    closed: true,
                });
            case "item/commandExecution/outputDelta": {
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                const commands = this.streamsFor(notification.params.threadId).commands;
                if (this.session.forSession(this.subagents.notificationSessionId(notification))
                    .hasBackgroundItem({type: "terminal", terminalId: notification.params.itemId})) {
                    commands.observeTerminal(notification.params.itemId);
                }
                return this.renderer.render(commands.outputDelta(notification.params.itemId, notification.params.delta));
            }
            case "item/mcpToolCall/progress":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                // AIR does not show MCP progress.
                if (this.renderer.capabilities.airToolCallContract) return null;
                return this.renderer.render(McpToolReporter.progress(
                    notification.params.itemId,
                    notification.params.message,
                ));
            case "account/rateLimits/updated":
                this.handleRateLimitsUpdated(notification.params);
                return null;
            case "account/updated":
                // The connection observes this even when it has no sessions.
                return null;
            case "configWarning":
                return await this.createConfigWarningEvent(notification.params);
            case "warning":
                return this.createWarningEvent(notification.params);
            case "hook/completed":
                return this.createHookCompletedEvent(notification.params);
            case "guardianWarning":
                return null;
            case "deprecationNotice":
                return this.createDeprecationNoticeEvent(notification.params);
            case "item/autoApprovalReview/started":
                return this.renderer.render(this.streamsFor(notification.params.threadId).guardianReviews.started(notification.params));
            case "item/autoApprovalReview/completed":
                return this.renderer.render(this.streamsFor(notification.params.threadId).guardianReviews.completed(notification.params));
            case "thread/compacted":
                return this.supportsCompaction
                    ? this.sessionState.compactions.completeLegacy(
                        this.subagents.notificationSessionId(notification), notification.params.turnId,
                    )
                    : this.createContextCompactedEvent();
            case "item/reasoning/summaryTextDelta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.createReasoningDeltaEvent(notification.params);
            case "item/reasoning/textDelta":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.createReasoningDeltaEvent(notification.params);
            case "item/reasoning/summaryPartAdded":
                this.completeRetryIncidentOnTurnProgress(notification.params.threadId);
                return this.createReasoningSectionBreakEvent(notification.params);
            case "model/rerouted":
                return this.createModelReroutedEvent(notification.params);
            case "fuzzyFileSearch/sessionUpdated":
                return this.renderer.render(this.itemStreams.fuzzySearches.updated(notification.params));
            case "fuzzyFileSearch/sessionCompleted":
                return this.renderer.render(this.itemStreams.fuzzySearches.completed(notification.params));
            case "thread/goal/updated":
                return this.createThreadGoalUpdatedEvent(notification.params);
            case "thread/goal/cleared":
                return this.createThreadGoalClearedEvent(notification.params);
            case "item/commandExecution/terminalInteraction": {
                const commands = this.streamsFor(notification.params.threadId).commands;
                if (this.session.forSession(this.subagents.notificationSessionId(notification))
                    .hasBackgroundItem({type: "terminal", terminalId: notification.params.itemId})) {
                    commands.observeTerminal(notification.params.itemId);
                }
                return this.renderer.render(commands.terminalInput(notification.params.itemId, notification.params.stdin));
            }
            case "thread/section/changed":
                // Thread sections have no ACP session update counterpart.
                return null;
            case "thread/attachment/updated":
                // Persisted attachment metadata has no ACP session update counterpart.
                return null;
            case "account/gatewayOAuth/changed":
                // Gateway login state is account-scoped and has no ACP session update counterpart.
                return null;
            case "skills/changed":
                // The server lists the skills again and publishes the commands. The change itself is no update.
                return null;
            // ignored events
            // Read markers and predictions have no ACP session update counterpart.
            case "thread/readState/changed":
            case "thread/prediction/updated":
            case "thread/deleted":
            case "thread/search/partial": // ACP does not request streaming thread search.
            case "thread/sample/textDelta": // Prompt suggestions use the completed sample response.
            case "thread/reverted":
            case "thread/queue/changed":
            case "project/changed":
            case "thread/project/updated":
            case "thread/environment/connected":
            case "thread/environment/disconnected":
            case "command/exec/outputDelta":
            case "hook/started":
            case "turn/moderationMetadata":
            case "item/fileChange/outputDelta":
            case "item/fileChange/patchUpdated":
            case "fs/changed":
            case "mcpServer/startupStatus/updated":
            case "mcpServer/event/stream/notification":
            case "serverRequest/resolved":
            case "model/verification":
            case "modelProvider/authRecoveryStarted":
            case "modelProvider/authRecoveryCompleted":
            case "model/safetyBuffering/updated":
            case "windows/worldWritableWarning":
            case "thread/realtime/started":
            case "thread/realtime/itemAdded":
            case "thread/realtime/item/started":
            case "thread/realtime/item/transcript/delta":
            case "thread/realtime/item/completed":
            case "thread/realtime/transcript/delta":
            case "thread/realtime/transcript/done":
            case "thread/realtime/outputAudio/delta":
            case "thread/realtime/sdp":
            case "thread/realtime/error":
            case "thread/realtime/closed":
            case "windowsSandbox/setupCompleted":
            case "account/login/completed":
            case "mcpServer/oauthLogin/completed":
            case "externalAgentConfig/import/completed":
            case "rawResponseItem/completed":
            case "rawResponse/completed":
            case "thread/started":
            case "remoteControl/status/changed":
            case "app/list/updated":
            case "thread/settings/updated":
            case "externalAgentConfig/import/progress":
            case "process/outputDelta":
            case "process/exited":
            case "autoApprovalReview/strictReviewRequired":
                return null;
        }
    }

    /** These fact builders produce partial owned namespaces, unlike raw metadata patches. */
    private publishUpdate(update: UpdateSessionEvent, sessionId = this.sessionState.sessionId): Promise<void> {
        if (this.session.protocolVersion !== 2 || update.sessionUpdate !== "session_info_update" || update._meta == null) {
            return this.session.update(update, sessionId);
        }
        const {_meta, sessionUpdate: _tag, ...fields} = update;
        return this.session.forSession(sessionId).patchSessionMetadata(current => {
            const metadata = {..._meta};
            const codex = recordOrNull(_meta["codex"]);
            if (codex) metadata["codex"] = {...recordOrNull(current["codex"]), ...codex};
            const air = recordOrNull(recordOrNull(_meta[JETBRAINS_META_KEY])?.[AIR_META_KEY]);
            if (air) metadata[JETBRAINS_META_KEY] = withAirMetadata(current, air)[JETBRAINS_META_KEY];
            return metadata;
        }, fields);
    }

    private createCodexSessionInfoUpdate(codexMetadata: Record<string, unknown>): UpdateSessionEvent {
        return {
            sessionUpdate: "session_info_update",
            _meta: {
                codex: codexMetadata,
            },
        };
    }

    private async createTextEvent(event: AgentMessageDeltaNotification): Promise<UpdateSessionEvent | null> {
        const streams = this.streamsFor(event.threadId);
        let stream = streams.agentMessageTexts.get(event.itemId);
        if (stream === undefined) {
            stream = new AgentMessageTextStream();
            streams.agentMessageTexts.set(event.itemId, stream);
        }
        const text = stream.push(event.delta, this.workingDirectory(event.threadId));
        return this.createAgentMessageText(text, event.itemId, event.threadId);
    }

    /**
     * Sends the text that streaming held back, once the message is complete. A message that
     * arrives whole, without deltas (an async question, for one), is sent in full.
     */
    private flushAgentMessageText(item: ThreadItem & { type: "agentMessage" }, threadId: string): UpdateSessionEvent | null {
        const streams = this.streamsFor(threadId);
        const stream = streams.agentMessageTexts.get(item.id);
        streams.agentMessageTexts.delete(item.id);
        const cwd = this.workingDirectory(threadId);
        const text = stream ? stream.flush(cwd) : renderAgentMessageText(item.text, cwd);
        return this.createAgentMessageText(text, item.id, threadId);
    }

    private workingDirectory(threadId: string): string {
        return threadId !== this.sessionState.sessionId && this.subagents instanceof StandardSubagentEventRouter
            ? this.subagents.workingDirectory(threadId, this.sessionState.cwd) : this.sessionState.cwd;
    }

    private createAgentMessageText(text: string, itemId: string, threadId: string): UpdateSessionEvent | null {
        if (text.length === 0) return null;
        const phase = this.streamsFor(threadId).agentMessagePhases.get(itemId) ?? null;
        const meta = createMessagePhaseMeta(phase, this.sessionState.clientCapabilities.airClient);
        return createAgentTextMessageChunk(text, itemId, meta);
    }

    private async createConfigWarningEvent(event: ConfigWarningNotification): Promise<UpdateSessionEvent> {
        if (this.supportsNotices) {
            return createSessionNotice("warning", event.summary.trim() || "Configuration warning", event.details);
        }
        if (this.supportsTypedSessionFailures) {
            return this.createSessionFailureUpdate(this.recordSessionNotice(...this.sessionNoticeContent(event.summary, event.details)));
        }
        const text = event.details ? `${event.summary}\n\n${event.details}` : event.summary;
        return createAgentTextMessageChunk(`Config warning: ${text}\n\n`);
    }

    private createDeprecationNoticeEvent(event: DeprecationNoticeNotification): UpdateSessionEvent | null {
        if (this.supportsNotices) {
            return createSessionNotice("warning", event.summary.trim() || "Deprecated configuration", event.details);
        }
        // Legacy clients without typed failures have never received deprecation notices.
        if (!this.supportsTypedSessionFailures) return null;
        return this.createSessionFailureUpdate(
            this.recordSessionNotice(...this.sessionNoticeContent(event.summary, event.details)),
        );
    }

    private createWarningEvent(event: WarningNotification): UpdateSessionEvent {
        if (this.supportsNotices) {
            return createSessionNotice("warning", event.message.trim() || "Codex warning");
        }
        if (this.supportsTypedSessionFailures) {
            return this.createSessionFailureUpdate(this.recordSessionNotice(event.message));
        }
        return createAgentTextMessageChunk(`Warning: ${event.message}\n\n`);
    }

    /**
     * A hook that blocks or stops Codex can end the turn before the model runs. Without this the client sees
     * an empty turn and no reason. Other hook results do not change what Codex does, so they stay silent.
     */
    private createHookCompletedEvent({run}: HookCompletedNotification): UpdateSessionEvent | null {
        if (run.status !== "blocked" && run.status !== "stopped") return null;
        const eventName = run.eventName.charAt(0).toUpperCase() + run.eventName.slice(1);
        const title = `${eventName} hook ${run.status === "blocked" ? `blocked ${hookBlockTarget(run.eventName)}` : "stopped the turn"}`;
        // Context entries are text the hook adds to the model input, not a reason.
        const reason = run.entries
            .filter(entry => entry.kind !== "context")
            .map(entry => entry.text.trim())
            .filter(text => text.length > 0)
            .join("\n") || null;
        if (this.supportsNotices) return createSessionNotice("warning", title, reason);
        if (this.supportsTypedSessionFailures) {
            return this.createSessionFailureUpdate(this.recordSessionNotice(...this.sessionNoticeContent(title, reason)));
        }
        return createAgentTextMessageChunk(reason === null ? `${title}.\n\n` : `${title}: ${reason}\n\n`);
    }

    private createModelReroutedEvent(event: ModelReroutedNotification): UpdateSessionEvent {
        if (!this.supportsNotices) {
            return createAgentTextThoughtChunk(`Model rerouted from ${event.fromModel} to ${event.toModel} (${event.reason}).\n\n`);
        }
        return createSessionNotice(
            "info",
            "Model rerouted",
            `Switched from ${event.fromModel} to ${event.toModel} (${event.reason}).`,
        );
    }

    private createThreadGoalUpdatedEvent(event: ThreadGoalUpdatedNotification): UpdateSessionEvent | null {
        this.sessionState.goalRevision += 1;
        const goalSnapshot = toThreadGoalSnapshot(event.goal);
        if (sameThreadGoalSnapshot(this.sessionState.currentGoal, goalSnapshot)) {
            return null;
        }
        this.sessionState.currentGoal = goalSnapshot;

        return goalSessionInfoUpdate(goalSnapshot, this.sessionState.clientCapabilities.airClient);
    }

    private createThreadGoalClearedEvent(_event: ThreadGoalClearedNotification): UpdateSessionEvent | null {
        this.sessionState.goalRevision += 1;
        if (this.sessionState.currentGoal === null) {
            return null;
        }
        this.sessionState.currentGoal = null;

        return goalSessionInfoUpdate(null, this.sessionState.clientCapabilities.airClient);
    }

    private createReasoningDeltaEvent(
        event: ReasoningSummaryTextDeltaNotification | ReasoningTextDeltaNotification
    ): UpdateSessionEvent {
        this.streamsFor(event.threadId).seenReasoningDeltaItemIds.add(event.itemId);
        return this.createAgentThoughtEvent(event.delta, event.itemId);
    }

    private createReasoningSectionBreakEvent(event: ReasoningSummaryPartAddedNotification): UpdateSessionEvent {
        this.streamsFor(event.threadId).seenReasoningDeltaItemIds.add(event.itemId);
        return this.createAgentThoughtEvent("\n\n", event.itemId);
    }

    private createAgentThoughtEvent(text: string, messageId: string): UpdateSessionEvent {
        return createAgentTextThoughtChunk(text, messageId);
    }

    private async createItemEvent(event: ItemStartedNotification): Promise<UpdateSessionEvent | null> {
        switch (event.item.type) {
            case "fileChange":
                return this.renderer.render(FileChangeReporter.started(
                    event.item,
                    this.sessionState.clientCapabilities.diffPatchFormat,
                ));
            case "commandExecution":
                return this.renderer.render(this.streamsFor(event.threadId).commands.started(event.item));
            case "mcpToolCall":
                return this.renderer.render(McpToolReporter.started(event.item));
            case "dynamicToolCall":
                return this.renderer.render(DynamicToolReporter.started(event.item));
            case "webSearch":
                return this.renderer.render(WebSearchReporter.started(event.item));
            case "sleep":
                return this.renderer.render(SleepReporter.started(event.item));
            case "imageView":
                this.streamsFor(event.threadId).emittedImageViewItems.add(event.item.id);
                return this.renderer.render(ImageViewReporter.viewed(event.item));
            case "imageGeneration":
                this.streamsFor(event.threadId).activeImageGenerationItems.add(event.item.id);
                return this.renderer.render(ImageGenerationReporter.started(event.item));
            case "collabAgentToolCall":
                return this.renderer.render(this.subagents.legacyCollaborationStarted(event.item));
            case "agentMessage":
                this.rememberAgentMessagePhase(event.item, event.threadId);
                return null;
            case "contextCompaction":
                return this.supportsCompaction
                    ? this.sessionState.compactions.start(
                        this.subagents.notificationSessionId({method: "item/started", params: event}),
                        event.turnId, event.item.id,
                    )
                    : this.renderer.render(CompactionReporter.started(event.item));
            case "subAgentActivity":
                return this.renderer.render(this.subagents.legacyActivityStarted(event.item));
            case "functionCallOutput":
            case "userMessage":
            case "hookPrompt":
            case "reasoning":
            case "enteredReviewMode":
            case "exitedReviewMode":
            case "plan":
                return null;
        }
    }

    private async completeItemEvent(event: ItemCompletedNotification): Promise<UpdateSessionEvent | null> {
        switch (event.item.type) {
            case "fileChange":
                return this.renderer.render(FileChangeReporter.completed(event.item));
            case "dynamicToolCall":
                return this.renderer.render(DynamicToolReporter.completed(event.item));
            case "mcpToolCall":
                return this.renderer.render(McpToolReporter.completed(event.item));
            case "commandExecution": {
                const commands = this.streamsFor(event.threadId).commands;
                if (this.session.forSession(this.subagents.notificationSessionId({method: "item/completed", params: event}))
                    .hasBackgroundItem({type: "terminal", terminalId: event.item.id})) {
                    commands.observeTerminal(event.item.id);
                }
                return this.renderer.render(commands.completed(event.item));
            }
            case "imageView":
                if (this.streamsFor(event.threadId).emittedImageViewItems.delete(event.item.id)) {
                    return null;
                }
                return this.renderer.render(ImageViewReporter.viewed(event.item));
            case "imageGeneration":
                return this.renderer.render(this.streamsFor(event.threadId).activeImageGenerationItems.delete(event.item.id)
                    ? ImageGenerationReporter.completed(event.item)
                    : ImageGenerationReporter.whole(event.item));
            case "reasoning":
                if (this.streamsFor(event.threadId).seenReasoningDeltaItemIds.delete(event.item.id)) {
                    return null;
                }
                return this.createCompletedReasoningEvent(event.item);
            case "webSearch":
                return this.renderer.render(WebSearchReporter.completed(event.item));
            case "sleep":
                return this.renderer.render(SleepReporter.completed(event.item));
            case "collabAgentToolCall":
                return this.renderer.render(this.subagents.legacyCollaborationCompleted(event.item));
            case "agentMessage":
                this.rememberAgentMessagePhase(event.item, event.threadId);
                return this.flushAgentMessageText(event.item, event.threadId);
            case "plan":
                return await this.createCompletedPlanEvent(event.item);
            case "contextCompaction":
                return this.supportsCompaction
                    ? this.sessionState.compactions.complete(
                        this.subagents.notificationSessionId({method: "item/completed", params: event}),
                        event.turnId, event.item.id,
                    )
                    : this.renderer.render(CompactionReporter.completed(event.item));
            case "subAgentActivity":
                return this.renderer.render(this.subagents.legacyActivityCompleted(event.item));
            //ignored types
            case "functionCallOutput":
            case "userMessage":
            case "hookPrompt":
            case "enteredReviewMode":
            case "exitedReviewMode":
                return null;
        }
    }

    private streamsFor(threadId: string): CodexItemStreamState {
        return this.subagents instanceof StandardSubagentEventRouter
            ? this.subagents.itemStreams(threadId) ?? this.itemStreams : this.itemStreams;
    }

    private rememberAgentMessagePhase(item: ThreadItem & { type: "agentMessage" }, threadId: string): void {
        this.streamsFor(threadId).agentMessagePhases.set(item.id, item.phase);
    }

    private createCompletedReasoningEvent(item: ThreadItem & { type: "reasoning" }): UpdateSessionEvent | null {
        const parts = item.summary.length > 0 ? item.summary : item.content;
        const text = parts.filter(part => part.length > 0).join("\n\n");
        if (text.length === 0) {
            return null;
        }
        return this.createAgentThoughtEvent(text, item.id);
    }

    private async createCompletedPlanEvent(item: ThreadItem & { type: "plan" }): Promise<UpdateSessionEvent | null> {
        const completed = await this.plans.completed(item.id, item.text);
        if (completed === null) return null;
        this.completedPlan = {itemId: item.id, text: completed.text};
        return completed.update;
    }

    private createContextCompactedEvent(): UpdateSessionEvent {
        if (!this.supportsNotices) {
            return createAgentTextMessageChunk("*Context compacted to fit the model's context window.*\n\n");
        }
        return createSessionNotice(
            "info",
            "Context compacted",
            "Conversation compacted to fit the model's context window.",
        );
    }

    private openToolCalls(threadId: string) {
        return this.subagents instanceof StandardSubagentEventRouter
            ? this.subagents.openToolCalls(threadId) ?? this.sessionState.openToolCalls : this.sessionState.openToolCalls;
    }

    private trackOpenToolCall(item: ThreadItem, threadId: string, turnId: string): void {
        if (!PLAIN_TOOL_CALL_ITEM_TYPES.has(item.type)) return;
        const hasTerminal = item.type === "commandExecution" && commandUsesTerminal(item);
        this.openToolCalls(threadId).start(item.id, hasTerminal, turnId);
    }

    private updatePlan(event: TurnPlanUpdatedNotification): UpdateSessionEvent {
        const plan: PlanEntry[] = event.plan.map(value => ({
                status: value.status == "inProgress" ? "in_progress" : value.status,
                content: value.step,
                priority: "medium"
            })
        );
        return structuredPlanUpdate(plan, this.sessionState.clientCapabilities);
    }

    private async createErrorEvent(params: ErrorNotification): Promise<UpdateSessionEvent | null> {
        const error = params.error.codexErrorInfo;
        if (this.sessionState.currentTurnId === null) {
            this.pendingErrors.push(params);
            logger.log("Buffered app-server error until the active turn is known", {
                sessionId: this.sessionState.sessionId,
                turnId: params.turnId,
                willRetry: params.willRetry,
            });
            return null;
        }
        // ACP authRequired starts the client login flow. A second access update
        // or chat message would show the same refusal as a false session error.
        if (this.isAuthenticationRequiredError(error)) {
            if (!params.willRetry && params.turnId === this.sessionState.currentTurnId) {
                this.failure = RequestError.authRequired();
            }
            return null;
        }
        if (params.willRetry || params.turnId !== this.sessionState.currentTurnId) {
            if (this.supportsTypedSessionFailures) {
                const failure = params.willRetry
                    ? this.recordRetryWarning(params)
                    : this.recordTypedSessionFailure(params.turnId, params.error);
                return this.createSessionFailureUpdate(failure);
            }
            return this.createCodexSessionInfoUpdate({
                error: {...params.error, turnId: params.turnId, willRetry: params.willRetry},
            });
        }
        if (this.supportsTypedSessionFailures) {
            // app-server guarantees willRetry=false interrupts this turn; the terminal failure is
            // returned once on PromptResponse._meta rather than duplicated as a session update.
            this.recordTypedSessionFailure(params.turnId, params.error);
            if (isQuotaExceeded(error) && this.session.protocolVersion === 1) {
                this.failure = this.quotaError(params.error, this.getTerminalSessionFailureMeta(params.turnId));
            }
            return null;
        }
        if (this.session.protocolVersion === 1 && params.threadId === this.sessionState.sessionId) this.terminalTurnError = params;
        if (isQuotaExceeded(error)) this.failure = this.quotaError(params.error);
        if (this.failure !== null) {
            failuresShownAsMessages.add(this.failure);
        }
        return createAgentTextMessageChunk(`${readableServiceErrorMessage(params.error.message)}\n\n`);
    }

    private recordTypedSessionFailure(turnId: string, error: Turn["error"], attributeToTurn = true): SessionFailure {
        const kind = error ? this.sessionFailureKind(error) : "provider_error";
        return this.recordSessionFailure(kind, turnId, "error", error?.message ?? "Turn failed", undefined, attributeToTurn);
    }

    private recordSessionFailure(
        kind: CodexFailureKind,
        turnId: string | undefined,
        severity: "warning" | "error",
        title: string,
        actionsOverride?: SessionFailureAction[],
        attributeToTurn = true,
        details?: string,
    ): NonNullable<SessionState["sessionFailure"]> {
        const policy = SESSION_FAILURE_POLICY[kind];
        const scope = turnId ?? this.sessionState.sessionId;
        const id = this.activeFailureIdByScope.get(scope)
            ?? this.allocateFailureId(scope, turnId);
        const previous = this.failuresById.get(id);
        const failure: NonNullable<SessionState["sessionFailure"]> = {
            id,
            revision: nextSessionFailureRevision(previous, id),
            category: policy.category,
            severity,
            title: readableServiceErrorMessage(title),
            ...(details === undefined ? {} : {details}),
            actions: actionsOverride ?? policy.actions,
        };
        this.failuresById.set(id, failure);
        this.failureTurnIdById.set(id, attributeToTurn ? turnId : undefined);
        this.activeFailureIdByScope.set(scope, id);
        this.sessionState.sessionFailure = failure;
        this.lastSessionNotice = undefined;
        return failure;
    }

    private allocateFailureId(scope: string, turnId: string | undefined): string {
        if (turnId !== undefined && !this.allocatedFailureScopes.has(scope)) {
            this.allocatedFailureScopes.add(scope);
            return `${turnId}:error`;
        }
        this.allocatedFailureScopes.add(scope);
        return `${scope}:error:${this.sessionFailureIds.allocate()}`;
    }

    /**
     * A retry warning remains the active incident until Codex produces turn content again. That content is
     * the only positive signal available from app-server that the turn recovered; a later error then starts
     * a new incident instead of overwriting the historical reconnect entry. Terminal errors remain active so
     * duplicate late notifications cannot append duplicate transcript rows.
     */
    private completeRetryIncidentOnTurnProgress(threadId: string): void {
        if (this.subagents instanceof StandardSubagentEventRouter && threadId !== this.sessionState.sessionId) return;
        const turnId = this.sessionState.currentTurnId;
        if (turnId === null) return;
        const activeId = this.activeFailureIdByScope.get(turnId);
        if (activeId === undefined || this.failuresById.get(activeId)?.severity !== "warning") return;
        this.activeFailureIdByScope.delete(turnId);
        if (this.sessionState.sessionFailure?.id === activeId) {
            void this.clearSessionFailure().catch(error => logger.error("Failed to clear session failure metadata", error));
        }
    }

    private recordRetryWarning(params: ErrorNotification, attributeToTurn = true): SessionFailure {
        const kind = this.sessionFailureKind(params.error);
        // Codex puts the cause of the retry here, e.g. "idle timeout waiting for websocket".
        const details = params.error.additionalDetails?.trim() || undefined;
        return this.recordSessionFailure(
            kind,
            params.turnId,
            "warning",
            params.error.message,
            [],
            attributeToTurn,
            details,
        );
    }

    private recordSessionNotice(title: string, details?: string): SessionFailure {
        const key = `${title}\u0000${details ?? ""}`;
        const previous = this.lastSessionNotice?.key === key
            ? this.lastSessionNotice.failure
            : undefined;
        const id = previous?.id
            ?? `${this.sessionState.sessionId}:notice:${this.sessionFailureIds.allocate()}`;
        const notice: SessionFailure = {
            id,
            revision: nextSessionFailureRevision(previous, id),
            category: "unknown",
            severity: "warning",
            title,
            ...(details === undefined ? {} : {details}),
            actions: [],
        };
        this.lastSessionNotice = {key, failure: notice};
        return notice;
    }

    private sessionNoticeContent(summary: string, details: string | null): [title: string, details?: string] {
        if (details === null) return [summary];
        const combinedTitle = `${summary} — ${details}`;
        return combinedTitle.length <= MAX_SESSION_FAILURE_TITLE_LENGTH
            ? [combinedTitle]
            : [summary, details];
    }

    private createSessionFailureMeta(
        failure: NonNullable<SessionState["sessionFailure"]>,
    ): Record<string, unknown> {
        return {
            [JETBRAINS_META_KEY]: {
                [AIR_META_KEY]: {
                    [AIR_EXTENSION_VERSION_KEY]: AIR_EXTENSION_VERSION,
                    [AIR_SESSION_FAILURE_KEY]: failure,
                },
            },
        };
    }

    private createSessionFailureUpdate(
        failure: NonNullable<SessionState["sessionFailure"]>,
    ): UpdateSessionEvent {
        return {
            sessionUpdate: "session_info_update",
            _meta: this.createSessionFailureMeta(failure),
        };
    }

    private sessionFailureKind({message, codexErrorInfo: error}: ErrorNotification["error"]): CodexFailureKind {
        if (this.isAuthenticationRequiredError(error)) return "auth_required";
        if (isWorkspaceRoutingUnavailableMessage(message)) return "transport_lost";
        if (this.getHttpStatusCode(error) === 429) return "rate_limited";
        if (typeof error === "string") {
            return Object.hasOwn(STRING_CODEX_ERROR_CATEGORIES, error)
                ? STRING_CODEX_ERROR_CATEGORIES[error] ?? "provider_error"
                : "provider_error";
        }
        if (error !== null) {
            for (const kind of Object.keys(STRUCTURED_CODEX_ERROR_CATEGORIES) as StructuredCodexErrorKind[]) {
                if (kind in error) {
                    return STRUCTURED_CODEX_ERROR_CATEGORIES[kind] ?? "provider_error";
                }
            }
        }
        return "provider_error";
    }

    private isAuthenticationRequiredError(error: CodexErrorInfo | null): boolean {
        return error === "unauthorized" || this.getHttpStatusCode(error) === 401;
    }

    private getHttpStatusCode(error: CodexErrorInfo | null): number | null {
        if (error === null || typeof error !== "object") return null;
        const status = recordOrNull(Object.values(error)[0])?.["httpStatusCode"];
        return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
    }

    /** Codex permits arbitrary provider data here. Only expose known codes and HTTP status. */
    private safeErrorInfo(info: CodexErrorInfo | null): CodexErrorInfo | null {
        if (typeof info === "string") return Object.hasOwn(STRING_CODEX_ERROR_CATEGORIES, info) ? info : null;
        if (!info) return null;
        const kind = Object.keys(info)[0];
        if (!kind || STRUCTURED_CODEX_ERROR_CATEGORIES[kind] !== "transport_lost") return null;
        return {[kind]: {httpStatusCode: this.getHttpStatusCode(info)}};
    }

    private threadTokenUsage(threadId: string): ThreadTokenUsage | null {
        const state = this.sessionState;
        const root = threadId === state.sessionId;
        if (!root && !this.subagents.isNativeSubagentThread(threadId)) return null;
        let tracker = state.tokenUsageByThread.get(threadId);
        if (!tracker) {
            // Only a new root thread is known to have started at zero.
            tracker = new ThreadTokenUsage(root && !state.threadHasHistory ? ZERO_TOKEN_COUNT : null);
            state.tokenUsageByThread.set(threadId, tracker);
        }
        return tracker;
    }

    private async reportCall(threadId: string, call: TokenUsageBreakdown, notification: ServerNotification): Promise<void> {
        const state = this.sessionState;
        if (threadId === state.sessionId) state.promptTokenUsage?.add(call);
        const usage = state.clientCapabilities.tokenUsage ? toAcpUsage(call) : null;
        if (usage) {
            await this.publishUpdate({sessionUpdate: "token_usage", usage}, this.subagents.notificationSessionId(notification));
        }
    }

    private async reportCompactionUsage(notification: ServerNotification): Promise<void> {
        const calls = await this.sessionState.compactionTokenUsage.observe(notification);
        const {threadId} = notification.params as {threadId?: unknown};
        if (typeof threadId !== "string") return;
        if (threadId !== this.sessionState.sessionId && !this.subagents.isNativeSubagentThread(threadId)) return;
        for (const call of calls) await this.reportCall(threadId, call, notification);
    }

    private async createUsageUpdate(
        notification: Extract<ServerNotification, {method: "thread/tokenUsage/updated"}>,
    ): Promise<UpdateSessionEvent | null> {
        const {threadId, tokenUsage} = notification.params;
        const tracker = this.threadTokenUsage(threadId);
        if (!tracker) return null;
        const state = this.sessionState;
        const {last, modelContextWindow} = tokenUsage;
        const total = toTokenCount(tokenUsage.total);
        const count = toTokenCount(last);
        const root = threadId === state.sessionId;
        if (root) {
            state.lastTokenUsage = count;
            state.totalTokenUsage = total;
            state.modelContextWindow = modelContextWindow;
        }
        const call = tracker.observe(tokenUsage.total, last);
        if (call) {
            state.compactionTokenUsage.addReported(threadId, call);
            await this.reportCall(threadId, call, notification);
        }
        // TODO: Once ACP v2 is stable, send its usage fields independently. Current clients expect both counts.
        if (last.totalTokens == null || modelContextWindow == null || modelContextWindow <= 0) return null;
        return {
            sessionUpdate: "usage_update",
            used: last.totalTokens,
            size: modelContextWindow,
        };
    }

    private handleRateLimitsUpdated(params: AccountRateLimitsUpdatedNotification): void {
        updateRateLimits(this.sessionState.rateLimits ??= new Map(), params.rateLimits);
    }

}

/**
 * Items that Codex reports for the input of a turn, for other agents, or before a model request, rather than
 * as output of its model. Codex starts a context compaction before its request, which can send the
 * current usage again. When a compaction is the first request of a prompt on a thread with an unknown
 * start total and nothing was sent again before it, its own usage is taken as the start total; that
 * undercount is the lesser error compared with counting the history's last request.
 */
const NON_MODEL_OUTPUT_ITEM_TYPES: ReadonlySet<ThreadItem["type"]> = new Set([
    "userMessage",
    "hookPrompt",
    "enteredReviewMode",
    "subAgentActivity",
    "contextCompaction",
]);

function toolCallTitle(update: UpdateSessionEvent | null | undefined): string | undefined {
    if (update?.sessionUpdate !== "tool_call") return undefined;
    return update.title;
}
