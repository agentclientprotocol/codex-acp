import type {UpdateSessionEvent} from "./ACPSessionConnection";
import {logger} from "./Logger";
import {isRecord} from "./permissions/json";
import {jsonSnapshot, sameJson, type JsonTree} from "./JsonSnapshot";

type ToolCallReport = Extract<UpdateSessionEvent, {sessionUpdate: "tool_call" | "tool_call_update"}>;

/** The client appends these metadata values, so the adapter never compares them with an earlier value. */
const OUTPUT_DELTA_META_KEYS = new Set(["terminal_output", "terminal_output_delta", "terminal_input", "mcp_output_delta"]);
const COMPARED_FIELDS = ["title", "kind", "status", "name", "content", "locations", "rawInput", "rawOutput"] as const;
const META_FIELD_PREFIX = "_meta.";
const MCP_MARKER = "is_mcp_tool_call";
/** The small fields that the adapter keeps for a finished tool call. */
const FINISHED_FIELDS = new Set<string>(["title", "kind", "status", "name", META_FIELD_PREFIX + MCP_MARKER]);
const MAX_FINISHED_TOOL_CALLS = 1024;

/** A reported field as `JSON.stringify` serializes it, see `jsonSnapshot`. `undefined` when it serializes to nothing. */
type Snapshot = JsonTree | undefined;

/**
 * Keeps the fields that the adapter reported for each open tool call in one session.
 *
 * ACP clients merge a `tool_call_update` into the stored tool call, and a present field replaces the stored value.
 * So an update carries only the top-level fields that changed since the last report.
 * ACP defines no merge for `_meta` keys. AIR replaces a stored `_meta` key with the key of an update,
 * so AIR also gets `_meta` without the unchanged keys, see `compareMeta`.
 * The record of a tool call shrinks when the tool call reaches a terminal status.
 * A bounded set of finished tool calls keeps the small fields, so that late output chunks can be dropped
 * and a completion after a replayed start does not repeat the status.
 */
export class ToolCallReports {
    private readonly openToolCalls = new Map<string, Map<string, Snapshot>>();
    private readonly finishedToolCalls = new Map<string, Map<string, Snapshot>>();

    constructor(private readonly isV2 = false) {}

    /**
     * AIR also drops unchanged metadata keys. Every client gets the MCP marker on the first report
     * that identifies the call, which can be its completion.
     */
    compareMeta = true;

    /**
     * The tool calls that the client shows as pending or running, per session. Unlike {@link openToolCalls} it is not
     * cleared when a permission request is cancelled, so it names every tool call to fail when the app-server dies.
     */
    private readonly unfinishedToolCalls = new Map<string, Set<string>>();

    /**
     * The unfinished tool calls that the client has a report of, per session. `prepare` runs before the report is
     * sent, so a tool call enters {@link unfinishedToolCalls} first.
     */
    private readonly sentToolCalls = new Map<string, Set<string>>();
    private readonly sentWaiters = new Map<string, Set<() => void>>();

