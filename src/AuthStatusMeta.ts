import type {AuthStatusResponse} from "@agentclientprotocol/sdk/unstable";
import type {Account, AccountUpdatedNotification, GetAccountResponse} from "./app-server/v2";
import type {AuthMode} from "./app-server/AuthMode";
import type {PlanType} from "./app-server/PlanType";
import {recordOrNull} from "./permissions/json";

/**
 * Legacy notification for the agent's display identity. A provider can have a
 * label even when ACP reports its credential state as unknown. See docs/auth-status.md.
 */
export const AUTH_STATUS_UPDATE_METHOD = "_auth/status_update";
export const AUTH_STATUS_META_KEY = "authStatus";

/** Category of the credential the agent uses. Clients tolerate unknown values. */
export type AuthStatusKind = "account" | "api_key" | "gateway" | "external" | "none";

export interface AuthStatusAccount {
    email?: string;
    organization?: string;
    /** Vendor plan/license string, not normalized. */
    plan?: string;
}

export interface AuthStatus {
    kind: AuthStatusKind;
    /** Human-readable, agent-defined; usable as a UI string on its own. */
    label: string;
    /**
     * Optional secondary line (gateway provider, key source, ...). Clients
     * render `label` first and fall back to `account.email` when there is no
     * detail.
     */
    detail?: string;
    account?: AuthStatusAccount;
    /** Vendor-namespaced extras. */
    vendor?: Record<string, unknown>;
}

/** Params of the `_auth/status_update` notification. */
export type AuthStatusUpdateNotification = {
    authStatus: AuthStatus;
}

/**
 * Capability advertised in the `initialize` response under
 * `agentCapabilities._meta.authStatus`: an empty object whose presence means
 * "this agent pushes its identity". It is never a status payload, and it gates
 * nothing the client sends — the client only listens.
 */
export type AuthStatusCapability = {}

export function authStatusCapability(): AuthStatusCapability {
    return {};
}

export type ConfiguredAuthState = "authenticated" | "unauthenticated" | "not_required" | "unknown";

/** A null result delegates to Codex's account/read for providers with a native account. */
export function configuredProviderAuthState(
    id: string, config: Record<string, unknown> | null, startupEnv: Readonly<Record<string, string>> = {},
): ConfiguredAuthState | null {
    const envValue = (name: string) => Object.hasOwn(startupEnv, name) ? startupEnv[name]
        : Object.hasOwn(process.env, name) ? process.env[name] : undefined;
    if (config?.["requires_openai_auth"] === true || ["amazon-bedrock", "amazon-bedrock-runtime", "gcp"].includes(id)) return null;
    if (typeof config?.["env_key"] === "string") {
        return envValue(config["env_key"])?.trim() ? "authenticated" : "unauthenticated";
    }
    if (typeof config?.["experimental_bearer_token"] === "string" && config["experimental_bearer_token"].trim()) {
        return "authenticated";
    }
    let opaqueHeaders = false;
    for (const field of ["http_headers", "env_http_headers"]) {
        for (const [name, value] of Object.entries(recordOrNull(config?.[field]) ?? {})) {
            const header = typeof value === "string" && field === "env_http_headers" ? envValue(value) : value;
            if (name.toLowerCase() === "x-client-feature-id" && header === "codex") continue;
            if (/^(authorization|api-key|x-api-key)$/i.test(name) && typeof header === "string" && header.trim()) return "authenticated";
            opaqueHeaders = true;
        }
    }
    if (opaqueHeaders || config?.["auth"] || config?.["aws"] || config?.["gateway_oauth"]
        || config?.["credential_file"] || Object.keys(recordOrNull(config?.["query_params"]) ?? {}).length) return "unknown";
    const baseUrl = config?.["base_url"];
    if (baseUrl == null && (id === "ollama" || id === "lmstudio")) return "not_required";
    const url = typeof baseUrl === "string" && URL.canParse(baseUrl) ? new URL(baseUrl) : null;
    // Custom gateways can carry credentials in their URL, including in the path.
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search
        || !["/", "/v1", "/v1/"].includes(url.pathname)) return "unknown";
    const local = url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (local || config?.["requires_openai_auth"] === false) return "not_required";
    return "unknown";
}

