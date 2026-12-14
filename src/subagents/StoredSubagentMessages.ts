import {createHash} from "node:crypto";
import type {FileHandle} from "node:fs/promises";
import {openRollout, readRollout, type CodexRollout} from "../CodexRollout";
import {recordOrNull} from "../permissions/json";
import {LineSplitter} from "../StdUtils";
import type {Thread} from "../app-server/v2";

type Body = {text: string | null; key: string};
export type DeliveredMessage = Body & {id: string; author: string; recipient: string; finalAnswer: boolean; recordedAt: number};

const LIVE_TAIL_BYTES = 256 * 1024;
const TURN_START = Buffer.from('"task_started"');

function jsonObject(text: string): Record<string, unknown> | null {
    try { return recordOrNull(JSON.parse(text)); } catch { return null; }
}

function opaqueBody(value: string): Body {
    return {text: null, key: "encrypted:" + createHash("sha256").update(value).digest("hex")};
}

function parseDelivery(item: Record<string, unknown>, recordedAt: number): DeliveredMessage | null {
    const {id, author, recipient, content} = item;
    if (typeof id !== "string" || !id || typeof author !== "string" || !author.trim() || typeof recipient !== "string" || !recipient.trim()
        || !Array.isArray(content)) return null;
    const first = recordOrNull(content[0]);
    if (first?.["type"] !== "input_text" || typeof first["text"] !== "string") return null;
    for (const kind of ["NEW_TASK", "MESSAGE", "FINAL_ANSWER"]) {
        const header = `Message Type: ${kind}\nTask name: ${recipient}\nSender: ${author}\nPayload:\n`;
        if (!first["text"].startsWith(header)) continue;
        const finalAnswer = kind === "FINAL_ANSWER";
        const encrypted = recordOrNull(content[1]);
        if (content.length === 2 && first["text"] === header && encrypted?.["type"] === "encrypted_content"
            && typeof encrypted["encrypted_content"] === "string") {
            return {id, author, recipient, finalAnswer, recordedAt, ...opaqueBody(encrypted["encrypted_content"])};
        }
        if (content.length === 1) {
            const text = first["text"].slice(header.length);
            return {id, author, recipient, finalAnswer, recordedAt, text, key: "text:" + text};
        }
    }
    return null;
}

/** Codex omits addressed messages from thread/items/list. Index only deliveries and their sending calls. */
export class StoredSubagentMessages {
    readonly sent = new Map<string, Body>();
    private readonly beforeItem = new Map<string, DeliveredMessage[]>();
    readonly trailing = new Map<string, DeliveredMessage[]>();
    private readonly byTurn = new Map<string, DeliveredMessage[]>();
    private readonly pending = new Map<string, DeliveredMessage[]>();
    private lines = new LineSplitter(line => this.record(line));
    private revision = "";
    private changedAt = 0;
    private size = 0;
    private owner: string | null = null;
    private partialTurn: string | null = null;
    private lastRead = Promise.resolve();

    constructor(private readonly threadId: string, readonly path: string) {}

    static forThread(thread: Pick<Thread, "id" | "path"> | null): StoredSubagentMessages | null {
        return thread?.path && /\.jsonl(?:\.zst)?$/.test(thread.path)
            ? new StoredSubagentMessages(thread.id, thread.path) : null;
    }

    /** A live item can start before Codex appends its own record to the rollout. */
    before(itemId: string, liveTurnId?: string, at?: number): DeliveredMessage[] {
        const recorded = this.beforeItem.get(itemId);
        if (recorded) return recorded;
        const pending = liveTurnId === undefined ? [] : this.pending.get(liveTurnId) ?? [];
        return at === undefined ? pending : pending.filter(message => message.recordedAt <= at);
    }

    inTurn(turnId: string): DeliveredMessage[] {
        return [...(this.byTurn.get(turnId) ?? []), ...(this.pending.get(turnId) ?? [])];
    }

    refresh(liveTurnId?: string): Promise<void> {
        // Replay and live delivery share the offset and any unfinished line.
        this.lastRead = this.lastRead.then(() => this.readChanges(liveTurnId));
        return this.lastRead;
    }

    private async readChanges(liveTurnId?: string): Promise<void> {
        let rollout: CodexRollout | undefined;
        try {
            rollout = await openRollout(this.path);
            const stat = await rollout.file.stat();
            if (!stat.isFile()) return;
            const revision = `${stat.dev}:${stat.ino}:${rollout.compressed}`;
            const coversTurn = this.partialTurn === null || this.partialTurn === liveTurnId;
            if (coversTurn && this.revision === revision && this.size === stat.size && this.changedAt === stat.ctimeMs) return;
            if (!coversTurn || this.revision !== revision || this.size >= stat.size || rollout.compressed) {
                this.reset();
                if (liveTurnId && !rollout.compressed && stat.size > 2 * LIVE_TAIL_BYTES) {
                    await this.startAtLiveTurn(rollout.file, stat.size, liveTurnId);
                }
            }
            if (stat.size > this.size) {
                await readRollout(rollout, async chunks => {
                    for await (const chunk of chunks) this.lines.push(chunk);
                }, {start: this.size, end: stat.size - 1});
                if (rollout.compressed) this.lines.end();
            }
            this.revision = revision;
            this.size = stat.size;
            this.changedAt = stat.ctimeMs;
        } catch {
            // Older or remote threads may have no readable local rollout.
            this.reset();
        } finally {
            await rollout?.file.close().catch(() => {});
        }
    }

