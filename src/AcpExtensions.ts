import type {
    ClientContext,
    ContentBlock,
    LoadSessionResponse,
    NewSessionResponse,
    ResumeSessionResponse,
    SessionId,
} from "@agentclientprotocol/sdk/unstable";
import {
    GOAL_CONTROL_METHOD,
    LEGACY_GOAL_CONTROL_METHOD,
    type GoalControlRequest,
} from "./GoalExtension";
import {
    ASYNC_TASK_STOP_METHOD,
    type AsyncTaskStopExtRequest,
} from "./async-tasks/AsyncTaskExtension";

import {SESSION_REWIND_METHOD, type SessionRewindRequest} from "./SessionRewind";
import {
    SESSION_READ_METHOD,
    SESSION_READ_META_KEY,
    SESSION_ALREADY_OPEN_REASON,
    sessionReadCapability,
    type SessionReadCapability,
    type SessionReadRequest,
    type SessionReadResponse,
} from "./SessionRead";

export {
    AUTH_STATUS_META_KEY,
    AUTH_STATUS_UPDATE_METHOD,
    authStatusCapability,
    sameAuthStatus,
    type AuthStatus,
    type AuthStatusCapability,
    type AuthStatusKind,
    type AuthStatusUpdateNotification,
} from "./AuthStatusMeta";

export {
    GOAL_CONTROL_ACTIONS,
    GOAL_CONTROL_METHOD,
    GOAL_EXTENSION_VERSION,
    LEGACY_GOAL_CONTROL_METHOD,
    type GoalCapability,
    type GoalControlAction,
    type GoalControlRequest,
    type GoalSnapshot,
    type GoalStatus,
} from "./GoalExtension";

export {
    SESSION_ALREADY_OPEN_REASON,
    SESSION_READ_META_KEY,
    SESSION_READ_METHOD,
    sessionReadCapability,
    type SessionReadCapability,
    type SessionReadRequest,
    type SessionReadResponse,
};

export const LEGACY_SET_SESSION_MODEL_METHOD = "session/set_model";
export const SIDE_QUESTION_METHOD = "_session/side_question";
export const SESSION_STEERING_METHOD = "_session/steering";
export const PROVIDERS_MODELS_METHOD = "_providers/models";

export type LegacySessionModel = {
    modelId: string;
    name: string;
    description?: string | null;
}

export type LegacySessionModelState = {
    availableModels: Array<LegacySessionModel>;
    currentModelId: string;
}

export type LegacySetSessionModelRequest = {
    sessionId: SessionId;
    modelId: string;
}

export type LegacySetSessionModelResponse = {}

export type LegacyNewSessionResponse = NewSessionResponse & {
    models?: LegacySessionModelState | null;
}

export type LegacyLoadSessionResponse = LoadSessionResponse & {
    models?: LegacySessionModelState | null;
}

export type LegacyResumeSessionResponse = ResumeSessionResponse & {
    models?: LegacySessionModelState | null;
}

export type ExtMethodRequest =
    AuthenticationStatusRequest
    | AuthenticationLogoutRequest
    | LegacySetSessionModelExtRequest
    | {method: typeof SIDE_QUESTION_METHOD; params: {sessionId: string; question: string}}
    | SessionSteeringExtRequest
    | SessionReadExtRequest
    | GoalControlExtRequest
    | AsyncTaskStopExtRequest
    | SessionRewindExtRequest

export function isExtMethodRequest(request: { method: string, params: Record<string, unknown> }): request is ExtMethodRequest {
    return request.method === "authentication/status"
        || request.method === "authentication/logout"
        || request.method === LEGACY_SET_SESSION_MODEL_METHOD
        || request.method === GOAL_CONTROL_METHOD
        || request.method === LEGACY_GOAL_CONTROL_METHOD
        || request.method === SIDE_QUESTION_METHOD
        || request.method === SESSION_STEERING_METHOD
        || request.method === SESSION_READ_METHOD
        || request.method === ASYNC_TASK_STOP_METHOD
        || request.method === SESSION_REWIND_METHOD;
}

/**
 * @deprecated Legacy pull method; it drops the ChatGPT `planType` and predates
 * the standard `logout` method. Listen to the `authStatus` extension instead:
 * the agent pushes `_auth/status_update` (see `AuthStatusMeta.ts`), which
 * follows the upstream auth-identity RFD.
 */
export type AuthenticationStatusRequest = { method: "authentication/status", params: {} }
export type AuthenticationStatusResponse = { type: "api-key" } | { type: "chat-gpt", email: string } | { type: "gateway", name: string } | { type: "unauthenticated" }

export type AuthenticationLogoutRequest = { method: "authentication/logout", params: {} }
export type AuthenticationLogoutResponse = {}

export type LegacySetSessionModelExtRequest = {
    method: typeof LEGACY_SET_SESSION_MODEL_METHOD;
    params: LegacySetSessionModelRequest;
}

export type GoalControlExtRequest = {
    method: typeof GOAL_CONTROL_METHOD | typeof LEGACY_GOAL_CONTROL_METHOD;
    params: GoalControlRequest;
}

export type SessionRewindExtRequest = {
    method: typeof SESSION_REWIND_METHOD;
    params: SessionRewindRequest;
}

export async function legacySetSessionModel(
    connection: Pick<ClientContext, "request">,
    params: LegacySetSessionModelRequest,
): Promise<LegacySetSessionModelResponse> {
    return await connection.request<LegacySetSessionModelResponse, LegacySetSessionModelRequest>(LEGACY_SET_SESSION_MODEL_METHOD, params);
}

export type SessionSteerRequest = {
    sessionId: SessionId;
    prompt: ContentBlock[];
    _meta?: {
        steering?: {
            /** Leave idle input unconsumed so the host can own a normal prompt lifecycle. */
            idleBehavior?: "promptRequired";
        };
    };
}

export type SessionSteeringResponse =
    | {outcome: "injected" | "startedNewTurn" | "failed"}
    | {outcome: "promptRequired", reason: "noRunningTurn"}

export type SessionSteeringExtRequest = {
    method: typeof SESSION_STEERING_METHOD;
    params: SessionSteerRequest;
}

export async function steerSessionWithFallback(
    connection: Pick<ClientContext, "request">,
    params: SessionSteerRequest,
): Promise<SessionSteeringResponse> {
    return await connection.request<SessionSteeringResponse, SessionSteerRequest>(SESSION_STEERING_METHOD, params);
}

export type SessionReadExtRequest = {
    method: typeof SESSION_READ_METHOD;
    params: SessionReadRequest;
}

export async function readSessionWithFallback(
    connection: Pick<ClientContext, "request">,
    params: SessionReadRequest,
): Promise<SessionReadResponse> {
    return await connection.request<SessionReadResponse, SessionReadRequest>(SESSION_READ_METHOD, params);
}
