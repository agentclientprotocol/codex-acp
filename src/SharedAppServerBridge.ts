import {lstat, realpath, stat} from "node:fs/promises";
import {createConnection} from "node:net";
import {dirname, isAbsolute} from "node:path";
import type {Readable, Writable} from "node:stream";
import WebSocket from "ws";
import {LineSplitter} from "./StdUtils";
import type {TurnSteerResponse} from "./app-server/v2";
import {isRecord} from "./permissions/json";
import {isMcpToolCallApproval} from "./permissions/mcp";

export const SHARED_SOCKET_ENV = "CODEX_ACP_SHARED_SOCKET";
export const SHARED_BRIDGE_COMMAND = "shared-app-server-bridge";
export const SHARED_STEER_CANCEL_TOOL_APPROVALS_ENV = "CODEX_ACP_SHARED_STEER_CANCEL_TOOL_APPROVALS";
export const SHARED_STEER_PAST_TOOL_APPROVAL_METHOD = "codex-acp/sharedSteerPastToolApproval";
export type SharedSteerResponse = TurnSteerResponse & {pendingApproval?: true};

const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const APPROVAL_REQUEST_METHODS = new Set([
    "mcpServer/elicitation/request",
    "item/commandExecution/requestApproval",
    "item/fileChange/requestApproval",
    "item/permissions/requestApproval",
    "item/tool/requestUserInput",
]);
const PROTECTED_APPROVAL_KEYS = [
    "codex_requires_user_input",
    "codex_sensitive_action",
    "codex_strict_auto_review",
    "openai/preserveOnSteer",
];

type RequestId = string | number;
type Message = {id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown};
type TurnIdentity = {threadId: string; turnId: string};
type PendingDecision = {id: RequestId; threadId: string; turnId?: string; ordinaryApproval: boolean; cancelled: boolean};
type PendingSteer = TurnIdentity & {approval: PendingDecision | undefined};
type SteerAction = {cancel?: RequestId; pendingApproval?: true};

function isRequestId(value: unknown): value is RequestId {
    return typeof value === "string" || typeof value === "number";
}

function record(value: unknown): Record<string, unknown> | undefined {
    return isRecord(value) ? value : undefined;
}

function isOrdinaryToolApproval(method: string, params: Record<string, unknown>): boolean {
    if (method !== "mcpServer/elicitation/request" || params["mode"] !== "form"
        || typeof params["serverName"] !== "string" || !params["serverName"]) return false;
    const meta = record(params["_meta"]);
    const schema = record(params["requestedSchema"]);
    const properties = record(schema?.["properties"]);
    const required = schema?.["required"];
    const risk = meta?.["riskLevel"];
    return meta !== undefined && isMcpToolCallApproval(meta)
        && !PROTECTED_APPROVAL_KEYS.some(key => key in meta && meta[key] !== false)
        && (risk === undefined || risk === "low" || risk === "medium")
        && schema?.["type"] === "object" && properties !== undefined && Object.keys(properties).length === 0
        && Object.keys(schema).every(key => ["$schema", "type", "properties", "required"].includes(key))
        && (required === undefined || (Array.isArray(required) && required.length === 0));
}

/**
 * A hidden MCP permission form can hold queued steers in the same turn. The
 * opt-in bridge can cancel one ordinary approval after Codex accepts the steer.
 * Other decisions stay with native clients and the bridge never grants permission.
 */
class SteeringDecisions {
    private readonly decisions = new Map<RequestId, PendingDecision>();
    private readonly steers = new Map<RequestId, PendingSteer>();

    observeSteer({id, params}: Message): void {
        const request = record(params);
        const threadId = request?.["threadId"];
        const turnId = request?.["expectedTurnId"];
        if (!isRequestId(id) || typeof threadId !== "string" || typeof turnId !== "string") return;
        const turn = {threadId, turnId};
        const pending = this.pendingForTurn(turn);
        const approval = pending.length === 1 && pending[0]?.turnId === turnId && pending[0].ordinaryApproval
            ? pending[0] : undefined;
        this.steers.set(id, {...turn, approval});
    }

    observeHostMessage(message: Message): SteerAction | undefined {
        const params = record(message.params);
        const threadId = params?.["threadId"];
        const method = message.method;
        if (isRequestId(message.id) && typeof method === "string" && APPROVAL_REQUEST_METHODS.has(method)
            && typeof threadId === "string" && params !== undefined) {
            if (method === "item/tool/requestUserInput" && params["isBlocking"] === false) return;
            const turnId = params["turnId"];
            if (!this.decisions.has(message.id)) {
                this.decisions.set(message.id, {
                    id: message.id, threadId,
                    ...(typeof turnId === "string" && {turnId}),
                    ordinaryApproval: isOrdinaryToolApproval(method, params),
                    cancelled: false,
                });
            }
        } else if (method === "serverRequest/resolved") {
            const id = params?.["requestId"];
            if (isRequestId(id) && this.decisions.get(id)?.threadId === threadId) this.decisions.delete(id);
        } else if (method === "turn/completed") {
            const turnId = record(params?.["turn"])?.["id"];
            for (const [id, decision] of this.decisions) {
                if (decision.threadId === threadId && (decision.turnId === undefined || decision.turnId === turnId)) {
                    this.decisions.delete(id);
                }
            }
        } else if (method === undefined && isRequestId(message.id)) {
            const steer = this.steers.get(message.id);
            this.steers.delete(message.id);
            if (steer && message.error === undefined && record(message.result)?.["turnId"] === steer.turnId) {
                const pending = this.pendingForTurn(steer);
                if (pending.length === 1 && steer.approval && pending[0] === steer.approval) {
                    steer.approval.cancelled = true;
                    return {cancel: steer.approval.id};
                }
                if (pending.length > 0) return {pendingApproval: true};
            }
        }
        return undefined;
    }

