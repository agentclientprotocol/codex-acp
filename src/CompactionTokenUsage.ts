import type {ServerNotification} from "./app-server";
import type {Thread, TokenUsageBreakdown} from "./app-server/v2";
import {openRollout, readRolloutRows, type CodexRollout} from "./CodexRollout";
import {logger} from "./Logger";
import {isRecord, recordOrNull} from "./permissions/json";
import {sameTokenUsage, tokenUsageSince, ZERO_TOKEN_COUNT, type TokenCount} from "./TokenCount";

type Rollout = {
    path: string;
    /**
     * Where the reader starts: 0 for a thread that started while the adapter followed the session, the file size for a
     * thread that it began to follow later, then the end of the last turn that it read, to read less. After an attach in
     * the middle of a turn, the calls before the attach are left out.
     */
    offset: Promise<number>;
    compacted: boolean;
    /** The changes of the total that Codex reported in the current turn. One change can cover several calls. */
    reported: TokenUsageBreakdown[];
};

/**
 * Codex omits the model call of a remote compaction from `thread/tokenUsage/updated`, also from its totals.
 * `rawResponse/completed` has this usage, but only `thread/start` can enable it, so the call is read from the rollout.
 * Codex itself reports the call of a local compaction.
 */
export class CompactionTokenUsage {
    private readonly rollouts = new Map<string, Rollout>();

    async follow({id, path}: Pick<Thread, "id" | "path">): Promise<void> {
        if (path) await this.add(id, path, () => sizeOf(path));
    }

    /** Codex writes the kept history to a new rollout. Without a thread, its compactions are not reported until the next load. */
    async rewound(threadId: string, thread: Pick<Thread, "id" | "path"> | null): Promise<void> {
        this.rollouts.delete(threadId);
        if (thread) await this.follow(thread);
    }

    /** Keeps a change that Codex reported, so that the end of the turn does not report its calls again. */
    addReported(threadId: string, change: TokenUsageBreakdown): void {
        this.rollouts.get(threadId)?.reported.push(change);
    }

    /** Returns the omitted calls of a turn at its end. Codex writes the rollout to disk before it ends a turn. */
    async observe(notification: ServerNotification): Promise<TokenUsageBreakdown[]> {
        switch (notification.method) {
            case "thread/started": {
                // This event can come after Codex wrote the first turn, so the file is read from its start.
                const {id, path} = notification.params.thread;
                if (path) await this.add(id, path, async () => 0);
                return [];
            }
            case "turn/started": {
                const rollout = this.rollouts.get(notification.params.threadId);
                if (rollout) {
                    rollout.compacted = false;
                    rollout.reported = [];
                }
                return [];
            }
            case "item/started":
            case "item/completed": {
                const {threadId, item} = notification.params;
                const rollout = this.rollouts.get(threadId);
                if (rollout && item.type === "contextCompaction") rollout.compacted = true;
                return [];
            }
            case "turn/completed": {
                const {threadId, turn} = notification.params;
                const rollout = this.rollouts.get(threadId);
                if (!rollout?.compacted) return [];
                rollout.compacted = false;
                const offset = await rollout.offset;
                const {calls, end} = await recordedCalls(rollout.path, offset, threadId, turn.id);
                rollout.offset = Promise.resolve(end ?? offset);
                return withoutReported(calls, rollout.reported);
            }
            default:
                return [];
        }
    }

    private async add(id: string, path: string, start: () => Promise<number>): Promise<void> {
        if (this.rollouts.get(id)?.path === path) return;
        const offset = start();
        this.rollouts.set(id, {path, offset, compacted: false, reported: []});
        await offset;
    }
}

/** Removes the calls that the reported changes cover. Both lists are in the order of the calls. */
function withoutReported(calls: TokenUsageBreakdown[], changes: TokenUsageBreakdown[]): TokenUsageBreakdown[] {
    const reported = new Set<number>();
    let next = 0;
    for (const change of changes) {
        for (let start = next; start < calls.length; start++) {
            const covered = coveredCalls(calls, start, change);
            if (covered.length === 0) continue;
            covered.forEach(index => reported.add(index));
            next = covered.at(-1)! + 1;
            break;
        }
    }
    return calls.filter((_, index) => !reported.has(index));
}

