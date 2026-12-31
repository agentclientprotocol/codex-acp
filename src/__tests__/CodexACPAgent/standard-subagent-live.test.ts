import {mkdtemp, rm, writeFile, appendFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, onTestFinished, vi} from "vitest";
import {fileURLToPath} from "node:url";
import type {ClientCapabilities} from "@agentclientprotocol/sdk/unstable";
import type {ServerNotification} from "../../app-server";
import type {ThreadItem} from "../../app-server/v2";
import {
    agentMessageDelta, commandExecutionItem, connectSession, codexResponse, createThread, createTurn, cwd,
    itemCompleted, itemStarted, sessionId, tokenUsageUpdated, turnId, turnStarted, turnCompleted, turnFinished, userMessageItem, type PromptSession,
} from "./v2-prompt-harness";
import {expectConformingV2SessionUpdates} from "./v2-session-update-guard";
import {subagentProtocol} from "../../subagents/AcpSubagents";
import {AIR_ASYNC_TASKS_KEY, AIR_NATIVE_SUBAGENT_SESSIONS_KEY, withAirMeta} from "../../AirExtension";
import {GOAL_CONTROL_METHOD, SESSION_READ_METHOD, SESSION_STEERING_METHOD, LEGACY_SET_SESSION_MODEL_METHOD} from "../../AcpExtensions";
import {SESSION_RENAME_METHOD, SESSION_ARCHIVE_METHOD, SESSION_UNARCHIVE_METHOD} from "../../SessionIndex";
import {SESSION_REWIND_METHOD} from "../../SessionRewind";
import {ASYNC_TASK_STOP_METHOD} from "../../async-tasks/AsyncTaskExtension";

const worker = "worker";
const childId = `${sessionId}:subagent:${worker}`;
const activityItem = (id = worker, path = "/root/worker"): Extract<ThreadItem, {type: "subAgentActivity"}> =>
    ({type: "subAgentActivity", model: null, reasoningEffort: null, id: `activity-${id}`,
        agentThreadId: id, agentPath: path, kind: "started"});
const collab = (tool: Extract<ThreadItem, {type: "collabAgentToolCall"}>["tool"], id: string, prompt: string | null,
    status: Extract<ThreadItem, {type: "collabAgentToolCall"}>["status"] = "completed"): Extract<ThreadItem, {type: "collabAgentToolCall"}> =>
    ({type: "collabAgentToolCall", id, tool, status, senderThreadId: sessionId,
        receiverThreadIds: tool === "spawnAgent" && status === "inProgress" ? [] : [worker],
        prompt, model: null, reasoningEffort: null, agentsStates: {}});
const task = (id: string, text: string): ThreadItem => ({...userMessageItem(null, text), id});
const onWorker = (event: ServerNotification, id = worker): ServerNotification =>
    ({...event, params: {...event.params, threadId: id}} as ServerNotification);

async function flush(h: PromptSession) {
    await h.waitForNotifications();
    await h.request("session/list", {});
}

function history(h: PromptSession, items: ThreadItem[] = [], parent: string | null = sessionId, loaded = true, path: string | null = null) {
    const resumes: string[] = [];
    const thread = (id: string) => ({...createThread(), id,
        parentThreadId: id === worker ? parent : null, path: id === worker ? path : null,
        status: id === worker && !loaded ? {type: "notLoaded" as const} : {type: "idle" as const}});
    h.setCodexResponse("thread/resume", async params => {
        const id = (params as {threadId: string}).threadId;
        resumes.push(id);
        return {...codexResponse("thread/start") as object, thread: thread(id)};
    });
    h.setCodexResponse("thread/read", async params => {
        const id = (params as {threadId: string}).threadId;
        return {thread: {...thread(id), turns: id === sessionId
            ? [{...createTurn("completed"), itemsView: "full", items}] : []}};
    });
    return resumes;
}

it("selects standard and AIR contracts independently", () => {
    const air = {_meta: withAirMeta(undefined, "capabilities", [AIR_NATIVE_SUBAGENT_SESSIONS_KEY])};
    expect([subagentProtocol(null, 1), subagentProtocol({subagents: {}}, 1), subagentProtocol(null, 2),
        subagentProtocol(air, 1), subagentProtocol(air, 2)]).toEqual(["hidden", "standard", "standard", "air", "standard"]);
});

