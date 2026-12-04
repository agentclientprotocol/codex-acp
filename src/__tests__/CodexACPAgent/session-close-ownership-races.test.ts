import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {afterEach, describe, expect, it, vi} from "vitest";
import {deferred} from "../acp-test-utils";
import type {ServerNotification} from "../../app-server";
import type {Thread} from "../../app-server/v2";
import {
    commandExecutionItem, connectSession, codexResponse, createThread, createTurn, cwd, sessionId, settle, userMessageItem, type PromptSession,
} from "./v2-prompt-harness";

const firstChild = "child-first";
const secondChild = "child-second";

function childThread(id: string, parentThreadId: string | null): Thread {
    return {
        ...createThread(),
        id,
        sessionId: id,
        parentThreadId,
        source: parentThreadId === null ? "cli" : {subAgent: {thread_spawn: {
            parent_thread_id: parentThreadId, depth: 1, agent_path: `/root/${id}`, agent_nickname: null, agent_role: null,
        }}},
    };
}

async function discoverChild(h: PromptSession, rootId: string, childId: string): Promise<void> {
    h.emit({
        method: "item/started",
        params: {
            threadId: rootId, turnId: `turn-${rootId}`,
            item: {type: "subAgentActivity", id: `activity-${childId}`, model: null, reasoningEffort: null,
                agentThreadId: childId, agentPath: `/root/${childId}`, kind: "started"},
            startedAtMs: 0,
        },
    } as ServerNotification);
    h.emit({method: "thread/started", params: {thread: childThread(childId, rootId)}});
    await h.waitForNotifications();
}

async function emitChildMessage(h: PromptSession, childId: string, turnId: string, messageId: string, text: string): Promise<void> {
    h.emit({method: "turn/started", params: {threadId: childId, turn: createTurn("inProgress", turnId)}});
    h.emit({method: "item/agentMessage/delta", params: {threadId: childId, turnId, itemId: messageId, delta: text}});
    h.emit({method: "turn/completed", params: {threadId: childId, turn: createTurn("completed", turnId)}});
    await settle();
    await h.waitForNotifications();
}

async function requestChildApproval(h: PromptSession, childId: string, turnId: string, itemId: string): Promise<unknown> {
    h.emit({method: "item/started", params: {
        threadId: childId, turnId, startedAtMs: 0, item: commandExecutionItem(itemId),
    }});
    await settle();
    const response = await h.triggerApproval("item/commandExecution/requestApproval", {
        kind: "command", threadId: childId, turnId, itemId, startedAtMs: 0, environmentId: null,
        command: "echo safe", cwd,
    });
    h.emit({method: "item/completed", params: {
        threadId: childId, turnId, completedAtMs: 0, item: commandExecutionItem(itemId, "completed"),
    }});
    await settle();
    await h.waitForNotifications();
    return response;
}

function configureThreadOpen(h: PromptSession, childId: string): void {
    h.setCodexResponse("thread/resume", async params => {
        const requestedId = (params as {threadId: string}).threadId;
        expect(requestedId).toBe(childId);
        return {...codexResponse("thread/resume") as object, thread: childThread(requestedId, null)};
    });
    h.setCodexResponse("thread/read", async params => {
        const requestedId = (params as {threadId: string}).threadId;
        expect(requestedId).toBe(childId);
        return {thread: {...childThread(requestedId, null), turns: []}};
    });
}

function openExistingChild(h: PromptSession, version: 1 | 2, childId: string): Promise<unknown> {
    const method = version === 1 ? "session/load" : "session/resume";
    return h.request(method, {
        sessionId: childId, cwd, mcpServers: [], ...(version === 2 ? {replayFrom: {type: "start"}} : {}),
    });
}

