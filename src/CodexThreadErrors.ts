/**
 * Classifiers for the Codex app-server errors that ACP has to translate into
 * something other than a bare `-32603 Internal error`.
 *
 * Codex reports these as plain JSON-RPC error messages with no machine-readable
 * discriminator, so matching on the message text is the only option; each
 * predicate keeps the match anchored on the stable part of the phrasing.
 */

import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {ModelProviderError} from "./app-server/v2";

function errorText(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === "string") return err;
    if (err !== null && typeof err === "object" && "message" in err) {
        return String((err as { message: unknown }).message);
    }
    return "";
}

/**
 * Codex materializes a thread's rollout file lazily, on the thread's first
 * user message. `thread/resume` and `thread/archive` read that file, so both
 * fail this way for a thread that was started but never prompted -- and for a
 * thread id Codex has simply never seen.
 */
export function isMissingRolloutError(err: unknown): boolean {
    return errorText(err).includes("no rollout found for thread id");
}

/**
 * Codex has no rollout of `threadId` yet: a thread with no first user message, or one that it
 * does not have. Codex gives these as `invalid_request` with no reason, so the match names the
 * thread in the texts of codex-rs `thread_processor.rs`.
 */
export function isNoRolloutOfThreadError(err: unknown, threadId: string): boolean {
    const code = err !== null && typeof err === "object" && "code" in err ? (err as {code: unknown}).code : undefined;
    if (code !== undefined && code !== -32600) return false;
    const text = errorText(err);
    return text.includes(`thread ${threadId} is not materialized yet`)
        || text.includes(`no rollout found for thread id ${threadId}`)
        || text.includes(`thread not found: ${threadId}`);
}

/** History paging rejects a live thread whose rollout has not been written yet. */
export function isThreadNotMaterializedError(err: unknown): boolean {
    return errorText(err).includes("not materialized");
}

/**
 * `thread/unarchive` answers this for a thread that has no archived rollout:
 * a thread that is not archived, or one Codex has never seen.
 */
export function isMissingArchivedRolloutError(err: unknown): boolean {
    return errorText(err).includes("no archived rollout found for thread id");
}

/**
 * `thread/read` answers this for a thread id that is well-formed but not
 * currently loaded in the app-server process.
 */
export function isThreadNotLoadedError(err: unknown): boolean {
    return errorText(err).includes("thread not loaded:");
}

/**
 * `mcpServerStatus/list` answers this for a thread id that is well-formed but
 * unknown to the app-server process.
 */
export function isThreadNotFoundError(err: unknown): boolean {
    return errorText(err).includes("thread not found:");
}

/**
 * Codex thread ids are UUIDs, so anything else is rejected before lookup. ACP
 * session ids are opaque strings, so a client is free to send an id Codex
 * cannot even parse.
 */
export function isInvalidThreadIdError(err: unknown): boolean {
    const text = errorText(err);
    return text.includes("invalid thread id:") || text.includes("invalid session id:");
}

/**
 * `turn/interrupt` answers this both for a turn that has already finished and
 * for one Codex has not registered as interruptible yet -- a `session/cancel`
 * that lands in the window between the turn's first streamed event and that
 * registration.
 */
export function isNoActiveTurnError(err: unknown): boolean {
    return errorText(err).includes("no active turn to interrupt");
}

/** Review and compact turns reject input until the turn ends. */
export function isNonSteerableTurnError(err: unknown): boolean {
    const text = errorText(err).toLowerCase();
    return text.includes("cannot steer a review turn") || text.includes("cannot steer a compact turn");
}

/**
 * `turn/interrupt` answers this when Codex has since moved on to another turn --
 * most commonly a review's child turn -- registered after the id we sent. The
 * message names the turn Codex considers active, which is the id to retry with.
 */
export function parseExpectedActiveTurnMismatch(err: unknown): {expected: string, found: string} | null {
    const match = errorText(err).match(/expected active turn id (\S+) but found (\S+)/);
    return match ? {expected: match[1]!, found: match[2]!} : null;
}

/**
 * True when the error means "Codex has no persisted thread under this id" for
 * any reason -- unparseable id, unknown id, or an id whose rollout was never
 * materialized.
 */
export function isUnknownThreadError(err: unknown): boolean {
    return isMissingRolloutError(err) || isThreadNotLoadedError(err) || isInvalidThreadIdError(err);
}

/**
 * `thread/resume` answers this when another Codex app-server -- the Codex
 * app, the CLI or an IDE extension -- has the thread loaded. That process
 * holds an exclusive lock on the thread's rollout until it unloads the
 * thread, which can be later than the moment its tab closes. The match is
 * not anchored, so a wrapped message still counts.
 */
