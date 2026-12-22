import {createHash} from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import {RequestError} from "@agentclientprotocol/sdk/unstable";
import {AgentMode} from "./AgentMode";
import type {SessionConfig} from "./CodexAcpClient";
import type {CodexAppServerClient} from "./CodexAppServerClient";
import type {ModeKind} from "./app-server/ModeKind";
import type {Model} from "./app-server/v2";
import type {SessionMetadata} from "./SessionMetadata";
import type {AcpMcpServer, WithAcpMcpServers} from "./McpServerConfig";
import type {SessionInstructions} from "./ClientSystemPrompt";
import {isRewindableThread} from "./SessionRewind";

export type SessionForkDependencies = {
    codexClient: CodexAppServerClient;
    createSessionConfig(
        cwd: string,
        additionalDirectories: string[],
        mcpServers: AcpMcpServer[],
    ): Promise<SessionConfig>;
    getResumeModelProvider(): Promise<string>;
    fetchAvailableModels(): Promise<Model[]>;
    createCurrentModelId(models: Model[], model: string, reasoningEffort: string | null): string;
    getCollaborationMode(sessionId: string): ModeKind;
    /** Gives back the subscription of a fork that failed after `thread/fork`, unless another open of it began. */
    releaseFailedFork(threadId: string): Promise<void>;
    /** `thread/fork` answered with the thread of the fork. */
    forkCreated(threadId: string): void;
    /** Finds the last turn that a fork at a session cursor keeps. */
    resolveForkTurn(sessionId: string, cursorId: string): Promise<string>;
};

export async function forkSession(
    request: WithAcpMcpServers<acp.ForkSessionRequest>,
    additionalDirectories: string[],
    dependencies: SessionForkDependencies,
    instructions?: SessionInstructions,
    sourceMode?: AgentMode,
): Promise<SessionMetadata> {
    const lastTurnId = await resolveForkTurnId(request, dependencies);
    const {config, skippedMcpServers, defaultPermissionProfileId: _defaultPermissionProfileId, ...permissionProfileMetadata} = await dependencies.createSessionConfig(
        request.cwd,
        additionalDirectories,
        request.mcpServers ?? [],
    );
    const response = await dependencies.codexClient.threadFork({
        excludeTurns: true,
        config,
        cwd: request.cwd,
        runtimeWorkspaceRoots: [request.cwd, ...additionalDirectories],
        ...(sourceMode?.codexProfileId && {
            // The :workspace profile ignores the workspace's sandbox_workspace_write settings. See docs/permissions.md.
            ...(sourceMode.sandboxMode === "workspace-write" && permissionProfileMetadata.workspaceWritePolicy
                ? {sandbox: sourceMode.sandboxMode}
                : {permissions: sourceMode.codexProfileId}),
            approvalPolicy: sourceMode.approvalPolicy,
            approvalsReviewer: sourceMode.approvalsReviewer,
        }),
        ...(lastTurnId !== undefined && {lastTurnId}),
        modelProvider: await dependencies.getResumeModelProvider(),
        threadId: request.sessionId,
        ...(instructions?.text !== undefined ? {developerInstructions: instructions.developerInstructions} : {}),
    });
    dependencies.forkCreated(response.thread.id);
    // `thread/fork` subscribes this connection to the new thread, and only to it: the source thread keeps the
    // subscription it had. The fork stays subscribed, as ACP lets the client prompt it at once. Codex keeps an
    // unsubscribed thread loaded and runs its turns, but sends their notifications to subscribers only.
    // A fork that fails from here on has no session, so it gives the subscription back.
    let models: Model[];
    try {
        const resolved = response.activePermissionProfile?.id;
        if (sourceMode === AgentMode.ExternalSandbox) {
            // thread/fork accepts a profile or sandbox mode. External isolation is only available as a policy.
            await dependencies.codexClient.threadSettingsUpdate({threadId: response.thread.id, ...sourceMode.permissionSettings});
        } else if (sourceMode && (resolved ? resolved !== sourceMode.codexProfileId
            : sourceMode === AgentMode.ReadOnly && response.sandbox?.type !== "readOnly")) {
            // Codex can replace a disallowed profile with the destination workspace's default.
            throw RequestError.invalidRequest(undefined, "Codex could not keep the source session's permissions on the fork.");
        }
        models = await dependencies.fetchAvailableModels();
    } catch (err) {
        await dependencies.releaseFailedFork(response.thread.id);
        throw err;
    }
    return {
        sessionId: response.thread.id,
        currentModelId: dependencies.createCurrentModelId(models, response.model, response.reasoningEffort),
        models,
        collaborationMode: dependencies.getCollaborationMode(response.thread.id),
        modelProvider: response.modelProvider,
        currentServiceTier: response.serviceTier ?? null,
        additionalDirectories,
        skippedMcpServers,
        ...AgentMode.threadPermissions(response),
        rewindable: isRewindableThread(response.thread),
        rolloutPath: response.thread.path,
        ...permissionProfileMetadata,
        ...(instructions ? {instructions} : {}),
    };
}

