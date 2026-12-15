import {describe, expect, it, onTestFinished, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {OPENAI_PROVIDER_ID} from "../../CodexAcpClient";
import {CodexSubagentEventRouter} from "../../subagents/CodexSubagentEventRouter";
import type {ThreadItem} from "../../app-server/v2";
import {stubGatewayModelListing} from "../acp-test-utils";
import {
    connectSession, createReplacementCodexAcpClient, createThread, createTurn,
    itemCompleted, itemStarted, sessionId, turnCompleted, turnStarted, userMessageItem,
} from "./v2-prompt-harness";

stubGatewayModelListing(["gpt-5"]);

const childId = "child-1";
const parentTurn = "parent-turn";
const nextTurn = "next-turn";

function gate(): {promise: Promise<void>; open: () => void} {
    let open!: () => void;
    const promise = new Promise<void>(resolve => { open = resolve; });
    return {promise, open};
}

function spawn(status: "running" | "completed"): ThreadItem {
    return {
        type: "collabAgentToolCall",
        id: "spawn",
        tool: "spawnAgent",
        status: status === "running" ? "inProgress" : "completed",
        senderThreadId: sessionId,
        receiverThreadIds: [childId],
        prompt: "Child task",
        model: null,
        reasoningEffort: null,
        agentsStates: {[childId]: {status, message: null}},
    };
}

async function connectWithBackgroundChild(phase: "pending" | "running" = "running") {
    const client = await connectSession(1, {
        v1ClientCapabilities: {
            session: {cursors: {}},
            _meta: {jetbrains: {air: {version: 1, capabilities: ["nativeSubagentSessions", "sessionRewind"]}}},
        },
        codexResponses: {
            "thread/start": async () => ({
                thread: {...createThread(), historyMode: "paginated"},
                model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
            }),
            "thread/turns/list": async () => ({
                data: [
                    {...createTurn("completed", parentTurn), itemsView: "summary", items: [userMessageItem("first")]},
                    {...createTurn("completed", nextTurn), itemsView: "summary", items: [userMessageItem("follow-up")]},
                ],
                nextCursor: null,
            }),
        },
    });
    onTestFinished(() => client.connection.close());

    const waitingForParent = gate();
    const waitingForNext = gate();
    const waitForTurn = client.appServer.awaitTurnCompleted.bind(client.appServer);
    vi.spyOn(client.appServer, "awaitTurnCompleted").mockImplementation((threadId, turnId) => {
        const completion = waitForTurn(threadId, turnId);
        if (turnId === parentTurn) waitingForParent.open();
        if (turnId === nextTurn) waitingForNext.open();
        return completion;
    });
    client.setTurnStart(async () => ({
        turn: createTurn("inProgress", client.turnStartParams.length === 1 ? parentTurn : nextTurn),
    }));

    const parent = client.sendPrompt([{type: "text", text: "Delegate work"}]);
    await waitingForParent.promise;
    client.emit(turnStarted(parentTurn));
    client.emit(itemStarted(spawn("running"), parentTurn));
    if (phase === "running") {
        client.emit(itemStarted({
            type: "subAgentActivity", id: "child-activity", kind: "started", agentThreadId: childId,
            agentPath: "/root/researcher", model: null, reasoningEffort: null,
        }, parentTurn));
    }
    await client.waitForNotifications();
    client.emit(turnCompleted(parentTurn));
    await client.waitForNotifications();

    const followUp = client.sendPrompt([{type: "text", text: "Follow up"}]);
    await waitingForNext.promise;
    client.emit(turnStarted(nextTurn));
    client.emit(turnCompleted(nextTurn));
    await Promise.all([parent, followUp]);
    await client.waitForNotifications();
    return {
        client,
        completeChild: async () => {
            client.emit(itemCompleted(spawn("completed"), parentTurn));
            await client.waitForNotifications();
        },
    };
}

describe("legacy AIR background subagent guards", () => {
    it("refuses to rewind while a child of a completed parent still works", async () => {
        const {client, completeChild} = await connectWithBackgroundChild();
        const rewind = () => client.request("_session/rewind", {sessionId, cursorId: `before:${nextTurn}`});
        const revert = vi.fn(async () => ({thread: createThread()}));
        client.setCodexResponse("thread/revert", revert);

        await expect(rewind()).resolves.toEqual({rewound: false, reason: "backgroundWork"});
        expect(revert).not.toHaveBeenCalled();

        await completeChild();
        await expect(rewind()).resolves.toEqual({rewound: true});
        expect(revert).toHaveBeenCalledWith({threadId: sessionId, beforeTurnId: nextTurn});
    });

    it("refuses to replace the provider when the child wait times out", async () => {
        const {client, completeChild} = await connectWithBackgroundChild();
        const router = client.agent.getSessionState(sessionId).subagents;
        if (!(router instanceof CodexSubagentEventRouter)) throw new Error("Expected legacy AIR subagents");
        const wait = router.waitForOutstanding.bind(router);
        vi.spyOn(router, "waitForOutstanding").mockImplementation(() => wait(0));
        const restart = vi.spyOn(client.agent as any, "restartCodexClient");

        await expect(client.request(acp.methods.agent.providers.set, {
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://gateway.example/v1",
        })).rejects.toThrow("Cannot restart Codex while subagents are still running");
        expect(restart).not.toHaveBeenCalled();
        expect(router.hasOutstanding()).toBe(true);
        await completeChild();
    });

    it.each(["pending", "running"] as const)("waits for a %s background child before replacing the provider", async (phase) => {
        const {client, completeChild} = await connectWithBackgroundChild(phase);
        const router = client.agent.getSessionState(sessionId).subagents;
        const waitingForChild = gate();
        const hasOutstanding = router.hasOutstanding.bind(router);
        vi.spyOn(router, "hasOutstanding").mockImplementation(() => {
            waitingForChild.open();
            return hasOutstanding();
        });
        const replacement = createReplacementCodexAcpClient();
        const restarting = gate();
        const restart = vi.spyOn(client.agent as any, "restartCodexClient").mockImplementation(async () => {
            restarting.open();
            return replacement.codexAcpClient;
        });

        const change = client.request(acp.methods.agent.providers.set, {
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://gateway.example/v1",
        });
        const first = await Promise.race([
            waitingForChild.promise.then(() => "wait"),
            restarting.promise.then(() => "restart"),
            change.then(() => "response"),
        ]);
        await completeChild();
        await expect(change).resolves.toEqual({});
        expect(first).toBe("wait");
        expect(restart).toHaveBeenCalledTimes(1);
    });
});
