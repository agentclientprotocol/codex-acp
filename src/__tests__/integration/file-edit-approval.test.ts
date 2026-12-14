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
        const session = await agent.connection.request<NewSessionResponse>("session/new", {
            ...workspace, mcpServers: [], configOptions: [model, {configId: "mode", value: "read-only"}],
        });
        sessionId = session.sessionId;
    });

    afterEach(() => stopAll(agent, mock));

    function expectEditPermission(target: string) {
        const requests = agent.readPermissionRequests(target, "edit");
        expect(requests).toHaveLength(1);
        const {toolCall} = requests[0]!;
        expect(toolCall.locations?.some(l => l.path.endsWith("hello.txt"))).toBe(true);
        return toolCall.toolCallId;
    }

    it("writes the file when the user allows the edit", async () => {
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

    it.each(["resume", "fork"] as const)("still asks before editing on the first turn after %s", async operation => {
        mock.enqueue(textResponse("OK"));
        await sendPrompt(agent, sessionId, "Reply OK");
        if (operation === "resume") {
            agent = await agent.restart();
            await connectAndLogin(agent, mock.baseUrl);
        }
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
});
