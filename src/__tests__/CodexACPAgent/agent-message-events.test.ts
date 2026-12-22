import { CodexEventHandler } from "../../CodexEventHandler";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerNotification } from "../../app-server";
import type { SessionState } from "../../CodexAcpServer";
import { AgentMode } from "../../AgentMode";
import {
    createCodexMockTestFixture,
    createTestSessionState,
    setupPromptAndSendNotifications,
    type CodexMockTestFixture
} from "../acp-test-utils";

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

    it("rejects only the prompt whose notification failed", async () => {
        const agent = mockFixture.getCodexAcpAgent();
        const app = mockFixture.getCodexAppServerClient();
        const turn = { id: "turn-id", items: [], status: "inProgress" as const, error: null };
        vi.spyOn(agent, "getSessionState").mockReturnValue(createTestSessionState({ sessionId }));
        app.turnStart = vi.fn().mockResolvedValue({ turn });
        app.awaitTurnCompleted = vi.fn().mockImplementation(async () => {
            mockFixture.sendServerNotification({
                method: "item/agentMessage/delta",
                params: { threadId: sessionId, turnId: turn.id, itemId: "message", delta: "text" },
            });
            return { threadId: sessionId, turn: { ...turn, status: "completed" } };
        });
        using handler = vi.spyOn(CodexEventHandler.prototype, "handleNotification").mockRejectedValueOnce(new Error("mapping failed"));
        const prompt = () => agent.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
        await expect(prompt()).rejects.toThrow("Some Codex updates were lost");
        await expect(prompt()).resolves.toMatchObject({ stopReason: "end_turn" });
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
});
