import {afterEach, describe, expect, it, vi} from "vitest";
import {
    agentMessageDelta, codexResponse, connectSession, createThread, cwd, sessionId, turnCompleted, turnStarted, type PromptSession,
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

    it("lets a queued reopen run once the failed one released the session", async () => {
        await open();
        const {release, reached} = hold("thread/resume", async () => { throw new Error("Unavailable"); });
        const failed = reopen();
        void failed.catch(() => {});
        await reached();
        h.setCodexResponse("thread/resume", async () => codexResponse("thread/resume"));
        const queued = reopen();
        release();
        await expect(failed).rejects.toMatchObject({code: -32603});
        await queued;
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
