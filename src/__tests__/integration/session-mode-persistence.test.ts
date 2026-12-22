// Real codex-acp + real `codex app-server`; the model is a local mock.
// Codex must save a mode when it is selected: a session can close or restart before its next prompt.
import * as acp from "@agentclientprotocol/sdk/unstable";
import fs from "node:fs";
import path from "node:path";
import {afterEach, expect, it} from "vitest";
import {AgentMode, MODE_CONFIG_ID} from "../../AgentMode";
import {createSpawnedAgentFixture, initializeClient, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {describeIntegration, expectNoUnscriptedModelRequests, INTEGRATION_MODEL_ID, sendPrompt, stopAll} from "./integration-fixture";
import {applyPatchResponse, type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

const methods = acp.methods.agent.session;

describeIntegration("integration: session mode persistence", () => {
    let mock: MockResponsesServer | undefined;
    let agent: SpawnedAgentFixture | undefined;

    afterEach(async () => {
        await stopAll(agent, mock);
    });

    /** Opens a session in `mode` with a first prompt, so that Codex has saved it. */
    async function openSaved(mode: string, codexConfig = "") {
        mock = await startMockResponsesServer();
        const baseUrl = mock.baseUrl;
        agent = await createSpawnedAgentFixture(async connection => {
            await initializeClient(connection);
            await connection.request(acp.methods.agent.authenticate, {methodId: "gateway", _meta: {gateway: {baseUrl, headers: {}}}});
        });
        addCodexConfig(agent, codexConfig);
        const {sessionId} = await agent.connection.request(methods.new, {
            cwd: agent.workspaceDir, mcpServers: [], configOptions: [
                {configId: "model", value: INTEGRATION_MODEL_ID.model},
                {configId: MODE_CONFIG_ID, value: mode},
            ],
        });
        mock.enqueue(textResponse("OK"));
        await sendPrompt(agent, sessionId, "Persist this session");
        return {mock, agent, sessionId, cwd: agent.workspaceDir};
    }

    function addCodexConfig(current: SpawnedAgentFixture, toml: string) {
        const file = path.join(current.codexHome, "config.toml");
        fs.writeFileSync(file, toml + fs.readFileSync(file, "utf8"));
    }

    const selectMode = (current: SpawnedAgentFixture, sessionId: string, value: string) =>
        current.connection.request(methods.setConfigOption, {sessionId, configId: MODE_CONFIG_ID, value});

    const hasMode = (id: string) => expect.arrayContaining([expect.objectContaining({id: MODE_CONFIG_ID, currentValue: id})]);

    it.each(["close", "restart"])("keeps Read-only selected after Full access when a %s comes before the next prompt", async transition => {
        const {mock, sessionId, cwd, ...opened} = await openSaved(AgentMode.AgentFullAccess.id);
        await selectMode(opened.agent, sessionId, AgentMode.ReadOnly.id);

        agent = opened.agent;
        if (transition === "close") await agent.connection.request(methods.close, {sessionId});
        else agent = await agent.restart();
        const resumed = await agent.connection.request(methods.resume, {sessionId, cwd, mcpServers: []});
        expect(resumed.configOptions).toEqual(hasMode(AgentMode.ReadOnly.id));

        // The client cancels every permission request, so the file stays absent only if Codex asks first.
        mock.enqueue(applyPatchResponse("call_patch", "*** Begin Patch\n*** Add File: marker.txt\n+written\n*** End Patch\n"));
        await sendPrompt(agent, sessionId, "Add marker.txt");
        expect(agent.readPermissionRequests(sessionId, "edit")).toHaveLength(1);
        expect(fs.existsSync(path.join(cwd, "marker.txt"))).toBe(false);
        expectNoUnscriptedModelRequests(mock);
    });

    it("saves a mode selected during a running turn without changing that turn", async () => {
        const {mock, sessionId, cwd, ...opened} = await openSaved(AgentMode.AgentFullAccess.id);
        const replies = [applyPatchResponse("call_patch", "*** Begin Patch\n*** Add File: marker.txt\n+written\n*** End Patch\n"), textResponse("Done")];
        let started = () => {};
        let release = () => {};
        const turnStarted = new Promise<void>(resolve => { started = resolve; });
        const modeSelected = new Promise<void>(resolve => { release = resolve; });
        mock.setResponseHandler(async request => {
            if (!JSON.stringify(request).includes("Add marker.txt")) return textResponse('{"title":"Integration test"}');
            started();
            await modeSelected;
            return replies.shift();
        });
        const prompt = sendPrompt(opened.agent, sessionId, "Add marker.txt");
        await turnStarted;
        await selectMode(opened.agent, sessionId, AgentMode.ReadOnly.id);
        release();
        await prompt;
        expect(opened.agent.readPermissionRequests(sessionId, "edit")).toEqual([]);
        expect(fs.existsSync(path.join(cwd, "marker.txt"))).toBe(true);

        agent = await opened.agent.restart();
        const resumed = await agent.connection.request(methods.resume, {sessionId, cwd, mcpServers: []});
        expect(resumed.configOptions).toEqual(hasMode(AgentMode.ReadOnly.id));
    });

    it.each([
        {from: AgentMode.AgentFullAccess.id, to: "permission-profile:review"},
        {from: "permission-profile:review", to: AgentMode.AgentFullAccess.id},
    ])("keeps $to selected after $from", async ({from, to}) => {
        const profile = 'default_permissions = "review"\npermissions.review.extends = ":read-only"\n';
        const {sessionId, cwd, ...opened} = await openSaved(from, profile);
        await selectMode(opened.agent, sessionId, to);
        agent = await opened.agent.restart();
        addCodexConfig(agent, profile); // The restart rewrites config.toml.
        const resumed = await agent.connection.request(methods.resume, {sessionId, cwd, mcpServers: []});
        expect(resumed.configOptions).toEqual(hasMode(to));
    });
});
