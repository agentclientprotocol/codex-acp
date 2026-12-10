import {isDeepStrictEqual} from "node:util";
import {ResponseError} from "vscode-jsonrpc";
import {RequestError, type QuotaMeter, type QuotaPool, type QuotaStatusResponse} from "@agentclientprotocol/sdk/unstable";
import type {QuotaExceededErrorData} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {type CodexAcpClient, OPENAI_PROVIDER_ID} from "./CodexAcpClient";
import type {CodexErrorInfo, GetAccountRateLimitsResponse, RateLimitSnapshot, RateLimitWindow} from "./app-server/v2";
import {isRecord} from "./permissions/json";
import {readableServiceErrorMessage} from "./ServiceErrorMessage";
import {createRateLimitsMap, updateRateLimits, type RateLimitsMap} from "./RateLimitsMap";

type AccountLimits = Pick<RateLimitSnapshot, "credits" | "individualLimit" | "spendControlReached">;
type Limits = AccountLimits & {rates: RateLimitsMap; ordinaryUsageAllowed: boolean | null};

function emptyLimits(): Limits {
    return {rates: new Map(), ordinaryUsageAllowed: null, credits: null, individualLimit: null, spendControlReached: null};
}

function mergeAccountLimits(limits: AccountLimits, update: AccountLimits): void {
    limits.credits = update.credits ?? limits.credits;
    limits.individualLimit = update.individualLimit ?? limits.individualLimit;
    limits.spendControlReached = update.spendControlReached ?? limits.spendControlReached;
}

function readLimits(read: GetAccountRateLimitsResponse | null): Limits {
    const limits = emptyLimits();
    if (read) {
        limits.rates = createRateLimitsMap(read);
        limits.ordinaryUsageAllowed = read.ordinaryUsageAllowed;
        for (const {snapshot} of limits.rates.values()) mergeAccountLimits(limits, snapshot);
        mergeAccountLimits(limits, read.rateLimits);
    }
    return limits;
}

function applyUpdate(limits: Limits, update: RateLimitSnapshot): void {
    updateRateLimits(limits.rates, update);
    mergeAccountLimits(limits, update);
}

function decimal(value: string | null): number | undefined {
    if (value == null || value.trim() === "") return undefined;
    const amount = Number(value);
    return Number.isFinite(amount) ? amount : undefined;
}

