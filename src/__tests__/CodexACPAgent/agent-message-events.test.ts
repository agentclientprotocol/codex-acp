import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerNotification } from "../../app-server";
import type { ThreadItem } from "../../app-server/v2";
import { ClientCapabilities } from "../../tool-calls/ClientCapabilities";
import type { SessionState } from "../../CodexAcpServer";
import { AgentMode } from "../../AgentMode";
import {
    createCodexMockTestFixture,
    createTestSessionState,
    setupPromptAndSendNotifications,
    type CodexMockTestFixture
} from "../acp-test-utils";
import { createTurn } from "./v2-prompt-harness";

describe("CodexEventHandler - agent message events", () => {
    let mockFixture: CodexMockTestFixture;
    const sessionId = "test-session-id";

    beforeEach(() => {
        mockFixture = createCodexMockTestFixture();
        vi.clearAllMocks();
    });

    const sessionState: SessionState = createTestSessionState({
        sessionId,
        currentModelId: "model-id[effort]",
        agentMode: AgentMode.DEFAULT_AGENT_MODE
    });

    it("includes Codex message phase metadata on streamed agent message chunks", async () => {
        const notifications: ServerNotification[] = [
            {
                method: "item/started",
                params: {
                    threadId: sessionId,
                    turnId: "turn-1",
                    startedAtMs: 0,
                    item: {
                        type: "agentMessage",
                        id: "commentary-message",
                        text: "",
                        phase: "commentary",
                        moderation: null,
                        memoryCitation: null,
                        delivery: null,
                        questions: null,
                    },
                },
            },
            {
                method: "item/agentMessage/delta",
                params: {
                    threadId: sessionId,
                    turnId: "turn-1",
                    itemId: "commentary-message",
                    delta: "Checking the relevant event mapping.",
                },
            },
            {
                method: "item/started",
                params: {
                    threadId: sessionId,
                    turnId: "turn-1",
                    startedAtMs: 10,
                    item: {
                        type: "agentMessage",
                        id: "final-message",
                        text: "",
                        phase: "final_answer",
                        moderation: null,
                        memoryCitation: null,
                        delivery: null,
                        questions: null,
                    },
                },
            },
            {
                method: "item/agentMessage/delta",
                params: {
                    threadId: sessionId,
                    turnId: "turn-1",
                    itemId: "final-message",
                    delta: "Yes, here is the answer.",
                },
            },
        ];

        await setupPromptAndSendNotifications(mockFixture, sessionId, sessionState, notifications);

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot(
            "data/agent-message-phases.json"
        );
    });

    it("renders streamed Codex file citations as Markdown file links", async () => {
        const delta = (text: string): ServerNotification => ({
            method: "item/agentMessage/delta",
            params: {threadId: sessionId, turnId: "turn-1", itemId: "final-message", delta: text},
        });
        const notifications: ServerNotification[] = [
            delta("The minimum length is 12.\n\n:codex-file"),
            delta("-citation{path=\"docs/policy.txt\" pur"),
            delta("pose=\"source\"} and "),
            delta(":codex-file-citation{path=\"/abs/notes.md:4\"}"),
            delta(". Literal `:codex-file-citation{path=\"x\"}` stays; an unfinished one is sent at the end: :codex-fi"),
            {
                method: "item/completed",
                params: {
                    threadId: sessionId,
                    turnId: "turn-1",
                    completedAtMs: 10,
                    item: {
                        type: "agentMessage",
                        id: "final-message",
                        text: "",
                        phase: "final_answer",
                        moderation: null,
                        memoryCitation: null,
                        delivery: null,
                        questions: null,
                    },
                },
            },
        ];

        await setupPromptAndSendNotifications(mockFixture, sessionId, sessionState, notifications);

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot(
            "data/agent-message-file-citations.json"
        );
    });

    it("drops a streamed Codex App heartbeat block at the end of the answer", async () => {
        const delta = (text: string): ServerNotification => ({
            method: "item/agentMessage/delta",
            params: {threadId: sessionId, turnId: "turn-1", itemId: "final-message", delta: text},
        });
        const notifications: ServerNotification[] = [
            delta("Nothing new in :codex-file-citation{path=\"tickets.md\"}.\n\n<heart"),
            delta("beat>\n<automation_id>daily-work-monitor</automation_id>\n<decision>NOT"),
            delta("IFY</decision>\n<message>Today's monitor is complete.</message>\n</heartbeat>"),
            {
                method: "item/completed",
                params: {
                    threadId: sessionId,
                    turnId: "turn-1",
                    completedAtMs: 10,
                    item: {
                        type: "agentMessage",
                        id: "final-message",
                        text: "",
                        phase: "final_answer",
                        moderation: null,
                        memoryCitation: null,
                        delivery: null,
                        questions: null,
                    },
                },
            },
        ];

        await setupPromptAndSendNotifications(mockFixture, sessionId, sessionState, notifications);

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot(
            "data/agent-message-heartbeat.json"
        );
    });

    it("sends an agent message that arrives whole, without deltas", async () => {
        const item = {
            type: "agentMessage" as const,
            id: "call-question",
            text: "Which environment? See :codex-file-citation{path=\"docs/envs.md\"}\n- Staging\n- Production",
            phase: "final_answer" as const,
            moderation: null,
            memoryCitation: null,
            delivery: "async" as const,
            questions: [{title: "Which environment? See :codex-file-citation{path=\"docs/envs.md\"}", options: ["Staging", "Production"]}],
        };
        const notifications: ServerNotification[] = [
            {method: "item/started", params: {threadId: sessionId, turnId: "turn-1", startedAtMs: 0, item}},
            {method: "item/completed", params: {threadId: sessionId, turnId: "turn-1", completedAtMs: 0, item}},
        ];

        await setupPromptAndSendNotifications(mockFixture, sessionId, sessionState, notifications);

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot(
            "data/agent-message-without-deltas.json"
        );
    });

    describe("message end", () => {
        const at = {threadId: sessionId, turnId: "turn-1"};
        const message = (id: string): ThreadItem => ({
            type: "agentMessage", id, text: "", phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null,
        });
        const reasoning = (id: string): ThreadItem => ({type: "reasoning", id, summary: [], content: []});
        const steered: ThreadItem = {type: "userMessage", id: "steered", clientId: null, content: []};
        const asyncQuestion: ThreadItem = {
            type: "agentMessage", id: "question", text: "Which one?", phase: null, moderation: null, memoryCitation: null, delivery: "async", questions: [],
        };
        const started = (item: ThreadItem): ServerNotification => ({method: "item/started", params: {...at, startedAtMs: 0, item}});
        const completed = (item: ThreadItem): ServerNotification => ({method: "item/completed", params: {...at, completedAtMs: 0, item}});
        const text = (itemId: string): ServerNotification => ({method: "item/agentMessage/delta", params: {...at, itemId, delta: itemId}});
        const thought = (itemId: string): ServerNotification => ({
            method: "item/reasoning/summaryTextDelta", params: {...at, itemId, summaryIndex: 0, delta: itemId},
        });
        const retry: ServerNotification = {
            method: "error",
            params: {...at, willRetry: true, error: {message: "Reconnecting... 1/5", codexErrorInfo: null, additionalDetails: null, misalignment: null}},
        };

        /** The message updates of a client that declares `capabilities`, as `<messageId>` and `<messageId> <end>`. */
        async function messageUpdates(notifications: ServerNotification[], capabilities = ["messageEnd"]): Promise<string[]> {
            const state = createTestSessionState({
                sessionId,
                currentTurnId: "turn-1",
                clientCapabilities: ClientCapabilities.from({_meta: {jetbrains: {air: {version: 1, capabilities}}}}),
            });
            await setupPromptAndSendNotifications(mockFixture, sessionId, state, notifications);
            return mockFixture.getAcpConnectionEvents([]).flatMap(({args: [params]}) => {
                const {sessionUpdate, messageId, content, _meta} = params.update;
                if (sessionUpdate !== "agent_message_chunk" && sessionUpdate !== "agent_thought_chunk" || !messageId) return [];
                const end = _meta?.jetbrains?.air?.messageEnd;
                expect(content).toEqual({type: "text", text: end ? "" : messageId});
                return [`${messageId.startsWith("thought") === (sessionUpdate === "agent_thought_chunk") ? "" : "wrong kind: "}${messageId}${end ? ` ${end}` : ""}`];
            });
        }

        it.each<[string, ServerNotification[], string[]]>([
            ["a message and a thought that Codex completes",
                [thought("thought-1"), completed(reasoning("thought-1")), text("message-1"), completed(message("message-1"))],
                ["thought-1", "thought-1 completed", "message-1", "message-1 completed"]],
            ["a message that a steered message interrupts",
                [text("message-1"), started(steered), completed(steered), started(message("message-2")), text("message-2"), completed(message("message-2"))],
                ["message-1", "message-1 dropped", "message-2", "message-2 completed"]],
            ["a thought that a steered message interrupts",
                [thought("thought-1"), started(steered), thought("thought-2")],
                ["thought-1", "thought-1 dropped", "thought-2"]],
            ["a message of a request that Codex sends again",
                [text("message-1"), retry, text("message-2")],
                ["message-1", "message-1 dropped", "message-2"]],
            ["a message that another one replaces without a word",
                [text("message-1"), started(reasoning("thought-2")), thought("thought-2")],
                ["message-1", "message-1 dropped", "thought-2"]],
        ])("tells a client that declares messageEnd of %s", async (_label, notifications, expected) => {
            expect(await messageUpdates(notifications)).toEqual(expected);
        });

        it.each<[string, ServerNotification[]]>([
            ["a tool call starts", [started({
                type: "webSearch", id: "search", query: "", action: null, results: null,
            }), text("message-1"), completed(message("message-1"))]],
            ["an async question starts", [started(asyncQuestion), text("message-1"), completed(message("message-1"))]],
        ])("does not take a message for dropped when %s while it streams", async (_label, notifications) => {
            expect(await messageUpdates([text("message-1"), ...notifications]))
                .toEqual(["message-1", "message-1", "message-1 completed"]);
        });

        it("says nothing of a message that the turn leaves unfinished", async () => {
            expect(await messageUpdates([
                text("message-1"),
                {method: "turn/completed", params: {threadId: sessionId, turn: createTurn("interrupted", "turn-1")}},
                started(steered),
            ])).toEqual(["message-1"]);
        });

        it("sends nothing more to a client that does not declare messageEnd", async () => {
            expect(await messageUpdates([text("message-1"), started(steered), text("message-2"), completed(message("message-2"))], ["sessionFailure"]))
                .toEqual(["message-1", "message-2"]);
        });
    });
});
