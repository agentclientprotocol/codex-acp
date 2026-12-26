import * as acp from "@agentclientprotocol/sdk/unstable";
import {expect, it} from "vitest";
import {GOAL_CONTROL_METHOD} from "../../AcpExtensions";
import {connectAndLogin, describeIntegration, openSession, sendPrompt, spawnAgent, stopAll} from "./integration-fixture";
import {isTitleRequest, startMockResponsesServer, textResponse} from "./mock-responses-server";

describeIntegration("integration: inherited goals", () => {
    it("resumes a paused goal on the fork without prompting the source again", async () => {
        const mock = await startMockResponsesServer();
        let agent: Awaited<ReturnType<typeof spawnAgent>> | undefined;
        try {
            agent = await spawnAgent();
            const {connection, workspaceDir} = agent;
            await connectAndLogin(agent, mock.baseUrl, {jetbrains: {air: {version: 1}}});
            const source = await openSession(agent);
            const paused: string[] = [];
            let target: string | null = null;
            mock.setResponseHandler(async request => {
                if (isTitleRequest(request)) return textResponse('{"title":"Guide"}');
                // Pause each active goal during its first model call to prevent another automatic turn.
                if (target) {
                    const sessionId = target;
                    target = null;
                    await connection.request(GOAL_CONTROL_METHOD, {sessionId, action: "pause"});
                    paused.push(sessionId);
                }
                return textResponse("done");
            });
            await sendPrompt(agent, source, "Start");
            target = source;
            await connection.request(GOAL_CONTROL_METHOD, {sessionId: source, action: "set", objective: "Write a guide"});
            expect(paused).toEqual([source]);
            const fork = await connection.request(acp.methods.agent.session.fork, {
                sessionId: source, cwd: workspaceDir, mcpServers: [],
            });
            target = fork.sessionId;
            await connection.request(GOAL_CONTROL_METHOD, {sessionId: fork.sessionId, action: "resume"});
            expect(paused).toEqual([source, fork.sessionId]);
            expect(agent.readText(fork.sessionId)).toContain("done");
        } finally {
            await stopAll(agent, mock);
        }
    });
});
