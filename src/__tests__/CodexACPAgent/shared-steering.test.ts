import {afterEach, describe, expect, it, onTestFinished, vi} from "vitest";
import {SESSION_STEERING_METHOD} from "../../AcpExtensions";
import {settledWithin} from "../../StdUtils";
import {deferred} from "../acp-test-utils";
import {connectSession, createTurn, sessionId, turnCompleted, turnStarted} from "./v2-prompt-harness";

const followUp = {sessionId, prompt: [{type: "text" as const, text: "Follow up"}]};
const promptRequired = {outcome: "promptRequired", reason: "noRunningTurn"};

async function openSharedSession(version: 1 | 2 = 1) {
    vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
    const client = await connectSession(version);
    onTestFinished(() => client.connection.close());
    return client;
}

describe("shared ACP steering", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("leaves both attempts with Air when Codex has ended the original turn but its ACP prompt is still open", async () => {
        const client = await openSharedSession();
        const finishPrompt = deferred<void>();
        const waitForTurn = client.appServer.awaitTurnCompleted.bind(client.appServer);
        const originalTurn = vi.spyOn(client.appServer, "awaitTurnCompleted").mockImplementation(async (...args) => {
            const result = await waitForTurn(...args);
            // Air can still be waiting for session/prompt even after Codex has completed its turn.
            await finishPrompt.promise;
            return result;
        });
        const response = client.sendPrompt([{type: "text", text: "Original prompt"}]);
        await vi.waitFor(() => expect(originalTurn).toHaveBeenCalledOnce());
        client.emit(turnStarted());
        client.emit(turnCompleted());
        await client.waitForNotifications();
        client.setCodexResponse("turn/steer", async () => {
            throw Object.assign(new Error("Internal error"), {data: {details: "no active turn to steer"}});
        });

        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                await expect(settledWithin(client.request(SESSION_STEERING_METHOD, followUp), 1_000)).resolves.toEqual(promptRequired);
            }
            expect(client.turnStartParams).toHaveLength(1);
            expect(client.backend.mock.calls.filter(([method]: [string]) => method === "turn/steer")).toEqual([]);
        } finally {
            finishPrompt.resolve();
            await response;
        }
    });

    it("leaves a legacy follow-up queued while the native start is still awaiting a reply", async () => {
        const client = await openSharedSession();
        const start = deferred<{turn: ReturnType<typeof createTurn>}>();
        client.setTurnStart(() => start.promise);
        const response = client.sendPrompt([{type: "text", text: "Starting prompt"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));

        try {
            await expect(settledWithin(client.request(SESSION_STEERING_METHOD, followUp), 1_000)).resolves.toEqual(promptRequired);
            expect(client.turnStartParams).toHaveLength(1);
        } finally {
            start.resolve({turn: createTurn("inProgress")});
            client.emit(turnStarted());
            client.emit(turnCompleted());
            await response;
        }
    });

    it.each([1, 2] as const)("keeps steering an active shared turn over ACP v%i", async version => {
        const client = await openSharedSession(version);
        const steerTurn = vi.fn(async () => ({turnId: "peer-turn"}));
        client.setCodexResponse("turn/steer", steerTurn);
        client.emit(turnStarted("peer-turn"));
        await client.waitForNotifications();

        await expect(client.request(SESSION_STEERING_METHOD, followUp, AbortSignal.timeout(1_000))).resolves.toEqual({outcome: "injected"});
        expect(steerTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({threadId: sessionId, expectedTurnId: "peer-turn"}));
        client.emit(turnCompleted("peer-turn"));
        await client.waitForNotifications();
        expect(client.turnStartParams).toEqual([]);
    });

    it("does not send an explicitly cancelled retry from the shared steering queue", async () => {
        const client = await openSharedSession();
        const dispatch = vi.spyOn(client.agent, "extMethod");
        const nativeReply = deferred<{turnId: string}>();
        const steerTurn = vi.fn(() => nativeReply.promise);
        client.setCodexResponse("turn/steer", steerTurn);
        client.emit(turnStarted("peer-turn"));
        await client.waitForNotifications();

        const first = client.request(SESSION_STEERING_METHOD, followUp);
        await vi.waitFor(() => expect(steerTurn).toHaveBeenCalledOnce());
        const cancellation = new AbortController();
        const retry = client.request(SESSION_STEERING_METHOD, followUp, cancellation.signal);
        const rejected = expect(retry).rejects.toMatchObject({code: -32800});

        try {
            await vi.waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2));
            cancellation.abort();
            await vi.waitFor(() => expect(dispatch.mock.calls[1]?.[2]?.aborted).toBe(true));
        } finally {
            nativeReply.resolve({turnId: "peer-turn"});
        }

        await expect(first).resolves.toEqual({outcome: "injected"});
        await rejected;
        expect(steerTurn).toHaveBeenCalledOnce();
        await expect(client.request(SESSION_STEERING_METHOD, {
            sessionId, prompt: [{type: "text", text: "A different follow-up"}],
        })).resolves.toEqual({outcome: "injected"});
        expect(steerTurn).toHaveBeenCalledTimes(2);
        expect(client.turnStartParams).toEqual([]);
    });
});
