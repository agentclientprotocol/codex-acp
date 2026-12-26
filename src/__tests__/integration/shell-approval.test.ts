import * as acp from "@agentclientprotocol/sdk/unstable";
import fs from "node:fs";
import path from "node:path";
import {afterEach, expect, it, vi} from "vitest";
import {ApprovalOptionId} from "../../permissions/option-ids";
import {createPermissionResponder} from "../CodexACPAgent/e2e/permission-responders";
import type {SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {
    connectAndLogin,
    describeIntegration,
    expectNoUnscriptedModelRequests,
    modelRequestInput,
    openSession,
    sendPrompt,
    spawnAgent,
    stopAll,
    toolCallUpdates,
} from "./integration-fixture";
import {execCommandResponse, type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

const CALL_ID = "call_shell";
const modes = ["read-only", "external-sandbox"] as const;

describeIntegration("integration: shell approval", () => {
    let mock: MockResponsesServer;
    let agent: SpawnedAgentFixture;

    afterEach(async () => {
        vi.unstubAllEnvs();
        await stopAll(agent, mock);
    });

    async function runCommand(modeId: typeof modes[number], choice: ApprovalOptionId, resume = false) {
        vi.stubEnv("CODEX_ACP_EXTERNAL_SANDBOX", "true");
        mock = await startMockResponsesServer();
        agent = await spawnAgent();
        await connectAndLogin(agent, mock.baseUrl);
        const sessionId = await openSession(agent);
        if (modeId === "external-sandbox") {
            await agent.connection.request(acp.methods.agent.session.setMode, {sessionId, modeId});
        }
        const marker = path.join(agent.workspaceDir, "marker.txt");

        // Read-only asks on escalation. Host sandbox must ask even for an ordinary write.
        mock.enqueue(execCommandResponse(CALL_ID, {
            cmd: `touch '${marker}' && echo shell-ok`,
            ...(modeId === "read-only" && {sandbox_permissions: "require_escalated", justification: "integration test"}),
        }));
        if (choice === ApprovalOptionId.AllowOnce) mock.enqueue(textResponse("done"));
        const answer = createPermissionResponder("execute", choice);
        agent.setPermissionResponder(async request => {
            // Codex sends the open approval request again after a resume.
            if (resume) await agent.connection.request(acp.methods.agent.session.resume, {sessionId, cwd: agent.workspaceDir, mcpServers: []});
            return answer(request);
        });
        const response = await sendPrompt(agent, sessionId, "run shell");

        const requests = agent.readPermissionRequests(sessionId, "execute");
        expect(requests).toHaveLength(1);
        expectNoUnscriptedModelRequests(mock);
        const updates = toolCallUpdates(agent, sessionId).filter(u => u.toolCallId === CALL_ID);
        return {response, request: requests[0]!, updates, marker};
    }

    it.each([
        ["read-only", false], ["external-sandbox", false], ["read-only", true],
    ] as const)("runs the command when the user allows it (%s, resumed before the answer: %s)", async (mode, resume) => {
        const {response, request, updates, marker} = await runCommand(mode, ApprovalOptionId.AllowOnce, resume);
        expect(response.stopReason).toBe("end_turn");
        expect(request.options.map(o => o.optionId)).toEqual([
            ApprovalOptionId.AllowOnce, ApprovalOptionId.AcceptWithExecpolicyAmendment, ApprovalOptionId.Cancel,
        ]);
        expect(fs.existsSync(marker)).toBe(true);
        expect(updates).toContainEqual(expect.objectContaining({status: "completed"}));
        // Codex can stream the output before completion.
        expect(JSON.stringify(updates)).toContain("shell-ok");
        expect(mock.promptRequests).toHaveLength(2);
        const output = modelRequestInput(mock, 1).find(i => i.type === "function_call_output" && i.call_id === CALL_ID);
        expect(JSON.stringify(output)).toContain("shell-ok");
    });

    it.each(modes)("does not run the command when the user rejects it (%s)", async mode => {
        const {response, updates, marker} = await runCommand(mode, ApprovalOptionId.Cancel);
        expect(response.stopReason).toBe("cancelled");
        expect(updates).toContainEqual(expect.objectContaining({status: "failed"}));
        expect(fs.existsSync(marker)).toBe(false);
    });
});