describe("ACP v1 root cancellation", () => {
    const air = {_meta: withAirMeta(undefined, "capabilities", [AIR_NATIVE_SUBAGENT_SESSIONS_KEY, AIR_ASYNC_TASKS_KEY])};
    let h: PromptSession;
    afterEach(() => h.connection.close());

    async function delegate(v1ClientCapabilities: ClientCapabilities, signal?: AbortSignal) {
        h = await connectSession(1, {v1ClientCapabilities});
        const prompt = h.sendPrompt([{type: "text", text: "Delegate"}], signal);
        await vi.waitFor(() => expect(h.turnStartParams).toHaveLength(1));
        h.emit(turnStarted());
        h.emit(itemStarted(activityItem()));
        return {prompt};
    }

    it.each([{client: "AIR", capabilities: air}, {client: "ordinary tool calls", capabilities: {}}])(
        "interrupts live descendants and only their foreground commands ($client)", async ({capabilities}) => {
            const {prompt} = await delegate(capabilities);
            h.emit(onWorker(turnStarted("child-turn")));
            // The nested child runs commands before Codex reports its path.
            h.emit(onWorker(itemCompleted({...collab("spawnAgent", "spawn", "Run commands"),
                senderThreadId: worker, receiverThreadIds: ["nested"]}, "child-turn")));
            h.emit(onWorker(turnStarted("nested-turn"), "nested"));
            h.emit(onWorker(itemStarted(commandExecutionItem("background"), "nested-turn"), "nested"));
            h.emit(onWorker(tokenUsageUpdated("nested-turn"), "nested"));
            h.emit(onWorker(itemStarted(commandExecutionItem("foreground"), "nested-turn"), "nested"));
            h.emit(itemStarted(activityItem("done", "/root/done")));
            h.emit(onWorker(turnStarted("done-turn"), "done"));
            h.emit(onWorker(turnCompleted("done-turn"), "done"));
            await flush(h);

            const running = new Set(["background", "foreground"]);
            vi.spyOn(h.appServer, "threadBackgroundTerminalsList").mockImplementation(async ({threadId}) => ({
                data: threadId === "nested" ? [...running].map(itemId => ({itemId, command: "sleep 12", processId: itemId})) : [],
                nextCursor: null,
            }));
            const terminate = vi.spyOn(h.appServer, "threadBackgroundTerminalsTerminate")
                .mockImplementation(async ({processId}) => ({terminated: running.delete(processId)}));
            await h.agent.cancel({sessionId});
            h.emit(onWorker(itemStarted(activityItem("nested", "/root/worker/nested"), "child-turn")));
            h.emit(turnFinished("interrupted"));
            await expect(prompt).resolves.toMatchObject({stopReason: "cancelled"});
            expect(h.turnInterruptCalls()).toEqual([
                {threadId: worker, turnId: "child-turn"},
                {threadId: "nested", turnId: "nested-turn"},
                {threadId: sessionId, turnId},
            ]);
            expect(terminate).toHaveBeenCalledExactlyOnceWith({threadId: "nested", processId: "foreground"});
        },
    );

    it.each([
        {client: "AIR", capabilities: air},
        {client: "standard", capabilities: {subagents: {}}},
    ])("retries a late child interrupt only for the cancelled turn ($client)", async ({capabilities}) => {
        const {prompt} = await delegate(capabilities);
        await h.agent.cancel({sessionId});
        h.emit(turnFinished("interrupted"));
        await expect(prompt).resolves.toMatchObject({stopReason: "cancelled"});

        h.setCodexResponse("turn/interrupt", vi.fn()
            .mockRejectedValueOnce(new Error("no active turn to interrupt"))
            .mockResolvedValue({}));
        h.emit({method: "turn/started", params: {threadId: worker, turn: {...createTurn("inProgress", "late"), rootTurnId: turnId}}});
        await vi.waitFor(() => expect(h.turnInterruptCalls()).toHaveLength(3));
        h.emit(onWorker(turnFinished("interrupted", "late")));
        h.emit({method: "turn/started", params: {threadId: worker, turn: {...createTurn("inProgress", "next"), rootTurnId: "other"}}});
        await flush(h);
        const lateTurn = {threadId: worker, turnId: "late"};
        expect(h.turnInterruptCalls()).toEqual([{threadId: sessionId, turnId}, lateTurn, lateTurn]);
    });

    it.each(["session/cancel", "request abort"])("cancels the AIR wait after the parent finishes (%s)", async method => {
        const controller = new AbortController();
        const {prompt} = await delegate(air, controller.signal);
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(turnCompleted());
        await flush(h);

        if (method === "session/cancel") await h.cancel();
        else controller.abort();
        await expect(prompt).resolves.toMatchObject({stopReason: "cancelled"});
        expect(h.turnInterruptCalls()).toContainEqual({threadId: worker, turnId: "child-turn"});
        expect(h.wireMessages).toContainEqual(expect.objectContaining({method: "session/update", params: {
            sessionId, update: {sessionUpdate: "subagent_state_update", subagentSessionId: worker, state: "cancelled"},
        }}));
    });
});