    /**
     * Returns the update to send, without the fields that did not change.
     * Returns `null` when nothing is left to send.
     */
    prepare(sessionId: string, update: UpdateSessionEvent, replay = false): UpdateSessionEvent | null {
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            return update;
        }
        const key = `${sessionId}\u0000${update.toolCallId}`;
        if (!replay) update = this.withLiveStatus(sessionId, update);
        this.trackUnfinished(this.unfinishedToolCalls, sessionId, update);
        const prepared = update.sessionUpdate === "tool_call"
            ? this.recordStart(key, update)
            : this.recordUpdate(key, update);
        if (prepared !== null && (prepared.status === "completed" || prepared.status === "failed")) {
            this.finish(key);
        }
        return prepared;
    }

    /** v2 uses the same status rules for updates and for permission requests' tool-call subjects. */
    withLiveStatus(sessionId: string, update: ToolCallReport): ToolCallReport {
        if (!this.isV2) return update;
        const key = `${sessionId}\u0000${update.toolCallId}`;
        const final = this.finishedToolCalls.get(key);
        if (final && update.status === final.get("status")) {
            // A duplicate final report can still carry output, but is not a new tool call.
            return {...update, sessionUpdate: "tool_call_update"};
        }
        const previous = this.openToolCalls.get(key)?.get("status");
        if (!final && !(previous != null && previous !== "pending" && (update.status === "pending" || update.status === null))) {
            return update;
        }
        const {status: _status, ...fields} = update;
        return {...fields, sessionUpdate: "tool_call_update"};
    }

    /**
     * Forgets the open tool calls of one session when its turn ends, or when a native child session ends.
     * A tool call that never reached a terminal status would otherwise keep its fields until the session closes.
     * A later update for a forgotten tool call carries every field again, which the client merges as usual.
     */
    releaseOpen(sessionId: string): void {
        const prefix = `${sessionId}\u0000`;
        for (const key of [...this.openToolCalls.keys()]) {
            if (key.startsWith(prefix)) this.openToolCalls.delete(key);
        }
        this.unfinishedToolCalls.delete(sessionId);
        this.sentToolCalls.delete(sessionId);
    }

    /** The ids of the tool calls of `sessionId` that the client shows as pending or running. */
    unfinished(sessionId: string): string[] {
        return [...this.unfinishedToolCalls.get(sessionId) ?? []];
    }

    private trackUnfinished(unfinished: Map<string, Set<string>>, sessionId: string, update: ToolCallReport): void {
        const status = update.status;
        const ids = unfinished.get(sessionId);
        if (status === "completed" || status === "failed") {
            ids?.delete(update.toolCallId);
            if (ids?.size === 0) unfinished.delete(sessionId);
            return;
        }
        // An update without a status of a tool call that the client does not show as running changes nothing.
        if (update.sessionUpdate !== "tool_call" && status !== "pending" && status !== "in_progress") return;
        if (ids === undefined) {
            unfinished.set(sessionId, new Set([update.toolCallId]));
        } else {
            ids.add(update.toolCallId);
        }
    }

    /** Records an update that `prepare` returned, once it has been sent to the client. */
    sent(sessionId: string, update: UpdateSessionEvent): void {
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
        this.trackUnfinished(this.sentToolCalls, sessionId, update);
        if (!this.sentToolCalls.get(sessionId)?.has(update.toolCallId)) return;
        for (const wake of this.sentWaiters.get(`${sessionId}\u0000${update.toolCallId}`) ?? []) wake();
    }

    /**
     * Resolves `true` once the client has a report of the unfinished tool call on that session.
     * Resolves `false` when `signal` aborts first.
     */
    whenSent(sessionId: string, toolCallId: string, signal: AbortSignal): Promise<boolean> {
        if (this.sentToolCalls.get(sessionId)?.has(toolCallId)) return Promise.resolve(true);
        if (signal.aborted) return Promise.resolve(false);
        const key = `${sessionId}\u0000${toolCallId}`;
        const waiters = this.sentWaiters.get(key) ?? new Set();
        this.sentWaiters.set(key, waiters);
        return new Promise(resolve => {
            const settle = (sent: boolean) => {
                waiters.delete(wake);
                if (waiters.size === 0) this.sentWaiters.delete(key);
                signal.removeEventListener("abort", abort);
                resolve(sent);
            };
            const wake = () => settle(true);
            const abort = () => settle(false);
            waiters.add(wake);
            signal.addEventListener("abort", abort, {once: true});
        });
    }

    /** Forgets the open record of one tool call. The next update of the tool call carries every field again. */
    forgetOpen(sessionId: string, toolCallId: string): void {
        this.openToolCalls.delete(`${sessionId}\u0000${toolCallId}`);
    }

    private recordStart(key: string, update: ToolCallReport): ToolCallReport {
        this.finishedToolCalls.delete(key);
        const fields = new Map<string, Snapshot>();
        // A start with a terminal status, for example in a history replay, keeps only the small fields.
        // `finish` drops the other fields at once, so the adapter does not snapshot them.
        const terminal = update.status === "completed" || update.status === "failed";
        const only = terminal ? FINISHED_FIELDS : undefined;
        for (const [name, value] of reportedFields(update, this.compareMeta && !terminal, only)) {
            fields.set(name, value);
        }
        this.openToolCalls.set(key, fields);
        return update;
    }

    private recordUpdate(key: string, update: ToolCallReport): ToolCallReport | null {
        const finished = this.finishedToolCalls.get(key);
        if (finished !== undefined) {
            const current = this.withoutLateOutput(update);
            return current === null ? null : this.withoutUnchangedFields(current, finished, FINISHED_FIELDS);
        }
        const fields = this.openToolCalls.get(key) ?? new Map<string, Snapshot>();
        this.openToolCalls.set(key, fields);
        return this.withoutUnchangedFields(update, fields);
    }

    /** Drops the fields whose value `fields` already has, and records the other fields, or only `recorded` ones. */
    private withoutUnchangedFields(
        update: ToolCallReport,
        fields: Map<string, Snapshot>,
        recorded?: Set<string>,
    ): ToolCallReport | null {
        const prepared: Record<string, unknown> = {...update};
        const meta = isRecord(update._meta) ? {...update._meta} : undefined;
        if (this.isV2 && update._meta === null) {
            for (const name of fields.keys()) {
                if (name.startsWith(META_FIELD_PREFIX)) fields.delete(name);
            }
        }
        for (const [name, value] of reportedFields(update, this.compareMeta && recorded === undefined, recorded, fields)) {
            if (sameJson(fields.get(name), value)) {
                if (name.startsWith(META_FIELD_PREFIX)) {
                    delete meta?.[name.slice(META_FIELD_PREFIX.length)];
                } else {
                    delete prepared[name];
                }
                continue;
            }
            if (recorded === undefined || recorded.has(name)) fields.set(name, value);
        }
        if (meta !== undefined) {
            if (Object.keys(meta).length > 0) {
                prepared["_meta"] = meta;
            } else {
                delete prepared["_meta"];
            }
        }
        return hasPayload(prepared) ? prepared as ToolCallReport : null;
    }

    private withoutLateOutput(update: ToolCallReport): ToolCallReport | null {
        // An update with a status is a completion report, for example after a history replay
        // started the tool call with its final status. Its output is not late.
        if (update.status != null || !isRecord(update._meta)) {
            return update;
        }
        const meta = {...update._meta};
        const dropped = Object.keys(meta).filter(name => OUTPUT_DELTA_META_KEYS.has(name));
        if (dropped.length === 0) {
            return update;
        }
        for (const name of dropped) {
            delete meta[name];
        }
        logger.log("Dropped output for a finished tool call", {toolCallId: update.toolCallId, keys: dropped});
        const prepared: Record<string, unknown> = {...update};
        if (Object.keys(meta).length > 0) {
            prepared["_meta"] = meta;
        } else {
            delete prepared["_meta"];
        }
        return hasPayload(prepared) ? prepared as ToolCallReport : null;
    }

    private finish(key: string): void {
        const fields = this.openToolCalls.get(key) ?? this.finishedToolCalls.get(key) ?? new Map<string, Snapshot>();
        this.openToolCalls.delete(key);
        this.finishedToolCalls.delete(key);
        this.finishedToolCalls.set(key, new Map([...fields].filter(([name]) => FINISHED_FIELDS.has(name))));
        if (this.finishedToolCalls.size > MAX_FINISHED_TOOL_CALLS) {
            const oldest = this.finishedToolCalls.keys().next().value;
            if (oldest !== undefined) this.finishedToolCalls.delete(oldest);
        }
    }
}

/** Returns the snapshots of the compared fields, which reuse the unchanged parts of the `previous` snapshots. */
function reportedFields(
    update: ToolCallReport,
    withMeta: boolean,
    only?: ReadonlySet<string>,
    previous?: ReadonlyMap<string, Snapshot>,
): Array<[string, Snapshot]> {
    const fields: Array<[string, Snapshot]> = [];
    const record = update as Record<string, unknown>;
    for (const name of COMPARED_FIELDS) {
        if (only !== undefined && !only.has(name)) continue;
        const value = record[name];
        if (value !== undefined) fields.push([name, jsonSnapshot(value, previous?.get(name))]);
    }
    if (isRecord(update._meta)) {
        for (const name of withMeta ? Object.keys(update._meta) : [MCP_MARKER]) {
            const value = update._meta[name];
            if (value === undefined || OUTPUT_DELTA_META_KEYS.has(name)) continue;
            const field = `${META_FIELD_PREFIX}${name}`;
            fields.push([field, jsonSnapshot(value, previous?.get(field))]);
        }
    }
    return fields;
}

function hasPayload(update: Record<string, unknown>): boolean {
    return Object.keys(update).some(name => name !== "sessionUpdate" && name !== "toolCallId");
}
