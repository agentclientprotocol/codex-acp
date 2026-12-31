import {afterEach, describe, expect, it, vi} from 'vitest';
import {RequestError} from '@agentclientprotocol/sdk/unstable';
import type * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type {ThreadItem} from '../../app-server/v2';
import {ELICITATION_RESOLUTION_META} from '../../AcpResponseDelivery';
import {asyncQuestionItemId, formatAsyncQuestionReply} from '../../CodexAsyncQuestions';
import {
    agentMessageDelta,
    codexResponse,
    connectSession,
    createThread,
    createTurn,
    cwd,
    dump,
    itemCompleted,
    itemStarted,
    type PromptSession,
    settle,
    stateUpdates,
    sessionId,
    turnCompleted,
    turnId,
    turnStarted,
    userMessageItem,
} from './v2-prompt-harness';

const questionItem: ThreadItem = {
    type: "agentMessage",
    id: "call-question",
    text: "Which environment?\n- Staging\n- Production\n\nAnything else?",
    phase: "final_answer",
    moderation: null,
    memoryCitation: null,
    fileEnvironment: null,
    delivery: "async",
    questions: [
        {title: "Which environment?", options: ["Staging", "Production"]},
        {title: "Anything else?", options: null},
    ],
};

type Answer = (request: acpV2.CreateElicitationRequest, signal: AbortSignal) => Promise<acpV2.CreateElicitationResponse>;

