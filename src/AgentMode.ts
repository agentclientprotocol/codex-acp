import type {
    ApprovalsReviewer,
    AskForApproval,
    ConfigRequirements,
    PermissionProfileSummary,
    SandboxMode,
    SandboxPolicy,
    ThreadSettings,
} from "./app-server/v2";
import type {ExperimentalThreadForkResponse, ExperimentalThreadResumeResponse, ExperimentalThreadStartResponse} from "./CodexAppServerClient";
import {RequestError, type SessionConfigOption, type SessionMode, type SessionModeState} from "@agentclientprotocol/sdk/unstable";
import {AIR_KIND_KEY, airOnlyMeta} from "./AirExtension";

export const MODE_CONFIG_ID = "mode";
const PERMISSION_PROFILE_MODE_PREFIX = "permission-profile:";

type AgentModeKind = "plan" | "auto_review" | "standard" | "full_access";

// Codex supports external isolation as a policy and a requirement, but not a thread/start sandbox selector.
type SandboxModeRequirement = SandboxMode | "external-sandbox";

/** Codex can resolve permissions more restrictive than the corresponding ACP preset. */
export type RestoredPermissions = {
    sandbox: SandboxPolicy["type"] | null;
    approvalPolicy?: AskForApproval;
    userReview: boolean;
};

export type AgentModeSelection = {
    agentMode: AgentMode;
    /** Distinguish overlapping requests even when they select the same mode. */
    pendingMode?: {mode: AgentMode};
    /** Keep Codex's resolved permissions until the client selects a preset. */
    restoredPermissions?: RestoredPermissions;
};

/** Managed requirements (`configRequirements/read`) that limit the settings Codex accepts for a turn. */
export type ModeRequirements = {
    allowedApprovalPolicies?: AskForApproval[] | null,
    allowedApprovalsReviewers?: ApprovalsReviewer[] | null,
    allowedSandboxModes?: SandboxModeRequirement[] | null,
    allowedPermissionProfiles?: ConfigRequirements["allowedPermissionProfiles"],
};

export type ModeConfig = {
    permissionProfiles?: PermissionProfileSummary[],
    approvalPolicy?: AskForApproval,
    approvalsReviewer?: ApprovalsReviewer,
    workspaceWritePolicy?: Extract<SandboxPolicy, {type: "workspaceWrite"}>,
    /** Null when Codex reports no managed requirements. */
    modeRequirements?: ModeRequirements | null,
};

/** An ACP mode: approval settings plus the Codex access it applies. See docs/permissions.md. */
export class AgentMode {
    private constructor(
        readonly id: string,
        readonly name: string,
        readonly description: string,
        readonly kind: AgentModeKind | null,
        readonly approvalPolicy: AskForApproval,
        readonly approvalsReviewer: ApprovalsReviewer,
        readonly sandboxPolicy: SandboxPolicy | null,
        readonly sandboxMode: SandboxModeRequirement | null,
        readonly permissionProfileId: string | null = null,
    ) {}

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
        AgentMode.WorkspaceWrite.sandboxPolicy,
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

    static readonly ExternalSandbox = new AgentMode(
        "external-sandbox",
        "Host sandbox",
        "Ask before untrusted commands and file changes in the host's sandbox.",
        "standard",
        "untrusted",
        "user",
        {type: "externalSandbox", networkAccess: "restricted"},
        "external-sandbox",
    );

    static readonly SharedHost = new AgentMode(
        "shared-host",
        "Managed by Codex host",
        "Change approval and sandbox settings on the shared Codex host.",
        null,
        "on-request",
        "user",
        null,
        null,
    );

    static DEFAULT_AGENT_MODE = AgentMode.Agent;

    get codexProfileId(): string | null {
        if (this === AgentMode.ExternalSandbox || this === AgentMode.SharedHost) return null;
        return this.permissionProfileId ?? (this.sandboxMode === "workspace-write" ? ":workspace" : `:${this.sandboxMode}`);
    }

    static selected(session?: AgentModeSelection): AgentMode | null {
        // A shared session displays its authority without resending stale local grants.
        if (session?.agentMode === AgentMode.SharedHost) return null;
        if (session?.pendingMode) return session.pendingMode.mode;
        return session && !session.restoredPermissions ? session.agentMode : null;
    }

    get permissionSettings() {
        // This display mode is never a set of permission overrides for the host.
        if (this === AgentMode.SharedHost) return {};
        return {
            approvalPolicy: this.approvalPolicy,
            approvalsReviewer: this.approvalsReviewer,
            ...(this.sandboxPolicy && {sandboxPolicy: this.sandboxPolicy}),
            ...(this.permissionProfileId && {permissions: this.permissionProfileId}),
        };
    }

    static threadPermissions(
        thread: ExperimentalThreadStartResponse | ExperimentalThreadResumeResponse | ExperimentalThreadForkResponse | ThreadSettings,
    ) {
        const activePermissionProfileId = thread.activePermissionProfile?.id ?? null;
        const sandbox = ("sandbox" in thread ? thread.sandbox : thread.sandboxPolicy)?.type ?? null;
        if (!sandbox && !activePermissionProfileId) return {activePermissionProfileId};
        const restoredPermissions = {sandbox, approvalPolicy: thread.approvalPolicy, userReview: thread.approvalsReviewer === "user"};
        return {activePermissionProfileId, restoredPermissions};
    }

