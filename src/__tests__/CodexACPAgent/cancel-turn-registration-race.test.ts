import {afterEach, describe, expect, it, onTestFinished, vi} from "vitest";
import {settledWithin} from "../../StdUtils";
import {createCodexMockTestFixture, createTestModel, deferred, type CodexMockTestFixture} from "../acp-test-utils";
import type {CodexAcpServer} from "../../CodexAcpServer";
import type {CodexAcpClient} from "../../CodexAcpClient";
import type {TurnCompletedNotification} from "../../app-server/v2";
import {connectSession, createTurn, sessionId as sharedSessionId, settle, turnFinished, turnStarted} from "./v2-prompt-harness";

const sessionId = "session-id";
const turnId = "turn-id";

// Codex answers this both for a turn that already finished and for one it has
// not registered as interruptible yet.
const NO_ACTIVE_TURN = new Error("no active turn to interrupt");

describe("session/cancel racing Codex's turn registration", () => {
    it("retries the interrupt until Codex accepts it", async () => {
        const turn = await startPrompt();
        const turnInterrupt = vi.spyOn(turn.codexAcpClient, "turnInterrupt")
            .mockRejectedValueOnce(NO_ACTIVE_TURN)
            .mockRejectedValueOnce(NO_ACTIVE_TURN)
            .mockResolvedValueOnce(undefined);

        await turn.codexAcpAgent.cancel({sessionId});

        expect(turnInterrupt).toHaveBeenCalledTimes(3);
        expect(turnInterrupt).toHaveBeenLastCalledWith({threadId: sessionId, turnId});
        await turn.finish();
    });

    it("gives up after the retry budget instead of spinning", async () => {
        const turn = await startPrompt();
        const turnInterrupt = vi.spyOn(turn.codexAcpClient, "turnInterrupt")
            .mockRejectedValue(NO_ACTIVE_TURN);

        await turn.codexAcpAgent.cancel({sessionId});

        // One initial attempt plus one per configured backoff step.
        expect(turnInterrupt).toHaveBeenCalledTimes(6);
        await turn.finish();
    });

    it("does not retry an interrupt that failed for another reason", async () => {
        const turn = await startPrompt();
        const turnInterrupt = vi.spyOn(turn.codexAcpClient, "turnInterrupt")
            .mockRejectedValue(new Error("codex app-server transport closed"));

        await turn.codexAcpAgent.cancel({sessionId});

        expect(turnInterrupt).toHaveBeenCalledTimes(1);
        await turn.finish();
    });

    it("retries a close interrupt the same way as a cancel", async () => {
        const turn = await startPrompt();
        const turnInterrupt = vi.spyOn(turn.codexAcpClient, "turnInterrupt")
            .mockRejectedValueOnce(NO_ACTIVE_TURN)
            .mockRejectedValueOnce(NO_ACTIVE_TURN)
            .mockResolvedValueOnce(undefined);

        const closed = turn.codexAcpAgent.closeSession({sessionId});
        // The turn is still active while the retries run: only resolve it once
        // `turnInterrupt` has gone through its retry budget, otherwise the underlying
        // prompt would complete and drop the session from the active-prompts set first.
        await vi.waitFor(() => expect(turnInterrupt).toHaveBeenCalledTimes(3));
        await turn.finish();
        await closed;

        expect(turnInterrupt).toHaveBeenCalledTimes(3);
        expect(turnInterrupt).toHaveBeenLastCalledWith({threadId: sessionId, turnId});
    });
});

