import type {GetAccountRateLimitsResponse, RateLimitSnapshot} from "./app-server/v2";

export type RateLimitEntry = {
    limitId: string;
    limitName: string;
    snapshot: RateLimitSnapshot;
};

export type RateLimitsMap = Map<string, RateLimitEntry>;

export function formatRateLimitWindow(minutes: number | null): {window: string; label: string} | null {
    if (minutes == null || minutes <= 0) return null;
    if (minutes % 1440 === 0) {
        const days = minutes / 1440;
        return {window: `P${days}D`, label: days === 7 ? "Weekly limit" : `${days}d limit`};
    }
    if (minutes % 60 === 0) return {window: `PT${minutes / 60}H`, label: `${minutes / 60}h limit`};
    return {window: `PT${minutes}M`, label: `${minutes}m limit`};
}

/** A rolling update covers one bucket; the other buckets still apply. */
export function updateRateLimits(rates: RateLimitsMap, update: RateLimitSnapshot): void {
    const limitId = rateLimitId(update);
    const previous = rates.get(limitId);
    const snapshot = previous ? mergeRateLimitSnapshot(previous.snapshot, update) : {...update, limitId};
    snapshot.limitName ??= previous?.snapshot.limitName ?? null;
    rates.set(limitId, {limitId, limitName: snapshot.limitName ?? limitId, snapshot});
}

function rateLimitId(snapshot: RateLimitSnapshot, fallback = "codex"): string {
    return snapshot.limitId ?? fallback;
}

export function createRateLimitsMap(response: GetAccountRateLimitsResponse): RateLimitsMap {
    const result: RateLimitsMap = new Map();
    const snapshots = Object.entries(response.rateLimitsByLimitId ?? {})
        .filter((entry): entry is [string, RateLimitSnapshot] => entry[1] !== undefined);

    if (snapshots.length === 0) {
        snapshots.push([rateLimitId(response.rateLimits), response.rateLimits]);
    }

    for (const [fallbackId, snapshot] of snapshots) {
        const limitId = rateLimitId(snapshot, fallbackId);
        result.set(limitId, {
            limitId,
            limitName: snapshot.limitName ?? limitId,
            snapshot,
        });
    }
    return result;
}

export function mergeRateLimitSnapshot(
    previous: RateLimitSnapshot,
    update: RateLimitSnapshot,
): RateLimitSnapshot {
    return {
        ...update,
        limitId: update.limitId ?? "codex",
        credits: update.credits ?? previous.credits,
        individualLimit: update.individualLimit ?? previous.individualLimit,
        spendControlReached: update.spendControlReached ?? previous.spendControlReached,
        planType: update.planType ?? previous.planType,
    };
}
