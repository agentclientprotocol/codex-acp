import os from "node:os";
import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {AgentMode, ModeConfig, RestoredPermissions} from "./AgentMode";
import type {ModeKind} from "./app-server/ModeKind";
import type {
    Model,
    Thread,
    ThreadItemEntry,
    ThreadStatus,
} from "./app-server/v2";
import type {SessionInstructions} from "./ClientSystemPrompt";
import type {McpStartupFailure} from "./mcp/McpStartupTracker";
import {canonicalCwds} from "./SessionIndexWorktrees";

/** Recovery and named profiles reload project settings, which can differ across symlink targets. */
function resolveWorkspaceAlias(cwd: string, previousCwd?: string) {
    const resolvedCwd = os.platform() === "darwin" ? canonicalCwds(cwd)[1] : undefined;
    if (previousCwd && resolvedCwd !== previousCwd) {
        throw RequestError.invalidRequest(undefined, "The workspace symlink changed. Reopen the session to load its settings.");
    }
    return resolvedCwd;
}

export function sessionPermissionSettings(mode: AgentMode | null, cwd: string, resolvedCwd?: string) {
    if (!mode?.permissionProfileId || !resolvedCwd) return mode?.permissionSettings;
    resolveWorkspaceAlias(cwd, resolvedCwd);
    return {...mode.permissionSettings, cwd};
}

export function sessionWorkspace(cwd: string, additionalDirectories: string[], previousCwd?: string) {
    // macOS Seatbelt rejects symlinked writable roots. Keep the requested cwd for project trust,
    // but bind commands and their workspace root to the same directory when the session opens.
    const resolvedCwd = resolveWorkspaceAlias(cwd, previousCwd);
    return {
        runtimeWorkspaceRoots: [resolvedCwd ?? cwd, ...additionalDirectories],
        additionalDirectories,
        ...(resolvedCwd && {resolvedCwd}),
    };
}

export function sessionHistoryMetadata(thread: Thread) {
    return {
        ephemeral: thread.ephemeral,
        rewindable: !thread.ephemeral && thread.historyMode === "paginated",
        rolloutPath: thread.path,
    };
}

export type SessionOptionMetadata = ModeConfig & {
    currentModelId: string,
    models: Model[],
    collaborationMode: ModeKind,
    currentServiceTier?: string | null,
    activePermissionProfileId?: string | null,
    restoredPermissions?: RestoredPermissions,
};

export type SessionMetadata = SessionOptionMetadata & {
    sessionId: string,
    modelProvider?: string | null,
    threadStatus?: ThreadStatus,
    additionalDirectories: string[],
    resolvedCwd?: string,
    skippedMcpServers?: string[],
    mcpStartupFailures?: McpStartupFailure[],
    instructions?: SessionInstructions,
    sessionTitle?: string | null,
    /** Codex's display preview for a resumed thread without a saved name. */
    sessionPreviewTitle?: string | null,
    ephemeral?: boolean,
    rewindable?: boolean,
    rolloutPath?: string | null,
}

export type SessionMetadataWithThread = SessionMetadata & {
    /** The thread metadata. Its `turns` are empty: the items are in `history`. */
    thread: Thread,
    /** The items of the thread with their turns, oldest first, one page at a time. */
    history: AsyncIterable<ThreadItemEntry[]>,
}
