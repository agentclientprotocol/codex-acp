import {describe, expect, it, vi} from "vitest";
import {ResponseError} from "vscode-jsonrpc/node";
import {createCodexMockTestFixture, createTestModel} from "../acp-test-utils";

const sessionId = "01a25ae4-4945-7442-b803-39d38805b2cb";

// The `thread/resume` errors of Codex 0.174.0, captured from a live app-server.
const codexErrors = {
    // A resume that asks for another provider than the thread's own. Codex sends only text here.
    mismatch: new ResponseError(-32600,
        "failed to load configuration: Cannot change this thread's model provider from `wire` to `custom-gateway` on resume."),
    notConfigured: new ResponseError(-32600,
        "This chat uses model provider “custom-gateway”, which is no longer configured. Restore this provider’s configuration to continue.",
        {type: "modelProviderNotConfigured", modelProvider: "custom-gateway"}),
    policyConflict: new ResponseError(-32600,
        "This chat uses model provider “wire”, but your organization requires “openai”. Contact your administrator or start a new chat using the required provider.",
        {type: "modelProviderPolicyConflict", modelProvider: "wire", requiredModelProvider: "openai"}),
};

function createFixture(error: Error) {
    const fixture = createCodexMockTestFixture();
    const client = fixture.getCodexAcpClient();
    const appServer = fixture.getCodexAppServerClient();
    client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
    client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
    client.listSkills = vi.fn().mockResolvedValue({data: []});
    appServer.listModels = vi.fn().mockResolvedValue({data: [createTestModel()], nextCursor: null});
    appServer.threadResume = vi.fn().mockRejectedValue(error);
    appServer.threadRead = vi.fn().mockResolvedValue({thread: {id: sessionId, modelProvider: "wire"}});
    return {agent: fixture.getCodexAcpAgent(), appServer};
}

describe("a session that cannot continue on the current model provider", () => {
    it.each(["loadSession", "resumeSession"] as const)("fails %s with a typed error", async (method) => {
        const results: Record<string, unknown> = {};
        for (const [name, codexError] of Object.entries(codexErrors)) {
            const {agent, appServer} = createFixture(codexError);
            const error = await agent[method]({sessionId, cwd: "/test/cwd", mcpServers: []}).catch(e => e);
            results[name] = {code: error.code, message: error.message, data: error.data};
            expect(appServer.threadResume).toHaveBeenCalledWith(expect.objectContaining({modelProvider: "openai"}));
            expect(() => agent.getSessionState(sessionId)).toThrow(`Session ${sessionId} not found`);
        }
        await expect(`${JSON.stringify(results, null, 2)}\n`)
            .toMatchFileSnapshot("data/session-model-provider/resume-errors.json");
    });
});
