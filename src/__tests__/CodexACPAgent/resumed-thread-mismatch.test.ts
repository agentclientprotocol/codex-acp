import {afterEach, describe, expect, it, vi} from "vitest";
import {
    codexResponse, connectSession, createThread, cwd, runTurn, sessionId, turnId, userMessageItem, type PromptSession,
} from "./v2-prompt-harness";
import {expectConformingV2SessionUpdates} from "./v2-session-update-guard";

const otherId = "thread-2";
const refused = {code: -32600, message: expect.stringContaining("Codex opened a different thread")};

/** Codex answers `thread/resume` with the thread `id`, whatever the request asked for. */
const resumes = (id: string) => async () => ({
    ...codexResponse("thread/resume") as object,
    thread: {...createThread(), id, historyMode: "paginated"},
    itemsBackwardsCursor: "item:last",
});

describe("a session whose resume opens another thread", () => {
    let h: PromptSession;
    afterEach(() => {
        h?.connection.close();
        expectConformingV2SessionUpdates();
    });

    async function connect(protocolVersion: 1 | 2, openSession: boolean) {
        h = await connectSession(protocolVersion, {openSession});
        h.setCodexResponse("thread/items/list", async () => ({
            data: [{item: userMessageItem(null), turnId: "old", startedAtMs: 0, completedAtMs: 1}],
            nextCursor: null, backwardsCursor: null,
        }));
    }
    const open = (method: string, id: string, params: object = {}) =>
        h.request(method, {sessionId: id, cwd, mcpServers: [], ...params});
    const unsubscribed = () => h.backend.mock.calls
        .filter(([method]: [string]) => method === "thread/unsubscribe")
        .map(([, params]: [string, unknown]) => params);

    it.each([
        [1, "session/load", {}],
        [1, "session/resume", {}],
        [2, "session/resume", {}],
        [2, "session/resume", {replayFrom: {type: "start"}}],
    ] as const)("is refused before any update, and opens once Codex answers with its thread (v%s, %s, %j)", async (protocolVersion, method, params) => {
        await connect(protocolVersion, false);
        h.setCodexResponse("thread/resume", resumes(otherId));
        const start = h.wireMessages.length;

        await expect(open(method, sessionId, params)).rejects.toMatchObject(refused);
        await h.waitForNotifications();

        const answers = h.wireMessages.slice(start).filter(message => !("method" in message) || message.method === "session/update");
        expect(answers).toEqual([expect.objectContaining({error: expect.objectContaining(refused)})]);
        expect(unsubscribed()).toEqual([{threadId: otherId}]);
        await expect(h.sendPrompt([{type: "text", text: "Hello"}])).rejects.toBeDefined();
        expect(h.turnStartParams).toEqual([]);

        h.setCodexResponse("thread/resume", resumes(sessionId));
        await open(method, sessionId, params);
        await runTurn(h, turnId);
        expect(unsubscribed()).toEqual([{threadId: otherId}]);
    });

    it.each([[1, "session/load"], [2, "session/resume"]] as const)("leaves the open session of that thread alone (v%s)", async (protocolVersion, method) => {
        await connect(protocolVersion, true);
        h.setCodexResponse("thread/resume", resumes(sessionId));

        await expect(open(method, otherId)).rejects.toMatchObject(refused);

        expect(unsubscribed()).toEqual([]);
        await runTurn(h, turnId);
    });

    it("leaves a subagent thread of an open session alone", async () => {
        await connect(1, true);
        vi.spyOn(h.agent["codexAcpClient"], "isSubagentThread").mockImplementation(id => id === "child");
        h.setCodexResponse("thread/resume", resumes("child"));

        await expect(open("session/load", otherId)).rejects.toMatchObject(refused);

        expect(unsubscribed()).toEqual([]);
    });

    it("keeps a session that was already open", async () => {
        await connect(1, true);
        h.setCodexResponse("thread/resume", resumes(otherId));

        await expect(open("session/load", sessionId)).rejects.toMatchObject(refused);

        expect(unsubscribed()).toEqual([{threadId: otherId}]);
        await runTurn(h, turnId);
    });

    it("subscribes the session again when a reload opens another thread", async () => {
        await connect(1, true);
        h.setCodexResponse("thread/read", async () => ({thread: {...createThread(), path: "/workspace/rollout.jsonl"}}));
        const resume = vi.fn(resumes(sessionId)).mockImplementationOnce(resumes(otherId));
        h.setCodexResponse("thread/resume", resume);

        await expect(open("session/load", sessionId, {mcpServers: [{type: "http", name: "docs", url: "https://docs.example", headers: []}]}))
            .rejects.toMatchObject(refused);

        expect(unsubscribed()).toEqual([{threadId: sessionId}, {threadId: otherId}]);
        expect(resume).toHaveBeenCalledTimes(2);
        await runTurn(h, turnId);
    });
});
