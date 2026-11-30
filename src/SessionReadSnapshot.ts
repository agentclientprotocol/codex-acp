import {createHash} from "node:crypto";
import {RequestError} from "@agentclientprotocol/sdk/unstable";
import {z} from "zod";
import {invalidSessionReadCursor, type SessionReadResponse} from "./SessionRead";
import type {CursorAnchor, CursorUpdate} from "./SessionCursors";
import type {Thread, ThreadItem} from "./app-server/v2";

type Frame = {sessionId: string; update: {sessionUpdate: string} & Record<string, unknown>};
type RecordedFrame = {frame: Frame; send: (frame: Frame) => Promise<void>};
export type SessionReadCapture = (frame: Frame, send: RecordedFrame["send"]) => Promise<void>;

const CURSOR_PREFIX = "read:v1:";
const hashSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const checkpointSchema = z.object({
    count: z.number().int().nonnegative(),
    digest: hashSchema,
    pending: z.record(z.string(), z.object({
        digest: hashSchema,
        shape: hashSchema,
        tool: z.object({frameCount: z.number().int().positive(), fields: z.record(z.string(), hashSchema)}).optional(),
    })),
});
const cursorSchema = z.object({
    scope: hashSchema,
    storage: hashSchema,
    series: z.record(hashSchema, checkpointSchema),
    patches: z.record(hashSchema, hashSchema),
});
export type SessionReadCursor = z.infer<typeof cursorSchema>;
type Checkpoint = z.infer<typeof checkpointSchema>;
type Pending = Checkpoint["pending"][string];
type Entry = {digest: string; pending?: Pending; completedShape?: string};
type Unit = Entry & {frames: RecordedFrame[]};

/** A cursor carries fingerprints, so reconnecting does not depend on the adapter's memory or a cache. */
export function parseReadCursor(id: string): SessionReadCursor {
    if (id.startsWith(CURSOR_PREFIX)) {
        try {
            const [checksum, encoded, ...extra] = id.slice(CURSOR_PREFIX.length).split(".");
            if (checksum !== undefined && encoded !== undefined && extra.length === 0) {
                const bytes = Buffer.from(encoded, "base64url");
                if (bytes.toString("base64url") === encoded && createHash("sha256").update(bytes).digest("base64url") === checksum) {
                    const parsed = cursorSchema.safeParse(JSON.parse(bytes.toString("utf8")));
                    if (parsed.success && encodeCursor(parsed.data) === id) return parsed.data;
                }
            }
        } catch {
            // An unrecognized cursor has the same recovery as a stale one.
        }
    }
    throw invalidSessionReadCursor();
}

/**
 * Collects one detached replay. Raw series prove the saved storage prefix; wire series prove the
 * corresponding delivered view. Child transcripts have separate series so a child can advance
 * without moving the root's boundary.
 */
export class SessionReadSnapshot {
    private readonly frames: RecordedFrame[] = [];
    private readonly storage = new Map<string, Entry[]>();
    private readonly metadata = new Map<string, string>();
    private readonly timeline = new Map<string, Unit[]>();
    private readonly patches = new Map<string, RecordedFrame>();
    private readonly scope: string;
    private storageHash: string | null = null;

    constructor(
        private readonly sessionId: string, scope: unknown, private readonly assertOpen: () => void,
        readonly verificationOnly: boolean,
    ) {
        this.scope = digest(scope);
    }

    readonly capture: SessionReadCapture = (frame, send) => {
        this.assertOpen();
        if (frame.sessionId === this.sessionId && frame.update.sessionUpdate === "session_info_update") {
            // Fallback title selection also depends on which entries fit on the first storage page.
            this.metadata.set(this.sessionId + ":title", digest(frame));
        }
        if (!this.verificationOnly || (frame.sessionId === this.sessionId && frame.update.sessionUpdate === "replay_complete")) {
            this.frames.push({frame, send});
        }
        return Promise.resolve();
    };

    threadIdentity(key: string, thread: Thread): void {
        const {id, sessionId, historyMode, createdAt, parentThreadId, forkedFromId, cwd, name, preview, agentRole} = thread;
        this.recordStorage(key, {id, sessionId, historyMode, createdAt, parentThreadId, forkedFromId});
        this.metadata.set(key, digest({cwd, name, preview, agentRole}));
    }

    turnIdentity(key: string, turnId: string): void {
        this.recordStorage(key, {turnId});
    }

