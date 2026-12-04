import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync} from "node:fs";
import path from "node:path";
import {Readable, Writable} from "node:stream";
import {expect, it, vi} from "vitest";
import {AgentMode} from "../../AgentMode";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID} from "./integration-fixture";
import {functionCallResponse, startMockResponsesServer, textResponse} from "./mock-responses-server";

type Sentinel = {pid: number; ppid: number; mode: string; label: string};

function sentinelProcesses(markerPath: string): Sentinel[] {
    if (!existsSync(markerPath)) return [];
    return readFileSync(markerPath, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as Sentinel);
}

function processStatus(pid: number): {running: boolean; state: string} {
    try {
        process.kill(pid, 0);
        if (process.platform === "linux") {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!;
            return {running: state !== "Z" && state !== "X", state};
        }
        return {running: true, state: "present"};
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH" && code !== "ENOENT") throw error;
        return {running: false, state: "gone"};
    }
}

async function waitForExit(pids: number[], message: string): Promise<void> {
    await vi.waitFor(() => {
        const running = pids.map(pid => ({pid, ...processStatus(pid)})).filter(status => status.running);
        expect(running, message).toEqual([]);
    }, {timeout: 10_000, interval: 50});
}

describeIntegration("integration: ACP v2 close releases child Codex subscriptions", () => {
    it.each(["direct", "wrapped"] as const)("unloads only the closed parent's native child subscriptions (%s helper)", async mode => {
        const mock = await startMockResponsesServer();
        const fixtureRoot = path.join(process.cwd(), "tmp", "child-subscription-tests");
        mkdirSync(fixtureRoot, {recursive: true});
        const root = mkdtempSync(path.join(fixtureRoot, `${mode}-`));
        const workspace = path.join(root, "workspace");
        const codexHome = path.join(root, "codex-home");
        mkdirSync(workspace);
        mkdirSync(codexHome);
        const markerPath = path.join(root, "sentinel-pids.jsonl");
        const sentinelPath = path.join(process.cwd(), "src", "__tests__", "integration", "child-subscription-mcp-sentinel.mjs");
        const helper = mode === "wrapped" ? "--wrapper" : "--mcp";
        const mcp = (label: string) => [{
            type: "stdio", name: `lifecycle_${label}`, command: process.execPath,
            args: [sentinelPath, helper, markerPath, label], env: [],
        }];
        writeCodexHomeConfig(codexHome, {
            model: INTEGRATION_MODEL_ID.model,
            model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
            web_search: "disabled",
            model_provider: "integration",
            "model_providers.integration.name": "Local integration mock",
            "model_providers.integration.base_url": mock.baseUrl,
            "model_providers.integration.wire_api": "responses",
        });
        appendFileSync(path.join(codexHome, "config.toml"), "\nthread_unload_delay_secs = 0\n[features.multi_agent_v2]\nenabled = true\n");
        const adapter = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
            cwd: process.cwd(),
            env: {...process.env, CODEX_HOME: codexHome, CODEX_SQLITE_HOME: codexHome, INITIAL_AGENT_MODE: AgentMode.AgentFullAccess.id},
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        adapter.stderr.on("data", chunk => { stderr += chunk.toString(); });
        const updates: Array<{sessionId: string; update: any}> = [];
        const stream = v2.ndJsonStream(Writable.toWeb(adapter.stdin), Readable.toWeb(adapter.stdout) as ReadableStream<Uint8Array>);
        const connection = v2.client().onNotification(v2.methods.client.session.update, ({params}) => { updates.push(params); }).connect(stream);
        const agent = connection.agent;
        const request = (method: string, params: unknown) => agent.request(method, params, {cancellationSignal: AbortSignal.timeout(20_000)});
        let childId: string | undefined;
        const cleanupPids = new Set<number>();
        try {
            await request(v2.methods.agent.initialize, {
                protocolVersion: 2, info: {name: "child-subscription-regression", version: "1"},
                capabilities: {auth: {_meta: {gateway: true}}},
            });
            await request(v2.methods.agent.auth.login, {methodId: "gateway", _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}}});

            const first = await request(v2.methods.agent.session.new, {cwd: workspace, mcpServers: mcp("parent")}) as {sessionId: string};
            const parentId = first.sessionId;
            await request(v2.methods.agent.session.setTitle, {sessionId: parentId, title: "Parent history fixture"});
            await vi.waitFor(() => expect(sentinelProcesses(markerPath).some(row => row.label === "parent" && row.mode === "--mcp")).toBe(true),
                {timeout: 10_000});
            const parentBefore = sentinelProcesses(markerPath).filter(row => row.label === "parent").map(row => row.pid);

            const second = await request(v2.methods.agent.session.new, {cwd: workspace, mcpServers: mcp("independent")}) as {sessionId: string};
            const independentId = second.sessionId;
            await request(v2.methods.agent.session.setTitle, {sessionId: independentId, title: "Independent history fixture"});
            await vi.waitFor(() => expect(sentinelProcesses(markerPath).some(row => row.label === "independent" && row.mode === "--mcp")).toBe(true),
                {timeout: 10_000});
            const independentPids = sentinelProcesses(markerPath).filter(row => row.label === "independent").map(row => row.pid);

            let parentCall = 0;
            let childCall = 0;
            mock.setResponseHandler(requestBody => {
                const metadata = (requestBody as {client_metadata?: Record<string, string>}).client_metadata?.["x-codex-turn-metadata"];
                const agentName = metadata ? (JSON.parse(metadata) as {agent_name?: string}).agent_name : undefined;
                if (agentName === "/root/worker") {
                    if (childCall++ === 0) return functionCallResponse("child-sentinel", "sentinel", {}, "mcp__lifecycle_parent");
                    return textResponse("CHILD_HISTORY_MARKER");
                }
                if (parentCall++ === 0) return functionCallResponse("spawn-child", "spawn_agent", {
                    task_name: "worker", fork_turns: "none", message: "Return CHILD_HISTORY_MARKER.",
                }, "collaboration");
                return textResponse("PARENT_HISTORY_MARKER");
            });
            const beforeChild = sentinelProcesses(markerPath).map(row => row.pid);
            await request(v2.methods.agent.session.prompt, {sessionId: parentId, prompt: [{type: "text", text: "Delegate and report the result."}]});
            await vi.waitFor(() => {
                const child = updates.find(entry => entry.sessionId === parentId && entry.update.sessionUpdate === "subagent_update");
                expect(child, stderr).toBeDefined();
                childId = child!.update.sessionId;
                expect(updates.some(entry => entry.sessionId === childId && entry.update.sessionUpdate === "agent_message_chunk"
                    && entry.update.content.type === "text" && entry.update.content.text.includes("CHILD_HISTORY_MARKER"))).toBe(true);
            }, {timeout: 20_000});
            await vi.waitFor(() => expect(sentinelProcesses(markerPath).some(row => !beforeChild.includes(row.pid))).toBe(true),
                {timeout: 10_000});
            const childPids = sentinelProcesses(markerPath).filter(row => !beforeChild.includes(row.pid)).map(row => row.pid);
            expect(childPids.length, stderr).toBeGreaterThan(0);
            const ownedParentAndChildPids = [...new Set([...parentBefore, ...childPids])];
            ownedParentAndChildPids.forEach(pid => cleanupPids.add(pid));
            independentPids.forEach(pid => cleanupPids.add(pid));
            console.info("CHILD_SUBSCRIPTION_BEFORE_CLOSE", JSON.stringify({mode, parentId, childId,
                parentAndChildHelperPids: ownedParentAndChildPids, independentSessionId: independentId, independentHelperPids: independentPids}));
            expect(ownedParentAndChildPids.every(pid => processStatus(pid).running), stderr).toBe(true);
            expect(independentPids.every(pid => processStatus(pid).running), stderr).toBe(true);
            expect(mock.unexpectedRequests, stderr).toBe(0);

            await request(v2.methods.agent.session.close, {sessionId: parentId});
            await waitForExit(ownedParentAndChildPids, `Parent and child MCP helpers remained after ACP close. ${stderr}`);
            expect(independentPids.every(pid => processStatus(pid).running), stderr).toBe(true);
            console.info("CHILD_SUBSCRIPTION_AFTER_PARENT_CLOSE", JSON.stringify({parentAndChildExited: ownedParentAndChildPids.every(pid => !processStatus(pid).running),
                independentStillRunning: independentPids.every(pid => processStatus(pid).running)}));

            const replayStart = updates.length;
            await request(v2.methods.agent.session.resume, {sessionId: parentId, cwd: workspace, mcpServers: [], replayFrom: {type: "start"}});
            await vi.waitFor(() => {
                const replay = updates.slice(replayStart);
                expect(replay.some(entry => entry.sessionId === parentId && entry.update.sessionUpdate === "agent_message_chunk"
                    && entry.update.content.type === "text" && entry.update.content.text.includes("PARENT_HISTORY_MARKER"))).toBe(true);
                expect(replay.some(entry => entry.sessionId === childId && entry.update.sessionUpdate === "agent_message_chunk"
                    && entry.update.content.type === "text" && entry.update.content.text.includes("CHILD_HISTORY_MARKER"))).toBe(true);
            }, {timeout: 10_000});
            console.info("CHILD_SUBSCRIPTION_HISTORY_REPLAY", JSON.stringify({parentHistory: true, childHistory: true, childId}));
            expect(independentPids.every(pid => processStatus(pid).running), stderr).toBe(true);
            await request(v2.methods.agent.session.close, {sessionId: parentId});
            await request(v2.methods.agent.session.close, {sessionId: independentId});
            await waitForExit(independentPids, `Independent session helpers remained after their own close. ${stderr}`);
            console.info("CHILD_SUBSCRIPTION_AFTER_INDEPENDENT_CLOSE", JSON.stringify({independentHelpersExited: independentPids.every(pid => !processStatus(pid).running)}));
            expect(mock.unexpectedRequests, stderr).toBe(0);
        } finally {
            connection.close();
            adapter.stdin.end();
            if (adapter.exitCode === null && adapter.signalCode === null) {
                const timeout = setTimeout(() => adapter.kill(), 4_000);
                try { await once(adapter, "exit"); }
                finally { clearTimeout(timeout); }
            }
            for (const row of sentinelProcesses(markerPath)) cleanupPids.add(row.pid);
            for (const pid of cleanupPids) {
                if (processStatus(pid).running) {
                    try { process.kill(pid, "SIGTERM"); } catch { /* The fixture process may exit between the check and signal. */ }
                }
            }
            await mock.close();
            removeDirectoryWithRetry(root);
        }
    });
});