    /** Only AIR gets the mode kind, in `_meta.jetbrains.air.kind`. */
    private toSessionMode(airClient: boolean): SessionMode {
        const meta = this.kind === null ? undefined : airOnlyMeta(airClient, AIR_KIND_KEY, this.kind);
        return {
            id: this.id,
            name: this.name,
            description: this.description,
            ...(meta ? {_meta: meta} : {}),
        };
    }

    toSessionModeState(airClient: boolean, availableModes: AgentMode[]): SessionModeState {
        return {
            availableModes: availableModes.map(mode => mode.toSessionMode(airClient)),
            currentModeId: this.id
        };
    }

    toConfigOption(airClient: boolean, availableModes: AgentMode[]): SessionConfigOption {
        const toOptions = (modes: AgentMode[]) => modes.map(mode => {
            const {id, ...option} = mode.toSessionMode(airClient);
            return {value: id, ...option};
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
    isAllowedBy(requirements: ModeRequirements): boolean {
        if (this === AgentMode.ExternalSandbox && requirements.allowedPermissionProfiles != null) return false;
        const allows = <T>(allowed: T[] | null | undefined, value: T | null) =>
            allowed == null || value === null || allowed.includes(value);
        return allows(requirements.allowedApprovalPolicies, this.approvalPolicy)
            && allows(requirements.allowedApprovalsReviewers, this.approvalsReviewer)
            && allows(requirements.allowedSandboxModes, this.sandboxMode);
    }

    private withWorkspacePolicy(policy: ModeConfig["workspaceWritePolicy"]): AgentMode {
        if (!policy) return this;
        const description = this === AgentMode.WorkspaceWrite
            ? "Edit files allowed by the configured sandbox and ask for approval when required."
            : this.description;
        return new AgentMode(this.id, this.name, description, this.kind, this.approvalPolicy,
            this.approvalsReviewer, policy, this.sandboxMode);
    }

    static all({
        permissionProfiles = [], approvalPolicy = "on-request", approvalsReviewer = "user",
        workspaceWritePolicy, modeRequirements,
    }: ModeConfig = {}): AgentMode[] {
        const profileModes = permissionProfiles
            .filter(profile => profile.allowed && !profile.id.startsWith(":"))
            .map(profile => new AgentMode(
                `${PERMISSION_PROFILE_MODE_PREFIX}${profile.id}`,
                profile.id,
                profile.description ?? `Use the ${profile.id} Codex permission profile.`,
                null,
                approvalPolicy,
                approvalsReviewer,
                null,
                null,
                profile.id,
            ));
        const modes = [
            AgentMode.ReadOnly,
            AgentMode.WorkspaceWrite.withWorkspacePolicy(workspaceWritePolicy),
            AgentMode.Agent.withWorkspacePolicy(workspaceWritePolicy),
            AgentMode.AgentFullAccess,
            ...profileModes,
        ];
        // The client still needs a default if no ordinary mode is allowed. Never use host isolation as that fallback.
        const allowed = modeRequirements ? modes.filter(mode => mode.isAllowedBy(modeRequirements)) : modes;
        const available = allowed.length > 0 ? allowed : modes;
        if (process.env["CODEX_ACP_EXTERNAL_SANDBOX"] === "true" && AgentMode.ExternalSandbox.isAllowedBy(modeRequirements ?? {})) {
            available.push(AgentMode.ExternalSandbox);
        }
        return available;
    }

    static find(modeId: string, availableModes: AgentMode[]): AgentMode | null {
        return availableModes.find(mode => mode.id === modeId) ?? null;
    }

    static initialSelection(
        availableModes: AgentMode[],
        activePermissionProfileId?: string | null,
        restored?: RestoredPermissions,
    ): AgentModeSelection {
        const predefinedAgentMode = process.env["INITIAL_AGENT_MODE"];
        const override = predefinedAgentMode && AgentMode.find(predefinedAgentMode, availableModes);
        if (override) return {agentMode: override};

        if (!restored) {
            const profile = !predefinedAgentMode && activePermissionProfileId
                && availableModes.find(mode => mode.permissionProfileId === activePermissionProfileId);
            // Read-only comes first if neither workspace mode is available.
            const agentMode = profile
                || AgentMode.find(AgentMode.DEFAULT_AGENT_MODE.id, availableModes)
                || AgentMode.find(AgentMode.WorkspaceWrite.id, availableModes)
                || availableModes[0]!;
            return {agentMode};
        }

        // Workspace access and Auto review share a sandbox but route approvals differently.
        const reviewer = restored.userReview ? "user" : "auto_review";
        const agentMode = availableModes.find(mode => {
            if (mode.sandboxMode === "workspace-write" && mode.approvalsReviewer !== reviewer) return false;
            return activePermissionProfileId
                ? mode.codexProfileId === activePermissionProfileId
                : mode.sandboxPolicy?.type === restored.sandbox;
        });
        if (!agentMode) throw RequestError.invalidRequest(undefined, "The session permissions do not match an available mode.");
        return {agentMode, restoredPermissions: restored};
    }
}
