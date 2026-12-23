// Real codex-acp + real `codex app-server`; the model is a local mock.
// Codex reports why a thread cannot continue on the current model provider partly as text only, so this test
// fails when a Codex update changes the errors so that the adapter no longer recognizes them.
import * as acp from "@agentclientprotocol/sdk/unstable";
import {afterEach, expect, it} from "vitest";
import {createSpawnedAgentFixture, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {describeIntegration, expectNoUnscriptedModelRequests, sendPrompt, stopAll} from "./integration-fixture";
import {type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

describeIntegration("integration: session model provider", () => {
    let mock: MockResponsesServer | undefined;
    let agent: SpawnedAgentFixture | undefined;

    afterEach(async () => {
        await stopAll(agent, mock);
    });

    it("rejects resuming a chat on another provider, and resumes it once its routing is back", async () => {
        mock = await startMockResponsesServer();
        const baseUrl = mock.baseUrl;
        // Without the gateway, sessions run on `mock`, a provider from the config that needs no login.
        let gateway = false;
        agent = await createSpawnedAgentFixture(async connection => {
            await connection.request(acp.methods.agent.initialize, {
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities: {auth: {_meta: {gateway: true}}},
                clientInfo: {name: "vitest", version: "1.0.0"},
            });
            if (gateway) {
                await connection.request(acp.methods.agent.authenticate, {methodId: "gateway", _meta: {gateway: {baseUrl, headers: {}}}});
            }
        }, {
            CODEX_CONFIG: JSON.stringify({
                model_provider: "mock",
                model_providers: {mock: {name: "Mock", base_url: baseUrl, wire_api: "responses"}},
            }),
        });
        const cwd = agent.workspaceDir;
        const resume = (sessionId: string) => agent!.connection.request(acp.methods.agent.session.resume, {sessionId, cwd, mcpServers: []});
        // Codex writes the rollout of a thread on its first prompt.
        const startChat = async () => {
            const {sessionId} = await agent!.createSession();
            mock!.enqueue(textResponse("OK"));
            await sendPrompt(agent!, sessionId, "Reply with OK");
            return sessionId;
        };
        const placeholders = new Map<string, string>();
        // Only what the adapter recognizes: a reworded Codex text that still matches does not fail the test.
        const failure = (sessionId: string) => resume(sessionId).then(() => null, (err: acp.RequestError) => {
            const {details: _details, ...data} = err.data as Record<string, unknown>;
            return {code: err.code, data: {...data, ...data["sessionId"] === sessionId && {sessionId: placeholders.get(sessionId)}}};
        });

        const mockChat = await startChat();
        placeholders.set(mockChat, "<mock chat>");
        gateway = true;
        agent = await agent.restart();
        const gatewayChat = await startChat();
        placeholders.set(gatewayChat, "<gateway chat>");
        const mismatch = await failure(mockChat);
        gateway = false;
        agent = await agent.restart();
        const notConfigured = await failure(gatewayChat);

        await expect(`${JSON.stringify({mismatch, notConfigured}, null, 2)}\n`)
            .toMatchFileSnapshot("data/session-model-provider/resume-errors.json");
        await expect(resume(mockChat)).resolves.toBeDefined();
        expectNoUnscriptedModelRequests(mock);
    });
});
