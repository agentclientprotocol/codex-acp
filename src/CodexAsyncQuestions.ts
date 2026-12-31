/**
 * Codex's `request_user_input_async` tool asks the user questions without waiting for them: it emits an
 * `agentMessage` item with `delivery: "async"` and `questions`, and the turn goes on. Codex clients answer with
 * an ordinary user message that wraps the answers in a reply envelope:
 *
 *     <send_user_message_question_reply>
 *     [{"answer":"Staging","question":"Which environment?","questionItemId":"[\"request_user_input_async\",\"call_1\",0]"}]
 *     </send_user_message_question_reply>
 *
 * The adapter keeps the form open until the user answers or the session closes.
 * An accepted answer steers the current turn or starts a new turn.
 * A dismissal only steers a running turn.
 * V2 replay shows the questions and answers in a completed tool call.
 *
 * The envelope follows Codex's `codex-rs/context-fragments/src/answered_question.rs`, and its parsing follows
 * `codex-rs/tui/src/async_question_reply.rs`.
 */
import * as acp from "@agentclientprotocol/sdk/unstable";
import {type AcpClientConnection, AcpV2Connection} from "./ACPSessionConnection";
import {FORM_ANSWERED_BY_PEER, SHARED_FORM_CANCELLATION_SIGNAL} from "./AcpResponseDelivery";
import type {ThreadItem, ToolRequestUserInputQuestion} from "./app-server/v2";
import {buildUserInputSchema, userInputAnswers, userInputAnswerText} from "./CodexElicitationHandler";
import type {SessionSteeringResponse, SessionSteerRequest} from "./AcpExtensions";
import {logger} from "./Logger";
import type {ToolFacts} from "./tool-calls/ToolFacts";
import {clientSupportsNotices, createSessionNotice} from "./SessionNotice";

const TOOL_NAME = "request_user_input_async";
const REPLY_START = "<send_user_message_question_reply>";
const REPLY_END = "</send_user_message_question_reply>";
// Codex bounds the model-authored parts of a reply, and falls back to plain text for a longer question id.
const MAX_REPLY_FIELD_LENGTH = 512;
const MAX_RECENT_SHARED_FORMS = 256;
const DECLINED_FORM_TEXT = "The user declined to answer this question.";
const CANCELED_FORM_TEXT = "The user cancelled the question form without answering.";

export type AsyncQuestionReply = {questionItemId: string, question: string, answer: string};

type AsyncQuestionMessage = ThreadItem & {type: "agentMessage"};

/** The id Codex clients give a question: the tool name, the id of the message that asked it, and its index. */
export function asyncQuestionItemId(messageId: string, index: number): string {
    return JSON.stringify([TOOL_NAME, messageId, index]);
}

/** The user message text that answers async questions. */
export function formatAsyncQuestionReply(replies: readonly AsyncQuestionReply[]): string {
    const bounded = replies.map(reply => ({
        ...reply,
        question: [...reply.question].slice(0, MAX_REPLY_FIELD_LENGTH).join("").replace(/[\r\n]/g, " "),
    }));
    if (bounded.some(reply => reply.questionItemId.length > MAX_REPLY_FIELD_LENGTH)) {
        return displayReplies(bounded);
    }
    // Codex writes the keys in this order.
    const body = bounded.map(({answer, question, questionItemId}) => ({answer, question, questionItemId}));
    return `${REPLY_START}\n${JSON.stringify(body)}\n${REPLY_END}`;
}

/**
 * The replies in a user message that is exactly one reply envelope with one reply or an array of them, or
 * `null`. Text around the envelope makes it an ordinary message.
 */
export function parseAsyncQuestionReply(text: string): AsyncQuestionReply[] | null {
    const trimmed = text.trim();
    if (!trimmed.startsWith(REPLY_START) || !trimmed.endsWith(REPLY_END)) return null;
    let body: unknown;
    try {
        body = JSON.parse(trimmed.slice(REPLY_START.length, trimmed.length - REPLY_END.length));
    } catch {
        return null;
    }
    const replies = Array.isArray(body) ? body : [body];
    if (replies.length === 0 || !replies.every(isReply)) return null;
    return replies.map(({questionItemId, question, answer}) => ({questionItemId, question, answer}));
}

/** A user message that answers async questions, as each question in a quote followed by its answer. */
export function renderAsyncQuestionReply(text: string): string | null {
    const replies = parseAsyncQuestionReply(text);
    return replies === null ? null : displayReplies(replies);
}

export function isAsyncQuestionReplyPrompt(prompt: acp.ContentBlock[]): boolean {
    return prompt.length === 1 && prompt[0]?.type === "text" && parseAsyncQuestionReply(prompt[0].text) !== null;
}

