import {afterEach, describe, expect, it, vi} from "vitest";
import {ResponseError} from "vscode-jsonrpc";
import {methods, type QuotaStatusUpdateNotification} from "@agentclientprotocol/sdk/unstable";
import type {GetAccountRateLimitsResponse, RateLimitSnapshot} from "../../app-server/v2";
import {AccountQuota} from "../../AccountQuota";
import {deferred} from "../acp-test-utils";
import {connectSession, createTurn, itemCompleted, settle, sessionId, turnId, turnStarted, userMessageItem, type PromptSession} from "./v2-prompt-harness";

function bucket(fields: Partial<RateLimitSnapshot> = {}): RateLimitSnapshot {
    return {limitId: "codex", limitName: "Plan", normalModelSlug: null, primary: null, secondary: null,
        credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null, ...fields};
}

function read(...buckets: RateLimitSnapshot[]): GetAccountRateLimitsResponse {
    return {rateLimits: buckets[0]!, rateLimitsByLimitId: Object.fromEntries(buckets.map(b => [b.limitId!, b])),
        accountId: null, ordinaryUsageAllowed: null, rateLimitResetCredits: null, rateLimitUpsell: null};
}

function updates(h: PromptSession) {
    return h.wireMessages.flatMap(frame => "method" in frame && frame.method === methods.client.quota.statusUpdate
        ? [frame.params as QuotaStatusUpdateNotification] : []);
}

const primary = {usedPercent: 100, windowDurationMins: 300, resetsAt: 300};
const weekly = {usedPercent: 100, windowDurationMins: 10080, resetsAt: 900};
const blocked = bucket({primary, secondary: weekly, rateLimitReachedType: "rate_limit_reached"});
const creditCap = {unit: "usd" as const, used: "5.25", limit: "5", remainingPercent: 0, resetsAt: 600};
const quotaError = {message: "Allowance exhausted", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null};

it("orders pushes after initialize and after a captured quota/status response is written", async () => {
    let initialized = false;
    const notify = vi.fn();
    const quota = new AccountQuota(async () => read(blocked), notify, () => initialized);
    quota.update(blocked);
    expect(notify).not.toHaveBeenCalled();
    initialized = true;
    quota.publish();
    expect(notify).toHaveBeenCalledOnce();
    const written = deferred<(successful: boolean) => void>();
    const snapshot = await quota.status(written.resolve);
    expect(snapshot).toEqual(notify.mock.calls[0]![0]);
    quota.update(bucket({primary: {...primary, usedPercent: 70}}));
    expect(notify).toHaveBeenCalledOnce();
    (await written.promise)(true);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]![0].pools[0].meters[0].usedPercent).toBe(70);
});