    async *observe<T>(
        key: string, pages: AsyncIterable<T[]>, itemOf: (entry: T) => ThreadItem | undefined,
    ): AsyncGenerator<T[]> {
        for await (const page of pages) {
            this.assertOpen();
            for (const entry of page) {
                const item = itemOf(entry);
                if (item) this.recordStorage(key, entry, item);
                else this.metadata.set(key + ":outcome", digest(entry));
            }
            yield page;
        }
    }

    private recordStorage(key: string, entry: unknown, item?: ThreadItem): void {
        const entries = this.storage.get(key) ?? [];
        if (entries.length === 0) this.storage.set(key, entries);
        const hash = digest(entry);
        const shape = item === undefined || this.verificationOnly ? null : toolStorageShape(entry, item);
        const evidence: Entry = {digest: hash};
        if (shape !== null && item && "status" in item) {
            if (item.status === "inProgress") evidence.pending = {digest: hash, shape};
            else evidence.completedShape = shape;
        }
        entries.push(evidence);
    }

    private storageDigest(): string {
        return this.storageHash ??= digest([
            [...this.storage].map(([key, entries]) => [key, entries.map(entry => entry.digest)]),
            [...this.metadata],
        ]);
    }

    /** Independent scans must agree on the source entries and the metadata used by replay. */
    verifyAgainst(other: SessionReadSnapshot): void {
        if (this.scope !== other.scope || this.storageDigest() !== other.storageDigest()) {
            throw RequestError.internalError(undefined, "Session history changed while it was being read. Retry the read.");
        }
    }

    matches(previous: SessionReadCursor): boolean {
        const rootHistory = previous.series[digest(["storage", this.sessionId])];
        const rootWire = previous.series[digest(["wire", this.sessionId])];
        if (previous.scope !== this.scope || !rootHistory || rootHistory.count < 2 || !rootWire || rootWire.count < 1) {
            throw invalidSessionReadCursor();
        }
        return previous.storage === this.storageDigest();
    }

    async publishQuiet(cursorId: string): Promise<SessionReadResponse> {
        const boundary = this.frames[0];
        this.assertOpen();
        if (boundary) await boundary.send(boundary.frame);
        this.assertOpen();
        return {cursorId};
    }

    async publish(previous: SessionReadCursor | null, anchor: CursorAnchor | null): Promise<SessionReadResponse> {
        this.indexFrames();
        const series: SessionReadCursor["series"] = {};
        const patches: SessionReadCursor["patches"] = {};
        const selected = new Map<RecordedFrame, Frame>();
        for (const [track, entries] of this.storage) {
            const key = digest(["storage", track]);
            verifyPrefix(entries, previous?.series[key], (entry, pending) => entry.completedShape === pending.shape);
            series[key] = checkpoint(entries);
        }
        for (const [track, units] of this.timeline) {
            const key = digest(["wire", track]);
            const saved = previous?.series[key];
            verifyPrefix(units, saved, (unit, pending) => selectCompletion(unit, pending, selected));
            for (const unit of units.slice(saved?.count ?? 0)) {
                for (const frame of unit.frames) selected.set(frame, frame.frame);
            }
            series[key] = checkpoint(units);
        }
        for (const [key, frame] of this.patches) {
            const hash = digest(frame.frame);
            patches[key] = hash;
            if (hash !== previous?.patches[key]) {
                selected.set(frame, frame.frame);
            }
        }
        if (previous !== null && Object.keys(previous.series).some(key => !Object.hasOwn(series, key))) {
            throw invalidSessionReadCursor();
        }
        const clears = this.patchClears(previous);

        // A purely internal storage change can advance the proof at the same visible anchor.
        const cursorId = anchor ? encodeCursor({scope: this.scope, storage: this.storageDigest(), series, patches}) : null;
        const next: CursorUpdate | null = cursorId && anchor
            ? {sessionUpdate: "cursor_update", cursorId, anchor, capabilities: {read: {}} as NonNullable<CursorUpdate["capabilities"]>}
            : null;
        const marked = new Set([this.sessionId]);
        for (const frame of selected.values()) {
            if (frame.update.sessionUpdate === "session_info_update") continue;
            marked.add(frame.sessionId);
            if (frame.update.sessionUpdate === "subagent_update" && typeof frame.update["sessionId"] === "string") {
                marked.add(frame.update["sessionId"]);
            }
        }
        for (const frame of clears.history) marked.add(frame.update["sessionId"] as string);
        const sendUpdates = async (send: RecordedFrame["send"], frames: Frame[]) => {
            for (const frame of frames.splice(0)) {
                this.assertOpen();
                await send(frame);
            }
        };
        let announced = false;
        const announce = async (send: RecordedFrame["send"]) => {
            if (next === null || announced) return;
            this.assertOpen();
            await send({sessionId: this.sessionId, update: next});
            announced = true;
        };
        for (const recorded of this.frames) {
            const {frame, send} = recorded;
            if (frame.update.sessionUpdate === "replay_complete" && marked.has(frame.sessionId)) {
                await sendUpdates(send, clears.history);
                await announce(send);
                this.assertOpen();
                await send(frame);
            } else {
                const event = selected.get(recorded);
                if (event === undefined) continue;
                this.assertOpen();
                await send(event);
            }
        }
        const first = this.frames[0];
        if (first) {
            await sendUpdates(first.send, clears.history);
            await sendUpdates(first.send, clears.metadata);
            await announce(first.send);
        }
        this.assertOpen();
        return cursorId === null ? {} : {cursorId};
    }

