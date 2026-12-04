import {afterEach, describe, expect, it} from "vitest";
import {GOAL_CONTROL_METHOD} from "../../GoalExtension";
import type {ThreadGoal, ThreadGoalSetParams} from "../../app-server/v2";
import type {ExperimentalThreadForkParams} from "../../CodexAppServerClient";
import {connectSession, createThread, createTurn, sessionId, settle, type PromptSession} from "./v2-prompt-harness";

describe.each([1, 2] as const)("fork goal inheritance, ACP v%s", version => {
    let client: PromptSession;
    afterEach(() => client?.connection.close());

    it.each([["paused", false], ["active", false], ["active", true], [null, false]] as const)("inherits a %s goal and resumes independently (already running: %s)", async (status, alreadyRunning) => {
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
                thread: {...createThread(), id: forkId},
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
        expect(client.transcript.filter(entry => "codexRequest" in entry &&
            ["turn/start", "thread/goal/set"].includes(entry.codexRequest))).toEqual([]);
        if (sourceGoal === null) return;

        client.setCodexResponse("thread/goal/set", async raw => {
            const params = raw as ThreadGoalSetParams;
            expect(params).toEqual({threadId: forkId, status: "active"});
            if (!forkGoal) throw new Error("no goal exists");
            forkGoal = {...forkGoal, status: "active"};
            return {goal: forkGoal};
        });
        client.setCodexResponse("thread/read", async raw => ({
            thread: {...createThread(), id: (raw as {threadId: string}).threadId, status: alreadyRunning ? {type: "active", activeFlags: []} : {type: "idle"}},
        }));
        client.setTurnStart(async params => {
            expect(params["threadId"]).toBe(forkId);
            const turn = createTurn("inProgress", "resumed-turn");
            setTimeout(() => {
                client.emit({method: "turn/started", params: {threadId: forkId, turn}});
                client.emit({method: "turn/completed", params: {threadId: forkId, turn: createTurn("completed", turn.id)}});
            }, 1);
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
});
