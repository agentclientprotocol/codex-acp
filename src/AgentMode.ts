import type {
    ApprovalsReviewer,
    AskForApproval,
    PermissionProfileSummary,
    SandboxMode,
    SandboxPolicy,
    ThreadSettings,
} from "./app-server/v2";
import type {ExperimentalThreadForkResponse, ExperimentalThreadResumeResponse} from "./CodexAppServerClient";
import {RequestError, type SessionConfigOption, type SessionMode, type SessionModeState} from "@agentclientprotocol/sdk/unstable";
import {z} from "zod";
import {AIR_KIND_KEY, airOnlyMeta} from "./AirExtension";

export const MODE_CONFIG_ID = "mode";
const PERMISSION_PROFILE_MODE_PREFIX = "permission-profile:";
export const PERMISSION_PROFILE_APPROVALS_ENV = "CODEX_ACP_PERMISSION_PROFILE_APPROVALS";

// Strict, so a misspelled key fails instead of silently keeping the configured default.
const permissionProfileApprovalsSchema = z.record(z.string(), z.strictObject({
    approvalPolicy: z.union([
        z.enum(["untrusted", "on-request", "never"]),
        z.strictObject({
            granular: z.strictObject({
                sandbox_approval: z.boolean(),
                rules: z.boolean(),
                skill_approval: z.boolean(),
                request_permissions: z.boolean(),
                mcp_elicitations: z.boolean(),
            }),
        }),
    ]).optional(),
    approvalsReviewer: z.enum(["user", "auto_review", "guardian_subagent"]).optional(),
}));

/**
 * Approval settings per permission profile id, from `CODEX_ACP_PERMISSION_PROFILE_APPROVALS`.
 * Codex profiles carry no approval settings, and Codex takes them from each turn request.
 */
export function readPermissionProfileApprovals() {
    const raw = process.env[PERMISSION_PROFILE_APPROVALS_ENV];
    if (!raw) return new Map<string, z.infer<typeof permissionProfileApprovalsSchema>[string]>();
    let json: unknown;
    try {
        json = JSON.parse(raw);
    } catch {
        throw new Error(`${PERMISSION_PROFILE_APPROVALS_ENV} must contain a JSON object`);
    }
    const parsed = permissionProfileApprovalsSchema.safeParse(json);
    if (!parsed.success) throw new Error(`${PERMISSION_PROFILE_APPROVALS_ENV} is invalid: ${z.prettifyError(parsed.error)}`);
    return new Map(Object.entries(parsed.data));
}

type AgentModeKind = "plan" | "auto_review" | "standard" | "full_access";

/** A restored thread can have permissions more restrictive than the corresponding ACP preset. */
export type RestoredPermissions = {
    sandbox: SandboxPolicy["type"] | null;
    approvalPolicy?: AskForApproval;
    userReview: boolean;
};

/** Managed requirements (`configRequirements/read`) that limit the settings Codex accepts for a turn. */
export type ModeRequirements = {
    allowedApprovalPolicies?: AskForApproval[] | null,
    allowedApprovalsReviewers?: ApprovalsReviewer[] | null,
    allowedSandboxModes?: SandboxMode[] | null,
};

export class AgentMode {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly kind: AgentModeKind | null;
    readonly approvalPolicy: AskForApproval;
    readonly approvalsReviewer: ApprovalsReviewer;
    readonly sandboxPolicy: SandboxPolicy | null;
    readonly sandboxMode: SandboxMode | null;
    readonly permissionProfileId: string | null;

    private constructor(
        id: string,
        name: string,
        description: string,
        kind: AgentModeKind | null,
        approvalPolicy: AskForApproval,
        approvalsReviewer: ApprovalsReviewer,
        sandboxPolicy: SandboxPolicy | null,
        sandboxMode: SandboxMode | null,
        permissionProfileId: string | null = null,
    ) {
        this.id = id;
        this.name = name;
        this.description = description;
        this.kind = kind;
        this.approvalPolicy = approvalPolicy;
        this.approvalsReviewer = approvalsReviewer;
        this.sandboxPolicy = sandboxPolicy;
        this.sandboxMode = sandboxMode; // same as sandboxPolicy, need to look for
        this.permissionProfileId = permissionProfileId;
    }

