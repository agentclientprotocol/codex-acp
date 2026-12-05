import * as acp from "@agentclientprotocol/sdk/unstable";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {ServerNotification} from "../../app-server";
import type {ThreadGoalStatus} from "../../app-server/v2";
import {OPENAI_PROVIDER_ID} from "../../CodexAcpClient";
import {stubGatewayModelListing} from "../acp-test-utils";
import {createRecoveryFixture, initialize, requestsOf} from "../app-server-recovery/recovery-fixture";
import {
    commandExecutionItem, connectSession, createReplacementCodexAcpClient, createTurn, cwd, itemCompleted, itemStarted,
    sessionId, settle, turnCompleted, turnStarted, type PromptSession,
} from "./v2-prompt-harness";

const declared = {_meta: {jetbrains: {air: {version: 1, capabilities: ["sessionState"]}}}};
const running = {state: "running"};
const idle = (...background: Array<{type: string, title: string}>) => ({state: "idle", background});
const terminal = {itemId: "terminal", processId: "42", command: "sleep 12", cwd};
const shell = {type: "shell", title: "sleep 12"};
const worker = "worker";
const onWorker = (event: ServerNotification): ServerNotification =>
    ({...event, params: {...event.params, threadId: worker}} as ServerNotification);
const spawnOfWorker = itemStarted({
    type: "subAgentActivity", id: "spawn", agentThreadId: worker, agentPath: "/root/worker",
    kind: "started", model: null, reasoningEffort: null,
});
const subagent = {type: "subagent", title: "Worker"};
const activeGoal = {type: "goal", title: "Ship the release"};

function threadGoal(status: ThreadGoalStatus) {
    return {
        threadId: sessionId, objective: "Ship the release", status, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
        createdAt: 0, updatedAt: 0,
    };
}

function goal(status: ThreadGoalStatus): ServerNotification {
    return {method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal: threadGoal(status)}};
}

/** The `sessionState` value of each session state report, in wire order. */
function reports(updates: Array<{update: unknown}>): unknown[] {
    return updates.flatMap(({update}) => {
        const report = (update as {_meta?: {jetbrains?: {air?: {sessionState?: unknown}}}})._meta?.jetbrains?.air?.sessionState;
        return report === undefined ? [] : [report];
    });
}

stubGatewayModelListing(["gpt-5"]);

