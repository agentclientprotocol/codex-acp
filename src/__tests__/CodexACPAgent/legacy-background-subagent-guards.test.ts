import {describe, expect, it, onTestFinished, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {OPENAI_PROVIDER_ID} from "../../CodexAcpClient";
import {CodexSubagentEventRouter} from "../../subagents/CodexSubagentEventRouter";
import type {ServerNotification} from "../../app-server";
import type {ThreadItem, TurnStatus} from "../../app-server/v2";
import {deferred, stubGatewayModelListing} from "../acp-test-utils";
import {fakeAppServer} from "../app-server-recovery/fake-app-server";
import {
    commandExecutionItem, connectSession, createReplacementCodexAcpClient, createThread, createTurn,
    itemCompleted, itemStarted, sessionId, settle, turnCompleted, turnStarted, userMessageItem,
} from "./v2-prompt-harness";

stubGatewayModelListing(["gpt-5"]);

const childId = "child-1";
const parentTurn = "parent-turn";
const nextTurn = "next-turn";

function spawn(status: "running" | "completed", receiver = childId, sender = sessionId): ThreadItem {
    return {
        type: "collabAgentToolCall",
        id: `spawn-${receiver}`,
        tool: "spawnAgent",
        status: status === "running" ? "inProgress" : "completed",
        senderThreadId: sender,
        receiverThreadIds: [receiver],
        prompt: "Child task",
        model: null,
        reasoningEffort: null,
        agentsStates: {[receiver]: {status, message: null}},
    };
}

function childStarted(item: ThreadItem, threadId = childId): ServerNotification {
    return {method: "item/started", params: {threadId, turnId: `${threadId}-turn`, item, startedAtMs: 0}};
}

function activity(agentThreadId: string, agentPath: string): ThreadItem {
    return {
        type: "subAgentActivity", id: `activity-${agentThreadId}`, kind: "started", agentThreadId,
        agentPath, model: null, reasoningEffort: null,
    };
}

const childCommand = () => childStarted(commandExecutionItem("child-command"));
const childCompaction = () => childStarted({type: "contextCompaction", id: "child-compaction"});

/** The background child spawns a child of its own. */
const grandchildSpawned = [
    childStarted(spawn("running", "child-2", childId)),
    childStarted(activity("child-2", "/root/researcher/helper")),
];
/** The grandchild ends and starts again, so its ACP session id no longer equals its thread id. */
const grandchildReopened = [
    ...grandchildSpawned,
    {method: "item/completed", params: {
        threadId: childId, turnId: `${childId}-turn`, item: spawn("completed", "child-2", childId), completedAtMs: 0,
    }},
    {method: "turn/started", params: {threadId: "child-2", turn: createTurn("inProgress", "child-2-turn-2")}},
] satisfies ServerNotification[];

type Options = {
    /**
     * What ends the parent prompt while its child runs: the `backgroundSubagents` capability of the client, or a
     * follow-up prompt of a client without it.
     */
    release?: "capability" | "followUp",
    phase?: "pending" | "running",
    /** What the child reports before the parent turn completes. */
    childEvents?: ServerNotification[],
    codexProcess?: ReturnType<typeof fakeAppServer>["connection"]["process"],
};

/** Connects an AIR v1 client, runs a prompt that spawns a child and completes the parent turn while the child works. */
async function connectWithBackgroundChild(options: Options = {}) {
    const {release = "capability", phase = "running", childEvents = []} = options;
    let answerPermission = deferred<acpV2.RequestPermissionResponse>();
    let answerElicitation = deferred<acpV2.CreateElicitationResponse>();
    const requests: Array<{signal: AbortSignal; sessionId: unknown; params: any}> = [];
    const client = await connectSession(1, {
        v1ClientCapabilities: {
            session: {cursors: {}, compaction: {}},
            elicitation: {url: {}},
            _meta: {jetbrains: {air: {version: 1, capabilities: [
                "nativeSubagentSessions", "sessionRewind", "agentFileChangeReport",
                ...(release === "capability" ? ["backgroundSubagents"] : []),
            ]}}},
        },
        ...(options.codexProcess ? {codexProcess: options.codexProcess} : {}),
        onRequestPermission: (params, signal) => {
            requests.push({signal, sessionId: params.sessionId, params});
            return answerPermission.promise;
        },
        onElicitation: (params, signal) => {
            requests.push({signal, sessionId: (params as {sessionId?: unknown}).sessionId, params});
            return answerElicitation.promise;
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

    const waiting = new Map([[parentTurn, deferred<void>()], [nextTurn, deferred<void>()]]);
    const waitForTurn = client.appServer.awaitTurnCompleted.bind(client.appServer);
    vi.spyOn(client.appServer, "awaitTurnCompleted").mockImplementation((threadId, turnId) => {
        const completion = waitForTurn(threadId, turnId);
        waiting.get(turnId)?.resolve();
        return completion;
    });
    client.setTurnStart(async () => ({
        turn: createTurn("inProgress", client.turnStartParams.length === 1 ? parentTurn : nextTurn),
    }));
    const emit = async (...notifications: ServerNotification[]) => {
        for (const notification of notifications) client.emit(notification);
        await client.waitForNotifications();
        await settle();
    };

    const parent = client.sendPrompt([{type: "text", text: "Delegate work"}]);
    await waiting.get(parentTurn)!.promise;
    await emit(turnStarted(parentTurn), itemStarted(spawn("running"), parentTurn));
    if (phase === "running") await emit(itemStarted(activity(childId, "/root/researcher"), parentTurn));
    await emit(...childEvents);
    await emit(turnCompleted(parentTurn));

    const router = client.agent.getSessionState(sessionId).subagents;
    if (!(router instanceof CodexSubagentEventRouter)) throw new Error("Expected legacy AIR subagents");

    /** Starts the next prompt and waits until its turn runs. */
    const startNextTurn = async (meta?: Record<string, unknown>) => {
        const response = client.request("session/prompt", {
            sessionId, prompt: [{type: "text", text: "Follow up"}], ...(meta ? {_meta: meta} : {}),
        });
        response.catch(() => {});
        await waiting.get(nextTurn)!.promise;
        await emit(turnStarted(nextTurn));
        // Wrapped, so that the caller does not wait for the response here.
        return {response};
    };
    const completeNextTurn = (status: TurnStatus = "completed") => emit({
        method: "turn/completed", params: {threadId: sessionId, turn: createTurn(status, nextTurn)},
    });

    if (release === "followUp") {
        const followUp = await startNextTurn();
        await completeNextTurn();
        await followUp.response;
    }
    await parent;
    await settle();

    // Read from the wire: the ACP schema has no AIR subagent updates, so the SDK client drops them.
    const updates = () => (client.wireMessages as any[])
        .filter(message => message.method === "session/update")
        .map(message => message.params as {sessionId: string; update: any});
    return {
        client,
        router,
        emit,
        startNextTurn,
        completeNextTurn,
        requests,
        updates,
        answer: {permission: () => answerPermission, elicitation: () => answerElicitation},
        completeChild: () => emit(itemCompleted(spawn("completed"), parentTurn)),
        childStates: () => updates()
            .filter(({update}) => update.sessionUpdate === "subagent_state_update" && update.subagentSessionId === childId)
            .map(({update}) => update.state as string),
        childUpdates: () => updates().filter(update => update.sessionId === childId).map(({update}) => update),
        approveCommand: (threadId = childId) => client.triggerApproval("item/commandExecution/requestApproval", {
            threadId, turnId: `${threadId}-turn`, itemId: "child-command", startedAtMs: 0,
            environmentId: null, proposedExecpolicyAmendment: null, availableDecisions: ["accept", "cancel"],
        }),
        elicit: () => client.triggerApproval("mcpServer/elicitation/request", {
            threadId: childId, turnId: `${childId}-turn`, serverName: "child-server", mode: "url",
            _meta: null, message: "Continue child work?", url: "https://example.com/child", elicitationId: "child-url",
        }),
    };
}

const allow = {outcome: {outcome: "selected" as const, optionId: "allow_once"}};

const interactions = [
    {request: "approval", answered: {decision: "accept"}},
    {request: "elicitation", answered: {action: "accept"}},
] as const;

function ask(child: Awaited<ReturnType<typeof connectWithBackgroundChild>>, request: "approval" | "elicitation") {
    return request === "approval"
        ? {response: child.approveCommand(), accept: () => child.answer.permission().resolve(allow)}
        : {response: child.elicit(), accept: () => child.answer.elicitation().resolve({action: "accept"})};
}

function replaceProvider(child: Awaited<ReturnType<typeof connectWithBackgroundChild>>) {
    return child.client.request(acp.methods.agent.providers.set, {
        providerId: OPENAI_PROVIDER_ID,
        apiType: "openai",
        baseUrl: "https://gateway.example/v1",
    });
}

describe("legacy AIR background subagents", () => {
    it("ends the turn of a backgroundSubagents client while its child still runs", async () => {
        const child = await connectWithBackgroundChild();

        expect(child.childStates()).toEqual([]);
        await child.emit({
            method: "item/agentMessage/delta",
            params: {threadId: childId, turnId: `${childId}-turn`, itemId: "child-message", delta: "Child output"},
        });
        await child.completeChild();

        expect(child.childUpdates()).toContainEqual(expect.objectContaining({
            sessionUpdate: "agent_message_chunk", content: {type: "text", text: "Child output"},
        }));
        expect(child.childStates()).toEqual(["completed"]);
    });

    it.each(interactions)("asks for a child's $request after the turn of a backgroundSubagents client ended", async ({request, answered}) => {
        const child = await connectWithBackgroundChild({childEvents: [childCommand()]});

        const {response, accept} = ask(child, request);
        await vi.waitFor(() => expect(child.requests).toHaveLength(1));
        expect(child.requests[0]!.sessionId).toBe(childId);
        accept();
        await expect(response).resolves.toMatchObject(answered);
    });

    it.each(interactions)("keeps a child's $request pending when the next prompt is cancelled", async ({request, answered}) => {
        const child = await connectWithBackgroundChild({childEvents: [childCommand()]});
        const next = await child.startNextTurn();

        const {response, accept} = ask(child, request);
        await vi.waitFor(() => expect(child.requests).toHaveLength(1));
        await child.client.cancel();
        await child.completeNextTurn("interrupted");
        await expect(next.response).resolves.toMatchObject({stopReason: "cancelled"});

        expect(child.requests[0]!.signal.aborted).toBe(false);
        accept();
        await expect(response).resolves.toMatchObject(answered);
    });

    it("keeps the file location of a child's approval across parent prompts", async () => {
        const child = await connectWithBackgroundChild({
            release: "followUp",
            childEvents: [childStarted({
                type: "fileChange", id: "child-file-change", status: "inProgress",
                changes: [{path: "/workspace/child.ts", kind: {type: "update", move_path: null}, diff: "+child"}],
            })],
        });
        child.answer.permission().resolve(allow);

        await expect(child.client.triggerApproval("item/fileChange/requestApproval", {
            threadId: childId, turnId: `${childId}-turn`, itemId: "child-file-change", startedAtMs: 0,
            reason: "Edit child file", grantRoot: "/workspace",
        })).resolves.toEqual({decision: "accept"});
        expect(child.requests[0]!.params.toolCall.locations).toEqual([{path: "/workspace/child.ts"}]);
    });

    it("leaves a child's diff out of the file-change report of the next prompt", async () => {
        const child = await connectWithBackgroundChild();
        const next = await child.startNextTurn({jetbrains: {air: {agentFileChangeReportRequest: {version: 1, requestId: "report-1"}}}});

        await child.emit({
            method: "turn/diff/updated",
            params: {
                threadId: childId, turnId: `${childId}-turn`,
                diff: "diff --git a/child.ts b/child.ts\n--- a/child.ts\n+++ b/child.ts\n@@ -0,0 +1 @@\n+child\n",
            },
        });
        await child.completeNextTurn();
        await next.response;
        await settle();

        const reports = child.updates().flatMap(({update}) => {
            const report = update._meta?.jetbrains?.air?.agentFileChangeReport;
            return report === undefined ? [] : [report];
        });
        expect(reports).toHaveLength(1);
        expect(JSON.stringify(reports[0])).not.toContain("child.ts");
    });

    it.each(["completed", "failed"] as const)("leaves a child's compaction running when the next turn has %s", async (status) => {
        const child = await connectWithBackgroundChild({childEvents: [childCompaction()]});
        const next = await child.startNextTurn();

        await child.completeNextTurn(status);
        await next.response.catch(() => {});
        await settle();

        expect(child.childStates()).toEqual([]);
        expect(child.childUpdates().filter(update => update.sessionUpdate === "compaction_update"))
            .toEqual([expect.objectContaining({status: "in_progress"})]);
    });

    it.each([
        {child: "a grandchild", events: grandchildSpawned},
        {child: "a reopened grandchild", events: grandchildReopened},
    ])("does not make the next prompt wait for $child of a background child", async ({events}) => {
        const child = await connectWithBackgroundChild({release: "followUp"});
        const next = await child.startNextTurn();

        await child.emit(...events);
        await child.completeNextTurn();

        await expect(next.response).resolves.toMatchObject({stopReason: "end_turn"});
        expect(child.router.hasOutstanding()).toBe(true);
        await child.client.request("session/close", {sessionId});
    });

    it("withdraws a reopened grandchild's pending request on session close", async () => {
        const child = await connectWithBackgroundChild();
        await child.emit(...grandchildReopened);
        const response = child.approveCommand("child-2");
        response.catch(() => {});
        await vi.waitFor(() => expect(child.requests).toHaveLength(1));
        expect(child.requests[0]!.sessionId).toBe("child-2:generation:2");

        await child.client.request("session/close", {sessionId});

        await vi.waitFor(() => expect(child.requests[0]!.signal.aborted).toBe(true));
    });

    it("refuses to rewind while the child works", async () => {
        const child = await connectWithBackgroundChild({release: "followUp"});
        const rewind = () => child.client.request("_session/rewind", {sessionId, cursorId: `before:${nextTurn}`});
        const revert = vi.fn(async () => ({thread: createThread()}));
        child.client.setCodexResponse("thread/revert", revert);

        await expect(rewind()).resolves.toEqual({rewound: false, reason: "backgroundWork"});
        expect(revert).not.toHaveBeenCalled();

        await child.completeChild();
        await expect(rewind()).resolves.toEqual({rewound: true});
        expect(revert).toHaveBeenCalledWith({threadId: sessionId, beforeTurnId: nextTurn});
    });

    it.each(["pending", "running"] as const)("waits for a %s child before replacing the provider", async (phase) => {
        const child = await connectWithBackgroundChild({phase});
        const waitingForChild = deferred<void>();
        const hasOutstanding = child.router.hasOutstanding.bind(child.router);
        vi.spyOn(child.router, "hasOutstanding").mockImplementation(() => {
            waitingForChild.resolve();
            return hasOutstanding();
        });
        const replacement = createReplacementCodexAcpClient();
        const restarting = deferred<void>();
        const restart = vi.spyOn(child.client.agent as any, "restartCodexClient").mockImplementation(async () => {
            restarting.resolve();
            return replacement.codexAcpClient;
        });

        const change = replaceProvider(child);
        const first = await Promise.race([
            waitingForChild.promise.then(() => "wait"),
            restarting.promise.then(() => "restart"),
            change.then(() => "response"),
        ]);
        await child.completeChild();
        await expect(change).resolves.toEqual({});
        expect(first).toBe("wait");
        expect(restart).toHaveBeenCalledTimes(1);
    });

    it.each([
        {end: "a provider change that stops waiting for it", state: "failed"},
        {end: "the app-server exit", state: "failed"},
        {end: "session close", state: "cancelled"},
    ])("ends the child and what it shows as running on $end", async ({end, state}) => {
        const appServer = end === "the app-server exit" ? fakeAppServer() : null;
        const child = await connectWithBackgroundChild({
            childEvents: [childCommand(), childCompaction()],
            ...(appServer ? {codexProcess: appServer.connection.process} : {}),
        });
        const {response} = ask(child, "approval");
        response.catch(() => {});
        await vi.waitFor(() => expect(child.requests).toHaveLength(1));

        if (appServer !== null) {
            appServer.child.die(1);
        } else if (end === "session close") {
            await child.client.request("session/close", {sessionId});
        } else {
            const wait = child.router.waitForOutstanding.bind(child.router);
            vi.spyOn(child.router, "waitForOutstanding").mockImplementation(() => wait(0));
            const replacement = createReplacementCodexAcpClient();
            vi.spyOn(child.client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
            await expect(replaceProvider(child)).resolves.toEqual({});
        }

        await vi.waitFor(() => expect(child.childStates()).toEqual([state]));
        await vi.waitFor(() => expect(child.requests[0]!.signal.aborted).toBe(true));
        if (end === "session close") return;
        expect(child.childUpdates()).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update", toolCallId: "child-command", status: "failed",
        }));
        expect(child.childUpdates()).toContainEqual(expect.objectContaining({
            sessionUpdate: "compaction_update", status: "failed",
        }));
    });
});
