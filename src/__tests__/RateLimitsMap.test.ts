import {describe, expect, it} from "vitest";
import type {RateLimitSnapshot} from "../app-server/v2";
import {createRateLimitsMap, formatRateLimitWindow, mergeRateLimitSnapshot} from "../RateLimitsMap";

function snapshot(overrides: Partial<RateLimitSnapshot> = {}): RateLimitSnapshot {
    return {
        normalModelSlug: null,
        limitId: "codex",
        limitName: "Codex",
        primary: null,
        secondary: null,
        credits: null,
        individualLimit: null,
        spendControlReached: null,
        planType: null,
        rateLimitReachedType: null,
        ...overrides,
    };
}

describe("RateLimitsMap", () => {
    it.each([
        [null, null],
        [0, null],
        [90, {window: "PT90M", label: "90m limit"}],
        [14 * 1440, {window: "P14D", label: "14d limit"}],
    ] as const)("formats a %s-minute window without rounding", (minutes, expected) => {
        expect(formatRateLimitWindow(minutes)).toEqual(expected);
    });

    it("uses every bucket from the complete rate-limit response", () => {
        const codex = snapshot({limitId: "codex"});
        const fast = snapshot({limitId: "fast", limitName: "Fast"});

        const result = createRateLimitsMap({
            ordinaryUsageAllowed: null,
            rateLimits: codex,
            rateLimitsByLimitId: {codex, fast},
            rateLimitResetCredits: null,
            accountId: null,
            rateLimitUpsell: null,
        });

        expect([...result.keys()]).toEqual(["codex", "fast"]);
    });

    it("preserves account metadata but replaces usage windows from a sparse update", () => {
        const previous = snapshot({
            primary: {usedPercent: 15, resetsAt: 100, windowDurationMins: 300},
            secondary: {usedPercent: 20, resetsAt: 150, windowDurationMins: 10080},
            credits: {hasCredits: true, unlimited: false, balance: "10"},
            rateLimitReachedType: "rate_limit_reached",
        });
        const update = snapshot({
            limitId: null,
            limitName: null,
            primary: null,
            secondary: {usedPercent: 25, resetsAt: 200, windowDurationMins: 10080},
            rateLimitReachedType: null,
        });

        expect(mergeRateLimitSnapshot(previous, update)).toEqual({
            ...update,
            limitId: "codex",
            credits: previous.credits,
            secondary: update.secondary,
        });
    });
});