/** Only display fields reach ACP; in particular don't copy the account/read result or gateway config. */
export function toAcpAuthStatus(identity: AuthStatus, read: Pick<GetAccountResponse, "account" | "requiresOpenaiAuth">): AuthStatusResponse {
    if (identity.kind === "none") {
        return {state: read.requiresOpenaiAuth ? "unauthenticated" : "not_required"};
    }
    const organization = identity.kind === "account" && read.account?.type === "chatgpt" ? read.account.workspaceName : null;
    return {
        state: "authenticated",
        accounts: [{
            label: identity.label,
            active: true,
            ...(identity.detail && {description: identity.detail}),
            ...(identity.account?.email && {email: identity.account.email}),
            ...(organization && {organization}),
        }],
    };
}

const NOT_LOGGED_IN_LABEL = "Not logged in";
const DEFAULT_GATEWAY_LABEL = "Custom model gateway";
/** Agent-owned `model_provider` ID that the JetBrains Air Gateway setup writes. */
const AIR_GATEWAY_PROVIDER_ID = "wire";
/** Same label the Junie agent reports for this gateway, so AIR shows one name. */
const AIR_GATEWAY_LABEL = "JetBrains Air Gateway";

const PLAN_DISPLAY_NAMES: Record<string, string> = {
    free: "Free",
    go: "Go",
    plus: "Plus",
    pro: "Pro",
    team: "Team",
    business: "Business",
    enterprise: "Enterprise",
    edu: "Edu",
};

/**
 * Display name for a Codex plan; unknown raw values are capitalized so the
 * label stays truthful when the enum grows.
 */
export function planTypePresentable(planType: PlanType | string | null | undefined): string | null {
    if (!planType || planType === "unknown") {
        return null;
    }
    return PLAN_DISPLAY_NAMES[planType] ?? capitalize(planType);
}

function capitalize(value: string): string {
    return value.charAt(0).toUpperCase() + value.slice(1);
}

function chatGptLabel(planType: PlanType | null | undefined): string {
    const plan = planTypePresentable(planType);
    return plan === null ? "ChatGPT" : `ChatGPT ${plan}`;
}

/**
 * Agent-owned gateway routing: the `gateway` auth method, or Codex's own config.
 * `label` is the type line and stays constant; the provider name is the
 * specifics, so it rides in `detail` (line 2) the way every other kind does.
 */
export function gatewayStatus(providerName?: string | null): AuthStatus {
    const detail = typeof providerName === "string" && providerName.trim().length > 0
        ? providerName.trim()
        : undefined;
    return {
        kind: "gateway",
        label: DEFAULT_GATEWAY_LABEL,
        ...(detail === undefined ? {} : {detail}),
    };
}

/**
 * Status for the agent-owned provider ID. Matching the bare `wire` ID is
 * deliberate: it is a display-only heuristic, not proof of where the config
 * came from, and the provider name, URL and route are not checked
 * (see `docs/air-extensions.md`, "Auth source display").
 */
export function agentConfiguredProviderStatus(providerId: string | null): AuthStatus {
    if (providerId?.trim().toLowerCase() === AIR_GATEWAY_PROVIDER_ID) {
        return {kind: "gateway", label: AIR_GATEWAY_LABEL};
    }
    return gatewayStatus(providerId);
}

export function unauthenticatedStatus(): AuthStatus {
    return {
        kind: "none",
        label: NOT_LOGGED_IN_LABEL,
    };
}

