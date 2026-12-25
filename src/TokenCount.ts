import type {Usage} from "@agentclientprotocol/sdk/unstable";
import type {TokenUsageBreakdown} from "./app-server/v2";

/**
 * Token usage information for a turn.
 * This interface decouples our API from Codex's internal types.
 *
 * [totalTokens]: total number of tokens used (input, cache reads and writes, and output including reasoning)
 * [inputTokens]: number of fresh input tokens, neither read from nor written to the prompt cache
 * [cachedInputTokens]: number of input tokens read from the prompt cache
 * [cacheWriteInputTokens]: number of input tokens written to the prompt cache
 * [outputTokens]: number of output tokens (including reasoning output tokens)
 * [reasoningOutputTokens]: number of reasoning output tokens
 */
export interface TokenCount {
    totalTokens: number;
    inputTokens: number;
    cachedInputTokens: number;
    cacheWriteInputTokens: number;
    outputTokens: number;
    reasoningOutputTokens: number;
}

/**
 * Maps Codex's TokenUsageBreakdown to our TokenCount interface.
 * This explicit mapping ensures compile-time errors if Codex changes their types.
 *
 * Codex's `inputTokens` is the whole prompt: it includes the tokens read from the cache
 * (`cachedInputTokens`) and the tokens written to it (`cacheWriteInputTokens`, reported by providers
 * such as Anthropic and zero otherwise). For example, a recorded request has 24098 input tokens of which
 * 23801 were cache reads and 294 cache writes, so 3 were fresh. Both are subtracted here so that fresh
 * input, cache reads and cache writes do not overlap. The result is clamped at 0, so inconsistent data
 * from a provider cannot produce a negative count.
 */
export function toTokenCount(usage: TokenUsageBreakdown): TokenCount {
    return {
        totalTokens: usage.totalTokens,
        inputTokens: Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteInputTokens),
        cachedInputTokens: usage.cachedInputTokens,
        cacheWriteInputTokens: usage.cacheWriteInputTokens,
        outputTokens: usage.outputTokens,
        reasoningOutputTokens: usage.reasoningOutputTokens,
    };
}

/** ACP includes cache reads and writes in input and reasoning in output, as Codex does. */
export function toAcpUsage(last: TokenUsageBreakdown): Usage | null {
    // On context overflow Codex fills the window with a synthetic total and no measured breakdown.
    if (last.totalTokens <= 0 || last.totalTokens !== last.inputTokens + last.outputTokens) return null;
    return usageFields(last);
}

/** Preserve the input count. Codex includes cached input, while the legacy v1 total counts fresh input. */
export function usageFields(count: TokenUsageBreakdown | TokenCount): Usage {
    return {
        totalTokens: count.totalTokens,
        inputTokens: count.inputTokens,
        cachedReadTokens: count.cachedInputTokens,
        cachedWriteTokens: count.cacheWriteInputTokens,
        outputTokens: count.outputTokens,
        thoughtTokens: count.reasoningOutputTokens,
    };
}

export const ZERO_TOKEN_COUNT: Readonly<TokenCount> = Object.freeze({
    totalTokens: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
});

const TOKEN_COUNT_FIELDS = Object.keys(ZERO_TOKEN_COUNT) as (keyof TokenCount)[];

function combine(a: TokenCount, b: TokenCount, op: (x: number, y: number) => number): TokenCount {
    const result = {} as TokenCount;
    for (const field of TOKEN_COUNT_FIELDS) result[field] = op(a[field], b[field]);
    return result;
}

/**
 * Codex sends the current usage again when a request starts. On a resumed or forked thread
 * that first notification can describe inherited work. A call's own usage follows its output.
 */
export class ThreadTokenUsage {
    private modelOutputSeen = false;

    constructor(private previousTotal: TokenCount | null) {}

    observeModelOutput(): void {
        this.modelOutputSeen = true;
    }

    /** Returns true for a new call, even when it has the same breakdown as the previous one. */
    observe(total: TokenCount, last: TokenCount, prompt: PromptTokenUsage | null): boolean {
        const previous = this.previousTotal;
        this.previousTotal = total;
        if (previous === null && !this.modelOutputSeen) return false;
        if (previous && TOKEN_COUNT_FIELDS.every(field => total[field] === previous[field])) return false;
        prompt?.observe(previous, total, last);
        return true;
    }
}

/**
 * The prompt total is the difference between the thread totals at its end and start.
 * If the start is unknown or a counter went backwards, sum the calls we observed instead.
 */
export class PromptTokenUsage {
    private startTotal: TokenCount | null = null;
    private latestTotal: TokenCount | null = null;
    private summedLast: TokenCount | null = null;

    observe(previous: TokenCount | null, total: TokenCount, last: TokenCount): void {
        if (this.latestTotal === null) this.startTotal = previous;
        if (previous && TOKEN_COUNT_FIELDS.some(field => total[field] < previous[field])) this.startTotal = null;
        this.summedLast = this.summedLast ? combine(this.summedLast, last, (x, y) => x + y) : last;
        this.latestTotal = total;
    }

    /** The usage of the prompt so far, or null when Codex reported none. */
    usage(): TokenCount | null {
        return this.startTotal && this.latestTotal
            ? combine(this.latestTotal, this.startTotal, (x, y) => x - y)
            : this.summedLast;
    }
}
