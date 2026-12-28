import {afterEach, describe, expect, it} from "vitest";
import {GOAL_CONTROL_METHOD} from "../../GoalExtension";
import type {ThreadGoal, ThreadGoalSetParams} from "../../app-server/v2";
import type {ExperimentalThreadForkParams} from "../../CodexAppServerClient";
import {
    codexResponse, connectSession, createThread, createThreadGoal, createTurn, cwd,
    sessionId, settle, turnCompleted, turnStarted, type PromptSession,
} from "./v2-prompt-harness";

describe.each([1, 2] as const)("fork goal inheritance, ACP v%s", version => {
    let client: PromptSession;
    afterEach(() => client?.connection.close());

    it.each([
        ["paused", false], ["active", false], ["active", true], [null, false],
    ] as const)("inherits a %s goal and resumes independently (already running: %s)", async (status, alreadyRunning) => {
        client = await connectSession(version);
        const forkId = "goal-fork";
        const sourceGoal: ThreadGoal | null = status === null ? null : {
            threadId: sessionId, objective: "Finish the migration", status,
            tokenBudget: 10000, tokensUsed: 1234, timeUsedSeconds: 42, createdAt: 10, updatedAt: 20,
        };
        let forkGoal: ThreadGoal | null = null;
        client.setCodexResponse("thread/fork", async raw => {
            const params = raw as ExperimentalThreadForkParams;
            // Codex copies the current goal only when continuation is explicitly deferred.
            if (params.deferGoalContinuation && sourceGoal) forkGoal = {...sourceGoal, threadId: forkId};
            return {
                thread: {...createThread(), id: forkId, forkedFromId: sessionId},
                model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
            };
        });
        client.setCodexResponse("thread/goal/get", async raw => ({
            goal: (raw as {threadId: string}).threadId === forkId ? forkGoal : sourceGoal,
        }));

        await expect(client.request("session/fork", {
            sessionId, cwd: "/workspace", mcpServers: [],
        })).resolves.toMatchObject({sessionId: forkId});
        expect(await client.appServer.threadGoalGet({threadId: forkId})).toEqual({
            goal: sourceGoal ? {...sourceGoal, threadId: forkId} : null,
        });
        expect(client.turnStartParams).toEqual([]);
        expect(client.backend).not.toHaveBeenCalledWith("thread/goal/set", expect.anything());
        if (sourceGoal === null) return;

        client.setCodexResponse("thread/goal/set", async raw => {
            const params = raw as ThreadGoalSetParams;
            expect(params).toEqual({threadId: forkId, status: "active"});
            if (!forkGoal) throw new Error("no goal exists");
            forkGoal = {...forkGoal, status: "active"};
            return {goal: forkGoal};
        });
        client.setCodexResponse("thread/read", async raw => ({
            thread: {
                ...createThread(), id: (raw as {threadId: string}).threadId, forkedFromId: sessionId,
                status: alreadyRunning ? {type: "active", activeFlags: []} : {type: "idle"},
            },
        }));
        client.setTurnStart(async params => {
            expect(params["threadId"]).toBe(forkId);
            const turn = createTurn("inProgress", "resumed-turn");
            setImmediate(() => {
                client.emit({method: "turn/started", params: {threadId: forkId, turn}});
                client.emit({method: "turn/completed", params: {threadId: forkId, turn: createTurn("completed", turn.id)}});
            });
            return {turn};
        });
        const resumed = client.request(GOAL_CONTROL_METHOD, {sessionId: forkId, action: "resume"});
        await settle();
        client.emit({method: "thread/goal/updated", params: {threadId: forkId, turnId: null, goal: forkGoal!}});
        // No automatic turn follows goal/set while Codex holds the inherited deferral.
        await expect(resumed).resolves.toEqual({});
        expect(client.turnStartParams).toHaveLength(alreadyRunning ? 0 : 1);
        expect(await client.appServer.threadGoalGet({threadId: forkId})).toEqual({goal: {...sourceGoal, threadId: forkId, status: "active"}});
        expect(await client.appServer.threadGoalGet({threadId: sessionId})).toEqual({goal: sourceGoal});
    });

    it.each(["idle", "used", "cleared", "started", "replaced", "reattached while active"] as const)("resumes only an untouched restored fork (%s)", async state => {
        client = await connectSession(version, {openSession: false});
        const thread = {...createThread(), forkedFromId: "source"};
        const goal = createThreadGoal();
        client.setCodexResponse("thread/read", async () => ({thread}));
        client.setCodexResponse("thread/resume", async () => ({...codexResponse("thread/resume") as object, thread}));
        client.setCodexResponse("thread/goal/get", async () => ({goal}));
        await client.request("session/resume", {sessionId, cwd, mcpServers: []});
        await settle();
        if (state === "reattached while active") {
            client.setCodexResponse("thread/resume", async () => ({
                ...codexResponse("thread/resume") as object,
                thread: {...thread, status: {type: "active", activeFlags: []}},
            }));
            await client.request("session/resume", {sessionId, cwd, mcpServers: []});
            client.emit(turnCompleted());
            await client.waitForNotifications();
        }
        client.setCodexResponse("thread/turns/list", async () => ({
            data: [{...createTurn("completed"), startedAt: thread.createdAt + (state === "used" ? 1 : -1)}],
            nextCursor: null,
        }));
        client.setCodexResponse("thread/goal/set", async () => ({goal}));
        client.setCodexResponse("thread/goal/clear", async () => {
            setImmediate(() => client.emit({method: "thread/goal/cleared", params: {threadId: sessionId}}));
            return {cleared: true};
        });
        client.setCodexResponse("thread/goal/get", async () => {
            // A stale read can finish after a clear or a new turn.
            if (state === "cleared") await client.request(GOAL_CONTROL_METHOD, {sessionId, action: "clear"});
            if (state === "started") client.emit(turnStarted("automatic"));
            if (state === "replaced") return {goal: {...goal, objective: "Different work"}};
            return {goal};
        });
        client.setTurnStart(async () => {
            setImmediate(() => {
                client.emit(turnStarted());
                client.emit(turnCompleted());
            });
            return {turn: createTurn("inProgress")};
        });
        const resume = client.request(GOAL_CONTROL_METHOD, {sessionId, action: "resume"});
        await settle();
        client.emit({method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal}});
        await expect(resume).resolves.toEqual({});
        expect(client.turnStartParams).toHaveLength(state === "idle" ? 1 : 0);
        if (state === "started") client.emit(turnCompleted("automatic"));
        if (state === "cleared") expect(client.backend).toHaveBeenCalledWith("thread/goal/clear", {threadId: sessionId});
    });
});
