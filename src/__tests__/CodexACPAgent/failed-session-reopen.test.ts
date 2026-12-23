import {afterEach, describe, expect, it, vi} from "vitest";
import {CommandExecutionApprovalRequest} from "../../CodexAppServerClient";
import {deferred} from "../acp-test-utils";
import {
    agentMessageDelta, codexResponse, connectSession, createThread, cwd, itemCompleted, sessionId,
    turnCompleted, turnId, turnStarted, userMessageItem, type PromptSession,
} from "./v2-prompt-harness";
import {expectConformingV2SessionUpdates} from "./v2-session-update-guard";

const idle = createThread();
const paginated = {
    ...codexResponse("thread/resume") as object, thread: {...idle, historyMode: "paginated"}, itemsBackwardsCursor: "item:last",
};

describe("a failed reopen of an open session", () => {
    let h: PromptSession;
    let version: 1 | 2;
    afterEach(() => {
        h?.connection.close();
        expectConformingV2SessionUpdates();
    });

    const open = async (protocolVersion: 1 | 2 = 2) => {
        version = protocolVersion;
        h = await connectSession(version);
    };
    const reopen = (params: object = {}, signal?: AbortSignal) => h.request(version === 1 ? "session/load" : "session/resume", {
        sessionId, cwd, mcpServers: [], ...(version === 2 ? {replayFrom: {type: "start"}} : {}), ...params,
    }, signal);
    /** Answers `method` once released, and reports when the adapter waits for it. */
    function hold(method: string, answer: () => Promise<unknown>) {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        const waiting = vi.fn();
        h.setCodexResponse(method, async () => { waiting(); await gate; return answer(); });
        return {release, reached: () => vi.waitFor(() => expect(waiting).toHaveBeenCalled())};
    }
    const texts = () => h.scopedUpdates.flatMap(({update}) => update.sessionUpdate === "agent_message_chunk"
        ? [(update.content as {text: string}).text] : []);

    it.each([
        [1, "model/list"], [2, "thread/resume"], [2, "model/list"], [2, "thread/items/list"], [2, "cancellation"],
    ] as const)("keeps its work going and sends what it held after the error (v%s, %s)", async (protocolVersion, failure) => {
        await open(protocolVersion);
        h.emit(turnStarted());
        await h.request("session/list", {});
        const controller = new AbortController();
        if (failure === "thread/items/list") h.setCodexResponse("thread/resume", async () => paginated);
        const {release, reached} = failure === "cancellation"
            ? hold("thread/read", async () => ({thread: idle}))
            : hold(failure, async () => { throw new Error("Unavailable"); });
        const start = h.wireMessages.length;
        const failed = reopen({}, controller.signal);
        void failed.catch(() => {});
        await reached();
        h.emit(agentMessageDelta("Held"));
        if (failure === "cancellation") controller.abort();
        release();

        await expect(failed).rejects.toMatchObject({code: failure === "cancellation" ? -32800 : -32603});
        await vi.waitFor(() => expect(texts()).toEqual(["Held"]));
        if (version === 2) {
            const [first, ...later] = h.wireMessages.slice(start);
            expect(first).toHaveProperty("error");
            expect(JSON.stringify(later)).not.toContain("replay_complete");
        }

        h.emit(agentMessageDelta(" and live"));
        await vi.waitFor(() => expect(texts()).toEqual(["Held", " and live"]));
        h.emit(turnCompleted());
    });

    it.each(["complete", "cancel"] as const)("holds live traffic as soon as replay queues behind publication (%s)", async outcome => {
        version = 2;
        h = await connectSession(version, {onRequestPermission: () => ({outcome: {outcome: "cancelled"}})});
        const release = deferred<void>();
        vi.spyOn(h.agent, "captureSessionSetupPublication").mockReturnValueOnce(() => release.promise);
        await reopen({replayFrom: null});
        const prompt = h.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(h.turnStartParams).toHaveLength(1));
        h.emit(turnStarted());
        h.emit(itemCompleted(userMessageItem(h.turnStartParams[0]!["clientUserMessageId"] as string)));
        await prompt;
        await h.waitForNotifications();
        const controller = new AbortController();
        const queued = reopen({}, controller.signal);
        await h.request("session/list", {}); // The router has received the queued resume.
        const start = h.wireMessages.length;
        h.emit({method: "thread/name/updated", params: {threadId: sessionId, threadName: "Live rename"}});
        h.emit(agentMessageDelta("Held"));
        const approval = h.triggerApproval(CommandExecutionApprovalRequest.method, {
            kind: "command", threadId: sessionId, turnId, itemId: "cmd", command: "ls", cwd, startedAtMs: 0, environmentId: null,
        });
        await h.waitForNotifications();
        if (outcome === "cancel") {
            controller.abort();
            await h.request("session/list", {});
        }
        release.resolve();
        if (outcome === "cancel") await expect(queued).rejects.toMatchObject({code: -32800});
        else await queued;
        await approval;
        const traffic = h.wireMessages.slice(start).filter(message => !("result" in message));
        if (outcome === "cancel") expect(traffic[0]).toHaveProperty("error");
        else expect(traffic[0]).toMatchObject({params: {update: {sessionUpdate: "replay_complete"}}});
        expect(traffic).toContainEqual(expect.objectContaining({method: "session/request_permission"}));
        expect(texts()).toEqual(["Held"]);
        expect(h.scopedUpdates.some(({update}) => update.sessionUpdate === "session_info_update" && update.title === "Live rename")).toBe(true);
        h.emit(turnCompleted());
        await h.promptRunFinished();
    });

    it("lets a queued reopen run once the failed one released the session", async () => {
        await open();
        const {release, reached} = hold("thread/resume", async () => { throw new Error("Unavailable"); });
        const failed = reopen();
        void failed.catch(() => {});
        await reached();
        h.setCodexResponse("thread/resume", async () => codexResponse("thread/resume"));
        const queued = reopen();
        await h.request("session/list", {});
        h.emit({method: "thread/name/updated", params: {threadId: sessionId, threadName: "During second replay"}});
        release();
        await expect(failed).rejects.toMatchObject({code: -32603});
        await queued;
        const updates = h.scopedUpdates.map(entry => entry.update);
        const marker = updates.findIndex(update => update.sessionUpdate === "replay_complete");
        expect(marker).toBeGreaterThanOrEqual(0);
        expect(updates.findIndex(update => update.sessionUpdate === "session_info_update" && update.title === "During second replay"))
            .toBeGreaterThan(marker);
    });

    it("replaces the MCP servers that the failed reopen left in Codex", async () => {
        await open();
        h.setCodexResponse("thread/read", async () => ({thread: {...idle, path: "/workspace/rollout.jsonl"}}));
        const unsubscribe = vi.fn(async () => {
            h.emit({method: "thread/status/changed", params: {threadId: sessionId, status: {type: "notLoaded"}}});
            return {};
        });
        h.setCodexResponse("thread/unsubscribe", unsubscribe);
        h.setCodexResponse("model/list", async () => { throw new Error("Unavailable"); });
        await expect(reopen({mcpServers: [{type: "http", name: "docs", url: "https://docs.example", headers: []}]}))
            .rejects.toMatchObject({code: -32603});
        h.setCodexResponse("model/list", async () => codexResponse("model/list"));
        await reopen();
        // Codex ignores new servers unless the thread is unloaded first.
        expect(unsubscribe).toHaveBeenCalledTimes(2);
    });
});