    /** A live notification needs only its turn. Seek to its recorded start if both it and the file owner can be verified. */
    private async startAtLiveTurn(file: FileHandle, size: number, turnId: string): Promise<void> {
        const block = Buffer.allocUnsafe(LIVE_TAIL_BYTES);
        const tail = size - block.length;
        const {bytesRead} = await file.read(block, 0, block.length, tail);
        if (bytesRead !== block.length) return;
        // A block can start or end inside a record. Only parse complete lines.
        let lineEnd = block.indexOf("\n");
        while (lineEnd >= 0) {
            const at = block.indexOf(TURN_START, lineEnd + 1);
            if (at < 0) return;
            const start = block.lastIndexOf("\n", at) + 1;
            lineEnd = block.indexOf("\n", at);
            if (lineEnd < 0) return;
            const row = jsonObject(block.toString("utf8", start, lineEnd));
            const event = row?.["type"] === "event_msg" ? recordOrNull(row["payload"]) : null;
            if (event?.["type"] !== "task_started" || event["turn_id"] !== turnId) continue;
            const head = await file.read(block, 0, block.length, 0);
            const firstLine = block.subarray(0, head.bytesRead).indexOf("\n");
            if (firstLine >= 0) this.record(block.toString("utf8", 0, firstLine));
            if (this.owner === this.threadId) {
                this.size = tail + start;
                this.partialTurn = turnId;
            }
            return;
        }
    }

    private reset(): void {
        this.sent.clear();
        this.beforeItem.clear();
        this.trailing.clear();
        this.byTurn.clear();
        this.pending.clear();
        this.lines = new LineSplitter(line => this.record(line));
        this.size = 0;
        this.revision = "";
        this.owner = null;
        this.partialTurn = null;
    }

    private record(line: string): void {
        const boundary = this.pending.size > 0 && (line.includes('"item_completed"') || line.includes('"task_complete"') || line.includes('"turn_aborted"'));
        if (!boundary && !line.includes('"session_meta"') && !line.includes('"agent_message"') && !line.includes('"collaboration"')) return;
        const row = jsonObject(line);
        if (!row) return;
        const item = recordOrNull(row["payload"]);
        if (!item) return;
        if (row["type"] === "session_meta" && this.owner === null && typeof item["id"] === "string") this.owner = item["id"];
        if (this.owner !== this.threadId) return;
        if (row["type"] === "event_msg") {
            this.recordBoundary(item);
            return;
        }
        if (row["type"] !== "response_item") return;

        if (item["type"] === "function_call" && item["namespace"] === "collaboration"
            && (item["name"] === "spawn_agent" || item["name"] === "followup_task" || item["name"] === "send_message")
            && typeof item["call_id"] === "string" && typeof item["arguments"] === "string") {
            const args = jsonObject(item["arguments"]);
            if (typeof args?.["message"] !== "string") return;
            // Codex marks direct plaintext collaboration calls with an explicit empty encrypted_function_args.
            const text = args["message"];
            this.sent.set(item["call_id"], Array.isArray(item["encrypted_function_args"]) && item["encrypted_function_args"].length === 0
                ? {text, key: "text:" + text} : opaqueBody(text));
        } else if (item["type"] === "agent_message") {
            const turnId = recordOrNull(item["internal_chat_message_metadata_passthrough"])?.["turn_id"];
            if (typeof turnId !== "string" || !turnId) return;
            const timestamp = row["timestamp"];
            const delivery = parseDelivery(item, typeof timestamp === "string" ? Date.parse(timestamp) : 0);
            if (!delivery) return;
            const pending = this.pending.get(turnId) ?? [];
            pending.push(delivery);
            this.pending.set(turnId, pending);
        }
    }

    /** Place deliveries before the next item in their turn, or at its end if no item followed. */
    private recordBoundary(event: Record<string, unknown>): void {
        const turnId = event["turn_id"];
        if (typeof turnId !== "string") return;
        const pending = this.pending.get(turnId);
        if (!pending) return;
        if (event["type"] === "item_completed") {
            this.pending.delete(turnId);
            const id = recordOrNull(event["item"])?.["id"];
            if (event["thread_id"] !== this.threadId || typeof id !== "string") return;
            this.beforeItem.set(id, pending);
        } else if (event["type"] === "task_complete" || event["type"] === "turn_aborted") {
            this.pending.delete(turnId);
            this.trailing.set(turnId, pending);
        } else return;
        const turn = this.byTurn.get(turnId) ?? [];
        turn.push(...pending);
        this.byTurn.set(turnId, turn);
    }
}
