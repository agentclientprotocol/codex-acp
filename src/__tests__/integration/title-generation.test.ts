import {appendFile, readFile} from "node:fs/promises";
import {join} from "node:path";
import {expect, it, onTestFinished, vi} from "vitest";
import {CODEX_HOOKS_LIST_METHOD, CODEX_HOOKS_TRUST_METHOD, type CodexHookIdentity} from "../../CodexHookTrust";
import {createSpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {startHttpMcpServer} from "../mock-http-mcp-server";
import {connectAndLogin, describeIntegration, openSession, sendPrompt} from "./integration-fixture";
import {startMockResponsesServer, textResponse} from "./mock-responses-server";

describeIntegration("integration: title generation", () => {
    it("runs the startup hook only for the session and leaves its disabled MCP server stopped", async () => {
        const mcp = await startHttpMcpServer();
        onTestFinished(() => { mcp.server.close(); });
        const mock = await startMockResponsesServer();
        onTestFinished(() => mock.close());
        const command = "node -e \"require('node:fs').appendFileSync('starts.log', 'start')\"";
        const agent = await createSpawnedAgentFixture(async () => {}, {
            CODEX_CONFIG: JSON.stringify({
                hooks: {SessionStart: [{hooks: [{type: "command", command}]}]},
                mcp_servers: {docs: {enabled: false}},
            }),
        });
        onTestFinished(() => agent.dispose());
        // The server is enabled in the user's config but disabled by the client for the main thread.
        await appendFile(join(agent.codexHome, "config.toml"), `\n[mcp_servers.docs]\nurl = "${mcp.url}"\n`);
        await connectAndLogin(agent, mock.baseUrl);
        const cwd = agent.workspaceDir;
        const {hooks} = await agent.connection.request<{hooks: CodexHookIdentity[]}>(CODEX_HOOKS_LIST_METHOD, {cwd});
        await agent.connection.request(CODEX_HOOKS_TRUST_METHOD, {cwd, hooks});

        const sessionId = await openSession(agent);
        mock.enqueue(textResponse("OK"));
        await sendPrompt(agent, sessionId, "Reply with OK");
        await vi.waitFor(() => expect(agent.readSessionUpdates(sessionId)).toContainEqual(
            expect.objectContaining({sessionUpdate: "session_info_update", title: "Integration test"}),
        ), {timeout: 10_000});

        expect(await readFile(join(cwd, "starts.log"), "utf8")).toBe("start");
        expect(mcp.methods).toEqual([]);
    });
});
