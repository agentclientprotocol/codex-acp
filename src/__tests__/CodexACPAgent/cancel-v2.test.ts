import {afterEach, describe, expect, it, vi} from 'vitest';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {CommandExecutionApprovalRequest} from '../../CodexAppServerClient';
import type {CommandExecutionRequestApprovalParams} from '../../app-server/v2';
import {deferred} from '../acp-test-utils';
import {
    connectSession,
    commandExecutionItem,
    createTurn,
    userMessageItem,
    itemStarted,
    itemCompleted,
    turnStarted,
    tokenUsageUpdated,
    turnCompleted,
    turnFinished,
    settle,
    stateUpdates,
    dump,
    sessionId,
    turnId,
    cwd,
    type PromptSession,
} from './v2-prompt-harness';
import {expectConformingV2SessionUpdates} from './v2-session-update-guard';

function commandApprovalParams(): CommandExecutionRequestApprovalParams {
    return {
        kind: "command",
        threadId: sessionId,
        turnId,
        itemId: "cmd-item-1",
        startedAtMs: 0,
        environmentId: null,
        command: "ls -la",
        cwd,
    };
}

/** Starts a prompt and lets its turn actually start, without inserting its user message yet. */
async function startRunningPrompt(client: PromptSession) {
    client.setTurnStart(async () => ({
        turn: createTurn("inProgress"),
    }));
    const response = client.sendPrompt([{type: "text", text: "Hello"}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
    const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
    client.emit(turnStarted());
    return {response, clientUserMessageId};
}

describe('session/cancel and session/close over ACP v2', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    it.each([1, 2] as const)('cancels a local command on v%i while its Codex read is pending', async version => {
        const client = await connectSession(version);
        closeClient = () => client.connection.close();
        const read = deferred<unknown>();
        const readRates = vi.fn(() => read.promise);
        client.setCodexResponse("account/rateLimits/read", readRates);
        const reply = client.sendPrompt([{type: "text", text: "/status"}]);
        await vi.waitFor(() => expect(readRates).toHaveBeenCalledOnce());
        await client.cancel();
        if (version === 1) {
            await expect(reply).resolves.toMatchObject({stopReason: "cancelled"});
        } else {
            await expect(reply).resolves.toHaveProperty("messageId");
            await vi.waitFor(() => expect(stateUpdates(client.transcript, true)).toEqual([
                {state: "running"}, {state: "idle", stopReason: "cancelled"},
            ]));
        }
        read.resolve({rateLimits: {limitId: "codex", primary: null, secondary: null}});
        await settle();
        expect(client.scopedUpdates.some(({update}) => update.sessionUpdate === "agent_message_chunk")).toBe(false);
        expect(client.turnInterruptCalls()).toEqual([]);
    });

    it('cancels a running prompt with exactly one idle/cancelled', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        const {response, clientUserMessageId} = await startRunningPrompt(client);
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        await response;

        client.emit(itemStarted(commandExecutionItem("unfinished")));
        await client.cancel();
        client.emit(turnFinished("interrupted"));
        await client.promptRunFinished();
        await settle();

        await expect(dump(client.transcript, clientUserMessageId)).toMatchFileSnapshot('data/cancel-v2-running-prompt.json');
    });

    it.each([1, 2] as const)('stops foreground commands reported before and during cancellation on v%i', async version => {
        const client = await connectSession(version);
        closeClient = () => client.connection.close();
        const {response, clientUserMessageId} = await startRunningPrompt(client);
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        if (version === 2) await response;

        const background = {itemId: "background", processId: "1", command: "sleep 12", cwd};
        const foreground = {...background, itemId: "foreground", processId: "2"};
        const starting = {...background, itemId: "starting", processId: "3"};
        client.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: [background, foreground, starting], nextCursor: null}));
        const stopped = deferred<{terminated: boolean}>();
        const terminate = vi.fn(() => stopped.promise);
        client.setCodexResponse("thread/backgroundTerminals/terminate", terminate);
        client.emit(itemStarted(commandExecutionItem(background.itemId)));
        client.emit(tokenUsageUpdated());
        client.emit(itemStarted(commandExecutionItem(foreground.itemId)));
        client.setCodexResponse("turn/interrupt", async () => {
            client.emit(itemStarted(commandExecutionItem(starting.itemId)));
            client.emit(tokenUsageUpdated());
            client.emit(turnFinished("interrupted"));
            return {};
        });
        await client.cancel();
        await vi.waitFor(() => expect(terminate).toHaveBeenCalledExactlyOnceWith({threadId: sessionId, processId: "2"}));
        if (version === 1) expect(client.transcript.some(entry => "promptResponse" in entry)).toBe(false);
        else expect(stateUpdates(client.transcript).at(-1)?.state).toBe("running");
        stopped.resolve({terminated: true});
        await client.promptRunFinished();
        expect(terminate).toHaveBeenCalledTimes(2);
        expect(terminate).toHaveBeenLastCalledWith({threadId: sessionId, processId: "3"});
        if (version === 1) await expect(response).resolves.toMatchObject({stopReason: "cancelled"});
        else await vi.waitFor(() => expect(stateUpdates(client.transcript).at(-1)).toMatchObject({state: "idle", stopReason: "cancelled"}));

        const start = client.scopedUpdates.length;
        client.emit({method: "item/commandExecution/outputDelta", params: {
            threadId: sessionId, turnId, itemId: foreground.itemId, delta: "late",
        }});
        client.emit(itemCompleted(commandExecutionItem(foreground.itemId, "completed")));
        await client.waitForNotifications();
        await client.request("session/list", {});
        expect(client.scopedUpdates.slice(start)).toEqual([]);
    });

    it('preserves child approvals across foreground Stop and ends descendant work on Close', async () => {
        const permission = deferred<acpV2.RequestPermissionResponse>();
        const descendantPermission = deferred<acpV2.RequestPermissionResponse>();
        let permissionSignal: AbortSignal | undefined;
        let descendantSignal: AbortSignal | undefined;
        let optionId = "";
        const client = await connectSession(2, {onRequestPermission: (request, signal) => {
            if (request.sessionId === `${sessionId}:subagent:descendant`) {
                descendantSignal = signal;
                return descendantPermission.promise;
            }
            optionId = request.options[0]!.optionId;
            permissionSignal = signal;
            return permission.promise;
        }});
        closeClient = () => client.connection.close();
        const {response, clientUserMessageId} = await startRunningPrompt(client);
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        await response;
        client.emit(itemStarted({type: "subAgentActivity", id: "spawn-worker", kind: "started", agentThreadId: "worker",
            agentPath: "/root/worker", model: null, reasoningEffort: null}));
        client.emit({method: "turn/started", params: {threadId: "worker", turn: createTurn("inProgress", "worker-turn")}});
        client.emit(itemStarted({type: "subAgentActivity", id: "spawn-descendant", kind: "started", agentThreadId: "descendant",
            agentPath: "/root/worker/descendant", model: null, reasoningEffort: null}));
        client.emit({method: "turn/started", params: {threadId: "descendant", turn: createTurn("inProgress", "descendant-turn")}});
        client.emit(turnCompleted());
        await client.promptRunFinished();
        client.emit(turnStarted("unrelated-turn"));
        await client.waitForNotifications();
        const approval = client.triggerApproval(CommandExecutionApprovalRequest.method, {
            ...commandApprovalParams(), threadId: "worker", turnId: "worker-turn",
        });
        const descendantApproval = client.triggerApproval(CommandExecutionApprovalRequest.method, {
            ...commandApprovalParams(), threadId: "descendant", turnId: "descendant-turn",
        });
        try {
            await vi.waitFor(() => expect(permissionSignal).toBeDefined());
            await vi.waitFor(() => expect(descendantSignal).toBeDefined());
            await client.cancel();
            await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([{threadId: sessionId, turnId: "unrelated-turn"}]));
            client.emit(turnFinished("interrupted", "unrelated-turn"));
            await client.waitForNotifications();
            expect(permissionSignal!.aborted).toBe(false);
            expect(descendantSignal!.aborted).toBe(false);
            permission.resolve({outcome: {outcome: "selected", optionId}});
            await expect(approval).resolves.toEqual({decision: "accept"});
            await client.request("session/close", {sessionId});
            expect(client.turnInterruptCalls()).toContainEqual({threadId: "worker", turnId: "worker-turn"});
            expect(client.turnInterruptCalls()).toContainEqual({threadId: "descendant", turnId: "descendant-turn"});
            await expect(descendantApproval).resolves.toEqual({decision: "cancel"});
        } finally {
            permission.resolve({outcome: {outcome: "cancelled"}});
            descendantPermission.resolve({outcome: {outcome: "cancelled"}});
        }
    });

    it('drops queued prompts with -32800 on cancel, and lets a later prompt run normally', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        const first = client.sendPrompt([{type: "text", text: "One"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string)));
        await first;

        // B and C queue behind the running turn: nothing about them is observable yet.
        const second = client.sendPrompt([{type: "text", text: "/status"}]);
        const third = client.sendPrompt([{type: "text", text: "/plan"}]);
        await settle();
        expect(client.turnStartParams).toHaveLength(1);

        await client.cancel();
        // B and C are rejected immediately -- they never wait for A's interrupt to land.
        await expect(second).rejects.toMatchObject({code: -32800});
        await expect(third).rejects.toMatchObject({code: -32800});
        client.emit(turnFinished("interrupted"));
        await client.promptRunFinished();
        await settle();

        // Neither queued command reaches Codex or sends a user message.
        expect(client.turnStartParams).toHaveLength(1);
        const userMessageTexts = client.transcript.flatMap(entry => {
            if (!("sessionUpdate" in entry) || entry.sessionUpdate.sessionUpdate !== "user_message_chunk") {
                return [];
            }
            const content = entry.sessionUpdate.content as {type: string, text?: string};
            return content.type === "text" ? [content.text] : [];
        });
        expect(userMessageTexts).not.toEqual(expect.arrayContaining(["/status", "/plan"]));
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "cancelled"}]);

        // The queue is empty afterwards: a fresh prompt runs like normal, not as if still queued.
        const fourth = client.sendPrompt([{type: "text", text: "Four"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(2));
        client.emit(turnStarted("turn-2"));
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[1]!["clientUserMessageId"] as string, "Four"), "turn-2"));
        const {messageId} = await fourth;
        expect(messageId).toBe(client.turnStartParams[1]!["clientUserMessageId"]);
        client.emit({method: "turn/completed", params: {threadId: "thread-1", turn: createTurn("completed", "turn-2")}});
        await client.promptRunFinished(1);
        await settle();

        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"}, {state: "idle", stopReason: "cancelled"},
            {state: "running"}, {state: "idle", stopReason: "end_turn"},
        ]);
    });

    it.each(["ack-before-end", "end-before-ack", "late-no-active"] as const)(
        "does not cancel a later prompt while an older interrupt is pending (%s)", async ordering => {
            const client = await connectSession();
            closeClient = () => client.connection.close();
            const interrupting = deferred<void>();
            const release = deferred<void>();
            const cancel = vi.spyOn(client.agent, "cancel");
            let interrupts = 0;
            client.setCodexResponse("turn/interrupt", async () => {
                if (++interrupts === 1) {
                    interrupting.resolve();
                    await release.promise;
                    if (ordering === "late-no-active") throw new Error("no active turn to interrupt");
                }
                return {};
            });
            try {
                const first = client.sendPrompt([{type: "text", text: "First"}]);
                await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
                client.emit(turnStarted());
                client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string)));
                await first;
                const beforeCancel = client.sendPrompt([{type: "text", text: "/status"}]);
                await settle();
                await client.cancel();
                await interrupting.promise;
                await expect(beforeCancel).rejects.toMatchObject({code: -32800});
                const afterCancel = client.sendPrompt([{type: "text", text: "After cancellation"}]);
                await settle();
                expect(client.turnStartParams).toHaveLength(1);
                if (ordering === "ack-before-end") release.resolve();
                client.emit(turnFinished("interrupted"));
                await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(2));
                client.emit(turnStarted("turn-2"));
                const messageId = client.turnStartParams[1]!["clientUserMessageId"] as string;
                client.emit(itemCompleted(userMessageItem(messageId, "After cancellation"), "turn-2"));
                await expect(afterCancel).resolves.toEqual(expect.objectContaining({messageId}));
                release.resolve();
                await cancel.mock.results[0]!.value;
                expect(client.turnInterruptCalls()).toEqual([{threadId: sessionId, turnId}]);
                client.emit(turnCompleted("turn-2"));
                await client.promptRunFinished(1);
                await settle();
                expect(stateUpdates(client.transcript).at(-1)).toEqual({state: "idle", stopReason: "end_turn"});
            } finally {
                release.resolve();
            }
        },
    );

    it('drops a queued prompt with -32800 on session/close', async () => {
        const client = await connectSession();
        closeClient = null; // closeSession below already tears the session down.

        const first = client.sendPrompt([{type: "text", text: "One"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string)));
        await first;

        const second = client.sendPrompt([{type: "text", text: "/status"}]);
        await settle();
        expect(client.turnStartParams).toHaveLength(1);

        const closed = client.request("session/close", {sessionId: "thread-1"});
        await expect(second).rejects.toMatchObject({code: -32800});
        client.emit(turnFinished("interrupted"));
        await client.promptRunFinished();
        await closed;

        expect(client.turnStartParams).toHaveLength(1);
        client.connection.close();
    });

    it('answers a prompt that Codex records after session/close with its messageId', async () => {
        const client = await connectSession();
        closeClient = null; // closeSession below already tears the session down.

        const prompt = client.sendPrompt([{type: "text", text: "One"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const messageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());

        const closed = client.request("session/close", {sessionId: "thread-1"});
        await settle();
        client.emit(itemCompleted(userMessageItem(messageId)));
        client.emit(turnFinished("interrupted"));

        await expect(prompt).resolves.toMatchObject({messageId});
        await closed;
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "cancelled"}]);
        client.connection.close();
    });

    it('fails an adopted-but-not-landed prompt with -32800 when its turn is cancelled', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        // An unowned turn (e.g. a `/goal` auto-continuation) is already running.
        client.emit(turnStarted("goal-turn"));
        await settle();
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}]);

        const start = client.transcript.length;
        client.setTurnStart(async () => ({turn: createTurn("inProgress", "goal-turn")}));
        const response = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));

        await client.cancel();
        // Codex drops the steered input: the adopted turn is interrupted before it lands.
        client.emit(turnFinished("interrupted", "goal-turn"));
        await client.promptRunFinished();
        await settle();

        await expect(response).rejects.toMatchObject({code: -32800});
        const transcript = client.transcript.slice(start);
        expect(transcript.some(entry => "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "user_message_chunk"))
            .toBe(false);
        // Exactly one `idle` for the adopted turn: nothing else will send it, since this prompt
        // is the one that claimed ownership (and suppressed the baseline unowned-turn tracker).
        expect(stateUpdates(transcript)).toEqual([{state: "idle", stopReason: "cancelled"}]);
    });

    it('drops one queued prompt via `$/cancel_request`, leaving the other to run normally', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        const first = client.sendPrompt([{type: "text", text: "One"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string)));
        await first;

        // B and C both queue behind the running turn.
        const controllerB = new AbortController();
        const second = client.sendPrompt([{type: "text", text: "/status"}], controllerB.signal);
        const third = client.sendPrompt([{type: "text", text: "/plan"}]);
        await settle();
        expect(client.turnStartParams).toHaveLength(1);

        // Only B's request is cancelled: C is untouched, and the running turn keeps going.
        controllerB.abort();
        await expect(second).rejects.toMatchObject({code: -32800});
        await settle();
        expect(client.turnInterruptCalls()).toEqual([]);

        client.emit(turnFinished("completed"));
        await client.promptRunFinished();
        await settle();

        await third;
        await client.promptRunFinished(1);
        await settle();
        expect(client.turnStartParams).toHaveLength(1);

        const userMessageTexts = client.transcript.flatMap(entry => {
            if (!("sessionUpdate" in entry) || entry.sessionUpdate.sessionUpdate !== "user_message_chunk") {
                return [];
            }
            const content = entry.sessionUpdate.content as {type: string, text?: string};
            return content.type === "text" ? [content.text] : [];
        });
        expect(userMessageTexts).not.toEqual(expect.arrayContaining(["/status"]));
        expect(userMessageTexts).toEqual(expect.arrayContaining(["One", "/plan"]));
        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"}, {state: "idle", stopReason: "end_turn"},
            {state: "running"}, {state: "idle", stopReason: "end_turn"},
        ]);
    });

    it.each([false, true])('interrupts dispatched work but answers from actual insertion on `$/cancel_request` (landed: %s)', async landed => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        const controller = new AbortController();
        const response = client.sendPrompt([{type: "text", text: "Hello"}], controller.signal);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));

        controller.abort();
        // Its own turn (not adopted from anyone else) is interrupted, like v1's per-request cancel.
        await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([
            {threadId: "thread-1", turnId: "turn-1"},
        ]));

        const messageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        if (landed) client.emit(itemCompleted(userMessageItem(messageId)));
        client.emit(turnFinished("interrupted"));
        if (landed) await expect(response).resolves.toMatchObject({messageId});
        else await expect(response).rejects.toMatchObject({code: -32800});
        await client.promptRunFinished();
        await settle();

        expect(client.transcript.some(entry => "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "user_message_chunk"))
            .toBe(landed);
        // The accepted turn started work whether or not cancellation prevented insertion.
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "cancelled"}]);
    });

    it.each(["before", "after"])('does not interrupt an adopted turn when `$/cancel_request` arrives %s turn/start answers', async order => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        // An unowned turn (e.g. a `/goal` auto-continuation) is already running.
        client.emit(turnStarted("goal-turn"));
        await settle();
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}]);

        const start = client.transcript.length;
        const startReply = deferred<void>();
        if (order === "after") startReply.resolve();
        client.setTurnStart(async () => {
            await startReply.promise;
            return {turn: createTurn("inProgress", "goal-turn")};
        });
        const controller = new AbortController();
        const response = client.sendPrompt([{type: "text", text: "Hello"}], controller.signal);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));

        controller.abort();
        await client.request("session/list", {});
        startReply.resolve();

        // The goal turn finishes normally on its own, unaffected by the dropped request.
        client.emit(turnFinished("completed", "goal-turn"));
        await expect(response).rejects.toMatchObject({code: -32800});
        await client.promptRunFinished();
        await settle();

        const transcript = client.transcript.slice(start);
        expect(client.turnInterruptCalls()).toEqual([]);
        expect(transcript.some(entry => "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "user_message_chunk"))
            .toBe(false);
        // This prompt claimed ownership of the adopted turn, so it alone reports the matching
        // `idle` once the turn actually finishes -- with the turn's real outcome, not `cancelled`.
        expect(stateUpdates(transcript)).toEqual([{state: "idle", stopReason: "end_turn"}]);
    });

    it('is a no-op for a late `$/cancel_request` after the prompt was already inserted', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        const controller = new AbortController();
        const response = client.sendPrompt([{type: "text", text: "Hello"}], controller.signal);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string)));
        const {messageId} = await response;
        expect(messageId).toBe(client.turnStartParams[0]!["clientUserMessageId"]);

        controller.abort();
        await settle();
        expect(client.turnInterruptCalls()).toEqual([]);

        client.emit(turnFinished("completed"));
        await client.promptRunFinished();
        await settle();

        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "end_turn"}]);
    });

    it('aborts a pending command approval on session/cancel and ends with exactly one idle/cancelled', async () => {
        const permission = deferred<acpV2.RequestPermissionResponse>();
        let capturedSignal: AbortSignal | undefined;
        const client = await connectSession(2, {
            onRequestPermission: async (_request, signal) => {
                capturedSignal = signal;
                return permission.promise;
            },
        });
        closeClient = () => client.connection.close();

        const {response, clientUserMessageId} = await startRunningPrompt(client);
        const start = client.transcript.length;

        const approvalPromise = client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams());
        await vi.waitFor(() => expect(capturedSignal).toBeDefined());
        expect(capturedSignal!.aborted).toBe(false);

        await client.cancel();
        await vi.waitFor(() => expect(capturedSignal!.aborted).toBe(true));

        // Cancellation stops the wait even if the client never answers the withdrawn request.
        expect(await approvalPromise).toEqual({decision: "cancel"});

        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        client.emit(turnFinished("interrupted"));
        await response;
        await client.promptRunFinished();
        await settle();

        // A late approval cannot resume the cancelled work.
        permission.resolve({outcome: {outcome: "selected", optionId: "accept"}});
        await settle();
        // Withdrawing the interaction does not resume cancelled foreground work.
        const transcript = client.transcript.slice(start);
        expect(stateUpdates(transcript)).toEqual([
            {state: "requires_action"},
            {state: "idle", stopReason: "cancelled"},
        ]);
    });

    it('ends the plan-implementation review as idle/cancelled, not idle/end_turn, on session/cancel', async () => {
        const permission = deferred<acpV2.RequestPermissionResponse>();
        let capturedSignal: AbortSignal | undefined;
        const client = await connectSession(2, {
            onRequestPermission: async (_request, signal) => {
                capturedSignal = signal;
                return permission.promise;
            },
        });
        closeClient = () => client.connection.close();

        // Switch into plan mode first; `/plan` is a local command and starts no turn.
        await client.sendPrompt([{type: "text", text: "/plan"}]);
        await client.promptRunFinished(0);
        await settle();

        const response = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        await response;
        client.emit(itemCompleted({type: "plan", id: "plan-item", text: "1. Do the change."}));
        client.emit(turnCompleted());

        await vi.waitFor(() => expect(capturedSignal).toBeDefined());
        const start = client.transcript.length;

        // The plan turn has already completed, so `turn/interrupt` targets its stale turn id and
        // has no real effect; codex-acp must still end the prompt as cancelled via `cancelRequested`.
        await client.cancel();
        await vi.waitFor(() => expect(capturedSignal!.aborted).toBe(true));

        await client.promptRunFinished(1);
        permission.resolve({outcome: {outcome: "selected", optionId: "accept"}});
        await settle();

        // No implementation turn is started once the review is cancelled.
        expect(client.turnStartParams).toHaveLength(1);
        // The withdrawn plan review does not resume foreground work.
        const transcript = client.transcript.slice(start);
        expect(stateUpdates(transcript)).toEqual([
            {state: "idle", stopReason: "cancelled"},
        ]);
    });
});