    private pendingForTurn(turn: TurnIdentity): PendingDecision[] {
        return [...this.decisions.values()].filter(decision => !decision.cancelled && decision.threadId === turn.threadId
            && (decision.turnId === undefined || decision.turnId === turn.turnId));
    }
}

function parseMessage(text: string): Message {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Expected a JSON-RPC object from the Codex connection.");
    }
    return value as Message;
}

/** Limit this connection to a same-user Unix socket in a private directory. This does not identify the peer process. */
async function privateSocketPath(path: string): Promise<string> {
    const uid = process.geteuid?.();
    if (!isAbsolute(path) || uid === undefined) {
        throw new Error("Set CODEX_ACP_SHARED_SOCKET to the absolute path of a local Codex daemon socket.");
    }
    try {
        const [resolved, entry, parent] = await Promise.all([realpath(path), lstat(path), stat(dirname(path))]);
        // Codex can advertise a symlink. Both the rendezvous entry and the resolved socket must be protected.
        if (entry.uid !== uid || !parent.isDirectory() || (parent.uid !== uid && parent.uid !== 0)
            || ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) {
            throw new Error("The configured Codex daemon socket is not protected from replacement by other users.");
        }
        const [directory, socket] = await Promise.all([lstat(dirname(resolved)), lstat(resolved)]);
        if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0
            || !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0) {
            throw new Error("The configured path is not a private Unix socket in a private directory owned by this user.");
        }
        return resolved;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error("The configured Codex daemon socket does not exist. Start the intended shared server and try again.");
        }
        throw error;
    }
}

/** Convert ACP's child-process JSON lines to the local App Server's WebSocket messages. */
export async function runSharedAppServerBridge(
    path: string,
    input: Readable = process.stdin,
    output: Writable = process.stdout,
): Promise<void> {
    const socketPath = await privateSocketPath(path);
    const websocket = new WebSocket("ws://localhost/rpc", {
        createConnection: () => createConnection(socketPath),
        handshakeTimeout: 5_000,
        maxPayload: MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
    });
    await new Promise<void>((resolve, reject) => {
        let finished = false;
        let outputPaused = false;
        const decisions = new SteeringDecisions();
        const finish = (error?: unknown) => {
            if (finished) return;
            finished = true;
            input.off("data", onInput);
            input.pause();
            websocket.terminate();
            if (error === undefined) resolve();
            else reject(error);
        };
        const lines = new LineSplitter(line => {
            if (finished || !line.trim()) return;
            // Replacement characters in malformed UTF-8 can occupy more bytes when sent than the input did.
            if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) throw new Error("Codex message is too large.");
            const message = parseMessage(line);
            if (typeof message.method !== "string") return;
            let native = line;
            if (message.method === SHARED_STEER_PAST_TOOL_APPROVAL_METHOD) {
                decisions.observeSteer(message);
                native = JSON.stringify({...message, method: "turn/steer"});
            }
            websocket.send(native, error => {
                if (error) finish(error);
                else if (websocket.readyState === WebSocket.OPEN && websocket.bufferedAmount < 1024 * 1024) input.resume();
            });
            if (websocket.bufferedAmount >= 1024 * 1024) input.pause();
        }, MAX_MESSAGE_BYTES);
        const onInput = (chunk: Buffer) => {
            try { lines.push(chunk); }
            catch (error) { finish(error); }
        };
        const onEnd = () => finish();
        websocket.once("open", () => {
            input.on("data", onInput);
            if (input.readableEnded || input.destroyed) finish();
        });
        // Both pipes belong to the transport child. Closing either pipe leaves the daemon alone.
        input.once("end", onEnd);
        input.once("close", onEnd);
        input.on("error", finish);
        output.on("error", finish);
        output.once("close", onEnd);
        websocket.on("error", finish);
        websocket.once("close", () => finish(new Error("The shared Codex daemon disconnected.")));
        websocket.on("message", (data, isBinary) => {
            if (finished) return;
            try {
                if (isBinary) throw new Error("Expected a text WebSocket message from Codex.");
                const message = parseMessage(data.toString());
                const action = decisions.observeHostMessage(message);
                if (action?.cancel !== undefined) {
                    websocket.send(JSON.stringify({
                        jsonrpc: "2.0", id: action.cancel,
                        result: {action: "cancel", content: null, _meta: null},
                    }), error => { if (error) finish(error); });
                }
                // A shared server can broadcast requests from any client's turn. Leave approvals and answers to Remote.
                if (typeof message.method === "string" && "id" in message) return;
                const response = action?.pendingApproval
                    ? {...message, result: {...record(message.result), pendingApproval: true}}
                    : message;
                if (!output.write(JSON.stringify(response) + "\n") && !outputPaused) {
                    outputPaused = true;
                    websocket.pause();
                    output.once("drain", () => {
                        outputPaused = false;
                        if (websocket.readyState === WebSocket.OPEN) websocket.resume();
                    });
                }
            } catch (error) {
                finish(error);
            }
        });
    });
}
