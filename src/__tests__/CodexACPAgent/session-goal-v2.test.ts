import {afterEach, describe, expect, it} from 'vitest';
import {GOAL_CONTROL_METHOD} from '../../AcpExtensions';
import {
    sessionId,
    cwd,
    connectSession,
    turnStarted,
    turnCompleted,
    agentMessageDelta,
    settle,
    stateUpdates,
    createThreadGoal,
} from './v2-prompt-harness';
import {expectConformingV2SessionUpdates} from './v2-session-update-guard';
import type {ThreadGoal} from '../../app-server/v2';
import type {GoalSnapshot} from '../../GoalExtension';

describe('_session/goal', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        expectConformingV2SessionUpdates();
    });

    it('sends running/idle and renders the Codex-routed turn for a v2 goal set, with no user_message, then resolves', async () => {
        const client = await connectSession();
        closeClient = () => client.connection.close();
        const goal = createThreadGoal();
        client.setCodexResponse("thread/goal/set", async () => ({goal}));

        const goalRequest = client.request(GOAL_CONTROL_METHOD, {
            sessionId, action: "set", objective: goal.objective,
        });
        await settle();
        client.emit({method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal}});
        await settle();
        client.emit(turnStarted());
        await settle();
        client.emit(agentMessageDelta("Working on the goal"));
        await settle();
        client.emit(turnCompleted());

        await expect(goalRequest).resolves.toEqual({});
        await settle();

        expect(client.backend).not.toHaveBeenCalledWith("thread/settings/update", expect.anything());
        expect(client.backend).toHaveBeenCalledWith("thread/goal/set", {
            threadId: sessionId, objective: goal.objective, status: "active",
        });
        expect(client.backend).not.toHaveBeenCalledWith("thread/goal/get", expect.anything());
        expect(client.turnStartParams).toEqual([]);
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}, {state: "idle", stopReason: "end_turn"}]);
        const updates = client.scopedUpdates.map(({update}) => update.sessionUpdate);
        expect(updates.filter(kind => kind === "user_message_chunk" || kind === "agent_message_chunk")).toEqual(["agent_message_chunk"]);
    });

    it('does not resume with stale permissions if Codex rejects a profile selected during the update', async () => {
        const client = await connectSession(2, {codexResponses: {
            "permissionProfile/list": async () => ({data: [{id: "dev", allowed: true}], nextCursor: null}),
            "config/read": async () => ({config: {approval_policy: "never", approvals_reviewer: "auto_review"}}),
        }});
        closeClient = () => client.connection.close();
        const select = (value: string) => client.request("session/set_config_option", {
            sessionId, configId: "mode", type: "id", value,
        });
        await select("agent-full-access");
        client.setCodexResponse("thread/settings/update", async params => {
            if ("permissions" in (params as object)) throw new Error("Profile unavailable");
            await select("permission-profile:dev");
            return {};
        });
        await expect(client.request(GOAL_CONTROL_METHOD, {sessionId, action: "resume"})).rejects.toMatchObject({code: -32603});
        expect(client.backend).toHaveBeenCalledWith("thread/settings/update", {
            threadId: sessionId, permissions: "dev", approvalPolicy: "never", approvalsReviewer: "auto_review",
        });
        expect(client.backend).not.toHaveBeenCalledWith("thread/goal/set", expect.anything());
    });

    it.each(["clear", "pause", "close", "replace"])("does not start a goal after %s while applying permissions", async action => {
        const client = await connectSession();
        closeClient = () => client.connection.close();
        await client.request("session/set_config_option", {sessionId, configId: "mode", type: "id", value: "read-only"});
        client.setCodexResponse("thread/goal/clear", async () => ({cleared: false}));
        client.setCodexResponse("thread/goal/set", async () => {
            const goal = createThreadGoal({status: "paused"});
            setImmediate(() => client.emit({method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal}}));
            return {goal};
        });
        client.setCodexResponse("thread/settings/update", async () => {
            if (action === "close") await client.request("session/close", {sessionId});
            else if (action === "replace") await client.request("session/resume", {sessionId, cwd, mcpServers: []});
            else await client.request(GOAL_CONTROL_METHOD, {sessionId, action});
            return {};
        });
        await expect(client.request(GOAL_CONTROL_METHOD, {sessionId, action: "set", objective: "Ship it"})).resolves.toEqual({});
        expect(client.backend).toHaveBeenCalledWith("thread/settings/update", expect.anything());
        expect(client.backend).not.toHaveBeenCalledWith("thread/goal/set", expect.objectContaining({status: "active"}));
    });

    it.each([1, 2] as const)("keeps the latest goal snapshot through pause, resume and clear on v%s", async version => {
        const air = {_meta: {jetbrains: {air: {version: 1}}}};
        const client = await connectSession(version, {clientCapabilities: air, v1ClientCapabilities: air});
        closeClient = () => client.connection.close();
        const update = (goal: ThreadGoal) => client.emit({
            method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal},
        });
        client.setCodexResponse("thread/goal/set", async params => {
            const goal = createThreadGoal(params as Pick<ThreadGoal, "status">);
            setImmediate(async () => {
                update(goal);
                if (goal.status === "active") {
                    client.emit(turnStarted());
                    update(createThreadGoal({status: "complete"}));
                    await client.waitForNotifications();
                    client.emit(turnCompleted());
                }
            });
            return {goal};
        });
        // Codex sends no notification for an already cleared goal.
        client.setCodexResponse("thread/goal/clear", async () => ({cleared: false}));
        for (const action of ["pause", "resume", "clear"]) {
            await expect(client.request(GOAL_CONTROL_METHOD, {sessionId, action})).resolves.toEqual({});
        }
        const goals = client.scopedUpdates.flatMap(({update}) => {
            if (update.sessionUpdate !== "session_info_update") return [];
            const meta = update._meta as {jetbrains?: {air?: {goal?: GoalSnapshot | null}}} | undefined;
            const goal = meta?.jetbrains?.air?.goal;
            return goal === undefined ? [] : [goal?.status ?? null];
        });
        expect(goals).toEqual(["paused", "active", "complete", null]);
        expect(client.turnStartParams).toEqual([]);
    });

    it.each([1, 2] as const)("rejects an unknown session and a blank objective on v%s", async version => {
        const client = await connectSession(version);
        closeClient = () => client.connection.close();
        await expect(client.request(GOAL_CONTROL_METHOD, {
            sessionId: "no-such-session", action: "clear",
        })).rejects.toMatchObject({code: -32602});
        await expect(client.request(GOAL_CONTROL_METHOD, {
            sessionId, action: "set", objective: "   ",
        })).rejects.toMatchObject({code: -32602});
    });
});