async function resolveForkTurnId(
    request: Pick<acp.ForkSessionRequest, "sessionId" | "_meta" | "cursorId">,
    dependencies: Pick<SessionForkDependencies, "codexClient" | "resolveForkTurn">,
): Promise<string | undefined> {
    const forkPoint = readAirForkPoint(request._meta);
    if (request.cursorId != null) {
        if (forkPoint) {
            throw RequestError.invalidParams(undefined, "A fork takes either a cursorId or an AIR fork point, not both");
        }
        // `lastTurnId` is the last turn that stays.
        return await dependencies.resolveForkTurn(request.sessionId, request.cursorId);
    }
    if (!forkPoint) return undefined;

    const history = await dependencies.codexClient.threadReadWithHistory(request.sessionId);
    const candidateIds = airForkMessageIdCandidates(forkPoint.messageId);
    const itemTurnId = candidateIds
        .map(candidateId => history.thread.turns.find(turn => turn.items.some(item => item.id === candidateId))?.id)
        .find(turnId => turnId !== undefined);
    if (itemTurnId) return itemTurnId;

    if (forkPoint.messageFingerprint) {
        const matchingTurns = history.thread.turns.flatMap(turn => turn.items
            .filter(item => item.type === "agentMessage"
                && fingerprintAgentMessage(item.text) === forkPoint.messageFingerprint)
            .map(() => turn.id));
        const fingerprintTurnId = matchingTurns[forkPoint.messageOccurrence - 1];
        if (fingerprintTurnId) return fingerprintTurnId;
    }

    throw RequestError.invalidParams(
        {messageId: forkPoint.messageId},
        `Fork point message ${forkPoint.messageId} was not found in session ${request.sessionId}`,
    );
}

type AirForkPoint = {
    messageId: string;
    messageFingerprint?: string;
    messageOccurrence: number;
};

function readAirForkPoint(meta?: Record<string, unknown> | null): AirForkPoint | undefined {
    const jetbrains = meta?.["jetbrains"];
    if (!isUnknownRecord(jetbrains)) return undefined;
    const air = jetbrains["air"];
    if (!isUnknownRecord(air)) return undefined;
    const fork = air["fork"];
    if (!isUnknownRecord(fork) || fork["version"] !== 1) return undefined;
    const messageId = fork["messageId"];
    if (typeof messageId !== "string" || messageId.trim().length === 0) {
        throw RequestError.invalidParams(undefined, "AIR fork messageId must be a non-empty string");
    }
    const messageFingerprint = fork["messageFingerprint"];
    if (messageFingerprint !== undefined
        && (typeof messageFingerprint !== "string" || !/^sha256:[0-9a-f]{64}$/.test(messageFingerprint))) {
        throw RequestError.invalidParams(undefined, "AIR fork messageFingerprint must be a SHA-256 fingerprint");
    }
    const messageOccurrence = fork["messageOccurrence"] ?? 1;
    if (!Number.isSafeInteger(messageOccurrence) || (messageOccurrence as number) < 1) {
        throw RequestError.invalidParams(undefined, "AIR fork messageOccurrence must be a positive integer");
    }
    return {
        messageId: messageId.trim(),
        ...(typeof messageFingerprint === "string" && {messageFingerprint}),
        messageOccurrence: messageOccurrence as number,
    };
}

function fingerprintAgentMessage(text: string): string {
    return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function airForkMessageIdCandidates(messageId: string): string[] {
    // Older AIR builds sent their visible segment id. Prefer the exact id before its ACP source id.
    const visibleSegmentSuffix = /:segment:\d+$/;
    const protocolMessageId = messageId.replace(visibleSegmentSuffix, "");
    return protocolMessageId === messageId ? [messageId] : [messageId, protocolMessageId];
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
