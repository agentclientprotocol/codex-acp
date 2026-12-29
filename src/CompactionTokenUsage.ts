import type {ServerNotification} from "./app-server";
import type {Thread, TokenUsageBreakdown} from "./app-server/v2";
import {openRollout, readRolloutRows, type CodexRollout} from "./CodexRollout";
import {logger} from "./Logger";
import {isRecord, recordOrNull} from "./permissions/json";
import {sameTokenUsage, tokenUsageSince} from "./TokenCount";

type Rollout = {
    path: string;
    /** A size of the file before the current turn, and one before the next turn. */
    offset: Promise<number>;
    nextOffset: Promise<number>;
    compacted: boolean;
};

/**
 * Codex omits the model call of a remote compaction from `thread/tokenUsage/updated`, also from its totals. Only
 * the rollout has the usage, so it is read from there. Codex itself reports the call of a local compaction.
 */
export class CompactionTokenUsage {
    private readonly rollouts = new Map<string, Rollout>();

    async follow({id, path}: Pick<Thread, "id" | "path">): Promise<void> {
        if (!path || this.rollouts.get(id)?.path === path) return;
        const size = sizeOf(path);
        this.rollouts.set(id, {path, offset: size, nextOffset: size, compacted: false});
        await size;
    }

    /** Returns the omitted calls of a turn at its end. Codex writes the rollout to disk before it ends a turn. */
    async observe(notification: ServerNotification): Promise<TokenUsageBreakdown[]> {
        switch (notification.method) {
            case "thread/started":
                await this.follow(notification.params.thread);
                return [];
            case "turn/started": {
                const rollout = this.rollouts.get(notification.params.threadId);
                if (!rollout) return [];
                // This event can come long after Codex wrote the turn, so the turn is read from the start of the one before.
                rollout.offset = rollout.nextOffset;
                rollout.nextOffset = sizeOf(rollout.path);
                rollout.compacted = false;
                await rollout.nextOffset;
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
                return await omittedCalls(rollout.path, await rollout.offset, threadId, turn.id);
            }
            default:
                return [];
        }
    }
}

async function sizeOf(path: string): Promise<number> {
    return await withRollout(path, async rollout => (await rollout.file.stat()).size) ?? 0;
}

/** Codex writes the usage of a call, then a `token_count` with the new total, unless it omits the call. */
async function omittedCalls(path: string, offset: number, threadId: string, turnId: string): Promise<TokenUsageBreakdown[]> {
    const calls: TokenUsageBreakdown[] = [];
    let total: TokenUsageBreakdown | null = null;
    await withRollout(path, async rollout => {
        for await (const row of readRolloutRows(rollout, offset)) {
            const type = /^\{[^{}]*"type":"(\w+)"(?:,"payload":\{"type":"(\w+)")?/.exec(row);
            if (type?.[1] === "token_usage_record") {
                const record = payloadOf(row);
                const usage = recordedUsage(record?.["usage"]);
                if (usage && record?.["thread_id"] === threadId && record["turn_id"] === turnId) calls.push(usage);
            } else if (type?.[2] === "token_count") {
                const info = recordOrNull(payloadOf(row)?.["info"]);
                const last = recordedUsage(info?.["last_token_usage"]);
                const previous = total;
                total = recordedUsage(info?.["total_token_usage"]) ?? total;
                if (!last || !total || (previous && sameTokenUsage(previous, total))) continue;
                const change = previous && tokenUsageSince(previous, total);
                const reported = calls.findIndex(call => sameTokenUsage(call, last) || (change !== null && sameTokenUsage(call, change)));
                if (reported >= 0) calls.splice(reported, 1);
            }
        }
    });
    return calls;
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