describe.each([1, 2] as const)('async Codex questions over ACP v%i', (protocolVersion) => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        vi.unstubAllEnvs();
    });

    async function connect(onElicitation: Answer, {openSession = true, steer = async () => ({turnId})} = {}) {
        const capabilities = {elicitation: {form: {}}};
        const client = await connectSession(protocolVersion, {
            openSession,
            clientCapabilities: capabilities,
            v1ClientCapabilities: {...capabilities, session: {notices: {}}},
            onElicitation,
        });
        closeClient = () => client.connection.close();
        const steers: unknown[] = [];
        client.setCodexResponse("turn/steer", async params => {
            steers.push({...(params as object), clientUserMessageId: "<id>"});
            return await steer();
        });
        return {client, steers};
    }

    /** Sends a prompt and lets Codex start its turn and ask the questions. */
    async function askDuringTurn(client: PromptSession) {
        const response = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        // A v1 prompt responds only when its turn ends.
        if (protocolVersion === 2) await response;
        client.emit(itemStarted(questionItem));
        client.emit(itemCompleted(questionItem));
    }

    async function finishTurn(client: PromptSession) {
        client.emit(turnCompleted());
        await client.promptRunFinished();
        await settle();
    }

    function elicitationRequests(client: PromptSession) {
        return client.transcript.flatMap(entry => "elicitationRequest" in entry ? [entry.elicitationRequest] : []);
    }

    function notices(client: PromptSession) {
        return client.transcript.flatMap(entry => "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "notice"
            ? [entry.sessionUpdate] : []);
    }

    it('asks the questions and steers the answers into the turn that asked them', async () => {
        const {client, steers} = await connect(async () => ({
            action: "accept",
            content: {question_0: "Staging", question_0_note: "but only for now", question_1: "Use the new API"},
        }));
        await askDuringTurn(client);
        await vi.waitFor(() => expect(steers).toHaveLength(1));
        await finishTurn(client);

        await expect(dump({
            elicitationRequests: elicitationRequests(client),
            steers,
            notices: notices(client),
        })).toMatchFileSnapshot(`data/async-questions-v${protocolVersion}-answered.json`);
    });

    it('identifies separate forms in the same turn by their questions', async () => {
        const {client} = await connect(async () => ({action: "accept", content: {}}));
        await askDuringTurn(client);
        const title = "Which branch should I use?";
        client.emit(itemCompleted({
            ...questionItem,
            id: "call-branch",
            text: title,
            questions: [{title, options: null}],
        }));

        await vi.waitFor(() => expect(elicitationRequests(client).map(request => request.message)).toEqual([
            "Which environment? (+1 more)",
            title,
        ]));
        await finishTurn(client);
    });

    async function resumeRunningTurn(client: PromptSession) {
        client.setCodexResponse("thread/resume", async () => ({
            ...(codexResponse("thread/resume") as Record<string, unknown>),
            thread: {...createThread(), status: {type: "active", activeFlags: []}},
        }));
        await client.request("session/resume", {sessionId, cwd});
    }

    it('sends a form for a new async question after resuming a running turn', async () => {
        const {client, steers} = await connect(async () => ({action: "decline"}));
        await askDuringTurn(client);
        await vi.waitFor(() => expect(steers).toHaveLength(1));

        await resumeRunningTurn(client);
        client.emit(itemCompleted({...questionItem, id: "question-after-resume"}));

        await vi.waitFor(() => expect(steers).toHaveLength(2));
        expect(elicitationRequests(client)).toHaveLength(2);
        expect(steers[1]).toMatchObject({input: [{text: expect.stringContaining("question-after-resume")}]});
        client.emit(turnCompleted());
        await client.waitForNotifications();
    });

    it.each([
        {origin: "peer", sharedTurn: "external-turn"},
        {origin: "IDE", sharedTurn: turnId},
    ] as const)('closes only the answered form when a peer replies in a shared turn started by the $origin', async ({origin, sharedTurn}) => {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const pending: Array<{
            signal: AbortSignal,
            answer: (response: acpV2.CreateElicitationResponse) => void,
        }> = [];
        const {client, steers} = await connect((_, signal) => new Promise(answer => {
            pending.push({signal, answer});
        }), {steer: async () => ({turnId: sharedTurn})});
        const independentQuestion = {...questionItem, id: "independent-question"};
        const peerAnswer = {...userMessageItem(origin === "IDE" ? null : "peer-message", formatAsyncQuestionReply([{
            questionItemId: asyncQuestionItemId(questionItem.id, 0),
            question: "Which environment?",
            answer: "Production",
        }])), id: "item-peer-answer"};

        // A native client can omit clientId even when an IDE prompt owns the turn.
        if (origin === "IDE") {
            await askDuringTurn(client);
        } else {
            client.emit(turnStarted(sharedTurn));
            client.emit(itemCompleted(questionItem, sharedTurn));
        }
        client.emit(itemCompleted(independentQuestion, sharedTurn));
        await vi.waitFor(() => expect(pending).toHaveLength(2));
        const [firstFormId] = client.wireMessages.flatMap(frame =>
            "method" in frame && frame.method === "elicitation/create" && "id" in frame ? [frame.id] : []);

        client.emit(itemStarted(peerAnswer, sharedTurn));
        await client.waitForNotifications();
        expect(pending[0]!.signal.aborted).toBe(false);

        const beforeReply = client.wireMessages.length;
        client.emit(itemCompleted(peerAnswer, sharedTurn));
        await vi.waitFor(() => expect(pending[0]!.signal.aborted).toBe(true));
        expect(pending[1]!.signal.aborted).toBe(false);

        // A delayed response or repeated notification must not answer or reopen a resolved form.
        pending[0]!.answer({action: "accept", content: {question_0: "Staging"}});
        client.emit(itemCompleted(peerAnswer, sharedTurn));
        client.emit(itemCompleted(questionItem, sharedTurn));
        await client.waitForNotifications();
        await settle();
        expect(elicitationRequests(client)).toHaveLength(2);
        expect(elicitationRequests(client).map(request => request._meta)).toEqual([
            {codex: {delivery: "async"}}, {codex: {delivery: "async"}},
        ]);
        expect(formCancelParams(client)).toEqual([{
            requestId: firstFormId,
            _meta: {[ELICITATION_RESOLUTION_META]: {outcome: "answered"}},
        }]);
        const replyNotifications = client.wireMessages.slice(beforeReply).flatMap(frame =>
            "method" in frame && !("id" in frame) ? [frame.method] : []);
        expect(new Set(replyNotifications)).toEqual(new Set(["$/cancel_request", "session/update"]));
        const answerText = "> Which environment?\n\nProduction";
        const userMessages = client.scopedUpdates.filter(({update}) => update.sessionUpdate === "user_message_chunk");
        if (protocolVersion === 1) {
            expect(userMessages).toEqual([{sessionId, update: expect.objectContaining({
                sessionUpdate: "user_message_chunk",
                messageId: peerAnswer.id,
                content: {type: "text", text: answerText},
            })}]);
        } else {
            expect(userMessages).toEqual(origin === "IDE" ? [{sessionId, update: expect.objectContaining({
                sessionUpdate: "user_message_chunk",
                messageId: client.turnStartParams[0]!["clientUserMessageId"],
                content: {type: "text", text: "Hello"},
            })}] : []);
            const answerToolCallId = `async-question-reply:${peerAnswer.id}`;
            const answerUpdates = client.scopedUpdates.filter(({update}) =>
                update.sessionUpdate === "tool_call_update" && update.toolCallId === answerToolCallId);
            expect(answerUpdates).toEqual([{sessionId, update: expect.objectContaining({
                sessionUpdate: "tool_call_update",
                toolCallId: answerToolCallId,
                status: "completed",
                content: [{type: "content", content: {type: "text", text: answerText}}],
            })}]);
        }
        expect(steers).toEqual([]);
        expect(client.turnStartParams).toHaveLength(origin === "IDE" ? 1 : 0);

        pending[1]!.answer({action: "accept", content: {question_0: "Staging"}});
        await vi.waitFor(() => expect(steers).toHaveLength(1));
        expect(steers[0]).toMatchObject({
            threadId: sessionId,
            expectedTurnId: sharedTurn,
            input: [{text: expect.stringContaining(independentQuestion.id)}],
        });
        client.emit(turnCompleted(sharedTurn));
        await client.waitForNotifications();
    });

    function formCancelParams(client: PromptSession) {
        return client.wireMessages.flatMap(frame => "method" in frame && frame.method === "$/cancel_request" && !("id" in frame)
            ? [frame.params] : []);
    }

    it.each([
        "The user declined to answer this question.",
        "The user cancelled the question form without answering.",
    ])('withdraws a recorded dismissal and a session close without answer metadata: %s', async answer => {
        vi.stubEnv("CODEX_ACP_SHARED_SOCKET", "/tmp/shared-codex-test.sock");
        const forms: AbortSignal[] = [];
        const {client, steers} = await connect((_, signal) => new Promise(resolve => {
            forms.push(signal);
            signal.addEventListener("abort", () => resolve({action: "cancel"}), {once: true});
        }));
        await askDuringTurn(client);
        client.emit(itemCompleted({...questionItem, id: "independent-question"}));
        await vi.waitFor(() => expect(forms).toHaveLength(2));
        const [matched, other] = forms;
        const [firstRequestId, secondRequestId] = client.wireMessages.flatMap(frame =>
            "method" in frame && frame.method === "elicitation/create" && "id" in frame ? [frame.id] : []);
        const peerAnswer = userMessageItem(null, formatAsyncQuestionReply([{
            questionItemId: asyncQuestionItemId(questionItem.id, 0), question: "Which environment?", answer,
        }]));
        client.emit(itemCompleted(peerAnswer));
        await vi.waitFor(() => expect(matched?.aborted).toBe(true));
        expect(other?.aborted).toBe(false);

        client.emit(itemCompleted(peerAnswer));
        await finishTurn(client);
        await client.request("session/close", {sessionId});
        await vi.waitFor(() => expect(other?.aborted).toBe(true));
        expect(formCancelParams(client)).toEqual([{requestId: firstRequestId}, {requestId: secondRequestId}]);
        expect(steers).toEqual([]);
    });

    it.each([
        {action: "accept", content: {question_0: "Staging"}},
        {action: "decline"},
        {action: "cancel"},
    ] as const)('steers the $action reply after resuming without turn/started', async response => {
        const {client, steers} = await connect(async () => response, {openSession: false});
        await resumeRunningTurn(client);
        client.emit(itemCompleted(questionItem));

        await vi.waitFor(() => expect(steers).toHaveLength(1));
        expect(steers[0]).toMatchObject({threadId: sessionId, expectedTurnId: turnId});
        expect(client.turnStartParams).toHaveLength(0);
        client.emit(turnCompleted());
        await client.waitForNotifications();
    });

    it.each([{action: "decline"}, {action: "cancel"}] as const)('sends the $action result to Codex before the turn completes', async response => {
        const {action} = response;
        const {client, steers} = await connect(async () => response);
        await askDuringTurn(client);
        await vi.waitFor(() => expect(steers).toHaveLength(1));
        await finishTurn(client);

        await expect(dump({steers, interrupts: client.turnInterruptCalls(), notices: notices(client)}))
            .toMatchFileSnapshot(`data/async-questions-v${protocolVersion}-${action}.json`);
    });

    it.each([{action: "decline"}, {action: "cancel"}] as const)('does not start a turn for a late $action result', async response => {
        let answer!: (response: acpV2.CreateElicitationResponse) => void;
        const {client, steers} = await connect(() => new Promise(resolve => { answer = resolve; }));
        await askDuringTurn(client);
        await vi.waitFor(() => expect(elicitationRequests(client)).toHaveLength(1));
        await finishTurn(client);
        answer(response);
        await settle();

        expect(client.turnStartParams).toHaveLength(1);
        expect(steers).toEqual([]);
        expect(client.turnInterruptCalls()).toEqual([]);
        expect(notices(client)).toEqual([]);
    });

    it('keeps the form open after completion and starts one turn for its answer', async () => {
        let answer!: (response: acpV2.CreateElicitationResponse) => void;
        let signal!: AbortSignal;
        const {client, steers} = await connect((_, pending) => {
            signal = pending;
            return new Promise(resolve => { answer = resolve; });
        });
        await askDuringTurn(client);
        await vi.waitFor(() => expect(elicitationRequests(client)).toHaveLength(1));
        await finishTurn(client);
        expect(signal.aborted).toBe(false);
        const promptResponseCount = client.transcript.filter(entry => "promptResponse" in entry).length;
        answer({action: "accept", content: {question_1: "After completion"}});
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(2));
        const params = client.turnStartParams[1]!;
        client.emit(turnStarted("turn-2"));
        client.emit(itemCompleted(userMessageItem(params["clientUserMessageId"] as string), "turn-2"));
        client.emit(agentMessageDelta("The follow-up answer", "turn-2"));
        client.emit(turnCompleted("turn-2"));
        await client.promptRunFinished(1);
        await settle();
        expect(steers).toEqual([]);
        expect(notices(client)).toEqual([]);
        expect(client.transcript.filter(entry => "promptResponse" in entry)).toHaveLength(promptResponseCount);
        expect(client.transcript).toContainEqual({sessionUpdate: expect.objectContaining({
            sessionUpdate: "agent_message_chunk", content: {type: "text", text: "The follow-up answer"},
        })});
        if (protocolVersion === 2) {
            const users = client.transcript.filter(entry => "sessionUpdate" in entry
                && entry.sessionUpdate.sessionUpdate === "user_message_chunk");
            expect(users).toHaveLength(1);
        }
        await expect(dump({input: params["input"], states: stateUpdates(client.transcript)}))
            .toMatchFileSnapshot(`data/async-questions-v${protocolVersion}-continued.json`);
    });

    it.each([
        {action: "accept", content: {question_1: "Too late"}},
        {action: "decline"},
        {action: "cancel"},
    ] satisfies acpV2.CreateElicitationResponse[])('drops a stale $action result when its session closes', async response => {
        let cancelled = false;
        const {client, steers} = await connect((_, signal) => new Promise(resolve => {
            signal.addEventListener("abort", () => {
                cancelled = true;
                resolve(response);
            });
        }));
        await askDuringTurn(client);
        await vi.waitFor(() => expect(elicitationRequests(client)).toHaveLength(1));
        await finishTurn(client);
        await client.agent.closeSession({sessionId});
        await vi.waitFor(() => expect(cancelled).toBe(true));
        await settle();
        expect(steers).toEqual([]);
        expect(client.turnStartParams).toHaveLength(1);
        expect(notices(client)).toEqual([]);
    });

    it('reports a rejected continuation and releases the next prompt', async () => {
        let answer!: (response: acpV2.CreateElicitationResponse) => void;
        const {client} = await connect(() => new Promise(resolve => { answer = resolve; }));
        await askDuringTurn(client);
        await vi.waitFor(() => expect(elicitationRequests(client)).toHaveLength(1));
        await finishTurn(client);
        client.setTurnStart(async () => { throw RequestError.internalError(undefined, "Cannot start turn"); });
        answer({action: "accept", content: {question_1: "After completion"}});
        await vi.waitFor(() => expect(notices(client)).toHaveLength(1));
        await client.promptRunFinished(1);
        await expect(dump(notices(client))).toMatchFileSnapshot(`data/async-questions-v${protocolVersion}-rejected.json`);

        client.setTurnStart(async () => ({turn: createTurn("inProgress", "turn-3")}));
        const response = client.sendPrompt([{type: "text", text: "Try again"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(3));
        const params = client.turnStartParams[2]!;
        client.emit(turnStarted("turn-3"));
        client.emit(itemCompleted(userMessageItem(params["clientUserMessageId"] as string), "turn-3"));
        client.emit(turnCompleted("turn-3"));
        await response;
        await client.promptRunFinished(2);
    });

    it('reports an answer that Codex rejects while its turn still runs', async () => {
        const {client, steers} = await connect(
            async () => ({action: "accept", content: {question_1: "Rejected"}}),
            {steer: async () => { throw new Error("Invalid answer"); }},
        );
        await askDuringTurn(client);
        await vi.waitFor(() => expect(notices(client)).toHaveLength(1));
        await finishTurn(client);
        expect(steers).toHaveLength(1);
        await expect(dump(notices(client))).toMatchFileSnapshot(`data/async-questions-v${protocolVersion}-rejected.json`);
    });

    if (protocolVersion === 2) {
        it('keeps valid answers when another property contains unsupported JSON', async () => {
            const {client, steers} = await connect(async () => ({action: "accept",
                content: {question_0: {unexpected: true}, question_0_note: [false], question_1: "Use the new API"}}));
            await askDuringTurn(client);
            await vi.waitFor(() => expect(steers).toHaveLength(1));
            await finishTurn(client);
            const input = (steers[0] as {input: Array<{text: string}>}).input[0]!.text;
            expect(input).toContain("Use the new API");
            expect(input).not.toContain("unexpected");
            expect(input).not.toContain("[object Object]");
            expect(input).not.toContain("false");
        });

        it('keeps the session running while the questions are open', async () => {
            const {client} = await connect((_, signal) => new Promise(resolve => {
                signal.addEventListener("abort", () => resolve({action: "cancel"}));
            }));
            await askDuringTurn(client);
            await vi.waitFor(() => expect(elicitationRequests(client)).toHaveLength(1));
            await settle();
            await finishTurn(client);

            expect(stateUpdates(client.transcript).map(update => update.state)).not.toContain("requires_action");
        });
    }
});
