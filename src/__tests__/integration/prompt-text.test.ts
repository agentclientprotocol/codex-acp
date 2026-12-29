// Real codex-acp + real `codex app-server`; only the model is a local mock.
import {afterEach, beforeEach, expect, it} from "vitest";
import {globSync} from "node:fs";
import {mkdir, rename, writeFile} from "node:fs/promises";
import path from "node:path";
import {DEFAULT_TEST_MODEL_ID, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {
    agentText,
    connectAndLogin,
    describeIntegration,
    expectNoUnscriptedModelRequests,
    INTEGRATION_MODEL_ID,
    sendPrompt,
    spawnAgent,
    stopAll,
} from "./integration-fixture";
import {type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

describeIntegration("integration: text reply", () => {
    let mock: MockResponsesServer;
    let agent: SpawnedAgentFixture;
    let sessionId: string;

    beforeEach(async () => {
        // Start the mock model: a local HTTP server in place of the OpenAI API.
        mock = await startMockResponsesServer();
        // Spawn the agent: the codex-acp process, which starts `codex app-server` itself.
        agent = await spawnAgent();
        // Connect over ACP and log in through `gateway` with the mock's address.
        await connectAndLogin(agent, mock.baseUrl);
        const cwd = agent.workspaceDir;
        // Setup trusts the selected workspace even when it has no saved project trust entry.
        await mkdir(path.join(cwd, ".codex"), {recursive: true});
        await writeFile(path.join(cwd, ".codex", "config.toml"),
            `model = "${INTEGRATION_MODEL_ID.model}"\nmodel_reasoning_effort = "high"\nservice_tier = "fast"\n`);
        const preview = await agent.connection.request("session/options", {cwd});
        expect(preview.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({id: "model", currentValue: INTEGRATION_MODEL_ID.model}),
            expect.objectContaining({id: "reasoning_effort", currentValue: "high"}),
        ]));
        expect((await agent.connection.request("session/list", {cwd})).sessions).toEqual([]);
        const session = await agent.connection.request("session/new", {cwd, mcpServers: [], configOptions: [
            {configId: "model", value: INTEGRATION_MODEL_ID.model},
            {configId: "reasoning_effort", value: INTEGRATION_MODEL_ID.effort},
            {configId: "collaboration_mode", value: "plan"},
        ]});
        sessionId = session.sessionId;
        const live = await agent.connection.request("session/options", {cwd, sessionId});
        expect(live.configOptions).toContainEqual(expect.objectContaining({id: "fast-mode", currentValue: "fast"}));
        const resumed = await agent.connection.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(resumed.configOptions).toEqual(live.configOptions);
    });

    // Stop the agent and the mock, remove the temp dirs.
    afterEach(async () => {
        await stopAll(agent, mock);
    });

    it("sends a prompt's output schema to the model for one turn", async () => {
        const outputSchema = {
            type: "object", properties: {count: {type: "integer"}}, required: ["count"], additionalProperties: false,
        };
        mock.enqueue(textResponse('{"count":3}'), textResponse("Done"));
        await agent.connection.request("session/prompt", {
            sessionId, prompt: [{type: "text", text: "Count the words"}], _meta: {codex: {outputSchema}},
        });
        await sendPrompt(agent, sessionId, "Thanks");
        expect(mock.promptRequests[0]).toMatchObject({text: {format: {type: "json_schema", schema: outputSchema}}});
        expect(mock.promptRequests[1]).not.toHaveProperty("text.format.schema");
        expectNoUnscriptedModelRequests(mock);
    });

    it("keeps context across ephemeral prompts and saves only the ordinary session", async () => {
        const cwd = agent.workspaceDir;
        const {sessionId: ephemeralId} = await agent.connection.request("session/new", {
            cwd, mcpServers: [], _meta: {codex: {ephemeral: true}},
        });
        mock.enqueue(textResponse("First reply"), textResponse("Second reply"), textResponse("Saved reply"));
        await sendPrompt(agent, ephemeralId, "Remember the temporary marker");
        await sendPrompt(agent, ephemeralId, "What was the marker?");
        expect(mock.requests).toHaveLength(2);
        expect(JSON.stringify(mock.promptRequests[1])).toContain("Remember the temporary marker");
        await sendPrompt(agent, sessionId, "Save this conversation");
        await agent.connection.request("session/close", {sessionId: ephemeralId});
        await agent.connection.request("session/close", {sessionId});

        agent = await agent.restart();
        await connectAndLogin(agent, mock.baseUrl);
        const rollouts = globSync("{sessions,archived_sessions}/**/*.jsonl{,.zst}", {cwd: agent.codexHome});
        expect(rollouts).toEqual([expect.stringContaining(sessionId)]);
        const {sessions} = await agent.connection.request("session/list", {cwd});
        expect(sessions.map(session => session.sessionId)).toEqual([sessionId]);
        await agent.connection.request("session/resume", {cwd, sessionId, mcpServers: []});
        for (const method of ["session/resume", "session/load"] as const) {
            await expect(agent.connection.request(method, {cwd, sessionId: ephemeralId, mcpServers: []}))
                .rejects.toMatchObject({code: -32002, data: {sessionId: ephemeralId}});
        }
    });

    it("keeps the selected model and effort after a restart with different workspace defaults", async () => {
        mock.enqueue(textResponse("integ", "ration", "-ok"));
        const response = await sendPrompt(agent, sessionId, "say integration-ok");

        expect(response.stopReason).toBe("end_turn");
        expect(agentText(agent, sessionId)).toBe("integration-ok");
        expect(JSON.stringify(mock.promptRequests[0])).toContain("say integration-ok");

        await agent.connection.request("session/close", {sessionId});
        const cwd = agent.workspaceDir;
        await writeFile(path.join(cwd, ".codex", "config.toml"),
            `model = "${DEFAULT_TEST_MODEL_ID.model}"\nmodel_reasoning_effort = "high"\nservice_tier = "fast"\n`);
        agent = await agent.restart();
        await connectAndLogin(agent, mock.baseUrl);
        const preview = await agent.connection.request("session/options", {cwd, sessionId});
        const resumed = await agent.connection.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(preview.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({id: "collaboration_mode", currentValue: "plan"}),
            expect.objectContaining({id: "model", currentValue: INTEGRATION_MODEL_ID.model}),
            expect.objectContaining({id: "reasoning_effort", currentValue: INTEGRATION_MODEL_ID.effort}),
        ]));
        expect(preview.configOptions).toEqual(resumed.configOptions);
        mock.enqueue(textResponse("OK"));
        await sendPrompt(agent, sessionId, "Reply OK");
        const selected = {model: INTEGRATION_MODEL_ID.model, reasoning: {effort: INTEGRATION_MODEL_ID.effort}};
        expect(mock.promptRequests).toMatchObject([selected, selected]);
        expectNoUnscriptedModelRequests(mock);
    });

    it("rejects a provider failure over ACP v1 and accepts the next successful reply", async () => {
        mock.setErrorResponse({
            status: 400,
            body: {error: {type: "invalid_request_error", code: "model_not_found", message: "Model unavailable"}},
        });
        await expect(sendPrompt(agent, sessionId, "Hello")).rejects.toMatchObject({
            code: -32603, data: {message: "Codex turn failed.", codexErrorInfo: "modelNotFound"},
        });
        expect(agentText(agent, sessionId)).not.toBe("");

        mock.setErrorResponse(null);
        mock.enqueue(textResponse("The provider error is resolved."));
        await expect(sendPrompt(agent, sessionId, "Try again")).resolves.toMatchObject({stopReason: "end_turn"});
        expect(agentText(agent, sessionId)).toContain("The provider error is resolved.");
        expectNoUnscriptedModelRequests(mock);
    });

    it("falls back when saved settings disappear and recovers when the rollout returns", async () => {
        mock.enqueue(textResponse("OK"));
        await sendPrompt(agent, sessionId, "Reply with OK");
        await agent.connection.request("session/close", {sessionId});
        const cwd = agent.workspaceDir;
        const preview = () => agent.connection.request("session/options", {cwd, sessionId});
        const workspace = await agent.connection.request("session/options", {cwd});
        const saved = await preview();
        expect(saved.configOptions).toContainEqual(expect.objectContaining({id: "collaboration_mode", currentValue: "plan"}));
        expect(workspace.configOptions).toContainEqual(expect.objectContaining({id: "collaboration_mode", currentValue: "default"}));

        const files = globSync(`sessions/**/*-${sessionId}.jsonl{,.zst}`, {cwd: agent.codexHome});
        expect(files).toHaveLength(1);
        const rollout = path.join(agent.codexHome, files[0]!);
        const backup = path.join(agent.codexHome, "saved-rollout");
        await rename(rollout, backup);
        try {
            // The index still has the model and effort. Only the rollout has the collaboration mode.
            expect((await preview()).configOptions).toEqual(workspace.configOptions?.map(option =>
                option.id === "reasoning_effort" ? {...option, currentValue: INTEGRATION_MODEL_ID.effort} : option));
            await writeFile(rollout, "invalid session metadata\n", {flag: "wx"});
            await expect(preview()).rejects.toMatchObject({code: -32603});
        } finally {
            await rename(backup, rollout);
        }

        expect((await preview()).configOptions).toEqual(saved.configOptions);
        const resumed = await agent.connection.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(resumed.configOptions).toEqual(saved.configOptions);
        expect(mock.promptRequests).toHaveLength(1);
    });
});