/**
 * The calls from `start` that add up to `change`, or none. Calls that do not fit are skipped, and so is one call that
 * fits, since an omitted compaction can lie between the calls.
 */
function coveredCalls(calls: TokenUsageBreakdown[], start: number, change: TokenCount): number[] {
    const first = fittingCalls(calls, start, change);
    if (first.complete) return first.covered;
    for (const omitted of first.covered.slice(1)) {
        const next = fittingCalls(calls, start, change, omitted);
        if (next.complete) return next.covered;
    }
    return [];
}

/**
 * From `start` on, takes each call except `omitted` that fits into what is left of `change`, until nothing is left.
 * Takes none when the call at `start` does not fit. `complete` tells whether the taken calls add up to `change`.
 */
function fittingCalls(calls: TokenUsageBreakdown[], start: number, change: TokenCount, omitted?: number) {
    const covered: number[] = [];
    let rest = change;
    for (let index = start; index < calls.length; index++) {
        const left = index === omitted ? null : tokenUsageSince(calls[index]!, rest);
        if (!left) {
            if (index === start) break;
            continue;
        }
        covered.push(index);
        if (sameTokenUsage(left, ZERO_TOKEN_COUNT)) return {covered, complete: true};
        rest = left;
    }
    return {covered, complete: false};
}

async function sizeOf(path: string): Promise<number> {
    return await withRollout(path, async rollout => (await rollout.file.stat()).size) ?? 0;
}

/** The recorded calls of a turn, and the position after its last row when the rollout has the end of the turn. */
export async function recordedCalls(
    path: string, offset: number, threadId: string, turnId: string,
): Promise<{calls: TokenUsageBreakdown[], end: number | null}> {
    const calls: TokenUsageBreakdown[] = [];
    const end = await withRollout(path, async rollout => {
        for await (const {row, end} of readRolloutRows(rollout, offset)) {
            const type = /^\{[^{}]*"type":"(\w+)"(?:,"payload":\{"type":"(\w+)")?/.exec(row);
            if (type?.[1] === "token_usage_record") {
                const record = payloadOf(row);
                const usage = recordedUsage(record?.["usage"]);
                if (usage && record?.["thread_id"] === threadId && record["turn_id"] === turnId) calls.push(usage);
            } else if (type?.[2] === "task_complete" || type?.[2] === "turn_aborted") {
                // The row of a long last message is cut, so it is no valid JSON. The next turn then reads it again.
                if (payloadOf(row)?.["turn_id"] === turnId) return end;
            }
        }
        return null;
    });
    return {calls, end};
}

async function withRollout<T>(path: string, read: (rollout: CodexRollout) => Promise<T>): Promise<T | null> {
    let rollout: CodexRollout | undefined;
    try {
        rollout = await openRollout(path);
        // Codex decompresses a rollout before it writes to it.
        return rollout.compressed ? null : await read(rollout);
    } catch (error) {
        logger.log("Cannot read the token usage of a compaction", {path, error});
        return null;
    } finally {
        await rollout?.file.close().catch(() => {});
    }
}

function payloadOf(row: string): Record<string, unknown> | null {
    try {
        return recordOrNull(recordOrNull(JSON.parse(row))?.["payload"]);
    } catch {
        return null;
    }
}

function recordedUsage(usage: unknown): TokenUsageBreakdown | null {
    if (!isRecord(usage)) return null;
    const count = (field: string) => typeof usage[field] === "number" ? usage[field] : 0;
    return {
        totalTokens: count("total_tokens"),
        inputTokens: count("input_tokens"),
        cachedInputTokens: count("cached_input_tokens"),
        cacheWriteInputTokens: count("cache_write_input_tokens"),
        outputTokens: count("output_tokens"),
        reasoningOutputTokens: count("reasoning_output_tokens"),
    };
}