/** Restores an answer as a completed interaction. Other user input keeps its original representation. */
export function asyncQuestionReplyHistory(item: ThreadItem & {type: "userMessage"}): ToolFacts | null {
    if (item.content.length !== 1) return null;
    const input = item.content[0]!;
    if (input.type !== "text") return null;
    const replies = parseAsyncQuestionReply(input.text);
    if (replies === null) return null;
    return {
        toolCallId: `async-question-reply:${item.id}`,
        report: "start",
        name: TOOL_NAME,
        kind: "other",
        title: questionTitle(replies),
        status: "completed",
        input: {questions: replies.map(({questionItemId, question}) => ({questionItemId, question}))},
        opaqueResult: replies,
        result: [{type: "content", content: {type: "text", text: displayReplies(replies)}}],
    };
}

function questionTitle(questions: readonly {question: string}[]): string {
    const first = questions[0]?.question.trim() || "Codex question";
    return questions.length > 1 ? `${first} (+${questions.length - 1} more)` : first;
}

function displayReplies(replies: readonly AsyncQuestionReply[]): string {
    return replies.map(reply => `> ${reply.question}\n\n${reply.answer}`).join("\n\n");
}

function isReply(value: unknown): value is AsyncQuestionReply {
    if (typeof value !== "object" || value === null) return false;
    const reply = value as Record<string, unknown>;
    return typeof reply["questionItemId"] === "string"
        && typeof reply["question"] === "string"
        && typeof reply["answer"] === "string";
}

/** Sends input through the session's shared steering and turn-start queue. */
export interface AsyncQuestionSteering {
    executeOrQueueSteeringRequest(
        params: SessionSteerRequest, insertion?: undefined, signal?: AbortSignal,
    ): Promise<SessionSteeringResponse>;
}

/** Reaches the ACP client and Codex on behalf of the async questions of one session. */
export class AsyncQuestionClient {
    /**
     * @param sessionId The session that the questions belong to.
     * @param connection The connection to the ACP client.
     * @param clientCapabilities The capabilities that the ACP client declared.
     * @param steering Owns steering and the queue for starting turns.
     */
    constructor(
        private readonly sessionId: string,
        private readonly connection: AcpClientConnection,
        private readonly clientCapabilities: acp.ClientCapabilities | null,
        private readonly steering: AsyncQuestionSteering,
    ) {}

    /** Sends the elicitation without marking the session as waiting for the user. */
    createElicitation(request: acp.CreateElicitationRequest, signal: AbortSignal): Promise<acp.CreateElicitationResponse> {
        const v2 = AcpV2Connection.of(this.connection);
        return v2 !== null
            ? v2.createElicitation(request, {cancellationSignal: signal}, {userAction: false})
            : this.connection.request(acp.methods.client.elicitation.create, request, {cancellationSignal: signal});
    }

    /** Sends a reply through the shared queue. Only an accepted answer can start a turn. */
    async sendReply(text: string, startTurnWhenIdle: boolean, signal?: AbortSignal): Promise<void> {
        const response = await this.steering.executeOrQueueSteeringRequest({
            sessionId: this.sessionId,
            prompt: [{type: "text", text}],
            ...(startTurnWhenIdle ? {} : {_meta: {steering: {idleBehavior: "promptRequired"}}}),
        }, undefined, signal);
        if (response.outcome === "failed") throw new Error("Codex did not accept the answer");
    }

    /** Tells the user that an answer was not sent, if the client supports notices. */
    async reportDroppedAnswer(): Promise<void> {
        if (!clientSupportsNotices(this.clientCapabilities)) return;
        await this.connection.notify(acp.methods.client.session.update, {
            sessionId: this.sessionId,
            update: createSessionNotice(
                "warning",
                "Answer not sent",
                "The answer could not be sent. Send it as a new message to continue.",
            ),
        });
    }
}

type PendingForm = {
    controller: AbortController;
    questionIds: string[];
    answeredByPeer: boolean;
};

/** Keeps the session's async questions answerable between turns. */
export class AsyncQuestionElicitations {
    private readonly requests = new Map<string, PendingForm>();
    private readonly recentSharedForms = new Set<string>();

    constructor(
        private readonly sessionId: string,
        private readonly clientCapabilities: acp.ClientCapabilities | null,
        private readonly client: AsyncQuestionClient,
        private readonly shared = false,
    ) {}

    /** Cancels every open question, when the session closes or its app-server is gone. */
    dispose(): void {
        for (const request of this.requests.values()) request.controller.abort();
        this.requests.clear();
        this.recentSharedForms.clear();
    }