describe("AIR session state report over ACP v1", () => {
    let h: PromptSession;
    afterEach(() => h?.connection.close());

    /** Waits for the reports, then checks that no other report follows them. */
    async function expectReports(...expected: unknown[]) {
        await vi.waitFor(() => expect(reports(h.scopedUpdates)).toEqual(expected));
        await settle();
        expect(reports(h.scopedUpdates)).toEqual(expected);
    }

    function startCommand() {
        h.emit(turnStarted());
        h.emit(itemStarted({...commandExecutionItem(terminal.itemId), processId: terminal.processId}));
        h.emit(turnCompleted());
    }

    /** A provider update replaces the app-server process. */
    async function updateProvider() {
        vi.spyOn(h.agent as any, "restartCodexClient").mockResolvedValue(createReplacementCodexAcpClient().codexAcpClient);
        await h.request(acp.methods.agent.providers.set, {
            providerId: OPENAI_PROVIDER_ID, apiType: "openai", baseUrl: "https://gateway.example/v1",
        });
    }

    it("reports running at the start of a turn and idle before the prompt response", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});

        const response = h.sendPrompt([{type: "text", text: "Go"}]);
        await vi.waitFor(() => expect(h.turnStartParams).toHaveLength(1));
        h.emit(turnStarted());
        h.emit({method: "thread/status/changed", params: {threadId: sessionId, status: {type: "active", activeFlags: []}}});
        h.emit(turnCompleted());
        await response;

        await expectReports(running, idle());
        const stateUpdates = h.scopedUpdates.filter(scoped => reports([scoped]).length > 0);
        expect(stateUpdates.at(-1)).toEqual({sessionId, update: {
            sessionUpdate: "session_info_update",
            _meta: {jetbrains: {air: {version: 1, sessionState: {state: "idle", background: []}}}},
        }});
        const idleReport = h.transcript.findIndex(entry => "sessionUpdate" in entry && entry.sessionUpdate === stateUpdates.at(-1)!.update);
        const answer = h.transcript.findIndex(entry => "promptResponse" in entry);
        expect(idleReport).toBeGreaterThanOrEqual(0);
        expect(idleReport).toBeLessThan(answer);
    });

    it("sends no report for a prompt that starts no turn", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});

        const response = await h.sendPrompt([{type: "text", text: "/status"}]);
        await settle();

        expect(response.stopReason).toBe("end_turn");
        expect(h.turnStartParams).toEqual([]);
        expect(reports(h.scopedUpdates)).toEqual([]);
    });

    it("reports the state of a loaded session", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        await h.request("session/load", {sessionId, cwd, mcpServers: []});

        h.emit(turnStarted());
        h.emit(turnCompleted());

        await expectReports(running, idle());
    });

    it("lists the active goal of a loaded session", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        h.setCodexResponse("thread/goal/get", async () => ({goal: threadGoal("active")}));

        await h.request("session/load", {sessionId, cwd, mcpServers: []});

        await expectReports(idle(activeGoal));
    });

    it.each([
        ["alone", ["sessionState"]],
        ["with asyncTasks", ["asyncTasks", "sessionState"]],
    ])("lists a command that outlives its turn and reports again when the command ends (declared %s)", async (_name, capabilities) => {
        h = await connectSession(1, {v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1, capabilities}}}}});
        h.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: [terminal], nextCursor: null}));

        startCommand();
        await expectReports(running, idle(shell));

        h.emit(itemCompleted(commandExecutionItem(terminal.itemId, "completed")));
        await expectReports(running, idle(shell), idle());
    });

    it("reports again when Codex no longer lists a command that sent no exit", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        let live = true;
        h.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: live ? [terminal] : [], nextCursor: null}));
        startCommand();
        await expectReports(running, idle(shell));

        live = false;

        await vi.waitFor(() => expect(reports(h.scopedUpdates)).toEqual([running, idle(shell), idle()]), {timeout: 3_000});
    });

    it("does not list a command that ended in its turn", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});

        h.emit(turnStarted());
        h.emit(itemStarted({...commandExecutionItem(terminal.itemId), processId: terminal.processId}));
        h.emit(itemCompleted(commandExecutionItem(terminal.itemId, "completed")));
        h.emit(turnCompleted());

        await expectReports(running, idle());
    });

    it("lists a goal while it is active", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});

        h.emit(turnStarted());
        h.emit(goal("active"));
        h.emit(turnCompleted());
        await expectReports(running, idle(activeGoal));

        h.emit(goal("blocked"));
        await expectReports(running, idle(activeGoal), idle());

        h.emit(goal("active"));
        await expectReports(running, idle(activeGoal), idle(), idle(activeGoal));

        h.emit({method: "thread/goal/cleared", params: {threadId: sessionId}});
        await expectReports(running, idle(activeGoal), idle(), idle(activeGoal), idle());
    });

    it("lists a goal that becomes active before the first turn of the session", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});

        h.emit(goal("active"));
        await expectReports(idle(activeGoal));

        h.emit(turnStarted());
        h.emit(goal("complete"));
        h.emit(turnCompleted());
        await expectReports(idle(activeGoal), running, idle());
    });

    it("drops a goal that the client clears", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        h.emit(turnStarted());
        h.emit(goal("active"));
        h.emit(turnCompleted());
        await expectReports(running, idle(activeGoal));

        await h.request("_session/goal", {sessionId, action: "clear"});

        await expectReports(running, idle(activeGoal), idle());
    });

    it("lists a subagent from its spawn to the end of its turn", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});

        h.emit(turnStarted());
        h.emit(spawnOfWorker);
        h.emit(turnCompleted());
        await expectReports(running, idle(subagent));

        h.emit(onWorker(turnStarted("child-turn")));
        await expectReports(running, idle(subagent));

        h.emit(onWorker(turnCompleted("child-turn")));
        await expectReports(running, idle(subagent), idle());
    });

    it("lists a subagent that no activity item named until its thread closes", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        const unnamed = {type: "subagent", title: "Subagent"};

        h.emit(turnStarted());
        h.emit(itemCompleted({
            type: "collabAgentToolCall", id: "collab", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
            receiverThreadIds: [worker], prompt: "Check the build", model: null, reasoningEffort: null,
            agentsStates: {[worker]: {status: "pendingInit", message: null}},
        }));
        h.emit(turnCompleted());
        await expectReports(running, idle(unnamed));

        h.emit({method: "thread/closed", params: {threadId: worker}});
        await expectReports(running, idle(unnamed), idle());
    });

    it("reports ended when Codex closes the thread, and the state of a later turn", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        h.emit(turnStarted());
        h.emit(turnCompleted());
        await expectReports(running, idle());

        h.emit({method: "thread/closed", params: {threadId: sessionId}});
        await expectReports(running, idle(), {state: "ended"});

        h.emit(turnStarted("turn-2"));
        await expectReports(running, idle(), {state: "ended"}, running);
    });

    it("reports ended when the app-server exits, and the state of the next prompt", async () => {
        const fixture = createRecoveryFixture();
        await initialize(fixture, false, declared);
        const session = await fixture.agent.newSession({cwd: "/work", mcpServers: []});

        await fixture.kill();
        await vi.waitFor(() => expect(reports(fixture.updates())).toEqual([{state: "ended"}]));

        fixture.answers.set("turn/start", () => ({turn: {id: "turn-1", items: [], status: "inProgress", error: null}}));
        const prompt = fixture.agent.prompt({sessionId: session.sessionId, prompt: [{type: "text", text: "Go on"}]});
        await vi.waitFor(() => expect(requestsOf(fixture.current(), "turn/start")).toHaveLength(1));
        fixture.current().rpc.notify({method: "turn/started", params: {threadId: session.sessionId, turn: createTurn("inProgress")}});
        fixture.current().rpc.notify({method: "turn/completed", params: {threadId: session.sessionId, turn: createTurn("completed")}});
        await prompt;

        expect(reports(fixture.updates())).toEqual([{state: "ended"}, running, idle()]);
    });

    it("ends a session that the client closes with idle and no background work, also when its goal is active", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        h.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: [terminal], nextCursor: null}));
        h.setCodexResponse("thread/backgroundTerminals/terminate", async () => ({terminated: true}));
        h.setCodexResponse("thread/unsubscribe", async () => ({status: "unsubscribed"}));
        h.emit(turnStarted());
        h.emit(itemStarted({...commandExecutionItem(terminal.itemId), processId: terminal.processId}));
        h.emit(goal("active"));
        h.emit(turnCompleted());
        await expectReports(running, idle(shell, activeGoal));

        await h.request("session/close", {sessionId});

        await expectReports(running, idle(shell, activeGoal), idle());
    });

    it("reports idle when a provider update replaces the app-server during a turn", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        h.emit(turnStarted());
        await expectReports(running);

        await updateProvider();

        await expectReports(running, idle());
    });

    it("drops a subagent that worked in the app-server which a provider update replaced", async () => {
        h = await connectSession(1, {v1ClientCapabilities: declared});
        h.emit(turnStarted());
        h.emit(spawnOfWorker);
        h.emit(turnCompleted());
        await expectReports(running, idle(subagent));

        await updateProvider();

        await expectReports(running, idle(subagent), idle());
    });

    it("sends no report to an AIR client that did not declare it", async () => {
        h = await connectSession(1, {v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1, capabilities: ["asyncTasks"]}}}}});

        h.emit(turnStarted());
        h.emit(turnCompleted());
        await h.waitForNotifications();
        await settle();

        expect(reports(h.scopedUpdates)).toEqual([]);
    });

    it("sends no report on ACP v2, which has state_update", async () => {
        h = await connectSession(2, {clientCapabilities: declared});

        h.emit(turnStarted());
        h.emit(turnCompleted());
        await h.waitForNotifications();
        await settle();

        expect(reports(h.scopedUpdates)).toEqual([]);
        expect(h.scopedUpdates.map(scoped => scoped.update.sessionUpdate)).toContain("state_update");
    });
});
