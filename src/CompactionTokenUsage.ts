import type {ServerNotification} from "./app-server";
import type {Thread, TokenUsageBreakdown} from "./app-server/v2";
import {openRollout, readRolloutRows, type CodexRollout} from "./CodexRollout";
import {logger} from "./Logger";
import {isRecord, recordOrNull} from "./permissions/json";
import {sameTokenUsage, tokenUsageSince, ZERO_TOKEN_COUNT, type TokenCount} from "./TokenCount";

type Rollout = {
    path: string;
    /**
     * Where the reader starts: the file size when the adapter began to follow the thread, or the end of the last turn
     * that it read, to read less. After an attach in the middle of a turn, the calls before the attach are left out.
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

    /** Codex writes the kept history to a new rollout. Without a thread, the next load follows it again. */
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

/** One reported change of the total can cover several calls, so a change that is no recorded call removes a run of them. */
function withoutReported(recorded: TokenUsageBreakdown[], reported: TokenUsageBreakdown[]): TokenUsageBreakdown[] {
    const calls = [...recorded];
    const changes = reported.filter(change => {
        const index = calls.findIndex(call => sameTokenUsage(call, change));
        if (index >= 0) calls.splice(index, 1);
        return index < 0;
    });
    for (const change of changes) {
        for (let start = 0; start < calls.length; start++) {
            const length = runLength(calls, start, change);
            if (length === 0) continue;
            calls.splice(start, length);
            break;
        }
    }
    return calls;
}

/** The number of calls from `start` that add up to `sum`, or 0. */
function runLength(calls: TokenUsageBreakdown[], start: number, sum: TokenCount): number {
    let rest: TokenCount | null = sum;
    for (let index = start; index < calls.length; index++) {
        rest = tokenUsageSince(calls[index]!, rest);
        if (!rest) return 0;
        if (sameTokenUsage(rest, ZERO_TOKEN_COUNT)) return index - start + 1;
    }
    return 0;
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