describe.each([1, 2] as const)("ACP v%s account quota", version => {
    let h: PromptSession;
    afterEach(() => h?.connection.close());

    it("labels each quota window by its duration even when the weekly limit is primary", async () => {
        h = await connectSession(version);
        h.setCodexResponse("account/rateLimits/read", async () => read(bucket({primary: weekly})));
        const status = await h.request(methods.agent.quota.status, {});
        expect(status.pools[0].meters).toMatchObject([
            {meterId: "primary", window: "P7D", label: "Weekly limit"},
        ]);

        h.emit({method: "account/rateLimits/updated", params: {rateLimits: blocked}});
        await vi.waitFor(() => expect(updates(h).at(-1)?.pools[0]?.meters).toMatchObject([
            {meterId: "primary", window: "PT5H", label: "5h limit"},
            {meterId: "secondary", window: "P7D", label: "Weekly limit"},
        ]));
    });

    it("merges a newer push with an overlapping read, drops removed pools, and suppresses duplicate updates", async () => {
        h = await connectSession(version, {openSession: false});
        expect((version === 1 ? h.initialize.agentCapabilities : h.initialize.capabilities).quota).toEqual({});
        const base = bucket({primary: {...primary, usedPercent: 10}, credits: {hasCredits: true, unlimited: false, balance: "4.75"}});
        const fast = bucket({limitId: "fast", limitName: "Fast", secondary: weekly});
        const reading = deferred<GetAccountRateLimitsResponse>();
        const fetch = vi.fn(() => reading.promise);
        h.setCodexResponse("account/rateLimits/read", fetch);
        const first = h.request(methods.agent.quota.status, {});
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
        const push = {method: "account/rateLimits/updated", params: {rateLimits: blocked}} as const;
        h.emit(push);
        await vi.waitFor(() => expect(updates(h)).toHaveLength(1));
        reading.resolve(read(base, fast));
        const full = await first;
        expect(full.pools.map((pool: {poolId: string}) => pool.poolId)).toEqual(["codex", "fast", "credits"]);
        expect(full.pools[0]).toEqual(updates(h)[0]!.pools[0]);
        expect(full.pools[2].meters).toEqual([{meterId: "balance", remaining: 4.75, unit: "credits"}]);
        h.emit(push);
        await settle();
        expect(updates(h)).toHaveLength(1);
        h.setCodexResponse("account/rateLimits/read", async () => read(bucket({primary, credits: {hasCredits: true, unlimited: true, balance: "0"},
            individualLimit: {...creditCap, limit: "unlimited"}, spendControlReached: false})));
        const replacement = await h.request(methods.agent.quota.status, {});
        expect(replacement.pools.map((pool: {poolId: string}) => pool.poolId)).toEqual(["codex", "credits"]);
        expect(replacement.pools[1]).toEqual({poolId: "credits", state: "available", label: "Credits",
            meters: [{meterId: "spend_cap", label: "Monthly spend limit", unit: "USD", used: 5.25, window: "P1M",
                resetsAt: "1970-01-01T00:10:00.000Z"}]});
        expect(h.scopedUpdates).toEqual([]);
    });

    it("discards a previous account's in-flight result", async () => {
        h = await connectSession(version, {openSession: false});
        h.emit({method: "account/rateLimits/updated", params: {rateLimits: blocked}});
        await vi.waitFor(() => expect(updates(h)).toHaveLength(1));
        const reading = deferred<GetAccountRateLimitsResponse>();
        const old = vi.fn(() => reading.promise);
        h.setCodexResponse("account/rateLimits/read", old);
        const pending = h.request(methods.agent.quota.status, {});
        await vi.waitFor(() => expect(old).toHaveBeenCalledOnce());
        const next = bucket({limitId: "new-plan", limitName: "New plan", primary: {...primary, usedPercent: 10}});
        h.setCodexResponse("account/rateLimits/read", async () => read(next));
        h.emit({method: "account/updated", params: {reason: null, planType: null, authMode: null}});
        await vi.waitFor(() => expect(updates(h).map(update => update.pools.map(pool => pool.poolId)))
            .toEqual([["codex"], [], ["new-plan"]]));
        reading.resolve(read(blocked));
        await expect(pending).resolves.toEqual(updates(h).at(-1));
    });

    it("returns empty data for an unsupported source, authentication required before sign-in, and an error for a failed read", async () => {
        h = await connectSession(version, {openSession: false, codexResponses: {
            "account/read": async () => ({account: null, userId: null, requiresOpenaiAuth: true}),
        }});
        const status = () => h.request(methods.agent.quota.status, {});
        h.setCodexResponse("account/rateLimits/read", async () => { throw new ResponseError(-32600, "no source", {reason: "usageUnavailable"}); });
        await expect(status()).resolves.toEqual({pools: []});
        h.setCodexResponse("account/rateLimits/read", async () => { throw new ResponseError(-32600, "codex account authentication required to read rate limits"); });
        for (const account of [{type: "apiKey"}, null]) {
            h.setCodexResponse("account/read", async () => ({account, userId: null, requiresOpenaiAuth: true}));
            if (account) await expect(status()).resolves.toEqual({pools: []});
            else await expect(status()).rejects.toMatchObject({code: -32000});
        }
        h.setCodexResponse("account/rateLimits/read", async () => { throw new ResponseError(-32603, "provider offline"); });
        await expect(status()).rejects.toMatchObject({code: -32603});
    });

    it.each([false, true])("reports the earliest possible retry with an exhausted credit fallback (%s)", async credits => {
        h = await connectSession(version);
        h.emit({method: "account/rateLimits/updated", params: {rateLimits: credits ? {...blocked,
            individualLimit: creditCap, spendControlReached: true} : blocked}});
        await vi.waitFor(() => expect(updates(h)).toHaveLength(1));
        const details = credits ? {poolId: "credits", meterId: "spend_cap", resetsAt: "1970-01-01T00:10:00.000Z"}
            : {poolId: "codex", meterId: "secondary", resetsAt: "1970-01-01T00:15:00.000Z"};
        const prompt = h.sendPrompt([{type: "text", text: "Hello"}]);
        const failure = {code: -32003, message: quotaError.message, data: details};
        const rejection = version === 1 ? expect(prompt).rejects.toMatchObject(failure) : null;
        await vi.waitFor(() => expect(h.turnStartParams).toHaveLength(1));
        h.emit(turnStarted());
        if (version === 2) {
            h.emit(itemCompleted(userMessageItem(h.turnStartParams[0]!["clientUserMessageId"] as string)));
            await prompt;
        }
        h.emit({method: "turn/completed", params: {threadId: sessionId, turn: {...createTurn("failed", turnId), error: quotaError}}});
        await rejection;
        await h.promptRunFinished();
        if (version === 2) await vi.waitFor(() => expect(h.scopedUpdates).toContainEqual(expect.objectContaining({
            update: expect.objectContaining({state: "idle", stopReason: "error", error: failure}),
        })));
    });

    it("rejects a provider quota refusal before insertion without publishing a user message", async () => {
        h = await connectSession(version);
        h.setTurnStart(async () => { throw new ResponseError(-32603, "Project spend cap reached",
            {codexErrorInfo: "projectSpendLimitExceeded", details: "private"}); });
        await expect(h.sendPrompt([{type: "text", text: "Hello"}])).rejects.toMatchObject({code: -32003, message: "Project spend cap reached"});
        expect(h.scopedUpdates.some(({update}) => update.sessionUpdate === "user_message_chunk")).toBe(false);
    });
});