    private patchClears(previous: SessionReadCursor | null): {history: Frame[]; metadata: Frame[]} {
        const history: Frame[] = [];
        const metadata: Frame[] = [];
        if (previous === null) return {history, metadata};
        const missing = new Set(Object.keys(previous.patches).filter(key => !this.patches.has(key)));
        const titleKey = digest([this.sessionId, "title"]);
        if (missing.delete(titleKey)) {
            metadata.push({sessionId: this.sessionId, update: {sessionUpdate: "session_info_update", title: null}});
        }
        for (const {frame: {sessionId, update}} of this.frames) {
            if (update.sessionUpdate !== "subagent_update" || !Object.hasOwn(update, "capabilities")) continue;
            const childId = update["sessionId"];
            if (missing.delete(childStateKey(sessionId, childId))) {
                history.push({sessionId, update: {sessionUpdate: "subagent_update", sessionId: childId, state: null}});
            }
        }
        if (missing.size > 0) throw invalidSessionReadCursor();
        return {history, metadata};
    }

    private indexFrames(): void {
        const toolGroups = new Map<string, RecordedFrame[]>();
        for (const recorded of this.frames) {
            const {sessionId, update} = recorded.frame;
            if (update.sessionUpdate === "replay_complete") continue;
            const patch = patchKey(recorded.frame);
            if (patch !== null) {
                this.patches.set(patch, recorded);
                continue;
            }
            const track = this.timeline.get(sessionId) ?? [];
            if (track.length === 0) this.timeline.set(sessionId, track);
            const toolId = toolFrameId(update);
            if (toolId === null) {
                track.push({digest: digest(recorded.frame), frames: [recorded]});
                continue;
            }
            const key = canonicalJson([sessionId, toolId]);
            const existing = toolGroups.get(key);
            if (existing) existing.push(recorded);
            else {
                const frames = [recorded];
                toolGroups.set(key, frames);
                track.push({digest: "", frames});
            }
        }
        for (const units of this.timeline.values()) {
            for (const unit of units) {
                if (unit.digest !== "") continue;
                unit.digest = digest(unit.frames.map(record => record.frame));
                const pending = pendingTool(unit);
                if (pending !== null) unit.pending = pending;
            }
        }
    }
}

function verifyPrefix<T extends Entry>(
    entries: T[], saved: Checkpoint | undefined, replace: (entry: T, pending: Pending) => boolean,
): void {
    if (!saved) return;
    if (entries.length < saved.count) throw invalidSessionReadCursor();
    const hashes = entries.slice(0, saved.count).map((entry, index) => {
        const pending = saved.pending[String(index)];
        if (pending === undefined || pending.digest === entry.digest) return entry.digest;
        if (!replace(entry, pending)) throw invalidSessionReadCursor();
        return pending.digest;
    });
    if (digest(hashes) !== saved.digest) throw invalidSessionReadCursor();
}

function checkpoint(entries: Entry[]): Checkpoint {
    const pending: Checkpoint["pending"] = {};
    for (const [index, entry] of entries.entries()) {
        if (entry.pending) pending[String(index)] = entry.pending;
    }
    return {count: entries.length, digest: digest(entries.map(entry => entry.digest)), pending};
}

function encodeCursor(cursor: SessionReadCursor): string {
    const bytes = Buffer.from(canonicalJson(cursor));
    const checksum = createHash("sha256").update(bytes).digest("base64url");
    return CURSOR_PREFIX + checksum + "." + bytes.toString("base64url");
}

