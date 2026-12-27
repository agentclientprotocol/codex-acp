import {afterEach, describe, expect, it, vi} from 'vitest';
import {CommandExecutionApprovalRequest, FileChangeApprovalRequest} from '../../CodexAppServerClient';
import type {CommandExecutionRequestApprovalParams} from '../../app-server/v2';
import {
    sessionId,
    turnId,
    cwd,
    codexResponse,
    connectSession,
    createThread,
    userMessageItem,
    itemStarted,
    itemCompleted,
    turnStarted,
    turnCompleted,
    agentMessageDelta,
    runTurn,
    settle,
    stateUpdates,
    type PromptSession,
} from './v2-prompt-harness';
import {expectConformingV2SessionUpdates} from './v2-session-update-guard';

function userMessageChunks(transcript: PromptSession['transcript']) {
    return transcript.flatMap(entry => "sessionUpdate" in entry ? [entry.sessionUpdate] : [])
        .filter(update => update.sessionUpdate === "user_message_chunk");
}

function agentMessageChunks(transcript: PromptSession['transcript']) {
    return transcript.flatMap(entry => "sessionUpdate" in entry ? [entry.sessionUpdate] : [])
        .filter(update => update.sessionUpdate === "agent_message_chunk");
}

function commandApprovalParams(overrides: Partial<CommandExecutionRequestApprovalParams> = {}): CommandExecutionRequestApprovalParams {
    return {
        kind: "command",
        threadId: sessionId,
        turnId,
        itemId: "cmd-item-1",
        startedAtMs: 0,
        environmentId: null,
        command: "ls -la",
        cwd,
        ...overrides,
    };
}

