// Read-only sessions must ask before applying a patch, including after a resume or fork.
import fs from "node:fs";
import path from "node:path";
import type {ForkSessionResponse, NewSessionResponse, ResumeSessionResponse, SessionOptionsResponse} from "@agentclientprotocol/sdk/unstable";
import {afterEach, beforeEach, expect, it} from "vitest";
import {ApprovalOptionId} from "../../permissions/option-ids";
import {createSpawnedAgentFixture, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {
    answerPermissions,
    connectAndLogin,
    describeIntegration,
    expectNoUnscriptedModelRequests,
    INTEGRATION_MODEL_ID,
    modelRequestInput,
    sendPrompt,
    stopAll,
    toolCallUpdates,
} from "./integration-fixture";
import {applyPatchResponse, type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

const CALL_ID = "call_patch";
const ADD_HELLO_PATCH = "*** Begin Patch\n*** Add File: hello.txt\n+edit-ok\n*** End Patch\n";

describeIntegration("integration: file edit approval", () => {
    let mock: MockResponsesServer;
    let agent: SpawnedAgentFixture;
    let sessionId: string;
    let workspace: {cwd: string; additionalDirectories: string[]};
    const model = {configId: "model", value: INTEGRATION_MODEL_ID.model};

    beforeEach(async () => {
        mock = await startMockResponsesServer();
        // An INITIAL_AGENT_MODE override would hide a failed restore.
        agent = await createSpawnedAgentFixture(async () => {}, {INITIAL_AGENT_MODE: undefined});
        await connectAndLogin(agent, mock.baseUrl);
        const extra = path.join(agent.workspaceDir, "..", "extra");
        fs.mkdirSync(extra);
        workspace = {cwd: agent.workspaceDir, additionalDirectories: [extra]};
    });

    afterEach(() => stopAll(agent, mock));

    async function open(mode: string) {
        const session = await agent.connection.request<NewSessionResponse>("session/new", {
            ...workspace, mcpServers: [], configOptions: [model, {configId: "mode", value: mode}],
        });
        expect(session.modes?.currentModeId).toBe(mode);
        sessionId = session.sessionId;
    }

    async function openSaved(mode: string) {
        await open(mode);
        mock.enqueue(textResponse("OK"));
        await sendPrompt(agent, sessionId, "Reply OK");
    }

    const selectMode = (value: string) => agent.connection.request("session/set_config_option", {sessionId, configId: "mode", value});

    async function restart() {
        agent = await agent.restart();
        await connectAndLogin(agent, mock.baseUrl);
    }

    function expectEditPermission(target: string) {
        const requests = agent.readPermissionRequests(target, "edit");
        expect(requests).toHaveLength(1);
        const {toolCall} = requests[0]!;
        expect(toolCall.locations?.some(l => l.path.endsWith("hello.txt"))).toBe(true);
        return toolCall.toolCallId;
    }

    it("writes the file when the user allows the edit", async () => {
        await open("read-only");
        mock.enqueue(applyPatchResponse(CALL_ID, ADD_HELLO_PATCH), textResponse("done"));
        answerPermissions(agent, "edit", ApprovalOptionId.AllowOnce);

        const response = await sendPrompt(agent, sessionId, "patch file");

        expect(response.stopReason).toBe("end_turn");
        const toolCallId = expectEditPermission(sessionId);
        const diffs = toolCallUpdates(agent, sessionId)
            .filter(u => u.toolCallId === toolCallId)
            .flatMap(u => u.content ?? [])
            .filter(c => c.type === "diff");
        expect(diffs.some(d => d.path.endsWith("hello.txt"))).toBe(true);
        expect(fs.readFileSync(path.join(workspace.cwd, "hello.txt"), "utf8")).toBe("edit-ok\n");
        expect(mock.promptRequests).toHaveLength(2);
        expect(modelRequestInput(mock, 1).some(i => i.type === "custom_tool_call_output" && i.call_id === CALL_ID)).toBe(true);
        expectNoUnscriptedModelRequests(mock);
    });

    it.each([
        {initial: "read-only", operation: "fork"},
        {initial: "read-only", operation: "restart"},
        {initial: "agent-full-access", operation: "close"},
        {initial: "agent-full-access", operation: "restart"},
    ])("asks before editing after $operation with the first turn in $initial", async ({initial, operation}) => {
        await openSaved(initial);
        if (initial !== "read-only") await selectMode("read-only");
        if (operation === "close") await agent.connection.request("session/close", {sessionId});
        if (operation === "restart") await restart();
        const preview = await agent.connection.request<SessionOptionsResponse>("session/options", {...workspace, sessionId});
        const params = {...workspace, mcpServers: [], sessionId, configOptions: [model]};
        const restored = operation === "fork"
            ? await agent.connection.request<ForkSessionResponse>("session/fork", params)
            : {sessionId, ...await agent.connection.request<ResumeSessionResponse>("session/resume", params)};
        const mode = expect.objectContaining({id: "mode", currentValue: "read-only"});
        expect(preview.configOptions).toContainEqual(mode);
        expect(restored.configOptions).toContainEqual(mode);

        mock.enqueue(applyPatchResponse(CALL_ID, ADD_HELLO_PATCH));
        answerPermissions(agent, "edit", ApprovalOptionId.Cancel);
        await sendPrompt(agent, restored.sessionId, "patch file");
        expectEditPermission(restored.sessionId);
        expect(fs.existsSync(path.join(workspace.cwd, "hello.txt"))).toBe(false);
        expectNoUnscriptedModelRequests(mock);
    });

    it("saves Read-only without changing the permissions of a running turn", async () => {
        await openSaved("agent-full-access");
        mock.setResponseHandler(async request => {
            if (!mock.promptRequests.includes(request)) return textResponse('{"title":"Integration test"}');
            if (mock.promptRequests.length === 2) {
                await selectMode("read-only");
                return applyPatchResponse(CALL_ID, ADD_HELLO_PATCH);
            }
            return textResponse("done");
        });
        await sendPrompt(agent, sessionId, "patch file");
        expect(agent.readPermissionRequests(sessionId, "edit")).toEqual([]);
        expect(fs.readFileSync(path.join(workspace.cwd, "hello.txt"), "utf8")).toBe("edit-ok\n");

        await restart();
        const resumed = await agent.connection.request("session/resume", {...workspace, mcpServers: [], sessionId});
        expect(resumed.configOptions).toContainEqual(expect.objectContaining({id: "mode", currentValue: "read-only"}));
    });

    it.each([
        {from: "agent-full-access", to: "permission-profile:review"},
        {from: "permission-profile:review", to: "agent-full-access"},
    ])("restores $to selected after a turn in $from", async ({from, to}) => {
        // The fixture recreates config.toml on restart. Neither selected mode is the default.
        const config = path.join(agent.codexHome, "config.toml");
        const profile = '\ndefault_permissions = ":workspace"\npermissions.review.extends = ":read-only"\n';
        fs.appendFileSync(config, profile);
        await openSaved(from);
        await selectMode(to);

        await restart();
        fs.appendFileSync(config, profile);
        const resumed = await agent.connection.request("session/resume", {...workspace, mcpServers: [], sessionId});
        expect(resumed.configOptions).toContainEqual(expect.objectContaining({id: "mode", currentValue: to}));
    });
});