    static readonly ReadOnly = new AgentMode(
        "read-only",
        "Read-only",
        "Requires approval to edit files and access the internet.",
        "standard",
        "on-request",
        "user",
        {
            type: "readOnly",
            networkAccess: false,
        },
        "read-only",
    );
    static readonly WorkspaceWrite = new AgentMode(
        "workspace-write",
        "Workspace access",
        "Edit workspace files; ask before writing outside the workspace or accessing the network.",
        "standard",
        "on-request",
        "user",
        {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
        },
        "workspace-write",
    );
    static readonly Agent = new AgentMode(
        "agent",
        "Auto review",
        "Only ask for actions detected as potentially unsafe",
        "auto_review",
        "on-request",
        "auto_review",
        {
            type: "workspaceWrite",
            writableRoots: [],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false
        },
        "workspace-write",
    );
    static readonly AgentFullAccess = new AgentMode(
        "agent-full-access",
        "Full access",
        "Unrestricted access to the internet and any file on your computer",
        "full_access",
        "never",
        "user",
        {"type": "dangerFullAccess"},
        "danger-full-access",
    );

    static DEFAULT_AGENT_MODE = AgentMode.Agent;

    get codexProfileId(): string {
        return this.permissionProfileId ?? (this.sandboxMode === "workspace-write" ? ":workspace" : `:${this.sandboxMode}`);
    }

    static threadPermissions(thread: ExperimentalThreadResumeResponse | ExperimentalThreadForkResponse | ThreadSettings) {
        const activePermissionProfileId = thread.activePermissionProfile?.id ?? null;
        const sandbox = ("sandbox" in thread ? thread.sandbox : thread.sandboxPolicy)?.type ?? null;
        if (!sandbox && !activePermissionProfileId) return {activePermissionProfileId};
        const restoredPermissions = {sandbox, approvalPolicy: thread.approvalPolicy, userReview: thread.approvalsReviewer === "user"};
        return {activePermissionProfileId, restoredPermissions};
    }

    /** Only AIR gets the mode kind, in `_meta.jetbrains.air.kind`. */
    toSessionMode(airClient: boolean): SessionMode {
        const meta = this.kind === null ? undefined : airOnlyMeta(airClient, AIR_KIND_KEY, this.kind);
        return {
            id: this.id,
            name: this.name,
            description: this.description,
            ...(meta ? {_meta: meta} : {}),
        };
    }

    toSessionModeState(airClient: boolean, availableModes: AgentMode[] = AgentMode.all()): SessionModeState {
        return {
            availableModes: availableModes.map(mode => mode.toSessionMode(airClient)),
            currentModeId: this.id
        };
    }

    toConfigOption(airClient: boolean, availableModes: AgentMode[] = AgentMode.all()): SessionConfigOption {
        const toOptions = (modes: AgentMode[]) => modes.map(mode => {
            const meta = mode.kind === null ? undefined : airOnlyMeta(airClient, AIR_KIND_KEY, mode.kind);
            return {
                value: mode.id,
                name: mode.name,
                description: mode.description,
                ...(meta ? {_meta: meta} : {}),
            };
        });
        const permissionProfileModes = availableModes.filter(mode => mode.permissionProfileId !== null);
        const options = permissionProfileModes.length === 0
            ? toOptions(availableModes)
            : [
                {
                    group: "sandbox-modes",
                    name: "Sandbox Modes",
                    options: toOptions(availableModes.filter(mode => mode.permissionProfileId === null)),
                },
                {
                    group: "permission-profiles",
                    name: "Permission Profiles",
                    options: toOptions(permissionProfileModes),
                },
            ];
        return {
            id: MODE_CONFIG_ID,
            name: "Mode",
            description: "Approval and sandboxing preset for the session",
            category: "mode",
            type: "select",
            currentValue: this.id,
            options,
        };
    }