describe("session/cancel during shared ACP v1 prompts", () => {
    afterEach(() => vi.unstubAllEnvs());

    async function openSharedSession() {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-cancel-registration-test.sock");
        const client = await connectSession(1);
        onTestFinished(() => client.connection.close());
        return client;
    }

    it("waits for the local prompt turn ID and retries it without interrupting an observed peer turn", async () => {
        const client = await openSharedSession();
        const start = deferred<{turn: ReturnType<typeof createTurn>}>();
        client.setTurnStart(() => start.promise);
        const interrupt = vi.fn(async () => ({})).mockImplementationOnce(async () => {
            // Codex has returned the local turn ID, but it is not interruptible yet.
            client.emit(turnStarted(turnId));
            throw NO_ACTIVE_TURN;
        });
        client.setCodexResponse("turn/interrupt", interrupt);

        const response = client.sendPrompt([{type: "text", text: "Start a local turn"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted("peer-turn"));
        await client.waitForNotifications();

        const cancel = vi.spyOn(client.agent, "cancel");
        await client.cancel();
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        try {
            await settle();
            expect(client.turnInterruptCalls()).toEqual([]);
        } finally {
            start.resolve({turn: createTurn("inProgress", turnId)});
        }

        const target = {threadId: sharedSessionId, turnId};
        await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([target, target]));
        client.emit(turnFinished("interrupted", turnId));
        await expect(settledWithin(response, 1_000)).resolves.toMatchObject({stopReason: "cancelled"});
    });

    it("keeps Stop scoped to the local turn when Codex reports a different active turn", async () => {
        const client = await openSharedSession();
        client.setTurnStart(async () => ({turn: createTurn("inProgress", turnId)}));
        const firstInterrupt = deferred<Record<string, never>>();
        client.setCodexResponse("turn/interrupt", vi.fn(async () => ({})).mockImplementationOnce(() => firstInterrupt.promise));
        const response = client.sendPrompt([{type: "text", text: "Start a local turn"}]);
        await vi.waitFor(() => expect(client.agent.getSessionState(sharedSessionId).currentTurnId).toBe(turnId));
        client.emit(turnStarted(turnId));
        await client.waitForNotifications();

        const target = {threadId: sharedSessionId, turnId};
        const cancel = vi.spyOn(client.agent, "cancel");
        await client.cancel();
        await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([target]));
        const peerTurnId = "successor-turn";
        client.emit(turnStarted(peerTurnId));
        await client.waitForNotifications();
        firstInterrupt.reject(new Error(`expected active turn id ${turnId} but found ${peerTurnId}`));

        await expect(settledWithin(cancel.mock.results[0]!.value, 1_000)).resolves.toBeUndefined();
        expect(client.turnInterruptCalls()).not.toContainEqual({threadId: sharedSessionId, turnId: peerTurnId});
        expect(client.transcript.some(entry => "promptResponse" in entry)).toBe(false);
        client.emit(turnFinished("completed", turnId));
        await expect(settledWithin(response, 1_000)).resolves.toMatchObject({stopReason: "cancelled"});
    });
});

/**
 * Creates a session and leaves one prompt turn in flight -- the state a
 * `session/cancel` actually arrives in.
 */
async function startPrompt(): Promise<{
    codexAcpAgent: CodexAcpServer,
    codexAcpClient: CodexAcpClient,
    finish: () => Promise<void>,
}> {
    const fixture: CodexMockTestFixture = createCodexMockTestFixture();
    const codexAcpAgent = fixture.getCodexAcpAgent();
    const codexAcpClient = fixture.getCodexAcpClient();
    const appServer = fixture.getCodexAppServerClient();

    vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
        sessionId,
        currentModelId: "model-id[medium]",
        models: [createTestModel()],
        collaborationMode: "default",
        currentServiceTier: null,
        additionalDirectories: [],
    });
    await codexAcpAgent.newSession({cwd: "/test/cwd", mcpServers: []});

    const inProgressTurn = {
        id: turnId,
        items: [],
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "notLoaded" as const,
        status: "inProgress" as const,
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
    };
    vi.spyOn(appServer, "turnStart").mockResolvedValue({turn: inProgressTurn});
    let completeTurn: (value: TurnCompletedNotification) => void = () => {};
    vi.spyOn(appServer, "awaitTurnCompleted").mockReturnValue(
        new Promise<TurnCompletedNotification>(resolve => {
            completeTurn = resolve;
        })
    );

    const prompt = codexAcpAgent.prompt({sessionId, prompt: [{type: "text", text: "hello"}]});
    await vi.waitFor(() => {
        expect(codexAcpAgent.getSessionState(sessionId).currentTurnId).toBe(turnId);
    });

    return {
        codexAcpAgent,
        codexAcpClient,
        finish: async () => {
            completeTurn({
                threadId: sessionId,
                turn: {...inProgressTurn, status: "interrupted"},
            });
            await prompt;
        },
    };
}
