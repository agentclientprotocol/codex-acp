import {afterEach, describe, expect, it, vi} from "vitest";
import {
    codexResponse, connectSession, createThread, cwd, itemCompleted, runTurn, sessionId, turnId, userMessageItem, type PromptSession,
} from "./v2-prompt-harness";
import {deferred} from "../acp-test-utils";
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
    const requests = (method: string) => h.backend.mock.calls
        .filter(([called]: [string]) => called === method).map(([, params]: [string, unknown]) => params);
    const unsubscribed = () => requests("thread/unsubscribe");
    const spawnSubagent = async (id: string) => {
        h.emit(itemCompleted({
            type: "subAgentActivity", id: "spawn", agentThreadId: id, agentPath: "/root/scout", kind: "started",
        } as never));
        await h.waitForNotifications();
    };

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
        await spawnSubagent("child");
        h.setCodexResponse("thread/resume", resumes("child"));

        await expect(open("session/load", otherId)).rejects.toMatchObject(refused);
        expect(unsubscribed()).toEqual([]);

        // Closing the session ends its claim on the subagent thread.
        await h.request("session/close", {sessionId});
        await expect(open("session/load", otherId)).rejects.toMatchObject(refused);
        expect(unsubscribed()).toEqual([{threadId: sessionId}, {threadId: "child"}]);
    });

    it.each(["session/new", "session/fork"])("releases the thread of a session from %s that is closed", async method => {
        await connect(1, true);
        h.setCodexResponse("thread/fork", async () => ({
            ...codexResponse("thread/start") as object, thread: {...createThread(), id: "fork-id"},
        }));
        const closedId = method === "session/new" ? sessionId : (await h.request(method, {sessionId, cwd, mcpServers: []})).sessionId;
        await h.request("session/close", {sessionId: closedId});
        h.setCodexResponse("thread/resume", resumes(closedId));
        const start = h.wireMessages.length;

        await expect(open("session/load", otherId)).rejects.toMatchObject(refused);

        expect(h.wireMessages.slice(start).filter(message => "method" in message && message.method === "session/update")).toEqual([]);
        expect(unsubscribed()).toEqual([{threadId: closedId}, {threadId: closedId}]);
        await open("session/load", closedId);
    });

    it.each(["succeeds", "fails", "is closed before failing"])("leaves the thread to a load of it that is still running and %s", async outcome => {
        await connect(1, false);
        const answer = deferred<unknown>();
        h.setCodexResponse("thread/resume", async params =>
            (params as {threadId: string}).threadId === sessionId ? answer.promise : resumes(sessionId)());
        h.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: [{processId: "1"}], nextCursor: null}));
        h.setCodexResponse("thread/backgroundTerminals/terminate", async () => ({terminated: true}));
        const owner = open("session/load", sessionId);
        owner.catch(() => {});
        await vi.waitFor(() => expect(requests("thread/resume")).toHaveLength(1));
        const closed = outcome === "is closed before failing" ? [{threadId: sessionId}] : [];
        if (closed.length) await h.request("session/close", {sessionId});
        const terminated = requests("thread/backgroundTerminals/terminate");

        await expect(open("session/load", otherId)).rejects.toMatchObject(refused);
        expect(unsubscribed()).toEqual(closed);

        if (outcome === "succeeds") {
            answer.resolve(await resumes(sessionId)());
            await owner;
            expect(unsubscribed()).toEqual([]);
            await runTurn(h, turnId);
        } else {
            answer.reject(new Error("Unavailable"));
            await expect(owner).rejects.toBeDefined();
            expect(unsubscribed()).toEqual([...closed, {threadId: sessionId}]);
            expect(requests("thread/backgroundTerminals/terminate")).toEqual(terminated);
        }
    });

    it("does not stop the background terminals of the other thread", async () => {
        await connect(1, false);
        h.setCodexResponse("thread/resume", resumes(otherId));
        h.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: [{processId: "1"}], nextCursor: null}));

        await expect(open("session/load", sessionId)).rejects.toMatchObject(refused);

        expect(requests("thread/backgroundTerminals/terminate")).toEqual([]);
        expect(unsubscribed()).toEqual([{threadId: otherId}]);
    });

    it.each(["no rollout found for thread id 1", "log out"])("does not read the session ID %j as a Codex error", async id => {
        await connect(1, false);
        h.setCodexResponse("thread/resume", resumes(otherId));
        h.setCodexResponse("thread/read", async () => ({thread: {...createThread(), id}}));
        const logout = vi.spyOn(h.agent["codexAcpClient"], "logout").mockResolvedValue();

        await expect(open("session/resume", id)).rejects.toMatchObject(refused);

        expect(logout).not.toHaveBeenCalled();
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