describe.each([1, 2] as const)("ACP v%s live standard subagents", version => {
    let h: PromptSession;
    afterEach(async () => {
        if (h) { await flush(h); h.connection.close(); }
        expectConformingV2SessionUpdates();
    });
    async function connect(options: Parameters<typeof connectSession>[1] = {}) {
        h = await connectSession(version, {v1ClientCapabilities: {subagents: {}}, ...options});
    }
    const load = (targetSessionId = sessionId) => h.request(version === 1 ? "session/load" : "session/resume", {
        sessionId: targetSessionId, cwd, mcpServers: [], ...(version === 2 ? {replayFrom: {type: "start"}} : {}),
    });
    const childUpdates = () => h.scopedUpdates.filter(entry =>
        entry.sessionId.includes(":subagent:") || entry.update.sessionUpdate === "subagent_update");
    async function waitForChildDirectory() {
        await vi.waitFor(() => expect(childUpdates()).toContainEqual({
            sessionId, update: {sessionUpdate: "subagent_update", sessionId: childId, cwd},
        }));
        await flush(h);
    }
    async function snapshot(name: string) {
        await flush(h);
        await expect(JSON.stringify(childUpdates(), null, 2) + "\n").toMatchFileSnapshot(`data/live-core-v${version}-${name}.json`);
    }
    const approval = (itemId: string, turnId = "child-turn") => h.triggerApproval("item/commandExecution/requestApproval", {
        threadId: worker, turnId, itemId, command: "echo hello", cwd, commandActions: [],
        reason: null, availableDecisions: ["accept", "decline"],
    });

    it("reports the child's terminal quota error when completion carries no error details", async () => {
        await connect();
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit({method: "error", params: {threadId: worker, turnId: "child-turn", willRetry: false,
            error: {codexErrorInfo: "usageLimitExceeded", message: "Child allowance exhausted", additionalDetails: null, misalignment: null}}});
        h.emit(onWorker(turnFinished("failed", "child-turn")));
        await flush(h);
        const idle = {state: "idle", stopReason: "error", error: {code: -32003, message: "Child allowance exhausted"}};
        expect(childUpdates()).toContainEqual(version === 1
            ? {sessionId, update: {sessionUpdate: "subagent_update", sessionId: childId, state: expect.objectContaining(idle)}}
            : {sessionId: childId, update: expect.objectContaining({sessionUpdate: "state_update", ...idle})});
    });

    it("preserves a child identity across idle and later work without publishing agent input as human input", async () => {
        await connect();
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(itemStarted(userMessageItem(null, "Agent delegation"), "child-turn")));
        h.emit(onWorker(agentMessageDelta("First answer", "child-turn", "first")));
        h.emit(onWorker(turnCompleted("child-turn")));
        h.emit(onWorker(turnStarted("next-turn")));
        h.emit(onWorker(agentMessageDelta("Second answer", "next-turn", "second")));
        h.emit(onWorker(turnCompleted("next-turn")));
        await snapshot("identity");
        expect(childUpdates().filter(entry => entry.update.sessionUpdate === "subagent_update"
            && entry.update.capabilities != null && Object.keys(entry.update.capabilities).length === 0)).toHaveLength(1);
        expect(childUpdates().some(entry => entry.update.sessionUpdate === "user_message_chunk")).toBe(false);
        // No sender was observed, so the incoming view names only its recipient.
        expect(childUpdates().filter(entry => entry.update.sessionUpdate === "session_message").map(entry => entry.update))
            .toEqual([{sessionUpdate: "session_message", messageId: "item-user", recipientSessionId: childId,
                content: [{type: "text", text: "Agent delegation"}]}]);
    });

    it("reports delegated tasks as linked session messages and references the child from visible collaboration calls", async () => {
        await connect();
        h.emit({method: "thread/started", params: {thread: {...createThread(), id: worker, parentThreadId: sessionId, agentRole: "    explorer\n\nChecks **edge cases**."}}});
        h.emit(itemStarted(collab("spawnAgent", "spawn", "Find the bug", "inProgress")));
        h.emit(itemCompleted(collab("spawnAgent", "spawn", "Find the bug")));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(itemStarted(task("task-1", "Find the bug"), "child-turn")));
        h.emit(onWorker(itemCompleted(task("task-1", "Find the bug"), "child-turn")));
        h.emit(onWorker(agentMessageDelta("First answer", "child-turn", "first")));
        h.emit(onWorker(itemCompleted({...collab("sendMessage", "reply", "Found the cause"),
            senderThreadId: worker, receiverThreadIds: [sessionId]}, "child-turn")));
        h.emit(onWorker(turnCompleted("child-turn")));
        // The child can observe a later instruction before the parent's call completes.
        h.emit(itemStarted(collab("sendInput", "send", "Also check Windows", "inProgress")));
        h.emit(onWorker(turnStarted("next-turn")));
        h.emit(onWorker(itemStarted(task("task-2", "Also check Windows"), "next-turn")));
        h.emit(itemCompleted(collab("sendInput", "send", "Also check Windows")));
        h.emit(itemCompleted(collab("wait", "wait", null)));
        h.emit(itemCompleted(collab("sendInput", "failed-send", "Never sent", "failed")));
        await flush(h);
        const kinds = ["session_message", "tool_call", "tool_call_update", "agent_message_chunk"];
        const updates = h.scopedUpdates.filter(entry => kinds.includes(entry.update.sessionUpdate)
            || (entry.update.sessionUpdate === "subagent_update" && "description" in entry.update));
        await expect(JSON.stringify(updates, null, 2) + "\n").toMatchFileSnapshot(`data/live-core-v${version}-delegation.json`);
        expect(h.scopedUpdates.some(entry => entry.update.sessionUpdate === "user_message_chunk"
            || (entry.update as {sessionUpdate: string}).sessionUpdate === "user_message")).toBe(false);
        expect(h.scopedUpdates.some(entry => "toolCallId" in entry.update && entry.update.toolCallId === "spawn")).toBe(false);
        expect(JSON.stringify(h.scopedUpdates.filter(entry => entry.update.sessionUpdate === "session_message"))).not.toContain("Never sent");
    });

    it("keeps the parent's task label when the child conversation is renamed or cleared", async () => {
        await connect();
        h.emit(itemStarted(activityItem()));
        h.emit({method: "thread/name/updated", params: {threadId: worker, threadName: "Parser investigation"}});
        h.emit({method: "thread/name/updated", params: {threadId: worker}});
        await flush(h);
        const titles = childUpdates().flatMap(({sessionId, update}) =>
            "title" in update ? [{sessionId, title: update.title}] : []);
        expect(titles).toEqual([{sessionId, title: "Worker"}, {sessionId: childId, title: "Parser investigation"},
            {sessionId: childId, title: null}]);
    });

    it.each(["failed", "interrupted"] as const)("shows a %s spawn that produced no child", async status => {
        await connect();
        h.emit(itemStarted(collab("spawnAgent", "spawn", "Find the bug", "inProgress")));
        h.emit(itemCompleted({...collab("spawnAgent", "spawn", "Find the bug", status), receiverThreadIds: []}));
        await flush(h);
        const calls = h.scopedUpdates.filter(entry => "toolCallId" in entry.update && entry.update.toolCallId === "spawn");
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({sessionId, update: {sessionUpdate: version === 1 ? "tool_call" : "tool_call_update",
            title: "spawnAgent", status: "failed", rawInput: {status, prompt: "Find the bug"}}});
        expect(childUpdates()).toEqual([]);
    });

    it("leaves repeated identical messages unlinked rather than guessing their sender view", async () => {
        await connect();
        h.emit(itemCompleted(collab("spawnAgent", "spawn", null)));
        h.emit(itemCompleted(collab("sendInput", "send-1", "Check the tests")));
        h.emit(itemCompleted(collab("sendInput", "send-2", "Check the tests")));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(itemStarted(task("received", "Check the tests"), "child-turn")));
        await flush(h);
        const messages = h.scopedUpdates.filter(entry => entry.update.sessionUpdate === "session_message");
        const incoming = messages.find(entry => entry.sessionId === childId)?.update;
        expect(incoming).not.toHaveProperty("senderSessionId");
        expect(incoming).not.toHaveProperty("senderMessageId");
        expect(messages.every(entry => !("recipientMessageId" in entry.update))).toBe(true);
        await expect(JSON.stringify(messages, null, 2) + "\n")
            .toMatchFileSnapshot(`data/live-core-v${version}-ambiguous-delegation.json`);
    });

    it("waits for immediate parentage and announces ancestors before child traffic", async () => {
        await connect();
        h.emit(itemStarted(activityItem(worker, "/root/coordinator/worker")));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(agentMessageDelta("Nested answer", "child-turn", "nested")));
        await flush(h);
        expect(childUpdates()).toEqual([]);
        h.emit(itemStarted(activityItem("coordinator", "/root/coordinator")));
        await snapshot("nested");
        const known = new Set([sessionId]);
        for (const entry of childUpdates()) {
            expect(known.has(entry.sessionId)).toBe(true);
            if (entry.update.sessionUpdate === "subagent_update" && typeof entry.update.sessionId === "string") known.add(entry.update.sessionId);
        }
    });

    it("streams a child before the parent's activity and reports the recorded delegation once", async () => {
        await connect();
        const path = fileURLToPath(new URL("./data/early-subagent-rollout.jsonl", import.meta.url));
        h.emit({method: "thread/started", params: {thread: {...createThread(), path}}});
        const spawned = (id: string, parent: string) => ({
            ...createThread(), id, parentThreadId: parent,
            source: {subAgent: {thread_spawn: {parent_thread_id: parent, depth: 1, agent_path: `/root/${id}`,
                agent_nickname: null, agent_role: null}}},
        });
        h.emit({method: "thread/started", params: {thread: spawned("foreign", "other-root")}});
        h.emit({method: "thread/started", params: {thread: {...spawned("review", sessionId), source: {subAgent: "review"}}}});
        h.emit({method: "thread/started", params: {thread: spawned(worker, sessionId)}});
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(agentMessageDelta("Already working", "child-turn", "first")));
        await flush(h);
        const updates = childUpdates();
        const announcement = updates.findIndex(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "subagent_update"
            && entry.update.sessionId === childId && entry.update.title === "Worker");
        expect(announcement).toBeGreaterThanOrEqual(0);
        expect(updates.findIndex(entry => entry.sessionId === childId && entry.update.sessionUpdate === "agent_message_chunk"
            && entry.update.messageId === "first")).toBeGreaterThan(announcement);
        h.emit(itemStarted(activityItem()));
        h.emit(itemCompleted(activityItem()));
        await flush(h);
        expect(h.scopedUpdates.filter(entry => entry.update.sessionUpdate === "session_message")).toEqual([{sessionId,
            update: {sessionUpdate: "session_message", messageId: "activity-worker:to:worker", senderSessionId: sessionId,
                recipientSessionId: childId, content: [{type: "text", text: "Check the failing test"}]},
        }]);
        expect(childUpdates().filter(entry => entry.update.sessionUpdate === "subagent_update" && "title" in entry.update)).toHaveLength(1);
        expect(new Set(childUpdates().flatMap(entry => entry.update.sessionUpdate === "subagent_update" ? [entry.update.sessionId] : [])))
            .toEqual(new Set([childId]));
    });

    it("rejects all child mutations and raw-provider-ID bypasses", async () => {
        await connect();
        h.emit(itemStarted(activityItem()));
        await flush(h);
        const methods: Array<[string, Record<string, unknown>]> = [
            ["session/prompt", {prompt: [{type: "text", text: "No"}]}],
            ["session/close", {}], ["session/delete", {}], ["session/fork", {cwd, mcpServers: []}],
            ["session/set_config_option", {configId: "model", value: "gpt-5", ...(version === 2 ? {type: "id"} : {})}],
            ["session/resume", {cwd, mcpServers: []}],
            [version === 1 ? SESSION_REWIND_METHOD : "session/rewind", {cursorId: "before:turn-2"}],
            [SESSION_RENAME_METHOD, {title: "No"}], [SESSION_ARCHIVE_METHOD, {}], [SESSION_UNARCHIVE_METHOD, {}],
            [SESSION_STEERING_METHOD, {prompt: [{type: "text", text: "No"}]}],
            [SESSION_READ_METHOD, {cwd}],
            [GOAL_CONTROL_METHOD, {action: "clear"}], [ASYNC_TASK_STOP_METHOD, {asyncTaskId: "task"}],
        ];
        if (version === 1) methods.push(["session/load", {cwd, mcpServers: []}], ["session/set_mode", {modeId: "agent"}],
            [LEGACY_SET_SESSION_MODEL_METHOD, {modelId: "gpt-5"}]);
        for (const id of [childId, worker]) for (const [method, params] of methods) {
            await expect(h.request(method, {sessionId: id, ...params}), `${method}: ${id}`).rejects.toMatchObject({code: -32602});
        }
        await h.agent.cancel({sessionId: childId});
        expect(h.turnInterruptCalls()).toEqual([]);
    });

    it("keeps child permissions alive across parent replay without inventing URL completions", async () => {
        await connect({
            v1ClientCapabilities: {subagents: {}, elicitation: {url: {}}},
            clientCapabilities: {elicitation: {url: {}}},
            onRequestPermission: async request => ({outcome: {outcome: "selected", optionId: request.options[0]!.optionId}}),
            onElicitation: async () => ({action: "accept", content: null}),
        });
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        await flush(h);
        expect(await approval("before")).toEqual({decision: "accept"});
        expect(await h.triggerApproval("mcpServer/elicitation/request", {
            threadId: worker, turnId: "child-turn", serverName: "auth", mode: "url", _meta: null,
            message: "Authorize", url: "https://example.com/authorize", elicitationId: "authorization",
        })).toMatchObject({action: "accept"});
        history(h);
        await load();
        expect(await approval("after")).toEqual({decision: "accept"});
        h.emit({method: "serverRequest/resolved", params: {threadId: worker, requestId: "authorization-request"}});
        await flush(h);
        expect(h.transcript).not.toContainEqual({elicitationComplete: {elicitationId: "authorization"}});
        expect(h.transcript.filter(entry => "permissionRequest" in entry).map(entry =>
            "permissionRequest" in entry ? entry.permissionRequest.sessionId : null)).toEqual([childId, childId]);
    });

    it("withdraws obsolete requests locally even if the client returns an accepted late reply", async () => {
        let accept!: () => void;
        await connect({onRequestPermission: request => new Promise(resolve => {
            accept = () => resolve({outcome: {outcome: "selected", optionId: request.options[0]!.optionId}});
        })});
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        await flush(h);
        const pending = approval("late");
        await vi.waitFor(() => expect(accept).toBeTypeOf("function"));
        h.emit(onWorker(turnCompleted("child-turn")));
        await expect(pending).resolves.toEqual({decision: "cancel"});
        accept();
    });

    it("drops a late stdin approval for a completed child turn without reporting a tool call", async () => {
        const onRequestPermission = vi.fn(() => ({outcome: {outcome: "cancelled" as const}}));
        await connect({onRequestPermission});
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(itemStarted(commandExecutionItem("child-command"), "child-turn")));
        await flush(h);
        h.emit(onWorker(turnCompleted("child-turn")));
        await flush(h);

        const approvalId = "late-child-stdin-approval";
        const response = await h.triggerApproval("item/commandExecution/requestApproval", {
            kind: "writeStdin", threadId: worker, turnId: "child-turn", itemId: "child-command",
            approvalId, availableDecisions: ["accept", "decline"],
        });
        await flush(h);

        expect(response).toEqual({decision: "cancel"});
        expect(onRequestPermission).not.toHaveBeenCalled();
        expect(childUpdates()).not.toContainEqual({sessionId: childId, update: expect.objectContaining({toolCallId: approvalId})});
    });

    it.skipIf(version === 1)("tracks stdin approval against the child's running command", async () => {
        await connect({onRequestPermission: request => ({outcome: {outcome: "selected", optionId: request.options[0]!.optionId}})});
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(itemStarted(commandExecutionItem("child-command"), "child-turn")));
        await flush(h);

        const response = await h.triggerApproval("item/commandExecution/requestApproval", {
            kind: "writeStdin", threadId: worker, turnId: "child-turn", itemId: "child-command",
            approvalId: "child-stdin-approval", availableDecisions: ["accept", "decline"],
        });
        await flush(h);

        expect(response).toEqual({decision: "accept"});
        const blocked = h.transcript.findIndex(entry => "sessionUpdate" in entry
            && entry.sessionUpdate.sessionUpdate === "state_update" && entry.sessionUpdate.state === "requires_action");
        const requested = h.transcript.findIndex(entry => "permissionRequest" in entry && entry.permissionRequest.sessionId === childId);
        expect(blocked).toBeGreaterThanOrEqual(0);
        expect(requested).toBeGreaterThan(blocked);
        expect(childUpdates()).toContainEqual({sessionId: childId,
            update: expect.objectContaining({sessionUpdate: "state_update", state: "requires_action"})});
        expect(childUpdates()).toContainEqual({sessionId: childId,
            update: {sessionUpdate: "tool_call_update", toolCallId: "child-stdin-approval", status: "completed"}});
    });

    it("retains blocked work when a new child turn requests approval during parent replay", async () => {
        let answer!: () => void;
        await connect({onRequestPermission: request => new Promise(resolve => {
            answer = () => resolve({outcome: {outcome: "selected", optionId: request.options[0]!.optionId}});
        })});
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("old-turn")));
        await flush(h);
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let reading = false;
        history(h);
        const delay = async <T>(operation: Promise<T>) => {
            const result = await operation;
            reading = true;
            await held;
            return result;
        };
        if (version === 1) {
            const operation = h.agent.loadSession.bind(h.agent);
            vi.spyOn(h.agent, "loadSession").mockImplementation(params => delay(operation(params)));
        } else {
            const operation = h.agent.resumeSessionV2.bind(h.agent);
            vi.spyOn(h.agent, "resumeSessionV2").mockImplementation(params => delay(operation(params)));
        }
        const replay = load();
        void replay.catch(() => {});
        try {
            await vi.waitFor(() => expect(reading).toBe(true));
            h.emit(onWorker(turnStarted("new-turn")));
            const pending = approval("during-replay", "new-turn");
            await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
            release();
            await replay;
            await vi.waitFor(() => {
                const latest = childUpdates().flatMap(entry => {
                    if (version === 2 && entry.sessionId === childId && entry.update.sessionUpdate === "state_update") return [entry.update.state];
                    if (version === 1 && entry.update.sessionUpdate === "subagent_update"
                        && entry.update.state && typeof entry.update.state === "object") return [(entry.update.state as {state: string}).state];
                    return [];
                }).at(-1);
                expect(latest).toBe("requires_action");
            });
            answer();
            await expect(pending).resolves.toEqual({decision: "accept"});
        } finally { release(); answer?.(); }
    });

    it.each([sessionId, "another-root", null] as const)("restores only verified runtime children (parent: %s)", async parent => {
        await connect({onRequestPermission: request => ({outcome: {outcome: "selected", optionId: request.options[0]!.optionId}})});
        const resumes = history(h, [activityItem()], parent);
        await load();
        await flush(h);
        expect(resumes).toEqual(parent === sessionId ? [sessionId, worker] : [sessionId]);
        if (parent === sessionId) await waitForChildDirectory();
        h.emit(onWorker(turnStarted("child-turn")));
        await flush(h);
        if (parent === sessionId) expect(await approval("restored")).toEqual({decision: "accept"});
        else expect(await approval("foreign")).toEqual({decision: "cancel"});
        await snapshot(`ownership-${parent === sessionId ? "owned" : "foreign"}`);
    });

    it.each([{restored: false}, {restored: true}])("reports the compaction of a child on its own session (restored: $restored)", async ({restored}) => {
        const directory = await mkdtemp(join(tmpdir(), "child-compaction-"));
        onTestFinished(() => rm(directory, {recursive: true, force: true}));
        const path = join(directory, "rollout.jsonl");
        const records = JSON.stringify({type: "token_usage_record", payload: {thread_id: worker, turn_id: "child-turn",
            usage: {input_tokens: 900, output_tokens: 100, total_tokens: 1000}}}) + "\n";
        await connect({v1ClientCapabilities: {subagents: {}, session: {tokenUsage: {}}}});
        if (restored) {
            await writeFile(path, "");
            history(h, [activityItem()], sessionId, true, path);
            await load();
            await waitForChildDirectory();
            await appendFile(path, records);
        } else {
            // Codex can write the first turn of a child before the adapter handles its start.
            await writeFile(path, records);
            h.emit({method: "thread/started", params: {thread: {...createThread(), id: worker, parentThreadId: sessionId, path}}});
            h.emit(itemStarted(activityItem()));
        }
        const compaction = {type: "contextCompaction", id: "compaction"} as const;
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(itemStarted(compaction, "child-turn")));
        h.emit(onWorker(itemCompleted(compaction, "child-turn")));
        h.emit(onWorker(turnCompleted("child-turn")));
        await flush(h);

        expect(h.scopedUpdates.filter(entry => entry.update.sessionUpdate === "token_usage")).toEqual([
            {sessionId: childId, update: expect.objectContaining({usage: expect.objectContaining({totalTokens: 1000})})},
        ]);
    });

    it("keeps command rendering across parent attachment changes", async () => {
        await connect();
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        h.emit(onWorker(itemStarted(commandExecutionItem("terminal"), "child-turn")));
        await flush(h);
        history(h);
        await load();
        await waitForChildDirectory();
        await flush(h);
        h.emit({method: "item/commandExecution/outputDelta", params: {threadId: worker, turnId: "child-turn", itemId: "terminal", delta: "Still streaming"}});
        await flush(h);
        h.emit({method: "item/completed", params: {threadId: worker, turnId: "child-turn", completedAtMs: 0,
            item: {...commandExecutionItem("terminal", "completed"), exitCode: 0, aggregatedOutput: "Still streaming"}}});
        await snapshot("terminal");
    });

    it("delivers a previously inactive owned child's next turn without another spawn", async () => {
        await connect();
        const resumes = history(h, [activityItem()], sessionId, false);
        await load();
        await flush(h);
        expect(resumes).toEqual([sessionId]);
        h.emit(onWorker(turnStarted("awakened")));
        h.emit(onWorker(agentMessageDelta("Awake", "awakened", "awake")));
        await flush(h);
        expect(childUpdates().some(entry => entry.sessionId === childId
            && entry.update.sessionUpdate === "agent_message_chunk" && entry.update.messageId === "awake")).toBe(true);
    });

    it("tracks a restored child's approval even when its turn started before attachment", async () => {
        let answer!: () => void;
        await connect({onRequestPermission: request => new Promise(resolve => {
            answer = () => resolve({outcome: {outcome: "selected", optionId: request.options[0]!.optionId}});
        })});
        history(h, [activityItem()]);
        await load();
        await flush(h);
        const pending = approval("restored-without-start", "already-running");
        try {
            await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
            await flush(h);
            expect(childUpdates().some(entry => entry.update.sessionUpdate === "subagent_update"
                && entry.update.state && typeof entry.update.state === "object"
                && (entry.update.state as {state: string}).state === "requires_action")).toBe(true);
            answer();
            await expect(pending).resolves.toEqual({decision: "accept"});
        } finally { answer?.(); }
    });

    it("restricts raw child IDs before a backpressured announcement is published", async () => {
        await connect();
        const client = h.agent["codexAcpClient"];
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const blocked = client.enqueueSessionTransition(sessionId, () => held);
        try {
            h.emit(itemStarted(activityItem()));
            await expect(h.request("session/close", {sessionId: worker})).rejects.toMatchObject({code: -32602});
            expect(childUpdates()).toEqual([]);
        } finally { release(); }
        await blocked;
        await flush(h);
    });

    it("leaves a thread opened as a separate session running when the parent is cancelled", async () => {
        await connect();
        history(h, [], null);
        await load(worker);
        h.emit(onWorker(turnStarted("independent")));
        h.emit(turnStarted());
        h.emit(itemStarted(activityItem()));
        await flush(h);

        await h.agent.cancel({sessionId});
        expect(h.turnInterruptCalls()).not.toContainEqual({threadId: worker, turnId: "independent"});
    });

    it("applies parent cancellation to the protocol scope without inventing a child ending", async () => {
        await connect();
        h.emit(turnStarted());
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        await flush(h);
        const before = childUpdates().length;
        await h.cancel();
        await flush(h);
        const childInterrupt = {threadId: worker, turnId: "child-turn"};
        await vi.waitFor(() => expect(h.turnInterruptCalls()).toContainEqual(childInterrupt));
        expect(childUpdates().slice(before)).toEqual([]);
        h.emit(onWorker(turnCompleted("child-turn")));
        await snapshot("cancel");
    });

    it("keeps lost observability unknown when an old completion is repeated", async () => {
        await connect();
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("old-turn")));
        h.emit(onWorker(turnCompleted("old-turn")));
        h.emit(onWorker(turnStarted("new-turn")));
        h.emit({method: "thread/status/changed", params: {threadId: worker, status: {type: "notLoaded"}}});
        await flush(h);
        const boundary = childUpdates().length;
        h.emit(onWorker(turnCompleted("old-turn")));
        await flush(h);
        expect(childUpdates().slice(boundary)).toEqual([]);
        await snapshot("unknown");
    });

    it("keeps observed models read-only and child-scoped using the existing model reporter", async () => {
        await connect();
        const parent = h.agent.getSessionState(sessionId).currentModelId;
        h.emit(itemStarted({...activityItem(), model: "actual-child-model"}));
        await flush(h);
        const config = childUpdates().find(entry => entry.sessionId === childId && entry.update.sessionUpdate === "config_option_update");
        expect(config).toBeDefined();
        expect(h.agent.getSessionState(sessionId).currentModelId).toBe(parent);
        await snapshot("model");
    });

    it("announces with the latest observed settings model without replaying older buffered settings", async () => {
        await connect();
        h.emit(itemStarted({...activityItem(worker, "/root/coordinator/worker"), model: "activity-model"}));
        const settings = (model: string) => ({
            disabledPluginIds: [], cwd, approvalPolicy: "on-request" as const, approvalsReviewer: "user" as const,
            sandboxPolicy: {type: "readOnly" as const, networkAccess: false}, activePermissionProfile: null,
            model, modelProvider: "test", serviceTier: null, effort: null, summary: null, personality: null,
            collaborationMode: {mode: "default" as const, settings: {model, reasoning_effort: null, developer_instructions: null}},
        });
        h.emit({method: "thread/settings/updated", params: {threadId: worker, threadSettings: settings("older-settings")}});
        h.emit({method: "thread/settings/updated", params: {threadId: worker, threadSettings: settings("latest-settings")}});
        await flush(h);
        expect(childUpdates()).toEqual([]);
        h.emit(itemStarted(activityItem("coordinator", "/root/coordinator")));
        await flush(h);
        const options = childUpdates().flatMap(entry => entry.sessionId === childId && entry.update.sessionUpdate === "config_option_update"
            ? [(entry.update as {configOptions: Array<{currentValue: string}>}).configOptions[0]!.currentValue] : []);
        expect(options).toEqual(["latest-settings"]);
    });

    it("replays parent history and empty child associations without inventing a gap or current runtime", async () => {
        await connect();
        const item: ThreadItem = {type: "agentMessage", id: "parent-answer", text: "Parent history", phase: null,
            moderation: null,
            memoryCitation: null, fileEnvironment: null, delivery: null, questions: null};
        history(h, [activityItem(), item], "foreign-root");
        await load();
        await flush(h);
        expect(h.scopedUpdates.some(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "agent_message_chunk"
            && entry.update.messageId === "parent-answer")).toBe(true);
        expect(h.scopedUpdates.some(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "agent_thought_chunk"
            && entry.update.messageId === `${sessionId}:subagent-history-gap`)).toBe(false);
        expect(childUpdates().filter(entry => entry.sessionId === childId).map(entry => entry.update)).toEqual([
            ...(version === 2 ? [{sessionUpdate: "replay_complete"}] : []),
            {sessionUpdate: "session_info_update", title: null},
        ]);
    });

    it("finishes concurrent same-parent setups without deadlock", async () => {
        await connect();
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        await flush(h);
        history(h, [activityItem()]);
        await Promise.all([load(), load()]);
        h.emit(onWorker(agentMessageDelta("After setup", "child-turn", "concurrent-output")));
        await flush(h);
        expect(childUpdates().filter(entry => entry.update.sessionUpdate === "agent_message_chunk"
            && entry.update.messageId === "concurrent-output")).toHaveLength(1);
    });

    it("does not let a queued attachment reopen a parent closed during replay", async () => {
        await connect();
        history(h);
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        let reading = false;
        h.setCodexResponse("thread/read", async params => {
            const {threadId, includeTurns} = params as {threadId: string; includeTurns?: boolean};
            if (includeTurns) { reading = true; await held; }
            return {thread: {...createThread(), id: threadId, turns: []}};
        });
        const first = load();
        void first.catch(() => {});
        try {
            await vi.waitFor(() => expect(reading).toBe(true));
            const second = load();
            void second.catch(() => {});
            await h.request("session/close", {sessionId});
            release();
            await expect(first).rejects.toMatchObject({code: -32600});
            await expect(second).rejects.toMatchObject({code: -32600});
        } finally { release(); }
    });

    it.skipIf(version !== 2)("publishes replay before the setup response and live controls after it without waiting for unrelated requests", async () => {
        await connect();
        h.emit(turnStarted());
        h.emit(itemStarted(activityItem()));
        h.emit(onWorker(turnStarted("child-turn")));
        await flush(h);
        history(h, [activityItem()]);
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const list = vi.spyOn(h.agent, "listSessions").mockImplementationOnce(async () => { await held; return {sessions: []}; });
        const resume = vi.spyOn(h.agent, "resumeSessionV2");
        const start = h.wireMessages.length;
        const before = childUpdates().length;
        const pendingList = h.request("session/list", {});
        try {
            await load();
            expect(resume).toHaveBeenCalledOnce();
            expect(list).toHaveBeenCalled();
            await flush(h);
            await vi.waitFor(() => expect(childUpdates().slice(before).some(entry => entry.update.sessionUpdate === "state_update")).toBe(true));
        } finally { release(); }
        await pendingList;
        await flush(h);
        const frames = h.wireMessages.slice(start);
        const response = frames.findIndex(frame => "result" in frame);
        const state = frames.findIndex(frame => "method" in frame && frame.method === "session/update"
            && (frame.params as {sessionId: string; update: {sessionUpdate: string}}).sessionId === childId
            && (frame.params as {update: {sessionUpdate: string}}).update.sessionUpdate === "replay_complete");
        expect(response).toBeGreaterThanOrEqual(0);
        expect(state).toBeGreaterThanOrEqual(0);
        expect(response).toBeGreaterThan(state);
        const control = frames.findIndex((frame, index) => index > response && "method" in frame
            && frame.method === "session/update"
            && (frame.params as {update: {capabilities?: {cancel?: unknown}}}).update.capabilities?.cancel != null);
        expect(control).toBeGreaterThan(response);
    });
});