/** Runs a normal prompt to completion, so `v2PromptsInFlight` no longer owns the session. */
async function runPromptToCompletion(client: PromptSession) {
    const response = client.sendPrompt([{type: "text", text: "Hello"}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
    const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
    client.emit(turnStarted());
    client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
    await response;
    client.emit(turnCompleted());
    await client.promptRunFinished();
    await settle();
}

describe('agent-initiated Codex turns over ACP v2', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        vi.unstubAllEnvs();
        expectConformingV2SessionUpdates();
    });

    it.each([1, 2] as const)('shows shared user input once over ACP v%i', async protocol => {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const client = await connectSession(protocol);
        closeClient = () => client.connection.close();
        const start = client.scopedUpdates.length;
        const message = {...userMessageItem("external-client-message", "Sent from phone"), id: "external-user-item"};

        client.emit(turnStarted("external-turn"));
        client.emit(itemStarted(message, "external-turn"));
        client.emit(itemCompleted(message, "external-turn"));
        client.emit(itemCompleted(message, "external-turn"));
        client.emit(agentMessageDelta("Seen in the IDE", "external-turn"));
        client.emit(turnCompleted("external-turn"));
        await client.waitForNotifications();
        await settle();

        const updates = client.scopedUpdates.slice(start).map(({update}) => update);
        expect(updates.filter(update => update.sessionUpdate === "user_message_chunk")).toEqual([
            expect.objectContaining({content: {type: "text", text: "Sent from phone"}}),
        ]);
        expect(updates.filter(update => update.sessionUpdate === "agent_message_chunk")).toHaveLength(1);
    });

    it('keeps authentication and provider changes in the shared host', async () => {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const client = await connectSession();
        closeClient = () => client.connection.close();

        expect(client.initialize.authMethods).toEqual([]);
        await expect(client.request("auth/logout", {})).rejects.toMatchObject({code: -32600});
        await expect(client.request("providers/disable", {providerId: "openai"})).rejects.toMatchObject({code: -32600});
        expect(client.backend.mock.calls.map(([method]: [string]) => method)).not.toContain("account/logout");
    });

    it('detaches a shared session without interrupting the phone turn or stopping background terminals', async () => {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const client = await connectSession();
        closeClient = () => client.connection.close();
        await runPromptToCompletion(client);
        const unsubscribe = vi.spyOn(client.appServer, "threadUnsubscribe");
        const listTerminals = vi.fn(async () => ({data: [], nextCursor: null}));
        client.setCodexResponse("thread/backgroundTerminals/list", listTerminals);

        client.emit(turnStarted("external-turn"));
        client.emit(itemCompleted(userMessageItem("external-client-message", "Sent from phone"), "external-turn"));
        await client.waitForNotifications();
        await settle();
        expect(userMessageChunks(client.transcript)).toContainEqual(
            expect.objectContaining({content: {type: "text", text: "Sent from phone"}}),
        );

        await expect(client.request("session/close", {sessionId})).resolves.toEqual({});
        expect(unsubscribe).toHaveBeenCalledWith({threadId: sessionId});
        expect(client.turnInterruptCalls()).toEqual([]);
        expect(listTerminals).not.toHaveBeenCalled();
    });

    it.each([false, true])('releases the local turn waiter when closing a shared IDE prompt (insertion races close=%s)', async insertionRacesClose => {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const client = await connectSession();
        closeClient = () => client.connection.close();
        const runTurn = vi.spyOn(client.appServer, "runTurn");
        const unsubscribe = vi.spyOn(client.appServer, "threadUnsubscribe");

        const promptResponse = client.sendPrompt([{type: "text", text: "Run the requested command"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        const inserted = expect(promptResponse).resolves.toMatchObject({messageId: clientUserMessageId});
        client.emit(turnStarted());
        const record = () => client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        if (!insertionRacesClose) {
            record();
            await inserted;
        }
        const waiter = runTurn.mock.results[0]!.value;

        const closed = client.request("session/close", {sessionId});
        if (insertionRacesClose) {
            await settle();
            expect(unsubscribe).not.toHaveBeenCalled();
            record();
            await inserted;
        }
        await expect(closed).resolves.toEqual({});
        await expect(waiter).rejects.toMatchObject({code: -32800});
        expect(client.turnInterruptCalls()).toEqual([]);
        expect(client.appServer.runningTurnId(sessionId)).toBe(turnId);
    });

    it('keeps the active shared prompt observer when the same session resumes', async () => {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const client = await connectSession();
        closeClient = () => client.connection.close();
        const response = client.sendPrompt([{type: "text", text: "Local prompt"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const messageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());
        await client.waitForNotifications();
        client.setCodexResponse("thread/resume", async () => ({
            ...codexResponse("thread/resume") as object,
            thread: {...createThread(), status: {type: "active", activeFlags: []}},
        }));
        await client.request("session/resume", {sessionId, cwd});

        client.emit(itemCompleted(userMessageItem(messageId, "Local prompt")));
        await expect(response).resolves.toMatchObject({messageId});
        const peerMessage = {...userMessageItem("peer-message", "Peer steer"), id: "peer-user-item"};
        client.emit(itemCompleted(peerMessage));
        client.emit(itemCompleted(peerMessage));
        await client.waitForNotifications();
        await vi.waitFor(() => expect(userMessageChunks(client.transcript)).toEqual([
            expect.objectContaining({messageId, content: {type: "text", text: "Local prompt"}}),
            expect.objectContaining({content: {type: "text", text: "Peer steer"}}),
        ]));
        client.emit(turnCompleted());
        await client.promptRunFinished();
    });

    it('sends running/idle and renders items for a Codex turn that starts right after session/new, before any prompt has run', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();
        const start = client.transcript.length;

        client.emit(turnStarted());
        await settle();
        client.emit(agentMessageDelta("Working on the goal"));
        await settle();
        client.emit(turnCompleted());
        await settle();

        const transcript = client.transcript.slice(start);
        expect(stateUpdates(transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "end_turn"}]);
        expect(userMessageChunks(transcript)).toEqual([]);
        expect(agentMessageChunks(transcript)).toEqual([
            expect.objectContaining({sessionUpdate: "agent_message_chunk"}),
        ]);
    });

    it('sends running/idle and renders items for a Codex turn that starts right after session/resume, before any prompt has run', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();
        await client.request("session/resume", {sessionId, cwd});
        const start = client.transcript.length;

        client.emit(turnStarted());
        await settle();
        client.emit(agentMessageDelta("Working on the goal"));
        await settle();
        client.emit(turnCompleted());
        await settle();

        const transcript = client.transcript.slice(start);
        expect(stateUpdates(transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "end_turn"}]);
        expect(userMessageChunks(transcript)).toEqual([]);
        expect(agentMessageChunks(transcript)).toEqual([
            expect.objectContaining({sessionUpdate: "agent_message_chunk"}),
        ]);
    });

    it('does not double-render items for a turn a session/prompt owns', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        const response = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        await response;
        client.emit(agentMessageDelta("Hi there"));
        await settle();
        client.emit(turnCompleted());
        await client.promptRunFinished();
        await settle();

        expect(agentMessageChunks(client.transcript)).toEqual([
            expect.objectContaining({sessionUpdate: "agent_message_chunk"}),
        ]);
    });

    it('sends running/idle, without a user_message, for a Codex turn that continues after a prompt\'s own idle', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();

        await runPromptToCompletion(client);
        // The prompt owned its own turn: exactly one running/idle pair, no duplicates.
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "end_turn"}]);

        const start = client.transcript.length;
        // No `session/prompt` started this one (e.g. a `/goal` auto-continuation): the same
        // subscription that served the prompt above keeps receiving it.
        client.emit(turnStarted("turn-2"));
        await settle();
        client.emit(turnCompleted("turn-2"));
        await settle();

        const transcript = client.transcript.slice(start);
        expect(stateUpdates(transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "end_turn"}]);
        expect(userMessageChunks(transcript)).toEqual([]);
    });

    it.each([false, true])('interrupts unowned work and holds the next prompt until its cancelled idle (shared=%s)', async shared => {
        if (shared) vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const client = await connectSession();
        closeClient = () => client.connection.close();
        await runPromptToCompletion(client);

        const start = client.transcript.length;
        client.emit(turnStarted("turn-2"));
        await client.waitForNotifications();
        await client.cancel();
        await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([{threadId: sessionId, turnId: "turn-2"}]));
        const next = client.sendPrompt([{type: "text", text: "/status"}]);
        await client.request("session/list", {});
        expect(userMessageChunks(client.transcript.slice(start))).toEqual([]);
        client.emit({method: "turn/completed", params: {threadId: sessionId, turn: {
            id: "turn-2", clientTurnId: null, rootTurnId: null, items: [], itemsView: "notLoaded", status: "interrupted",
            error: null, startedAt: null, completedAt: null, durationMs: null,
        }}});
        await next;
        await client.promptRunFinished(1);
        await client.request("session/list", {});
        expect(stateUpdates(client.transcript.slice(start))).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "cancelled"},
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
    });

    it('reports lost root observability as unknown, then uses the fresh resume observation', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();
        const unload = () => client.emit({method: "thread/status/changed", params: {threadId: sessionId, status: {type: "notLoaded"}}});
        client.emit(turnStarted("unowned"));
        unload();
        await client.waitForNotifications();
        await client.request("session/resume", {sessionId, cwd});
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}, {state: "unknown"}, {state: "idle"}]);
        client.setCodexResponse("model/list", async () => {
            unload();
            return codexResponse("model/list");
        });
        await client.request("session/resume", {sessionId, cwd});
        expect(stateUpdates(client.transcript).at(-1)).toEqual({state: "unknown"});
    });

    it('withdraws an unowned turn’s pending approval without waiting for a late answer', async () => {
        let answer!: () => void;
        let signal!: AbortSignal;
        const client = await connectSession(2, {onRequestPermission: (request, cancelled) => {
            signal = cancelled;
            return new Promise(resolve => { answer = () => resolve({outcome: {outcome: "selected", optionId: request.options[0]!.optionId}}); });
        }});
        closeClient = () => client.connection.close();
        await runPromptToCompletion(client);
        client.emit(turnStarted("goal"));
        await client.waitForNotifications();
        const approval = client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams({turnId: "goal"}));
        await vi.waitFor(() => expect(answer).toBeDefined());
        await client.cancel();
        await expect(approval).resolves.toEqual({decision: "cancel"});
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        answer();
    });

    it.each([1, 2] as const)('still asks for approvals and cancels an unowned turn after two resumes on v%i', async version => {
        const client = await connectSession(version, {
            onRequestPermission: async () => ({outcome: {outcome: "selected", optionId: "allow_once"}}),
        });
        closeClient = () => client.connection.close();
        await runTurn(client, turnId);
        client.emit(turnStarted("goal"));
        await client.waitForNotifications();
        client.setCodexResponse("thread/resume", async () => ({
            ...codexResponse("thread/resume") as object,
            thread: {...createThread(), status: {type: "active", activeFlags: []}},
        }));
        for (let i = 0; i < 2; i++) await client.request("session/resume", {sessionId, cwd, mcpServers: []});
        const start = client.transcript.length;

        client.emit(itemStarted({
            type: "fileChange", id: "edit-item-1", status: "inProgress",
            changes: [{path: "/workspace/new.txt", kind: {type: "add"}, diff: "new"}],
        }, "goal"));
        const answer = await client.triggerApproval(FileChangeApprovalRequest.method, {
            threadId: sessionId, turnId: "goal", itemId: "edit-item-1", startedAtMs: 0,
        });

        expect(answer).toEqual({decision: "accept"});
        const transcript = client.transcript.slice(start);
        const [request] = transcript.flatMap(entry => "permissionRequest" in entry ? [entry.permissionRequest] : []);
        expect(JSON.stringify(request)).toContain("/workspace/new.txt");
        expect(stateUpdates(transcript)).toEqual(version === 2 ? [{state: "requires_action"}] : []);

        await client.cancel();
        await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([{threadId: sessionId, turnId: "goal"}]));
    });

    it('resumes an unowned turn only after the runtime confirms progress following a permission answer', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => ({outcome: {outcome: "selected", optionId: "allow_once"}}),
        });
        closeClient = () => client.connection.close();
        await runPromptToCompletion(client);

        const start = client.transcript.length;
        // A goal continuation (unowned) that is still running when the permission settles.
        client.emit(turnStarted("turn-2"));
        await settle();

        const response = await client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams({turnId: "turn-2"}));
        expect(response).toEqual({decision: "accept"});
        expect(stateUpdates(client.transcript.slice(start))).toEqual([{state: "running"}, {state: "requires_action"}]);
        client.emit({
            method: "thread/status/changed",
            params: {threadId: sessionId, status: {type: "active", activeFlags: []}},
        });
        await settle();

        client.emit(turnCompleted("turn-2"));
        await settle();

        const transcript = client.transcript.slice(start);
        // The runtime, not the permission response, establishes resumed progress.
        expect(stateUpdates(transcript)).toEqual([
            {state: "running"},
            {state: "requires_action"},
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
        expect(userMessageChunks(transcript)).toEqual([]);
    });
});
