import {expect, it} from "vitest";
import {toAcpUsage, toTokenCount, ZERO_TOKEN_COUNT} from "../TokenCount";

it("includes cache reads and writes in ACP input but separates them in the prompt quota", () => {
    // A request recorded by Codex with an Anthropic-style provider.
    const request = {
        totalTokens: 24210,
        inputTokens: 24098,
        cachedInputTokens: 23801,
        cacheWriteInputTokens: 294,
        outputTokens: 112,
        reasoningOutputTokens: 40,
    };

    expect(toTokenCount(request)).toEqual({...request, inputTokens: 3});
    expect(toAcpUsage(request)).toEqual({
        totalTokens: 24210,
        inputTokens: 24098,
        cachedReadTokens: 23801,
        cachedWriteTokens: 294,
        outputTokens: 112,
        thoughtTokens: 40,
    });
});

it("never reports negative fresh input", () => {
    const count = toTokenCount({
        totalTokens: 150,
        inputTokens: 100,
        cachedInputTokens: 80,
        cacheWriteInputTokens: 40,
        outputTokens: 50,
        reasoningOutputTokens: 0,
    });

    expect(count.inputTokens).toBe(0);
});

it("omits a synthetic total from a context overflow", () => {
    expect(toAcpUsage({...ZERO_TOKEN_COUNT, totalTokens: 128000})).toBeNull();
});