/** Maps the app-server `account/read` result. */
export function fromAccount(account: Account | null): AuthStatus {
    if (account === null) {
        return unauthenticatedStatus();
    }
    switch (account.type) {
        case "chatgpt": {
            const accountInfo: AuthStatusAccount = {};
            if (account.email) {
                accountInfo.email = account.email;
            }
            if (account.planType) {
                accountInfo.plan = account.planType;
            }
            return {
                kind: "account",
                label: chatGptLabel(account.planType),
                ...(Object.keys(accountInfo).length > 0 ? {account: accountInfo} : {}),
            };
        }
        case "apiKey":
            return {
                kind: "api_key",
                label: "OpenAI API key",
            };
        case "amazonBedrock":
            return {
                kind: "external",
                label: "AWS Bedrock",
            };
        case "gcp":
            return {
                kind: "external",
                label: "Google Cloud",
            };
    }
}

/**
 * Maps the coarser `account/updated` push, which carries no email. The last
 * known email is kept only when the account kind did not change; otherwise it
 * is dropped until the next full `account/read`.
 */
export function fromAccountUpdated(
    notification: AccountUpdatedNotification,
    previous?: AuthStatus | null,
): AuthStatus {
    const authMode: AuthMode | null = notification.authMode;
    if (authMode === null) {
        return unauthenticatedStatus();
    }
    switch (authMode) {
        case "chatgpt":
        case "chatgptAuthTokens": {
            const status: AuthStatus = {
                kind: "account",
                label: chatGptLabel(notification.planType),
            };
            const accountInfo: AuthStatusAccount = {};
            const previousEmail = previous?.kind === "account" ? previous.account?.email : undefined;
            if (previousEmail) {
                accountInfo.email = previousEmail;
            }
            if (notification.planType) {
                accountInfo.plan = notification.planType;
            }
            if (Object.keys(accountInfo).length > 0) {
                status.account = accountInfo;
            }
            return status;
        }
        case "apikey":
            return {
                kind: "api_key",
                label: "OpenAI API key",
            };
        case "personalAccessToken":
            return {
                kind: "api_key",
                label: "OpenAI personal access token",
            };
        case "bedrockApiKey":
        case "bedrockAccessKeys":
            return {
                kind: "external",
                label: "AWS Bedrock",
            };
        case "agentIdentity":
            return {
                kind: "external",
                label: "Agent identity",
            };
        case "headers":
            return gatewayStatus();
    }
}

/**
 * Maps the `account/updated` push onto the last known account of the agent. A logout gives `null`.
 * The push carries no email, so a ChatGPT account keeps the email of `previous` when `previous` is a
 * ChatGPT account too. The push cannot fill the other account shapes, so the other modes keep `previous`
 * until the next account read.
 */
export function accountFromUpdated(notification: AccountUpdatedNotification, previous: Account | null): Account | null {
    switch (notification.authMode) {
        case null:
            return null;
        case "chatgpt":
        case "chatgptAuthTokens": {
            const previousChatGpt = previous?.type === "chatgpt" ? previous : null;
            return {
                type: "chatgpt",
                email: previousChatGpt?.email ?? null,
                planType: notification.planType ?? previousChatGpt?.planType ?? "unknown",
                workspaceName: previousChatGpt?.workspaceName ?? null,
            };
        }
        case "apikey":
        case "personalAccessToken":
            return {type: "apiKey"};
        default:
            return previous;
    }
}

/**
 * Do two payloads carry the same information? Compares every rendered field,
 * so a richer read of the same login is NOT the same. Callers use it to drop a
 * push that would tell the client nothing new: the identity is read on many
 * occasions (`initialize`, each session create, each `account/updated`) and
 * almost all of them see the login that is already reported.
 *
 * A missing `previous` means "nothing reported yet", which never equals a payload.
 */
export function sameAuthStatus(previous: AuthStatus | null | undefined, next: AuthStatus): boolean {
    if (!previous) {
        return false;
    }
    return previous.kind === next.kind
        && previous.label === next.label
        && previous.detail === next.detail
        && previous.account?.email === next.account?.email
        && previous.account?.organization === next.account?.organization
        && previous.account?.plan === next.account?.plan
        // Vendor extras are an open bag, so compare them structurally. Both
        // sides are built here from the same key order, so a string compare is
        // enough and costs nothing on the usual `undefined`/`undefined` pair.
        && JSON.stringify(previous.vendor) === JSON.stringify(next.vendor);
}
