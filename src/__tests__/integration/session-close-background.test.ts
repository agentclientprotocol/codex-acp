import * as acp from "@agentclientprotocol/sdk/unstable";
import * as v2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {once} from "node:events";
import fs from "node:fs";
import path from "node:path";
import {Readable, Writable} from "node:stream";
import {expect, it, vi} from "vitest";
import {AgentMode} from "../../AgentMode";
import {ASYNC_TASK_STOP_METHOD} from "../../async-tasks/AsyncTaskExtension";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {
    connectAndLogin, describeIntegration, expectNoUnscriptedModelRequests, INTEGRATION_MODEL_ID,
    openSession, processStatus, runningPid, sendPrompt, spawnAgent, stopAll,
} from "./integration-fixture";
import {execCommandResponse, startMockResponsesServer, textResponse} from "./mock-responses-server";

function sleepCommand(name: string, yieldTimeMs: number) {
    return execCommandResponse(name, {cmd: `echo $$ > ${name}.pid; exec sleep 120`, yield_time_ms: yieldTimeMs});
}

// Cancelling before Codex reports the launch can stop the command during startup.
const foregroundStarted = expect.objectContaining({toolCallId: "foreground", status: "in_progress"});

describeIntegration("integration: session cancellation and close", () => {
    it.each([
        {method: acp.methods.agent.session.close},
        {method: ASYNC_TASK_STOP_METHOD, meta: {jetbrains: {air: {version: 1, capabilities: ["asyncTasks"]}}}},
    ])("stops the foreground command on cancel and the background command on $method", async ({method, meta}) => {
        const mock = await startMockResponsesServer();
        let agent: Awaited<ReturnType<typeof spawnAgent>> | undefined;
        const pids: number[] = [];
        try {
            agent = await spawnAgent(AgentMode.AgentFullAccess);
            await connectAndLogin(agent, mock.baseUrl, meta);
            const sessionId = await openSession(agent);
            mock.enqueue(sleepCommand("background", 1_000), textResponse("Background process started"));
            const response = await sendPrompt(agent, sessionId, "Start the background test process");
            expect(response.stopReason).toBe("end_turn");
            const pid = await runningPid(agent.workspaceDir, "background");
            pids.push(pid);

            mock.enqueue(sleepCommand("foreground", 30_000));
            const pending = sendPrompt(agent, sessionId, "Keep working in the foreground");
            const foreground = await runningPid(agent.workspaceDir, "foreground");
            pids.push(foreground);
            await vi.waitFor(() => expect(agent!.readSessionUpdates(sessionId)).toContainEqual(foregroundStarted));
            await agent.connection.notify(acp.methods.agent.session.cancel, {sessionId});
            expect((await pending).stopReason).toBe("cancelled");
            expect(processStatus(foreground).running).toBe(false);
            expect(processStatus(pid).running).toBe(true);

            if (method === ASYNC_TASK_STOP_METHOD) {
                const stop = await agent.connection.request(method, {sessionId, asyncTaskId: "background"});
                expect(stop).toEqual({stopped: true});
            } else {
                await agent.connection.request(method, {sessionId});
            }

            expect(processStatus(pid).running).toBe(false);
            expectNoUnscriptedModelRequests(mock);
        } finally {
            for (const pid of pids) if (processStatus(pid).running) process.kill(pid, "SIGTERM");
            await stopAll(agent, mock);
        }
    });

    it("releases a stdio MCP server on close and can immediately reopen the session", async () => {
        const mock = await startMockResponsesServer();
        let agent: Awaited<ReturnType<typeof spawnAgent>> | undefined;
        try {
            agent = await spawnAgent();
            await connectAndLogin(agent, mock.baseUrl);
            const cwd = agent.workspaceDir;
            const {sessionId} = await agent.createSession([{
                name: "test", command: process.execPath, env: [],
                args: ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); import(process.argv[2])",
                    path.join(cwd, "mcp.pid"), import.meta.resolve("mcp-hello-world/build/stdio.js")],
            }]);
            mock.enqueue(textResponse("OK"));
            await sendPrompt(agent, sessionId, "Persist this session");
            const pid = await runningPid(cwd, "mcp");
            const methods = acp.methods.agent.session;
            await agent.connection.request(methods.close, {sessionId});
            // Codex can report the thread closed shortly before the server exits. A leaked server runs for 60 s.
            await vi.waitFor(() => expect(processStatus(pid).running).toBe(false), {timeout: 5_000});
            await agent.connection.request(methods.resume, {sessionId, cwd, mcpServers: []});
            expectNoUnscriptedModelRequests(mock);
        } finally {
            await stopAll(agent, mock);
        }
    });

    it.each(["close", "rewind"])("lists and resumes ACP v2 background terminals, then stops work on session/%s", async ending => {
        const mock = await startMockResponsesServer();
        const temp = path.join(process.cwd(), "tmp");
        fs.mkdirSync(temp, {recursive: true});
        const root = fs.mkdtempSync(path.join(temp, "v2-background-"));
        const cwd = path.join(root, "workspace");
        const codexHome = path.join(root, "codex-home");
        fs.mkdirSync(cwd);
        fs.mkdirSync(codexHome);
        writeCodexHomeConfig(codexHome, {
            model: INTEGRATION_MODEL_ID.model, model_reasoning_effort: INTEGRATION_MODEL_ID.effort, web_search: "disabled",
        });
        const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
            cwd: process.cwd(), env: {...process.env, CODEX_HOME: codexHome, INITIAL_AGENT_MODE: AgentMode.AgentFullAccess.id},
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr.on("data", chunk => { stderr += chunk.toString(); });
        const updates: v2.UpdateSessionNotification[] = [];
        const connection = v2.client().onNotification(v2.methods.client.session.update, ({params}) => { updates.push(params); })
            .connect(v2.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>));
        const pids: number[] = [];
        try {
            const agent = connection.agent;
            const methods = v2.methods.agent;
            await agent.request(methods.initialize, {
                protocolVersion: 2, info: {name: "background-fixture", version: "1"},
                capabilities: {auth: {_meta: {gateway: true}}, session: {rewind: {}}},
            });
            await agent.request(methods.auth.login, {methodId: "gateway", _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}}});
            const {sessionId} = await agent.request(methods.session.new, {cwd});
            // Keep automatic title generation out of the scripted model requests.
            await agent.request(methods.session.setTitle, {sessionId, title: "Background fixture"});
            const latestState = () => updates.filter(entry => entry.sessionId === sessionId).map(entry => entry.update)
                .filter(v2.SessionUpdate.isStateUpdate).at(-1);
            const background = () => {
                const state = latestState();
                return Array.isArray(state?.background) ? state.background.filter(v2.BackgroundWork.isTerminal) : [];
            };
            for (const name of ["first", "second"]) {
                const start = updates.length;
                mock.enqueue(sleepCommand(name, 1_000), textResponse(`Started ${name}`));
                await agent.request(methods.session.prompt, {sessionId, prompt: [{type: "text", text: `Start the ${name} test process`}]});
                await vi.waitFor(() => {
                    expect(latestState()?.state, stderr).toBe("idle");
                    expect(background()).toHaveLength(pids.length + 1);
                }, {timeout: 10_000});
                const turn = updates.slice(start).filter(entry => entry.sessionId === sessionId).map(entry => entry.update);
                const reply = turn.findIndex(update => update.sessionUpdate === "agent_message_chunk");
                expect(reply).toBeGreaterThanOrEqual(0);
                expect(turn.slice(0, reply)).toContainEqual({sessionUpdate: "state_update", state: "running",
                    background: expect.arrayContaining(background())});
                pids.push(await runningPid(cwd, name));
            }
            const [first, second] = background();
            const addServer = () => agent.request(methods.session.resume, {
                sessionId, cwd, mcpServers: [{type: "http", name: "extra", url: "http://127.0.0.1:1/mcp"}],
            });
            await expect(addServer()).rejects.toMatchObject({code: -32602, message: expect.stringContaining("background terminals")});
            const beforeResume = updates.length;
            await agent.request(methods.session.resume, {sessionId, cwd});
            await vi.waitFor(() => {
                const sync = updates.slice(beforeResume).map(({update}) => update);
                for (const item of [first!, second!]) {
                    const announcement = sync.findIndex(update => v2.SessionUpdate.isTerminalUpdate(update)
                        && update.terminalId === item.terminalId && update.capabilities?.cancel != null);
                    const listed = sync.findIndex(update => v2.SessionUpdate.isStateUpdate(update) && Array.isArray(update.background)
                        && update.background.some(entry => v2.BackgroundWork.isTerminal(entry) && entry.terminalId === item.terminalId));
                    expect(announcement, JSON.stringify(sync)).toBeGreaterThanOrEqual(0);
                    expect(listed, JSON.stringify(sync)).toBeGreaterThan(announcement);
                }
            });
            mock.enqueue(sleepCommand("foreground", 30_000));
            await agent.request(methods.session.prompt, {sessionId, prompt: [{type: "text", text: "Keep working in the foreground"}]});
            const foreground = await runningPid(cwd, "foreground");
            pids.push(foreground);
            await vi.waitFor(() => expect(updates).toContainEqual({sessionId, update: foregroundStarted}));
            await expect(addServer()).rejects.toMatchObject({code: -32602, message: expect.stringContaining("in progress")});
            const foregroundStart = updates.length;
            expect(pids.every(pid => processStatus(pid).running)).toBe(true);
            await agent.request(methods.terminal.cancel, {sessionId, terminalId: first!.terminalId});
            await vi.waitFor(() => {
                expect(background()).toEqual([second]);
                expect(processStatus(pids[0]!).running).toBe(false);
            });
            expect(updates.slice(foregroundStart).some(({update}) => v2.SessionUpdate.isStateUpdate(update)
                && update.state === "idle")).toBe(false);
            await expect(agent.request(methods.terminal.cancel, {sessionId, terminalId: first!.terminalId}))
                .rejects.toMatchObject({code: -32602});

            if (ending === "rewind") {
                // Cut before the second background process, while the foreground command is still running.
                const cursor = updates.map(({update}) => update).filter(v2.SessionUpdate.isCursorUpdate)
                    .find(update => update.capabilities?.rewind != null)!;
                const before = updates.length;
                await agent.request(methods.session.rewind, {sessionId, cursorId: cursor.cursorId});
                const cut = updates.slice(before).map(({update}) => update);
                expect(cut.at(-1)).toEqual({sessionUpdate: "session_rewound", cursorId: cursor.cursorId});
                expect(cut).toContainEqual(expect.objectContaining({state: "idle", stopReason: "cancelled"}));
                expect(cut).toContainEqual(expect.objectContaining({
                    sessionUpdate: "terminal_update", terminalId: second!.terminalId, exitStatus: expect.anything(),
                }));
                await vi.waitFor(() => expect(pids.some(pid => processStatus(pid).running)).toBe(false));

                mock.enqueue(textResponse("After rewind"));
                await agent.request(methods.session.prompt, {sessionId, prompt: [{type: "text", text: "Continue"}]});
                await vi.waitFor(() => expect(latestState()).toMatchObject({state: "idle", stopReason: "end_turn"}));
                const history = JSON.stringify(mock.promptRequests.at(-1));
                expect(history).toContain("Start the first test process");
                expect(history).not.toContain("Start the second test process");
                expect(history).not.toContain("Keep working in the foreground");
                expectNoUnscriptedModelRequests(mock);
                return;
            }

            await agent.notify(methods.session.cancel, {sessionId});
            await vi.waitFor(() => expect(updates.slice(foregroundStart).some(({update}) => v2.SessionUpdate.isStateUpdate(update)
                && update.state === "idle" && update.stopReason === "cancelled"), stderr).toBe(true));
            expect(processStatus(foreground).running).toBe(false);
            expect(background()).toEqual([second]);
            expect(processStatus(pids[1]!).running).toBe(true);
            await agent.request(methods.session.close, {sessionId});
            // On macOS the process can still have a PID until the OS reaps it.
            await vi.waitFor(() => expect(processStatus(pids[1]!).running, stderr).toBe(false));
            expectNoUnscriptedModelRequests(mock);
        } finally {
            for (const pid of pids) if (processStatus(pid).running) process.kill(pid, "SIGTERM");
            connection.close();
            child.stdin.end();
            if (child.exitCode === null && child.signalCode === null) {
                const timeout = setTimeout(() => child.kill(), 4_000);
                try { await once(child, "exit"); }
                finally { clearTimeout(timeout); }
            }
            await mock.close();
            removeDirectoryWithRetry(root);
        }
    });
});
