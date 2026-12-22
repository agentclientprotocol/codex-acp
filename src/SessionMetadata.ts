import type {ModeConfig, RestoredPermissions} from "./AgentMode";
import type {ModeKind} from "./app-server/ModeKind";
import type {
    Model,
    Thread,
    ThreadItemEntry,
    ThreadStatus,
} from "./app-server/v2";
import type {SessionInstructions} from "./ClientSystemPrompt";
import type {McpStartupFailure} from "./mcp/McpStartupTracker";
import {isRewindableThread} from "./SessionRewind";

export function sessionHistoryMetadata(thread: Thread) {
    return {
        ephemeral: thread.ephemeral,
        rewindable: isRewindableThread(thread),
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
    skippedMcpServers?: string[],
    mcpStartupFailures?: McpStartupFailure[],
    instructions?: SessionInstructions,
    sessionTitle?: string | null,
    /** Codex's display preview for a resumed thread without a saved name. */
    sessionPreviewTitle?: string | null,
    ephemeral?: boolean,
    /** Whether `thread/revert` takes the thread, see `isRewindableThread`. */
    rewindable?: boolean,
    rolloutPath?: string | null,
}

export type SessionMetadataWithThread = SessionMetadata & {
    /** The thread metadata. Its `turns` are empty: the items are in `history`. */
    thread: Thread,
    /** The items of the thread with their turns, oldest first, one page at a time. */
    history: AsyncIterable<ThreadItemEntry[]>,
}