describe("ACP session-close child ownership races", () => {
    let h: PromptSession | undefined;

    afterEach(() => {
        h?.connection.close();
        h = undefined;
    });

    it("retries only child releases that did not succeed in the failed close", async () => {
        h = await connectSession();
        await discoverChild(h, sessionId, firstChild);
        await discoverChild(h, sessionId, secondChild);
        const unsubscribeCalls: string[] = [];
        h.setCodexResponse("thread/unsubscribe", async params => {
            const threadId = (params as {threadId: string}).threadId;
            unsubscribeCalls.push(threadId);
            if (unsubscribeCalls.length === 2) throw new Error("simulated later child release failure");
            return {status: "unsubscribed"};
        });

        await expect(h.request("session/close", {sessionId})).rejects.toMatchObject({code: -32603});
        const releasedChild = unsubscribeCalls[0]!;
        const failedChild = unsubscribeCalls[1]!;
        expect([firstChild, secondChild]).toContain(releasedChild);
        expect([firstChild, secondChild]).toContain(failedChild);
        expect(failedChild).not.toBe(releasedChild);
        expect(unsubscribeCalls).toHaveLength(2);

        h.setCodexResponse("thread/unsubscribe", async params => {
            const threadId = (params as {threadId: string}).threadId;
            unsubscribeCalls.push(threadId);
            return {status: "unsubscribed"};
        });
        await expect(h.request("session/close", {sessionId})).resolves.toEqual({});

        expect(unsubscribeCalls).toEqual([releasedChild, failedChild, failedChild, sessionId]);
    });

    it("releases a parent-owned child when its reserved open fails before backend resume", async () => {
        h = await connectSession();
        const backendResume = deferred<unknown>();
        const resumeReached = deferred<void>();
        const resumeCalls: string[] = [];
        h.setCodexResponse("thread/resume", async params => {
            const threadId = (params as {threadId: string}).threadId;
            resumeCalls.push(threadId);
            resumeReached.resolve();
            return await backendResume.promise;
        });
        const pendingOpen = openExistingChild(h, 2, firstChild);
        void pendingOpen.catch(() => {});
        await resumeReached.promise;
        await discoverChild(h, sessionId, firstChild);

        const unsubscribeCalls: string[] = [];
        h.setCodexResponse("thread/unsubscribe", async params => {
            const threadId = (params as {threadId: string}).threadId;
            unsubscribeCalls.push(threadId);
            return {status: "unsubscribed"};
        });
        await expect(h.request("session/close", {sessionId})).resolves.toEqual({});
        expect(unsubscribeCalls).toEqual([sessionId]);

        backendResume.reject(new Error("simulated child resume failure"));
        await expect(pendingOpen).rejects.toMatchObject({code: -32603});
        expect(resumeCalls).toEqual([firstChild]);
        expect(unsubscribeCalls.filter(threadId => threadId === firstChild)).toHaveLength(1);

        const start = h.scopedUpdates.length;
        await emitChildMessage(h, firstChild, "survivor-turn", "survivor-message", "SURVIVING_ROOT_OUTPUT");
        expect(h.scopedUpdates.slice(start)).toEqual([]);
    });

    it.each([1, 2] as const)("keeps resumed child output and active-prompt permission routing after ACP v%i parent close", async version => {
        const permissionSessions: string[] = [];
        h = await connectSession(version, {
            v1ClientCapabilities: {subagents: {}},
            onRequestPermission: async request => {
                permissionSessions.push(request.sessionId);
                return {outcome: {outcome: "selected", optionId: request.options[0]!.optionId}};
            },
        });
        configureThreadOpen(h, firstChild);
        await openExistingChild(h, version, firstChild);
        await emitChildMessage(h, firstChild, "before-close-turn", "before-close-message", "CHILD_BEFORE_PARENT_CLOSE");
        const activePrompt = h.request("session/prompt", {sessionId: firstChild, prompt: [{type: "text", text: "keep child turn active"}]});
        void activePrompt.catch(() => {});
        await vi.waitFor(() => expect(h!.turnStartParams).toHaveLength(1));
        const activeTurnId = `turn-${h.turnStartParams.length}`;
        h.emit({method: "turn/started", params: {threadId: firstChild, turn: createTurn("inProgress", activeTurnId)}});
        const clientUserMessageId = h.turnStartParams[0]!["clientUserMessageId"] as string;
        h.emit({method: "item/completed", params: {
            threadId: firstChild, turnId: activeTurnId, completedAtMs: 0, item: userMessageItem(clientUserMessageId),
        }} as ServerNotification);
        await settle();
        await h.waitForNotifications();
        await expect(requestChildApproval(h, firstChild, activeTurnId, "approval-before-close"))
            .resolves.toEqual({decision: "accept"});
        expect(permissionSessions).toEqual([firstChild]);
        await discoverChild(h, sessionId, firstChild);
        expect(h.scopedUpdates).toContainEqual(expect.objectContaining({
            sessionId: firstChild,
            update: expect.objectContaining({sessionUpdate: "agent_message_chunk", content: {type: "text", text: "CHILD_BEFORE_PARENT_CLOSE"}}),
        }));
        const unsubscribeCalls: string[] = [];
        h.setCodexResponse("thread/unsubscribe", async params => {
            const threadId = (params as {threadId: string}).threadId;
            unsubscribeCalls.push(threadId);
            return {status: "unsubscribed"};
        });
        await expect(h.request("session/close", {sessionId})).resolves.toEqual({});
        expect(unsubscribeCalls).toEqual([sessionId]);
        expect(() => h!.agent.getSessionState(firstChild)).not.toThrow();

        const start = h.scopedUpdates.length;
        await emitChildMessage(h, firstChild, "child-turn", "child-message", "CHILD_AFTER_PARENT_CLOSE");
        expect(h.scopedUpdates.slice(start)).toContainEqual(expect.objectContaining({
            sessionId: firstChild,
            update: expect.objectContaining({sessionUpdate: "agent_message_chunk", content: {type: "text", text: "CHILD_AFTER_PARENT_CLOSE"}}),
        }));
        await expect(requestChildApproval(h, firstChild, activeTurnId, "approval-after-close"))
            .resolves.toEqual({decision: "accept"});
        expect(permissionSessions).toEqual([firstChild, firstChild]);
        h.emit({method: "turn/completed", params: {threadId: firstChild, turn: createTurn("completed", activeTurnId)}});
        await settle();
        await h.waitForNotifications();
        await expect(activePrompt).resolves.toBeDefined();

    });

    it("installs a reserved child open that completes after parent close releases its fence", async () => {
        h = await connectSession();
        const backendResume = deferred<unknown>();
        const resumeStarted = deferred<void>();
        const unsubscribeCalls: string[] = [];
        const resumeCalls: string[] = [];
        h.setCodexResponse("thread/resume", async params => {
            const threadId = (params as {threadId: string}).threadId;
            resumeCalls.push(threadId);
            resumeStarted.resolve();
            return await backendResume.promise;
        });
        const replacementOpen = openExistingChild(h, 2, firstChild);
        void replacementOpen.catch(() => {});
        await resumeStarted.promise;
        await discoverChild(h, sessionId, firstChild);
        h.setCodexResponse("thread/unsubscribe", async params => {
            const threadId = (params as {threadId: string}).threadId;
            unsubscribeCalls.push(threadId);
            return {status: "unsubscribed"};
        });
        await expect(h.request("session/close", {sessionId})).resolves.toEqual({});
        expect(unsubscribeCalls).toEqual([sessionId]);
        backendResume.resolve({...codexResponse("thread/resume") as object, thread: childThread(firstChild, null)});
        await expect(replacementOpen).resolves.toBeDefined();
        expect(resumeCalls).toEqual([firstChild]);
        expect(() => h!.agent.getSessionState(firstChild)).not.toThrow();
    });

    it("rechecks shared descendants after a concurrent child close releases its own ownership", async () => {
        h = await connectSession();
        configureThreadOpen(h, firstChild);
        await openExistingChild(h, 2, firstChild);
        await discoverChild(h, firstChild, secondChild);

        const descendantUnsubscribe = deferred<unknown>();
        const descendantUnsubscribeStarted = deferred<void>();
        const unsubscribeCalls: string[] = [];
        let holdDescendantUnsubscribe = true;
        h.setCodexResponse("thread/unsubscribe", async params => {
            const threadId = (params as {threadId: string}).threadId;
            unsubscribeCalls.push(threadId);
            if (threadId === secondChild && holdDescendantUnsubscribe) {
                holdDescendantUnsubscribe = false;
                descendantUnsubscribeStarted.resolve();
                return await descendantUnsubscribe.promise;
            }
            return {status: "unsubscribed"};
        });

        const childClose = h.request("session/close", {sessionId: firstChild});
        void childClose.catch(() => {});
        await descendantUnsubscribeStarted.promise;
        await discoverChild(h, sessionId, firstChild);
        await expect(h.request("session/close", {sessionId})).resolves.toEqual({});
        expect(unsubscribeCalls).toEqual([secondChild, sessionId]);

        descendantUnsubscribe.resolve({status: "unsubscribed"});
        await expect(childClose).resolves.toEqual({});
        expect(unsubscribeCalls).toEqual([secondChild, sessionId, firstChild]);
    });
});