function resetTime(seconds: number | null): string | undefined {
    if (seconds == null) return undefined;
    const date = new Date(seconds * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function duration(minutes: number | null): string | undefined {
    if (minutes == null || minutes <= 0) return undefined;
    if (minutes % 1440 === 0) return `P${minutes / 1440}D`;
    if (minutes % 60 === 0) return `PT${minutes / 60}H`;
    return `PT${minutes}M`;
}

function windowMeter(meterId: string, value: RateLimitWindow): QuotaMeter {
    const meter: QuotaMeter = {meterId, usedPercent: value.usedPercent};
    const window = duration(value.windowDurationMins);
    const resetsAt = resetTime(value.resetsAt);
    if (window) meter.window = window;
    if (resetsAt) meter.resetsAt = resetsAt;
    if (value.usedPercent >= 100) meter.status = "exceeded";
    return meter;
}

// Reserve the credits pool ID even when a provider assigns a rate bucket that name.
function planPoolId(limitId: string): string {
    return limitId === "credits" || limitId.startsWith("limit:") ? `limit:${limitId}` : limitId;
}

function quotaSnapshot(limits: Limits): QuotaStatusResponse {
    const pools: QuotaPool[] = [];
    let creditsDepleted = false;
    const creditCapReached = limits.spendControlReached === true;
    let workspaceLimitReached = false;
    for (const limitId of [...limits.rates.keys()].sort()) {
        const {snapshot, limitName} = limits.rates.get(limitId)!;
        const reason = snapshot.rateLimitReachedType;
        creditsDepleted ||= reason === "workspace_owner_credits_depleted" || reason === "workspace_member_credits_depleted";
        workspaceLimitReached ||= reason === "workspace_owner_usage_limit_reached" || reason === "workspace_member_usage_limit_reached";
        const ordinary = limitId === "codex" ? limits.ordinaryUsageAllowed : null;
        const state = reason === "rate_limit_reached" || ordinary === false ? "exhausted" : ordinary === true ? "available" : undefined;
        const meters: QuotaMeter[] = [];
        if (snapshot.primary) meters.push(windowMeter("primary", snapshot.primary));
        if (snapshot.secondary) meters.push(windowMeter("secondary", snapshot.secondary));
        if (meters.length || state || snapshot.limitId != null || limitId !== "codex") {
            const label = snapshot.limitName ?? (limitName === limitId ? null : limitName);
            pools.push({poolId: planPoolId(limitId), ...(label && {label}), ...(state && {state}), meters});
        }
    }
    const {credits, individualLimit} = limits;
    if (credits || individualLimit || creditCapReached || creditsDepleted || workspaceLimitReached) {
        const meters: QuotaMeter[] = [];
        if (credits && !credits.unlimited) {
            const remaining = decimal(credits.balance);
            if (remaining !== undefined) meters.push({meterId: "balance", unit: "credits", remaining,
                ...((!credits.hasCredits || creditsDepleted) && {status: "exceeded"})});
        }
        if (individualLimit) {
            const cap: QuotaMeter = {meterId: "spend_cap", label: "Monthly spend limit", window: "P1M",
                unit: individualLimit.unit === "usd" ? "USD" : "credits"};
            const used = decimal(individualLimit.used);
            const limit = decimal(individualLimit.limit);
            const resetsAt = resetTime(individualLimit.resetsAt);
            if (used !== undefined) cap.used = used;
            if (limit !== undefined) cap.limit = limit;
            if (resetsAt) cap.resetsAt = resetsAt;
            if (creditCapReached) cap.status = "exceeded";
            meters.push(cap);
        }
        const state = creditCapReached || creditsDepleted || workspaceLimitReached ? "exhausted" : credits
            ? (credits.unlimited || credits.hasCredits ? "available" : "exhausted") : undefined;
        pools.push({poolId: "credits", label: "Credits", ...(state && {state}), meters});
    }
    return {pools};
}

/** The account endpoint distinguishes an unsupported source from a failed usage read. */
export async function readAccountQuota(client: CodexAcpClient): Promise<GetAccountRateLimitsResponse | null> {
    try {
        const read = await client.getRateLimits();
        if (!read?.rateLimits) throw new Error("Codex returned an incomplete rate-limit response");
        return read;
    } catch (error) {
        if (!(error instanceof ResponseError) || error.code !== -32600) throw error;
        if (isRecord(error.data) && error.data["reason"] === "usageUnavailable") return null;
        if (!/^(?:codex account|chatgpt) authentication required to read rate limits$/i.test(error.message)) throw error;
        const route = client.getModelProvider();
        if (client.isClientConfiguredProvider(route)) return null;
        const provider = await client.getAgentConfiguredModelProvider(route);
        if (provider && provider !== OPENAI_PROVIDER_ID && provider.state !== null) {
            if (provider.state === "unauthenticated") throw RequestError.authRequired();
            return null;
        }
        const auth = await client.getAccount();
        if (!auth.account && auth.requiresOpenaiAuth) throw RequestError.authRequired();
        if (auth.account?.type === "chatgpt") throw error;
        return null;
    }
}

type CodexQuotaLimit = "usageLimitExceeded" | "apiKeySpendLimitExceeded" | "projectSpendLimitExceeded" | "organizationSpendLimitExceeded";

export function isQuotaExceeded(info: unknown): info is CodexQuotaLimit {
    return info === "usageLimitExceeded" || info === "apiKeySpendLimitExceeded"
        || info === "projectSpendLimitExceeded" || info === "organizationSpendLimitExceeded";
}

/** Only the adapter's own typed quota details can be copied into a v2 prompt failure. */
export class QuotaExceededError extends RequestError {
    constructor(message: string, readonly quota?: QuotaExceededErrorData, meta?: Record<string, unknown> | null) {
        super(-32003, readableServiceErrorMessage(message), meta ? {...quota, _meta: meta} : quota);
    }

    toAcpError() {
        return {code: this.code, message: this.message, ...(this.quota && {data: this.quota})};
    }
}

function bindingMeter(pool: QuotaPool): QuotaExceededErrorData {
    const exceeded = pool.meters.filter(meter => meter.status === "exceeded");
    // All exceeded meters in one pool have to recover before that pool can serve a retry.
    if (!exceeded.length || (exceeded.length > 1 && exceeded.some(meter => !meter.resetsAt))) return {poolId: pool.poolId};
    const meter = exceeded.reduce((latest, next) => (next.resetsAt ?? "") > (latest.resetsAt ?? "") ? next : latest);
    return {poolId: pool.poolId, meterId: meter.meterId, ...(meter.resetsAt && {resetsAt: meter.resetsAt})};
}

/** One observation per connection, independent of sessions, their events and their histories. */
export class AccountQuota {
    private limits = emptyLimits();
    private lastSent: QuotaStatusResponse | null = null;
    private reading: {done: Promise<void>; updates: Limits} | null = null;
    private generation = 0;
    private writes = 0;
    private observed = false;

    constructor(
        private readonly read: () => Promise<GetAccountRateLimitsResponse | null>,
        private readonly notify: (snapshot: QuotaStatusResponse) => void,
        private readonly initialized: () => boolean,
    ) {}

    reset(): void {
        this.generation++;
        this.reading = null;
        this.limits = emptyLimits();
        this.publish();
        // Clear the old account immediately and publish the replacement if its source is available.
        if (this.observed && this.initialized()) void this.refreshAndPublish().catch(() => {});
    }

    update(update: RateLimitSnapshot): void {
        this.observed = true;
        if (this.reading) applyUpdate(this.reading.updates, update);
        applyUpdate(this.limits, update);
        this.publish();
    }

    publish(): void {
        if (!this.observed || !this.initialized() || this.writes > 0) return;
        const snapshot = quotaSnapshot(this.limits);
        if (isDeepStrictEqual(this.lastSent, snapshot)) return;
        this.lastSent = snapshot;
        this.notify(snapshot);
    }

    private async refresh(): Promise<RateLimitsMap> {
        for (;;) {
            const generation = this.generation;
            if (!this.reading) {
                const updates = emptyLimits();
                const done = this.read().then(read => {
                    if (generation !== this.generation) return;
                    this.limits = readLimits(read);
                    for (const {snapshot} of updates.rates.values()) updateRateLimits(this.limits.rates, snapshot);
                    mergeAccountLimits(this.limits, updates);
                }).finally(() => { if (generation === this.generation) this.reading = null; });
                this.reading = {done, updates};
            }
            try { await this.reading.done; }
            catch (error) { if (generation === this.generation) throw error; }
            if (generation === this.generation) {
                this.observed = true;
                return this.limits.rates;
            }
        }
    }

    async refreshAndPublish(): Promise<RateLimitsMap> {
        const rates = await this.refresh();
        this.publish();
        return new Map(rates);
    }

    async status(afterWrite: (callback: (successful: boolean) => void) => void): Promise<QuotaStatusResponse> {
        await this.refresh();
        const snapshot = quotaSnapshot(this.limits);
        // Keep a newer push behind this response until the SDK has written it.
        this.writes++;
        afterWrite(successful => {
            this.writes--;
            if (successful) this.lastSent = snapshot;
            this.publish();
        });
        return snapshot;
    }

    /** A refused turn/start can report a provider limit before there is a Codex turn. */
    requestFailure(error: unknown, modelId: string): unknown {
        if (!(error instanceof ResponseError) || !isRecord(error.data)) return error;
        const info = error.data["codexErrorInfo"];
        if (!isQuotaExceeded(info)) return error;
        return new QuotaExceededError(error.message, this.exceededData(info, modelId));
    }

    exceededData(info: CodexErrorInfo | null, modelId: string): QuotaExceededErrorData | undefined {
        // Codex's per-user spend control does not identify an API-key, project or organization cap.
        if (info !== "usageLimitExceeded") return undefined;
        const {pools} = quotaSnapshot(this.limits);
        const model = modelId.replace(/\[.*?]$/, "");
        const planId = this.limits.rates.has(model) ? model : "codex";
        const plan = pools.find(pool => pool.poolId === planPoolId(planId) && pool.state === "exhausted");
        const credits = pools.find(pool => pool.poolId === "credits" && pool.state === "exhausted");
        if (!plan) return credits && bindingMeter(credits);
        const blocked = bindingMeter(plan);
        if (!credits) return blocked;
        const fallback = bindingMeter(credits);
        // Either pool can serve the retry. A depleted balance has no scheduled reset.
        if (!fallback.resetsAt) return blocked;
        if (!blocked.resetsAt) return fallback;
        return fallback.resetsAt < blocked.resetsAt ? fallback : blocked;
    }
}
