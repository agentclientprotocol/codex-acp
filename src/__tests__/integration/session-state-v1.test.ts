// Real codex-acp + real `codex app-server`; the model is a local mock.
import * as acp from "@agentclientprotocol/sdk/unstable";
import {afterEach, expect, it, vi} from "vitest";
import {AgentMode} from "../../AgentMode";
import {createSpawnedAgentFixture, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {describeIntegration, expectNoUnscriptedModelRequests, openSession, sendPrompt, stopAll} from "./integration-fixture";
import {
    execCommandResponse, functionCallResponse, type MockResponsesServer, startMockResponsesServer, textResponse,
} from "./mock-responses-server";

const running = {state: "running"};
const idle = (...background: Array<{type: string, title: string}>) => ({state: "idle", background});

async function connect(connection: acp.ClientContext, baseUrl: string): Promise<void> {
    await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
            auth: {_meta: {gateway: true}},
            _meta: {jetbrains: {air: {version: 1, capabilities: ["sessionState"]}}},
        },
        clientInfo: {name: "vitest", version: "1.0.0"},
    } as acp.InitializeRequest);
    await connection.request(acp.methods.agent.authenticate, {methodId: "gateway", _meta: {gateway: {baseUrl, headers: {}}}});
}

describeIntegration("integration: AIR session state report over ACP v1", () => {
    let mock: MockResponsesServer | undefined;
    let agent: SpawnedAgentFixture | undefined;

    afterEach(async () => {
        await stopAll(agent, mock);
        agent = undefined;
        mock = undefined;
    });

    /** Starts the adapter in full access mode, and without predicted prompts, which are model requests of their own. */
    async function start(): Promise<{agent: SpawnedAgentFixture, mock: MockResponsesServer, sessionId: string}> {
        const model = mock = await startMockResponsesServer();
        const started = agent = await createSpawnedAgentFixture(connection => connect(connection, model.baseUrl), {
            INITIAL_AGENT_MODE: AgentMode.AgentFullAccess.id,
            CODEX_ACP_PROMPT_SUGGESTIONS: "false",
        });
        return {agent: started, mock: model, sessionId: await openSession(started)};
    }

    function reports(from: SpawnedAgentFixture, sessionId: string): unknown[] {
        return from.readSessionUpdates(sessionId).flatMap(update => {
            const report = (update as {_meta?: {jetbrains?: {air?: {sessionState?: unknown}}}})._meta?.jetbrains?.air?.sessionState;
            return report === undefined ? [] : [report];
        });
    }

    it("lists a command that outlives its turn until the command exits", async () => {
        const {agent, mock, sessionId} = await start();
        mock.enqueue(
            execCommandResponse("background", {cmd: "sleep 4", workdir: agent.workspaceDir, yield_time_ms: 1_000}),
            textResponse("The command runs in the background."),
        );

        const response = await sendPrompt(agent, sessionId, "Start the background command");

        expect(response.stopReason).toBe("end_turn");
        const command = {type: "shell", title: "sleep 4"};
        expect(reports(agent, sessionId)).toEqual([running, idle(command)]);
        await vi.waitFor(() => expect(reports(agent, sessionId)).toEqual([running, idle(command), idle()]), {timeout: 15_000});
        expectNoUnscriptedModelRequests(mock);
    });

    it("lists a goal of the model until the model completes it in a turn that Codex starts itself", async () => {
        const {agent, mock, sessionId} = await start();
        mock.enqueue(
            functionCallResponse("create", "create_goal", {objective: "Keep the build green"}),
            textResponse("The goal is set."),
            functionCallResponse("complete", "update_goal", {status: "complete"}),
            textResponse("The goal is complete."),
        );

        const response = await sendPrompt(agent, sessionId, "Set a goal to keep the build green");

        expect(response.stopReason).toBe("end_turn");
        const goal = {type: "goal", title: "Keep the build green"};
        await vi.waitFor(() => expect(reports(agent, sessionId)).toEqual([running, idle(goal), running, idle()]), {timeout: 15_000});
        expectNoUnscriptedModelRequests(mock);
    });
});