    /** Whether Codex accepts this mode's settings under the managed requirements. */
    private isAllowedBy(requirements: ModeRequirements): boolean {
        const allows = <T>(allowed: T[] | null | undefined, value: T | null) =>
            allowed == null || value === null || allowed.includes(value);
        return allows(requirements.allowedApprovalPolicies, this.approvalPolicy)
            && allows(requirements.allowedApprovalsReviewers, this.approvalsReviewer)
            && allows(requirements.allowedSandboxModes, this.sandboxMode);
    }

    static all(
        permissionProfiles: PermissionProfileSummary[] = [],
        permissionProfileApprovalPolicy: AskForApproval = "on-request",
        permissionProfileApprovalsReviewer: ApprovalsReviewer = "user",
        requirements: ModeRequirements | null = null,
    ): AgentMode[] {
        const approvals = readPermissionProfileApprovals();
        const profileModes = permissionProfiles
            .filter(profile => profile.allowed && !profile.id.startsWith(":"))
            .map(profile => new AgentMode(
                `${PERMISSION_PROFILE_MODE_PREFIX}${profile.id}`,
                profile.id,
                profile.description ?? `Use the ${profile.id} Codex permission profile.`,
                null,
                approvals.get(profile.id)?.approvalPolicy ?? permissionProfileApprovalPolicy,
                approvals.get(profile.id)?.approvalsReviewer ?? permissionProfileApprovalsReviewer,
                null,
                null,
                profile.id,
            ));
        const modes = [
            AgentMode.ReadOnly,
            AgentMode.WorkspaceWrite,
            AgentMode.Agent,
            AgentMode.AgentFullAccess,
            ...profileModes,
        ];
        if (requirements === null) return modes;
        // Codex rejects every turn of a mode the requirements forbid, so such modes are not offered.
        // If none is allowed, keep them all: the client still needs a mode to show.
        const allowed = modes.filter(mode => mode.isAllowedBy(requirements));
        return allowed.length > 0 ? allowed : modes;
    }

    static find(modeId: string, availableModes: AgentMode[] = AgentMode.all()): AgentMode | null {
        const match = availableModes.find(m => m.id === modeId);
        return match ?? null;
    }

    static initialSelection(
        availableModes: AgentMode[],
        activePermissionProfileId?: string | null,
        restored?: RestoredPermissions,
    ): {agentMode: AgentMode; restoredPermissions?: RestoredPermissions} {
        const predefinedAgentMode = process.env["INITIAL_AGENT_MODE"];
        const override = predefinedAgentMode && AgentMode.find(predefinedAgentMode, availableModes);
        if (override) return {agentMode: override};

        if (!restored) {
            const profile = !predefinedAgentMode && activePermissionProfileId
                && availableModes.find(mode => mode.permissionProfileId === activePermissionProfileId);
            return {agentMode: profile || AgentMode.defaultMode(availableModes)};
        }

        // Workspace access and Auto review share a sandbox but route approvals differently.
        const reviewer = restored.userReview ? "user" : "auto_review";
        const agentMode = availableModes.find(mode => {
            if (mode.sandboxMode === "workspace-write" && mode.approvalsReviewer !== reviewer) return false;
            return activePermissionProfileId
                ? mode.codexProfileId === activePermissionProfileId
                : mode.sandboxPolicy?.type === restored.sandbox;
        });
        if (!agentMode) throw RequestError.invalidRequest(undefined, "The saved session permissions do not match an available mode.");
        return {agentMode, restoredPermissions: restored};
    }

    /** Auto review, or the closest available mode when requirements remove it. */
    private static defaultMode(availableModes: AgentMode[]): AgentMode {
        const preferred = [AgentMode.DEFAULT_AGENT_MODE, AgentMode.WorkspaceWrite, AgentMode.ReadOnly];
        return preferred.find(mode => availableModes.includes(mode)) ?? availableModes[0] ?? AgentMode.DEFAULT_AGENT_MODE;
    }
}
