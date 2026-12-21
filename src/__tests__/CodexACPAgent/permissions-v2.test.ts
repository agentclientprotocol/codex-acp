import {afterEach, describe, expect, it, vi} from 'vitest';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {CommandExecutionApprovalRequest, FileChangeApprovalRequest} from '../../CodexAppServerClient';
import type {
    CommandExecutionRequestApprovalParams,
    FileChangeRequestApprovalParams,
} from '../../app-server/v2';
import {
    sessionId,
    turnId,
    cwd,
    connectSession,
    userMessageItem,
    commandExecutionItem,
    itemStarted,
    itemCompleted,
    turnStarted,
    tokenUsageUpdated,
    turnCompleted,
    settle,
    stateUpdates,
    indexOf,
    isState,
    dump,
    type PromptSession,
} from './v2-prompt-harness';
import {expectConformingV2SessionUpdates} from './v2-session-update-guard';

/**
 * Starts a prompt and lets its turn actually start (`turn/started` emitted) before returning, so
 * a permission request triggered against it finds a real turn running -- matching how command/
 * file-change approvals are only ever raised mid-turn. Progress is reported separately from the answer.
 */
async function startRunningPrompt(client: PromptSession) {
    client.setTurnStart(async () => ({
        turn: {id: turnId, items: [], itemsView: "notLoaded" as const, status: "inProgress" as const, error: null, startedAt: null, completedAt: null, durationMs: null},
    }));
    const response = client.sendPrompt([{type: "text", text: "Hello"}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
    const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
    client.emit(turnStarted());
    return {
        response,
        finishTurn: async () => {
            client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
            await response;
            client.emit(turnCompleted());
            await client.promptRunFinished();
        },
    };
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

function fileChangeApprovalParams(overrides: Partial<FileChangeRequestApprovalParams> = {}): FileChangeRequestApprovalParams {
    return {
        threadId: sessionId,
        turnId,
        itemId: "edit-item-1",
        startedAtMs: 0,
        ...overrides,
    };
}

describe('session/request_permission over ACP v2', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    it('sends a command approval request in the v2 shape and applies the allowed decision', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => ({outcome: {outcome: "selected", optionId: "allow_once"}}),
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);
        const start = client.transcript.length;

        const response = await client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams());

        expect(response).toEqual({decision: "accept"});
        const transcript = client.transcript.slice(start);
        // No runtime progress was observed after the answer.
        expect(stateUpdates(transcript)).toEqual([{state: "requires_action"}]);
        const requiresAction = indexOf(transcript, isState("requires_action"));
        const permission = indexOf(transcript, entry => "permissionRequest" in entry);
        expect(requiresAction).toBeLessThan(permission);
        await expect(dump(transcript)).toMatchFileSnapshot('data/permissions-v2-command-allowed.json');

        await finishTurn();
    });

    it('keeps the AIR permission presentation for an AIR client and sends no private key', async () => {
        const requests: acpV2.RequestPermissionRequest[] = [];
        const client = await connectSession(2, {
            clientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
            onRequestPermission: async (request) => {
                requests.push(request);
                return {outcome: {outcome: "selected", optionId: "allow_once"}};
            },
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);

        const reason = "    ls -la\n\nInspect **all** entries.";
        await client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams({reason}));

        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({title: "Run command?", description: reason});
        expect(requests[0]!._meta).toEqual({
            jetbrains: {air: {version: 1, permission: {version: 1, title: "Run command?", description: reason}}},
        });

        await finishTurn();
    });

    it.each([
        {background: false, clientError: false},
        {background: true, clientError: false},
        {background: false, clientError: true},
    ])('settles stdin approval independently (background: $background, client error: $clientError)', async ({background, clientError}) => {
        const requests: acpV2.RequestPermissionRequest[] = [];
        const client = await connectSession(2, {
            onRequestPermission: async request => {
                requests.push(request);
                if (clientError) throw new Error("Client could not show the approval");
                return {outcome: {outcome: "selected", optionId: "allow_once"}};
            },
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);
        const command = commandExecutionItem("cmd-item-1");
        client.emit(itemStarted(command));
        await settle();
        if (background) {
            const terminal = {itemId: command.id, processId: "42", command: command.command, cwd};
            client.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: [terminal], nextCursor: null}));
            client.emit(tokenUsageUpdated());
            await vi.waitFor(() => expect(client.transcript).toContainEqual({sessionUpdate: {
                sessionUpdate: "state_update", state: "running", background: [{type: "terminal", terminalId: command.id}],
            }}));
        }
        const start = client.transcript.length;

        const response = await client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams({
            kind: "writeStdin",
            approvalId: "stdin-approval",
        }));

        expect(response).toEqual({decision: clientError ? "cancel" : "accept"});
        expect(requests).toEqual([expect.objectContaining({
            subject: {type: "tool_call", toolCall: expect.objectContaining({
                toolCallId: "stdin-approval", name: "write_stdin", status: "pending",
            })},
        })]);
        const approvalUpdate = {sessionUpdate: "tool_call_update", toolCallId: "stdin-approval",
            status: clientError ? "failed" : "completed"};
        await vi.waitFor(() => expect(client.transcript).toContainEqual({sessionUpdate: approvalUpdate}));
        expect(client.transcript).toContainEqual({sessionUpdate: expect.objectContaining({
            sessionUpdate: "tool_call_update", toolCallId: command.id, name: "exec_command",
        })});
        const transcript = client.transcript.slice(start);
        expect(stateUpdates(transcript)).toEqual(background ? [] : [{state: "requires_action"}, {state: "running"}]);
        expect(transcript).not.toContainEqual({sessionUpdate: expect.objectContaining({toolCallId: command.id})});

        client.emit(itemCompleted(commandExecutionItem(command.id, "completed")));
        await vi.waitFor(() => expect(client.transcript).toContainEqual({sessionUpdate: expect.objectContaining({
            sessionUpdate: "tool_call_update", toolCallId: command.id, status: "completed",
        })}));
        await finishTurn();
    });

    it('reports blocked state when every foreground item waits, even with a running background terminal', async () => {
        const answers = new Map<string, () => void>();
        const client = await connectSession(2, {
            onRequestPermission: async request => {
                const subject = request.subject as {toolCall: {toolCallId: string}};
                await new Promise<void>(resolve => { answers.set(subject.toolCall.toolCallId, resolve); });
                return {outcome: {outcome: "selected", optionId: "allow_once"}};
            },
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);
        const terminal = {itemId: "background", processId: "42", command: "sleep 12", cwd};
        client.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: [terminal], nextCursor: null}));
        client.emit(itemStarted(commandExecutionItem(terminal.itemId)));
        client.emit(tokenUsageUpdated());
        client.emit(itemStarted(commandExecutionItem("first")));
        client.emit(itemStarted(commandExecutionItem("second")));
        await settle();
        const start = client.transcript.length;
        const first = client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams({itemId: "first"}));
        await vi.waitFor(() => expect(answers.has("first")).toBe(true));
        expect(stateUpdates(client.transcript.slice(start))).toEqual([]);
        const second = client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams({itemId: "second"}));
        await vi.waitFor(() => expect(answers.has("second")).toBe(true));
        expect(client.transcript.slice(start)).toContainEqual({sessionUpdate: {sessionUpdate: "state_update",
            state: "requires_action", background: [{type: "terminal", terminalId: terminal.itemId}]}});
        answers.get("first")!();
        await first;
        client.emit(itemCompleted(commandExecutionItem("first", "completed")));
        await settle();
        answers.get("second")!();
        await second;
        client.emit(itemCompleted(commandExecutionItem("second", "completed")));
        await finishTurn();
        await settle();

        await expect(dump(stateUpdates(client.transcript.slice(start))))
            .toMatchFileSnapshot('data/permissions-v2-parallel-state.json');
    });

    it('synchronizes requires_action when resuming a session with a pending permission', async () => {
        let answer!: (response: acpV2.RequestPermissionResponse) => void;
        const client = await connectSession(2, {
            onRequestPermission: () => new Promise(resolve => { answer = resolve; }),
        });
        closeClient = () => client.connection.close();
        const {response} = await startRunningPrompt(client);
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string)));
        await response;
        const approval = client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams());
        await vi.waitFor(() => expect(answer).toBeDefined());
        const start = client.transcript.length;

        await client.request("session/resume", {sessionId, cwd});
        expect(stateUpdates(client.transcript.slice(start))).toEqual([{state: "requires_action"}]);
        answer({outcome: {outcome: "selected", optionId: "allow_once"}});
        await approval;
        client.emit(turnCompleted());
        await client.promptRunFinished();
        await settle();

        await expect(dump(stateUpdates(client.transcript.slice(start))))
            .toMatchFileSnapshot('data/permissions-v2-resume-blocked-state.json');
    });

    it('sends a command approval request and applies the rejected decision', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => ({outcome: {outcome: "selected", optionId: "decline"}}),
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);
        const start = client.transcript.length;

        const params = commandApprovalParams({command: "/bin/zsh -lc 'ls -la'"});
        const response = await client.triggerApproval(CommandExecutionApprovalRequest.method, params);

        expect(response).toEqual({decision: "decline"});
        const transcript = client.transcript.slice(start);
        // The answer alone does not establish resumed foreground progress.
        expect(stateUpdates(transcript)).toEqual([{state: "requires_action"}]);
        await expect(dump(transcript)).toMatchFileSnapshot('data/permissions-v2-command-rejected.json');

        await finishTurn();
    });

    it('sends a file-change approval request in the v2 shape and applies the selected decision', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => ({outcome: {outcome: "selected", optionId: "allow_once"}}),
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);
        const start = client.transcript.length;

        const response = await client.triggerApproval(FileChangeApprovalRequest.method, fileChangeApprovalParams());

        expect(response).toEqual({decision: "accept"});
        const transcript = client.transcript.slice(start);
        // The answer alone does not establish resumed foreground progress.
        expect(stateUpdates(transcript)).toEqual([{state: "requires_action"}]);
        await expect(dump(transcript)).toMatchFileSnapshot('data/permissions-v2-file-change-allowed.json');

        await finishTurn();
    });

    it('cancels the decision when the client returns a cancelled outcome', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => ({outcome: {outcome: "cancelled"}}),
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);
        const start = client.transcript.length;

        const response = await client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams());

        expect(response).toEqual({decision: "cancel"});
        const transcript = client.transcript.slice(start);
        // Cancelling the decision is not evidence of resumed progress.
        expect(stateUpdates(transcript)).toEqual([{state: "requires_action"}]);

        await finishTurn();
    });

    it('cancels the decision when the client answers with an unknown v2 outcome (ACP-ENUM-203)', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => ({outcome: {outcome: "some_future_outcome"} as unknown as acpV2.RequestPermissionOutcome}),
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);

        const response = await client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams());

        expect(response).toEqual({decision: "cancel"});
        await finishTurn();
    });

    it('cancels the decision without inventing progress when the client request errors', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => {
                throw new Error("client failed to answer");
            },
        });
        closeClient = () => client.connection.close();
        const {finishTurn} = await startRunningPrompt(client);
        const start = client.transcript.length;

        const response = await client.triggerApproval(CommandExecutionApprovalRequest.method, commandApprovalParams());

        expect(response).toEqual({decision: "cancel"});
        expect(stateUpdates(client.transcript.slice(start))).toEqual([{state: "requires_action"}]);

        await finishTurn();
    });

    it('sends the plan-implementation permission request on the real v2 send path and honors approval', async () => {
        const client = await connectSession(2, {
            onRequestPermission: async () => ({outcome: {outcome: "selected", optionId: "implement_plan"}}),
        });
        closeClient = () => client.connection.close();

        // Switch into plan mode first; `/plan` is a local command and starts no turn.
        await client.sendPrompt([{type: "text", text: "/plan"}]);
        await client.promptRunFinished(0);
        await settle();
        expect(client.turnStartParams).toEqual([]);
        const start = client.transcript.length;

        const response = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        const {messageId} = await response;
        client.emit(itemCompleted({type: "plan", id: "plan-item", text: "1. Do the change."}));
        client.emit(turnCompleted());

        // Approval is granted over the real v2 wire, so codex-acp starts the "Implement the
        // approved plan." turn itself, still inside this same prompt.
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(2));
        const implementationId = client.turnStartParams[1]!["clientUserMessageId"] as string;
        client.emit(turnStarted("turn-2"));
        client.emit(itemCompleted(userMessageItem(implementationId, "Implement the approved plan."), "turn-2"));
        client.emit(turnCompleted("turn-2"));
        await client.promptRunFinished(1);
        await settle();

        const transcript = client.transcript.slice(start);
        const permissionRequests = transcript.flatMap(entry => "permissionRequest" in entry ? [entry.permissionRequest] : []);
        expect(permissionRequests).toEqual([expect.objectContaining({
            sessionId,
            title: "Implement this plan?",
            subject: {
                type: "tool_call",
                toolCall: expect.objectContaining({kind: "switch_mode", status: "pending"}),
            },
            options: [
                {optionId: "implement_plan", name: "Yes, implement this plan", kind: "allow_once"},
                {optionId: "revise_plan", name: "No, and tell Codex what to do differently", kind: "reject_once"},
            ],
        })]);
        // The prompt's own `running` (from insertion) brackets the whole exchange. The plan
        // permission request fires after the proposal's turn already completed and before the
        // implementation turn starts, so no Codex turn is running while it's pending -- but the
        // v2 prompt itself is still in flight. Work resumes when the implementation turn starts,
        // rather than merely because the client answered the plan review.
        expect(stateUpdates(transcript)).toEqual([
            {state: "running"},
            {state: "requires_action"},
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
        // The app-server and ACP are separate transports. Only the order on the ACP wire is specified.
        const acpTranscript = transcript.filter(entry => !("codexRequest" in entry || "codexResponse" in entry || "codexNotification" in entry));
        await expect(dump(acpTranscript, messageId).replaceAll(implementationId, "<implementationId>"))
            .toMatchFileSnapshot('data/permissions-v2-plan-implementation.json');
    });
});
