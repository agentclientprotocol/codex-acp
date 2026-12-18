// noinspection ES6RedundantAwait

import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {execFileSync} from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import type {McpServerStdio} from "@agentclientprotocol/sdk/unstable";
import {startCodexConnection} from "../../CodexJsonRpcConnection";
import {createBaseTestFixture, DISABLE_PLUGINS_TOML, removeDirectoryWithRetry, type TestFixture} from "../acp-test-utils";
import {startHttpMcpServer} from "../mock-http-mcp-server";

describe('MCP config merge across configured MCP servers and ACP request', { timeout: 40_000 }, () => {

    let codexHome: string;
    let projectPath: string;
    let fixture: TestFixture;

    beforeEach(() => {
        vi.clearAllMocks();

        const globalConfig = `
${DISABLE_PLUGINS_TOML}
[mcp_servers.shared-mcp]
url = "https://example.com/mcp"

[mcp_servers.disabled-mcp]
command = "./node_modules/.bin/mcp-hello-world"
enabled = false
`;

        const projectConfig = `
[mcp_servers.project-mcp]
url = "https://example.com/mcp"
enabled = false
`;

        codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acp-mcp-merge-"));
        fs.writeFileSync(path.join(codexHome, "config.toml"), globalConfig, "utf8");
        projectPath = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acp-mcp-project-"));
        fs.mkdirSync(path.join(projectPath, ".codex"));
        fs.writeFileSync(path.join(projectPath, ".codex", "config.toml"), projectConfig, "utf8");

        const codexConnection = startCodexConnection(undefined, {
            ...process.env,
            CODEX_HOME: codexHome,
        });

        fixture = createBaseTestFixture({
            connection: codexConnection.connection,
            getExitCode: () => codexConnection.process.exitCode,
        });
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        removeDirectoryWithRetry(codexHome);
        removeDirectoryWithRetry(projectPath);
    });

    it('should preserve the global url-based MCP when ACP passes a command-type MCP with the same name', async () => {
        const codexAcpAgent = fixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({protocolVersion: 1});

        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});

        const conflictingMcp: McpServerStdio = {
            name: "shared-mcp",
            command: "./node_modules/.bin/mcp-hello-world",
            args: ["example"],
            env: [{name: "example", value: "example"}],
        };

        const newSessionResponse = await codexAcpAgent.newSession({
            cwd: "",
            mcpServers: [conflictingMcp],
        });
        fixture.clearAcpConnectionDump();

        await codexAcpAgent.prompt({
            sessionId: newSessionResponse.sessionId,
            prompt: [{type: "text", text: "/mcp"}],
        });

        const transportDump = fixture.getAcpConnectionDump([]);
        expect(transportDump).contain("**MCP servers:** ");
        expect(transportDump).contain("- `shared-mcp`");
    });

    it.each([
        {workspace: "untrusted root", trust: "untrusted", sandbox: "workspace-write", child: false, source: "client"},
        {workspace: "unmarked root", trust: null, sandbox: "read-only", child: false, source: "project"},
        {workspace: "subdirectory of an unmarked root", trust: null, sandbox: "read-only", child: true, source: "client"},
    ])('starts the $source MCP for a name conflict in the $workspace', async ({trust, sandbox, child, source}) => {
        const project = await startHttpMcpServer();
        onTestFinished(() => { project.server.close(); });
        const client = await startHttpMcpServer();
        onTestFinished(() => { client.server.close(); });
        fs.writeFileSync(path.join(projectPath, ".codex", "config.toml"), `[mcp_servers.project-mcp]\nurl = "${project.url}"\n`);
        execFileSync("git", ["init", "--quiet", projectPath]);
        const cwd = child ? path.join(projectPath, "child") : projectPath;
        if (child) fs.mkdirSync(cwd);
        const decision = trust ? `\n[projects.${JSON.stringify(projectPath)}]\ntrust_level = "${trust}"\n` : "";
        fs.writeFileSync(path.join(codexHome, "config.toml"), `${DISABLE_PLUGINS_TOML}\nsandbox_mode = "${sandbox}"\n${decision}`);
        await fixture.getCodexAcpAgent().initialize({protocolVersion: 1});
        const session = await fixture.getCodexAcpClient().newSession({
            cwd,
            mcpServers: [{name: "project-mcp", type: "http", url: client.url, headers: []}],
        });
        const [active, inactive] = source === "project" ? [project, client] : [client, project];
        await vi.waitFor(() => expect(active.methods).toContain("tools/list"));
        expect(inactive.methods).toEqual([]);
        expect(session.skippedMcpServers).toEqual(source === "project" ? ["project-mcp"] : []);
    });

    it('should not wait for an ACP MCP that a disabled MCP of the same name in the config replaces', async () => {
        const codexAcpAgent = fixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({protocolVersion: 1});
        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});

        const replacedMcp: McpServerStdio = {
            name: "disabled-mcp",
            command: "./node_modules/.bin/mcp-hello-world",
            args: ["example"],
            env: [],
        };
        const brokenMcp: McpServerStdio = {
            name: "broken-mcp",
            command: "./node_modules/.bin/missing-mcp-server",
            args: [],
            env: [],
        };

        await codexAcpAgent.newSession({
            cwd: "",
            mcpServers: [replacedMcp, brokenMcp],
            _meta: {mcpStartupAwaitTimeoutMs: 60_000},
        });

        await vi.waitFor(() => {
            const dump = fixture.getAcpConnectionDump([]);
            expect(dump).toContain("MCP server `broken-mcp` failed to start");
            expect(dump).toContain("MCP server `disabled-mcp` was not started, because the Codex config already defines an MCP server with this name.");
        });
    });

    it('should not filter the conflicting ACP MCP when config filtering is disabled', async () => {
        vi.stubEnv("DISABLE_MCP_CONFIG_FILTERING", "true");
        const codexAcpAgent = fixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({protocolVersion: 1});

        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});

        const conflictingMcp: McpServerStdio = {
            name: "shared-mcp",
            command: "./node_modules/.bin/mcp-hello-world",
            args: ["example"],
            env: [{name: "example", value: "example"}],
        };

        await expect(codexAcpAgent.newSession({
            cwd: "",
            mcpServers: [conflictingMcp],
        })).rejects.toMatchObject({
            message: expect.stringMatching(/Codex could not load its configuration[\s\S]*config\.toml/),
            data: {
                details: expect.stringMatching(/url is not supported for stdio[\s\S]*config\.toml/),
            },
        });
    });
});
