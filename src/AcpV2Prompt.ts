import * as acp from "@agentclientprotocol/sdk/unstable";
import type * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {ServerNotification} from "./app-server";
import {readableServiceErrorMessage, userFacingFailureMessage} from "./ServiceErrorMessage";
import {ErrorCodes, ResponseError} from "vscode-jsonrpc";
import {QuotaExceededError} from "./AccountQuota";
import {createHash, randomUUID} from "node:crypto";

const KEYED_PROMPT_ID_PREFIX = "acp-prompt-v1:";

/** Older adapters used this prefix as the entire ID. Keep it stable so retries find saved messages. */
export function promptKeyPrefix(sessionId: string, key: acpV2.IdempotencyKey): string {
    return KEYED_PROMPT_ID_PREFIX + createHash("sha256").update(JSON.stringify([sessionId, key])).digest("hex");
}

/** Read the key prefix from an ID saved with or without a random suffix. */
export function storedPromptKeyPrefix(id: string): string | null {
    if (!id.startsWith(KEYED_PROMPT_ID_PREFIX)) return null;
    return id.split(":", 2).join(":");
}

/** Shares pending requests and remembers insertions until the session closes or the connection ends. */
export class AcpV2PromptKeys {
    private inserted = new Map<string, string>();
    private readonly pending = new Map<string, {
        controller: AbortController;
        response: Promise<acpV2.PromptResponse>;
    }>();
    private historyRead: Promise<void> | null = null;

    /** Concurrent prompts share the first history read. A failed read can be retried. */
    async retainedMessageId(prefix: string, read: () => Promise<Map<string, string>>): Promise<string | null> {
        this.historyRead ??= read().then(ids => {
            this.inserted = ids;
        }, error => {
            this.historyRead = null;
            throw error;
        });
        await this.historyRead;
        return this.inserted.get(prefix) ?? null;
    }

    /** A cancellation from any pending request withdraws the shared prompt while it is queued. */
    submit(
        prefix: string,
        signal: AbortSignal | undefined,
        insert: (messageId: string, signal: AbortSignal) => Promise<acpV2.PromptResponse>,
    ): Promise<acpV2.PromptResponse> {
        const messageId = this.inserted.get(prefix);
        if (messageId !== undefined) return Promise.resolve({messageId});
        let entry = this.pending.get(prefix);
        const controller = entry?.controller ?? new AbortController();
        const withdraw = () => controller.abort();
        if (signal?.aborted) withdraw();
        else signal?.addEventListener("abort", withdraw, {once: true});

        if (!entry) {
            // The suffix distinguishes new insertions after the adapter forgets a key.
            const response = insert(`${prefix}:${randomUUID()}`, controller.signal).then(result => {
                this.inserted.set(prefix, result.messageId);
                return result;
            }).finally(() => this.pending.delete(prefix));
            entry = {controller, response};
            this.pending.set(prefix, entry);
        }
        if (!signal) return entry.response;
        return entry.response.finally(() => signal.removeEventListener("abort", withdraw));
    }
}

/**
 * Lets a prompt report when Codex records its user message. On v2 that moment, not the turn
 * start, is when the prompt counts as inserted.
 */
export type UserMessageInsertion = {
    /** A shared question can be answered elsewhere while this reply is still preparing its own turn. */
    cancelBeforeDispatch?: AbortSignal;
    /** Sent as `clientUserMessageId` on `turn/start`; Codex echoes it as `userMessage.clientId`. */
    clientUserMessageId: string;
    onInserted: () => Promise<void>;
    /**
     * An adopted turn was already running when Codex steered this input into it.
     * Withdrawing this prompt must not interrupt that turn.
     * `cursor` is whether the turn starts with this prompt after an earlier turn, so the prompt has a cursor.
     */
    onTurnStarted?: (turn: {threadId: string, turnId: string, adopted: boolean, cursor: boolean}) => void;
    /** Reports terminal work failure without changing the v1 prompt response or depending on AIR. */
    onFailure?: (error: acpV2.Error) => void;
};

/**
 * Whether Codex is recording the user message sent with `clientUserMessageId`. V1 prompts have no client id.
 * Codex records the message only after pre-turn work (compaction, MCP startup, hooks), and a
 * blocking hook can skip it. Match on the id: steered or Codex-originated user messages share
 * the turn.
 */
export function isInsertedUserMessage(
    event: ServerNotification,
    threadId: string,
    clientUserMessageId: string | null,
): boolean {
    return (event.method === "item/started" || event.method === "item/completed")
        && event.params.threadId === threadId
        && event.params.item.type === "userMessage"
        && (event.params.item.clientId ?? null) === clientUserMessageId;
}

/** The identity and cancellation of a native v2 prompt offered to a running turn. */
export interface V2SteeringPrompt {
    messageId: string;
    signal: AbortSignal;
}

const SUPPORTED_PROMPT_CONTENT_TYPES = new Set(["text", "image", "resource_link", "resource"]);

export function assertPromptContentSupported(params: {prompt: Array<{type: string}>}): void {
    for (const block of params.prompt) {
        if (!SUPPORTED_PROMPT_CONTENT_TYPES.has(block.type)) {
            throw acp.RequestError.invalidParams(undefined, `Unsupported content block type: ${block.type}`);
        }
    }
}

/**
 * v2 content blocks are the v1 ones plus reserved custom/future types, which codex-acp does not
 * handle and rejects.
 */
export function toV1PromptRequest(params: acpV2.PromptRequest): acp.PromptRequest {
    assertPromptContentSupported(params);
    const {idempotencyKey: _key, ...request} = params;
    return request as acp.PromptRequest;
}

/**
 * Carry v1 metadata into v2 and report terminal failures through the standard error
 * stop reason. Cancellation takes precedence over errors raised while aborting work.
 */
export function toV2IdleState(response: acp.PromptResponse, failure?: acpV2.Error | null): acpV2.StateUpdate {
    const state = {
        state: "idle" as const,
        ...(response._meta != null ? {_meta: response._meta} : {}),
    };
    if (failure != null && response.stopReason !== "cancelled") return {...state, stopReason: "error", error: failure};
    switch (response.stopReason) {
        case "end_turn":
            return {...state, stopReason: "end_turn"};
        case "max_tokens":
            return {...state, stopReason: "max_tokens"};
        case "max_turn_requests":
            return {...state, stopReason: "max_turn_requests"};
        case "refusal":
            return {...state, stopReason: "refusal"};
        case "cancelled":
            return {...state, stopReason: "cancelled"};
    }
}

/** The v2 failure of a prompt, with only its {@link userFacingFailureMessage}. */
export function toV2Failure(error: unknown): acpV2.Error {
    if (error instanceof QuotaExceededError) return error.toAcpError();
    const code = error instanceof acp.RequestError || error instanceof ResponseError ? error.code : ErrorCodes.InternalError;
    return {code, message: readableServiceErrorMessage(userFacingFailureMessage(error))};
}

/**
 * The agent message that tells a v2 client why its prompt failed after it was inserted, when
 * there is no longer a request to answer with an error.
 */
export function postInsertionFailureText(error: unknown, commandName?: string): string {
    const message = error instanceof Error && error.message.length > 0 ? error.message : null;
    if (commandName !== undefined) {
        return message === null ? `The '/${commandName}' command failed.` : `The '/${commandName}' command failed: ${message}`;
    }
    return message ?? "The prompt failed.";
}