export function isThreadActiveWriterError(err: unknown): boolean {
    return /\bthread \S+ already has an active writer\b/.test(errorText(err));
}

/**
 * The ACP error for a thread that another Codex client has loaded. The
 * `reason` field is stable, so a client can recognise the case without
 * parsing the message.
 *
 * `held` has the form of the `held` object of the Claude adapter, so a client
 * can follow the session read-only with `_session/history_tail`. Codex does
 * not tell which process holds the thread, so the object is empty.
 */
export function threadActiveWriterRequestError(threadId: string, err: unknown): RequestError {
    return RequestError.invalidRequest(
        {reason: "thread_active_writer", threadId, held: {}, details: errorText(err)},
        "This Codex session is in use by another Codex client (the Codex app, the CLI or an IDE extension). Close the session there or quit that client, then try again.",
    );
}

/**
 * Why Codex refuses to continue a thread on the current model provider: a thread stays on the provider it was
 * saved with. Codex sends this as structured error data, except for a resume that asks for another provider,
 * which has only text (codex-rs/app-server `config_manager.rs`, rust-v0.174.0).
 */
export function parseModelProviderError(err: unknown): ModelProviderError | null {
    const data = err !== null && typeof err === "object" ? (err as {data?: unknown}).data : null;
    if (data !== null && typeof data === "object" && "type" in data && "modelProvider" in data
        && typeof data.modelProvider === "string") {
        if (data.type === "modelProviderNotConfigured") {
            return {type: data.type, modelProvider: data.modelProvider};
        }
        if (data.type === "modelProviderMismatch" && "currentModelProvider" in data
            && typeof data.currentModelProvider === "string") {
            return {type: data.type, modelProvider: data.modelProvider, currentModelProvider: data.currentModelProvider};
        }
        if (data.type === "modelProviderPolicyConflict" && "requiredModelProvider" in data
            && typeof data.requiredModelProvider === "string") {
            return {type: data.type, modelProvider: data.modelProvider, requiredModelProvider: data.requiredModelProvider};
        }
    }
    const match = errorText(err).match(/Cannot change this thread's model provider from `([^`]+)` to `([^`]+)` on resume/);
    return match ? {type: "modelProviderMismatch", modelProvider: match[1]!, currentModelProvider: match[2]!} : null;
}

/**
 * The ACP error for a session that cannot continue on the current model provider, or `null` for another error.
 * `data.reason` tells the cases apart, and `data.modelProvider` is the provider of the session.
 */
export function modelProviderRequestError(sessionId: string, err: unknown): RequestError | null {
    const error = parseModelProviderError(err);
    if (error === null) return null;
    const details = errorText(err);
    switch (error.type) {
        case "modelProviderMismatch":
            return RequestError.invalidRequest(
                {reason: "model_provider_mismatch", sessionId, modelProvider: error.modelProvider,
                    currentModelProvider: error.currentModelProvider, details},
                `This chat uses model provider "${error.modelProvider}" and cannot continue on "${error.currentModelProvider}". `
                    + `Continue it on "${error.modelProvider}", or start a new session.`,
            );
        case "modelProviderNotConfigured":
            return RequestError.invalidRequest(
                {reason: "model_provider_not_configured", sessionId, modelProvider: error.modelProvider, details},
                `This chat uses model provider "${error.modelProvider}", which is not configured. `
                    + `Configure "${error.modelProvider}" to continue it, or start a new session.`,
            );
        case "modelProviderPolicyConflict":
            return RequestError.invalidRequest(
                {reason: "model_provider_policy_conflict", sessionId, modelProvider: error.modelProvider,
                    requiredModelProvider: error.requiredModelProvider, details},
                details,
            );
    }
}

/** The JSON-RPC code of ACP `ResourceNotFound`. */
export const RESOURCE_NOT_FOUND_CODE = -32002;

/** The ACP error for a session id that Codex has no thread for. */
export function sessionNotFoundRequestError(sessionId: string): RequestError {
    return new RequestError(RESOURCE_NOT_FOUND_CODE, `Session not found: ${sessionId}`, {sessionId});
}

/** The `data.reason` of the error for a request that an archived session does not take. */
export const SESSION_ARCHIVED_REASON = "archived";

/** Without a separate archive operation, an archived thread is a soft-deleted ACP session. */
export function storedSessionError(sessionId: string, err: unknown, separateArchive: boolean): unknown {
    const data = err instanceof RequestError ? err.data : null;
    const archived = errorText(err).startsWith(`session ${sessionId} is archived.`)
        || data !== null && typeof data === "object" && "reason" in data && data.reason === SESSION_ARCHIVED_REASON;
    if (archived) return separateArchive ? sessionArchivedRequestError(sessionId) : sessionNotFoundRequestError(sessionId);
    if (!(err instanceof RequestError) && (isUnknownThreadError(err) || isThreadNotFoundError(err))) {
        return sessionNotFoundRequestError(sessionId);
    }
    return err;
}

/** The ACP error for a request that Codex refuses because the thread is archived. */
export function sessionArchivedRequestError(sessionId: string): RequestError {
    return RequestError.invalidRequest(
        {reason: SESSION_ARCHIVED_REASON, sessionId},
        `Session is archived: ${sessionId}`,
    );
}

/** The JSON-RPC code of an app-server internal error. */
const INTERNAL_ERROR_CODE = -32603;

/**
 * The `account/read` errors of the app-server workspace routing discovery that say nothing about the login.
 * The texts come from `WorkspaceRoutingError` in codex-rs/app-server `account_processor/workspace_routing.rs`
 * (rust-v0.159.1). The discovery runs only for a ChatGPT login that the app-server already holds.
 * It makes a network call to the ChatGPT backend (`accounts/check`).
 *
 * - `DiscoveryFailed` covers every failure of `accounts/check` except a 401: no connection, a network policy
 *   denial, a bad JSON answer, and every other HTTP status. The text has no status, so a 403 of a deactivated
 *   account or of a removed workspace also matches. The session then opens, and the first turn fails with
 *   the real error of the backend.
 * - `DiscoveryTimeout` is the 15 s limit of the whole read. It also covers the config load, the wait for
 *   another discovery of the same account, and the token refresh after a 401. The config load is local and
 *   fast, the other two are network calls.
 *
 * Two texts of the enum are not in the set. `DiscoveryCancelled` comes only from a closed semaphore, and the
 * app-server never closes it. `Shutdown` comes from an app-server that stops, so it is not a network failure.
 */
const ACCOUNT_READ_UNAVAILABLE_MESSAGES = new Set([
    "workspace routing discovery failed",
    "workspace routing discovery timed out",
]);

/**
 * The `account/read` errors that say that the login does not work, so the user must log in again.
 * - `DiscoveryUnauthorized`: the backend refused the token with 401, also after a token refresh.
 * - `MissingWorkspace`: the selected workspace of the login is not in the accounts of the user.
 * - `MissingAccountId`: the ChatGPT login has no account id.
 */
const ACCOUNT_READ_AUTH_FAILURE_MESSAGES = new Set([
    "workspace routing discovery unauthorized (401)",
    "selected workspace missing from routing discovery",
    "workspace routing requires a ChatGPT account id",
]);

/** The `account/read` error when another client logged in or out while the read ran (`AccountChanged`). */
const ACCOUNT_READ_ACCOUNT_CHANGED_MESSAGE = "account changed during workspace routing discovery";

/** The text of an app-server internal error, or `null` for another error. */
function internalErrorText(err: unknown): string | null {
    if (err === null || typeof err !== "object" || (err as {code?: unknown}).code !== INTERNAL_ERROR_CODE) {
        return null;
    }
    return errorText(err);
}

/**
 * True when `account/read` failed without an answer about the login, because the ChatGPT backend did not answer.
 * Such a failure does not mean "not logged in". It also tells that the app-server holds a ChatGPT login,
 * because only such a login runs the discovery. The app-server sends the error as an internal error with only
 * the text of the routing error, so the match needs the code and the whole message. Another phrasing does not
 * match, and the error then stays an error, as before.
 */
export function isAccountReadUnavailableError(err: unknown): boolean {
    const text = internalErrorText(err);
    return text !== null && isWorkspaceRoutingUnavailableMessage(text);
}

/**
 * True for the whole text of a routing discovery that got no answer from the ChatGPT backend. A turn of a ChatGPT
 * login runs the same discovery before each model request, and fails with this text as its error.
 */
export function isWorkspaceRoutingUnavailableMessage(text: string): boolean {
    return ACCOUNT_READ_UNAVAILABLE_MESSAGES.has(text);
}

/**
 * True when `account/read` failed because the login does not work, see {@link ACCOUNT_READ_AUTH_FAILURE_MESSAGES}.
 * The agent then needs a new login, as for a missing login.
 */
export function isAccountReadAuthFailureError(err: unknown): boolean {
    const text = internalErrorText(err);
    return text !== null && ACCOUNT_READ_AUTH_FAILURE_MESSAGES.has(text);
}

/** True when `account/read` failed because another client logged in or out while the read ran. */
export function isAccountReadAccountChangedError(err: unknown): boolean {
    return internalErrorText(err) === ACCOUNT_READ_ACCOUNT_CHANGED_MESSAGE;
}
