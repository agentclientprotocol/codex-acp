import type {SessionOptionsResponse} from "@agentclientprotocol/sdk/unstable";
import {execFileSync} from "node:child_process";
import {appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it, onTestFinished} from "vitest";
import {createSpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {connectAndLogin, describeIntegration} from "./integration-fixture";
import {startMockResponsesServer} from "./mock-responses-server";

describeIntegration("integration: project trust", () => {
    it.each([
        {name: "trusted Git root", saved: "trusted", sandbox: "read-only", effort: "high"},
        {name: "untrusted Git root", saved: "untrusted", sandbox: "workspace-write", effort: "low"},
        {name: "untrusted main checkout", saved: "untrusted", worktree: true, sandbox: "workspace-write", effort: "low"},
        {name: "CODEX_CONFIG override", saved: "trusted", override: "untrusted", sandbox: "workspace-write", effort: "low"},
        {name: "unset with default permissions", effort: "high"},
        {name: "unset in read-only mode", sandbox: "read-only", effort: "high"},
        {name: "unset in a writable workspace", sandbox: "workspace-write", effort: "high"},
    ])("preserves project settings and saved trust for $name", async ({saved, override, worktree, sandbox, effort}) => {
        const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-acp-trust.")));
        onTestFinished(() => rm(dir, {recursive: true, force: true}));
        const repo = join(dir, "repo");
        execFileSync("git", ["init", "--quiet", repo]);
        const checkout = worktree ? join(dir, "linked") : repo;
        if (worktree) {
            execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com",
                "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "Initial"]);
            execFileSync("git", ["-C", repo, "worktree", "add", "--quiet", "--detach", checkout]);
        }
        const cwd = join(checkout, "child");
        await mkdir(join(cwd, ".codex"), {recursive: true});
        await writeFile(join(cwd, ".codex", "config.toml"), 'model_reasoning_effort = "high"\n');

        const mock = await startMockResponsesServer();
        onTestFinished(() => mock.close());
        const agent = await createSpawnedAgentFixture(async () => {}, {
            CODEX_CONFIG: JSON.stringify(override ? {projects: {[repo]: {trust_level: override}}} : {}),
        });
        onTestFinished(() => agent.dispose());
        const configPath = join(agent.codexHome, "config.toml");
        const decision = saved ? `[projects.${JSON.stringify(repo)}]\ntrust_level = "${saved}"\n` : "";
        const permissions = sandbox ? `sandbox_mode = "${sandbox}"\n` : "";
        await appendFile(configPath, `\n${permissions}${decision}`);
        const before = await readFile(configPath, "utf8");
        await connectAndLogin(agent, mock.baseUrl);

        const other = join(dir, "other");
        await mkdir(other);
        const workspace = {cwd, additionalDirectories: [checkout, other]};
        const options = await agent.connection.request<SessionOptionsResponse>("session/options", workspace);
        const session = await agent.connection.request("session/new", {...workspace, mcpServers: []});
        const expected = expect.objectContaining({id: "reasoning_effort", currentValue: effort});
        expect(options.configOptions).toContainEqual(expected);
        expect(session.configOptions).toContainEqual(expected);
        expect(await readFile(configPath, "utf8")).toBe(before);
    });
});