    /** Closes matching forms and reports whether the recorded reply answered a pending question. */
    closePeerAnsweredForms(item: ThreadItem & {type: "userMessage"}): boolean {
        if (this.requests.size === 0 || item.content.length !== 1) return false;
        const input = item.content[0];
        if (input?.type !== "text") return false;
        const replies = parseAsyncQuestionReply(input.text);
        if (replies === null) return false;
        const recorded = replies.filter(reply => reply.answer.trim());
        const resolvedQuestionIds = new Set(recorded.map(reply => reply.questionItemId));
        // Keep ordinary dismissal for the decline and cancellation text in the legacy envelope.
        const answeredQuestionIds = new Set(recorded.filter(({answer}) => {
            const text = answer.trim();
            return text !== DECLINED_FORM_TEXT && text !== CANCELED_FORM_TEXT;
        }).map(reply => reply.questionItemId));
        let closed = false;
        for (const [messageId, form] of this.requests) {
            if (!form.questionIds.some(id => resolvedQuestionIds.has(id))) continue;
            form.answeredByPeer = true;
            this.requests.delete(messageId);
            const answered = form.questionIds.some(id => answeredQuestionIds.has(id));
            form.controller.abort(answered ? FORM_ANSWERED_BY_PEER : undefined);
            closed = true;
        }
        return closed;
    }

    /** Opens the questions of a completed async message without waiting for an answer. */
    ask(message: AsyncQuestionMessage): void {
        if (this.requests.has(message.id) || this.recentSharedForms.has(message.id)) return;
        if (this.shared) {
            // Shared notifications can repeat after another client answered the form.
            this.recentSharedForms.add(message.id);
            if (this.recentSharedForms.size > MAX_RECENT_SHARED_FORMS) {
                const oldest = this.recentSharedForms.values().next();
                if (!oldest.done) this.recentSharedForms.delete(oldest.value);
            }
        }
        const questions = formQuestions(message);
        const pending: PendingForm = {
            controller: new AbortController(),
            questionIds: questions.map((_, index) => asyncQuestionItemId(message.id, index)),
            answeredByPeer: false,
        };
        this.requests.set(message.id, pending);
        const request: acp.CreateElicitationRequest & {[SHARED_FORM_CANCELLATION_SIGNAL]?: AbortSignal} = {
            sessionId: this.sessionId,
            mode: "form",
            message: questionTitle(questions),
            requestedSchema: {
                ...buildUserInputSchema(questions, this.clientCapabilities, false),
                description: "Codex keeps working while you answer. Your answer continues the conversation.",
            },
            _meta: {codex: {delivery: "async"}},
            ...(this.shared ? {[SHARED_FORM_CANCELLATION_SIGNAL]: pending.controller.signal} : {}),
        };
        void this.client.createElicitation(request, pending.controller.signal).then(
            response => this.answer(message, questions, response, pending)
                .catch(error => logger.error("Failed to deliver an async question answer", error)),
            error => logger.log("Async question closed without an answer", {sessionId: this.sessionId, error}),
        ).finally(() => {
            if (this.requests.get(message.id) === pending) this.requests.delete(message.id);
        });
    }

    private async answer(
        message: AsyncQuestionMessage,
        questions: readonly ToolRequestUserInputQuestion[],
        response: acp.CreateElicitationResponse,
        pending: PendingForm,
    ): Promise<void> {
        if (pending.answeredByPeer) return;
        const answers = userInputAnswers(response, questions, this.clientCapabilities);
        const replies = questions.flatMap((question, index): AsyncQuestionReply[] => {
            const answer = asyncQuestionAnswerText(response.action, answers[question.id]?.answers ?? []);
            return answer.length === 0 ? [] : [{
                questionItemId: pending.questionIds[index]!,
                question: question.question,
                answer,
            }];
        });
        if (replies.length === 0) return;
        if (this.requests.get(message.id) !== pending) {
            if (response.action === "accept") await this.client.reportDroppedAnswer();
            return;
        }
        try {
            await this.client.sendReply(
                formatAsyncQuestionReply(replies), response.action === "accept", this.shared ? pending.controller.signal : undefined,
            );
        } catch (error) {
            if (pending.answeredByPeer) return;
            logger.log("Async question answer was not delivered", {sessionId: this.sessionId, error});
            await this.client.reportDroppedAnswer();
        }
    }
}

function asyncQuestionAnswerText(action: acp.CreateElicitationResponse["action"], answers: readonly string[]): string {
    // Codex has no dismissal field in its reply envelope. Send the outcome as the answer text.
    switch (action) {
        case "accept":
            return userInputAnswerText(answers);
        case "decline":
            return DECLINED_FORM_TEXT;
        case "cancel":
            return CANCELED_FORM_TEXT;
        default:
            return "";
    }
}

function formQuestions(message: AsyncQuestionMessage): ToolRequestUserInputQuestion[] {
    return (message.questions ?? []).map((question, index) => {
        const options = question.options ?? [];
        return {
            id: `question_${index}`,
            header: "",
            question: question.title,
            // Codex always accepts an own answer.
            isOther: options.length > 0,
            isSecret: false,
            options: options.length > 0 ? options.map(label => ({label, description: ""})) : null,
        };
    });
}
