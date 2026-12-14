import {openRollout, readRollout, type CodexRollout} from "./CodexRollout";
import type {RestoredPermissions} from "./AgentMode";
import {parseCollaborationMode} from "./CollaborationModeConfig";
import type {ModeKind} from "./app-server/ModeKind";
import type {Thread} from "./app-server/v2";
import {recordOrNull} from "./permissions/json";
import {LineSplitter} from "./StdUtils";

type StoredSettings = {
    collaborationMode: ModeKind | null;
    /** Null means an owned, unnamed profile. Absent means use the workspace default. */
    permissionProfileId?: string | null;
    restoredPermissions?: RestoredPermissions;
    serviceTier?: string | null;
};

const MAX_CACHED_THREADS = 128;

/** thread/read omits these settings. Read the checkpoints Codex uses on a cold resume. */
export class StoredSessionSettings {
    private readonly reads = new Map<string, {revision: string; settings: Promise<StoredSettings | null>}>();

    async read(thread: Pick<Thread, "id" | "path">): Promise<StoredSettings | null> {
        if (!thread.path || !/\.jsonl(?:\.zst)?$/.test(thread.path)) return null;
        let rollout: CodexRollout | undefined;
        let settings: Promise<StoredSettings | null> | undefined;
        try {
            rollout = await openRollout(thread.path);
            const stat = await rollout.file.stat({bigint: true});
            if (!stat.isFile()) return null;
            const revision = [thread.path, rollout.compressed, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("\0");
            const cached = this.reads.get(thread.id);
            if (cached?.revision === revision) return cached.settings.catch(() => null);

            settings = readCheckpoints(rollout, thread.id);
            this.reads.delete(thread.id);
            this.reads.set(thread.id, {revision, settings});
            if (this.reads.size > MAX_CACHED_THREADS) this.reads.delete(this.reads.keys().next().value!);
            return await settings;
        } catch {
            // Remote stores and older runtimes may not expose a readable local rollout. Retry read failures.
            if (settings && this.reads.get(thread.id)?.settings === settings) this.reads.delete(thread.id);
            return null;
        } finally {
            await rollout?.file.close().catch(() => {});
        }
    }
}

async function readCheckpoints(rollout: CodexRollout, threadId: string): Promise<StoredSettings | null> {
    let ownedMode: ModeKind | null = null;
    let contextMode: ModeKind | null = null;
    let ownedTier: string | null | undefined;
    let tier: string | null | undefined;
    let ownedProfile: ReturnType<typeof permissions> | undefined;
    let lastProfile: ReturnType<typeof permissions> | undefined;
    let belongsToThread = false;
    const lines = new LineSplitter(line => {
        if (!line.includes('"thread_settings_applied"') && !line.includes('"turn_context"')) return;
        let record: Record<string, unknown> | null;
        try { record = recordOrNull(JSON.parse(line)); }
        catch { return; } // A writer can still be appending the final line.
        const payload = recordOrNull(record?.["payload"]);
        if (!payload) return;
        if (record?.["type"] === "turn_context") {
            contextMode = parseCollaborationMode(recordOrNull(payload["collaboration_mode"])?.["mode"]);
            lastProfile = permissions(payload);
        } else if (record?.["type"] === "event_msg" && payload["type"] === "thread_settings_applied") {
            const settings = recordOrNull(payload["thread_settings"]);
            if (!settings) return;
            const mode = parseCollaborationMode(recordOrNull(settings["collaboration_mode"])?.["mode"]);
            const savedTier = settings["service_tier"];
            // Only a recognized snapshot can use an omitted tier or profile to clear a setting.
            if (mode === null || !recordOrNull(settings["permission_profile"])
                || (savedTier != null && typeof savedTier !== "string")) return;
            lastProfile = permissions(settings);
            const owner = payload["thread_id"];
            if (owner != null) belongsToThread = owner === threadId;
            // Fork history may contain a different thread's settings. Older checkpoints omit the owner.
            const serviceTier = savedTier ?? null;
            if (owner === threadId) {
                ownedMode = mode;
                ownedTier = serviceTier;
            }
            tier = owner == null ? serviceTier : ownedTier;
            if (belongsToThread) ownedProfile = lastProfile;
        }
    });
    for await (const chunk of readRollout(rollout)) lines.push(chunk);
    lines.end();
    // Codex only reuses unnamed grants from an owned checkpoint. Older history can still restore Read-only.
    const profile = ownedProfile ?? (lastProfile?.permissionProfileId || lastProfile?.restoredPermissions?.sandbox === "readOnly"
        ? lastProfile : undefined);
    const collaborationMode = ownedMode ?? contextMode;
    if (collaborationMode === null && profile === undefined && tier === undefined) return null;
    return {
        collaborationMode,
        ...profile,
        ...(tier !== undefined && {serviceTier: tier}),
    };
}

function permissions(settings: Record<string, unknown>) {
    const id = recordOrNull(settings["active_permission_profile"])?.["id"];
    const permissionProfileId = typeof id === "string" ? id : null;
    const reviewer = settings["requested_approvals_reviewer"] ?? settings["approvals_reviewer"];
    const profile = recordOrNull(settings["permission_profile"]);
    const fs = recordOrNull(profile?.["file_system"]);
    const legacy = recordOrNull(settings["sandbox_policy"])?.["type"];
    let sandbox: RestoredPermissions["sandbox"] = null;
    if (legacy === "read-only") sandbox = "readOnly";
    if (legacy === "workspace-write") sandbox = "workspaceWrite";
    if (legacy === "danger-full-access" || (profile?.["type"] === "disabled" && settings["approval_policy"] === "never")) {
        sandbox = "dangerFullAccess";
    }
    if (fs?.["type"] === "restricted" && Array.isArray(fs["entries"])) {
        sandbox = fs["entries"].some(entry => recordOrNull(entry)?.["access"] === "write") ? "workspaceWrite" : "readOnly";
    }
    const restoredPermissions: RestoredPermissions = {
        sandbox,
        approvalsReviewer: reviewer === "user" || reviewer === "auto_review" || reviewer === "guardian_subagent" ? reviewer : null,
    };
    return {permissionProfileId, ...((sandbox || permissionProfileId?.startsWith(":")) && {restoredPermissions})};
}
