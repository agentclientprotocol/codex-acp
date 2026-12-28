import {afterEach, describe, expect, it, vi} from "vitest";
import {CommandExecutionApprovalRequest} from "../../CodexAppServerClient";
import {deferred} from "../acp-test-utils";
import {
    agentMessageDelta, codexResponse, connectSession, createThread, cwd, itemCompleted, runTurn, sessionId, sessionUpdates,
    turnCompleted, turnFinished, turnId, turnStarted, userMessageItem, type PromptSession,
} from "./v2-prompt-harness";
import {expectConformingV2SessionUpdates} from "./v2-session-update-guard";

const idle = createThread();
const paginated = {
    ...codexResponse("thread/resume") as object, thread: {...idle, historyMode: "paginated"}, itemsBackwardsCursor: "item:last",
};

describe("a failed session load or resume", () => {
    let h: PromptSession;
    afterEach(() => {
        h?.connection.close();
        expectConformingV2SessionUpdates();
    });

    const reopen = (params: object = {}, signal?: AbortSignal) => {
        const v2 = h.agent.protocolVersion === 2;
        return h.request(v2 ? "session/resume" : "session/load", {
            sessionId, cwd, mcpServers: [], ...(v2 ? {replayFrom: {type: "start"}} : {}), ...params,
        }, signal);
    };
    function hold(method: string, answer: () => Promise<unknown>) {
        const reached = deferred<void>();
        const gate = deferred<void>();
        h.setCodexResponse(method, () => { reached.resolve(); return gate.promise.then(answer); });
        return {reached: reached.promise, release: gate.resolve};
    }
    const texts = () => sessionUpdates(h).flatMap(update => update.sessionUpdate === "agent_message_chunk"
        ? [(update.content as {text: string}).text] : []);
    const readOnly = {configId: "mode", type: "id", value: "read-only"};

    it.each([
        [1, "model/list"], [2, "thread/resume"], [2, "model/list"], [2, "thread/items/list"], [2, "cancellation"],
    ] as const)("keeps its work going and sends what it held after the error (v%s, %s)", async (protocolVersion, failure) => {
        h = await connectSession(protocolVersion);
        h.emit(turnStarted());
        await h.request("session/list", {});
        const controller = new AbortController();
        if (failure === "thread/items/list") h.setCodexResponse("thread/resume", async () => paginated);
        const {release, reached} = failure === "cancellation"
            ? hold("thread/read", async () => ({thread: idle}))
            : hold(failure, async () => { throw new Error("Unavailable"); });
        const start = h.wireMessages.length;
        const failed = expect(reopen({}, controller.signal)).rejects.toMatchObject({code: failure === "cancellation" ? -32800 : -32603});
        await reached;
        h.emit(agentMessageDelta("Held"));
        if (failure === "cancellation") {
            controller.abort();
            // Wait for the agent to read the cancellation before the Codex response arrives.
            await h.request("session/list", {});
        }
        release();

        await failed;
        await vi.waitFor(() => expect(texts()).toEqual(["Held"]));
        if (protocolVersion === 2) {
            const [first, ...later] = h.wireMessages.slice(start).filter(message => !("result" in message));
            expect(first).toHaveProperty("error");
            expect(JSON.stringify(later)).not.toContain("replay_complete");
        }

        h.emit(agentMessageDelta(" and live"));
        await vi.waitFor(() => expect(texts()).toEqual(["Held", " and live"]));
        h.emit(turnCompleted());
    });

    it.each(["complete", "cancel"] as const)("holds live traffic as soon as replay queues behind publication (%s)", async outcome => {
        h = await connectSession(2, {onRequestPermission: () => ({outcome: {outcome: "cancelled"}})});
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
        expect(sessionUpdates(h).some(update => update.sessionUpdate === "session_info_update" && update.title === "Live rename")).toBe(true);
        h.emit(turnCompleted());
        await h.promptRunFinished();
    });

    it.each(["success", "failure"])("leaves a cancelled first resume inactive and allows a retry (unsubscribe %s)", async outcome => {
        h = await connectSession(2, {openSession: false});
        const unsubscribe = vi.fn().mockResolvedValue({});
        if (outcome === "failure") unsubscribe.mockRejectedValue(new Error("Cannot unsubscribe"));
        h.setCodexResponse("thread/unsubscribe", unsubscribe);
        h.setCodexResponse("thread/resume", async () => paginated);
        const {release, reached} = hold("thread/items/list", async () => ({
            data: [{item: userMessageItem(null), turnId: "old", startedAtMs: 0, completedAtMs: 1}],
            nextCursor: null, backwardsCursor: null,
        }));
        const controller = new AbortController();
        const failed = reopen({}, controller.signal);
        void failed.catch(() => {});
        await reached;
        await expect(h.request("session/set_config_option", {sessionId, ...readOnly})).rejects.toMatchObject({code: -32002});
        controller.abort();
        await h.request("session/list", {});
        release();
        await expect(failed).rejects.toMatchObject({code: -32800});
        expect(unsubscribe).toHaveBeenCalledOnce();
        await expect(h.sendPrompt([{type: "text", text: "hello"}])).rejects.toMatchObject({code: -32002});
        await reopen();
    });

    it("reports changed options and commands after the resume error", async () => {
        h = await connectSession();
        h.setCodexResponse("skills/list", async () => ({data: [{cwd, errors: [], skills: [
            {name: "deploy", path: "/workspace/.agents/skills/deploy", enabled: true, description: "Deploy"},
        ]}]}));
        h.setCodexResponse("thread/resume", async () => paginated);
        h.setCodexResponse("thread/items/list", async () => { throw new Error("Page unavailable"); });
        const start = h.wireMessages.length;
        await expect(reopen({configOptions: [readOnly]})).rejects.toMatchObject({code: -32603});
        await vi.waitFor(() => {
            const updates = sessionUpdates(h);
            expect(updates.find(u => u.sessionUpdate === "config_option_update")).toMatchObject({
                configOptions: expect.arrayContaining([expect.objectContaining({configId: "mode", currentValue: "read-only"})]),
            });
            expect(updates.find(u => u.sessionUpdate === "available_commands_update")).toMatchObject({
                availableCommands: expect.arrayContaining([expect.objectContaining({name: "$deploy"})]),
            });
        });
        expect(h.wireMessages[start]).toHaveProperty("error");
    });

    it("sends the final updates after an interrupted replay and before the close response", async () => {
        h = await connectSession();
        h.emit(turnStarted());
        await h.request("session/list", {});
        const {release, reached} = hold("thread/resume", async () => codexResponse("thread/resume"));
        const failed = expect(reopen()).rejects.toMatchObject({code: -32600});
        await reached;
        const start = h.wireMessages.length;
        h.emit(agentMessageDelta("Held"));
        const closing = h.request("session/close", {sessionId});
        await vi.waitFor(() => expect(h.turnInterruptCalls()).toHaveLength(1));
        h.emit(turnFinished("interrupted"));
        release();
        await failed;
        await closing;
        await h.waitForNotifications();
        const frames = h.wireMessages.slice(start);
        expect(frames[0]).toHaveProperty("error");
        expect(texts()).toContain("Held");
        expect(frames.slice(1, -1)).toContainEqual(expect.objectContaining({
            params: expect.objectContaining({update: expect.objectContaining({state: "idle", stopReason: "cancelled"})}),
        }));
        expect(frames.at(-1)).toHaveProperty("result");
    });

    it("keeps a successful first attachment active when a queued replay fails", async () => {
        h = await connectSession(2, {openSession: false});
        const {release, reached} = hold("thread/resume", async () => codexResponse("thread/resume"));
        const first = reopen();
        await reached;
        h.setCodexResponse("thread/resume", async () => { throw new Error("Unavailable"); });
        const second = reopen();
        await h.request("session/list", {});
        release();
        await first;
        await expect(second).rejects.toMatchObject({code: -32603});
        await runTurn(h, turnId);
    });

    it("lets a queued reopen run once the failed one released the session", async () => {
        h = await connectSession();
        const {release, reached} = hold("thread/resume", async () => { throw new Error("Unavailable"); });
        const failed = expect(reopen()).rejects.toMatchObject({code: -32603});
        await reached;
        h.setCodexResponse("thread/resume", async () => codexResponse("thread/resume"));
        const queued = reopen();
        await h.request("session/list", {});
        h.emit({method: "thread/name/updated", params: {threadId: sessionId, threadName: "During second replay"}});
        release();
        await failed;
        await queued;
        const updates = sessionUpdates(h);
        const marker = updates.findIndex(update => update.sessionUpdate === "replay_complete");
        expect(marker).toBeGreaterThanOrEqual(0);
        expect(updates.findIndex(update => update.sessionUpdate === "session_info_update" && update.title === "During second replay"))
            .toBeGreaterThan(marker);
    });

    it("replaces the MCP servers that the failed reopen left in Codex", async () => {
        h = await connectSession();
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