function digest(value: unknown): string {
    return createHash("sha256").update(canonicalJson(value)).digest("base64url");
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, member: unknown) => {
        if (member === null || typeof member !== "object" || Array.isArray(member)) return member;
        return Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    });
}

function toolStorageShape(entry: unknown, item: ThreadItem): string | null {
    const {completedAtMs: _completedAtMs, ...body} = item;
    const fields = {...body} as Record<string, unknown>;
    switch (item.type) {
        case "commandExecution":
            delete fields["aggregatedOutput"];
            delete fields["exitCode"];
            delete fields["durationMs"];
            delete fields["processId"];
            break;
        case "fileChange":
            break;
        case "mcpToolCall":
            delete fields["result"];
            delete fields["error"];
            delete fields["durationMs"];
            break;
        case "dynamicToolCall":
            delete fields["contentItems"];
            delete fields["success"];
            delete fields["durationMs"];
            break;
        default:
            return null;
    }
    delete fields["status"];
    if (entry === item) return digest(fields);
    const {completed: _completed, completedAtMs: _completedAt, ...rest} = entry as Record<string, unknown>;
    return digest({...rest, item: fields});
}

function patchKey({sessionId, update}: Frame): string | null {
    if (update.sessionUpdate === "session_info_update") return digest([sessionId, "title"]);
    if (update.sessionUpdate === "subagent_state_update"
        || (update.sessionUpdate === "subagent_update" && update["state"] !== undefined && Object.keys(update).length === 3)) {
        return childStateKey(sessionId, update["sessionId"] ?? update["subagentSessionId"]);
    }
    return null;
}

function childStateKey(parentId: string, childId: unknown): string {
    return digest([parentId, "child state", childId]);
}

function toolFrameId(update: Frame["update"]): string | null {
    switch (update.sessionUpdate) {
        case "tool_call":
        case "tool_call_update":
            return typeof update["toolCallId"] === "string" ? update["toolCallId"] : null;
        case "terminal_update":
        case "terminal_output_chunk":
            return typeof update["terminalId"] === "string" ? update["terminalId"] : null;
        default:
            return null;
    }
}

const TOOL_FIELDS = ["status", "content", "rawOutput"] as const;

function toolReport(update: Frame["update"]): boolean {
    return (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") && update["status"] !== undefined;
}

function toolShape(frames: RecordedFrame[]): string {
    return digest(frames.map(({frame}) => {
        if (!toolReport(frame.update)) return frame;
        const update = {...frame.update};
        for (const field of TOOL_FIELDS) delete update[field];
        return {...frame, update};
    }));
}

function pendingTool(unit: Unit): Pending | null {
    const reports = unit.frames.filter(({frame}) => toolReport(frame.update));
    const report = reports.length === 1 ? reports[0]!.frame.update : null;
    if (report === null || (report["status"] !== "pending" && report["status"] !== "in_progress")) return null;
    // Never re-send a terminal stream on completion if the saved view already held its bytes.
    if (unit.frames.some(({frame: {update}}) => update.sessionUpdate === "terminal_output_chunk" || update["output"] != null
        || Object.keys((update["_meta"] ?? {}) as object).some(key => key === "terminal_output" || key === "terminal_output_delta"))) return null;
    const fields: Record<string, string> = {};
    for (const field of TOOL_FIELDS) if (report[field] !== undefined) fields[field] = digest(report[field]);
    return {digest: unit.digest, shape: toolShape(unit.frames), tool: {frameCount: unit.frames.length, fields}};
}

function selectCompletion(unit: Unit, pending: Pending, selected: Map<RecordedFrame, Frame>): boolean {
    if (pending.tool === undefined || unit.frames.length < pending.tool.frameCount) return false;
    const prefix = unit.frames.slice(0, pending.tool.frameCount);
    if (toolShape(prefix) !== pending.shape) return false;
    const record = prefix.find(({frame}) => toolReport(frame.update));
    if (!record) return false;
    const {update} = record.frame;
    if (update["status"] !== "completed" && update["status"] !== "failed") return false;
    const patch: Frame["update"] = {sessionUpdate: "tool_call_update", toolCallId: update["toolCallId"]};
    for (const field of TOOL_FIELDS) {
        const old = pending.tool.fields[field];
        const current = update[field];
        if (current === undefined && old !== undefined) return false;
        if (current !== undefined && digest(current) !== old) patch[field] = current;
    }
    selected.set(record, {...record.frame, update: patch});
    for (const completion of unit.frames.slice(prefix.length)) selected.set(completion, completion.frame);
    return true;
}
