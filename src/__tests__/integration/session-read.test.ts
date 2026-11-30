import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {Readable, Writable} from "node:stream";
import {expect, it} from "vitest";
import {AgentMode} from "../../AgentMode";
import {createSpawnedAgentFixture, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {agentTexts, terminalOutput, type Notification} from "../session-read-test-utils";
import {connectAndLogin, expectNoUnscriptedModelRequests, openSession, sendPrompt, stopAll} from "./integration-fixture";
import {execCommandResponse, startMockResponsesServer, textResponse} from "./mock-responses-server";

function spawnReader(version: 1 | 2, codexHome: string) {
    const processHandle = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: process.cwd(), env: {...process.env, CODEX_HOME: codexHome}, stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    processHandle.stderr.on("data", chunk => { stderr += chunk.toString(); });
    const stream = acp.ndJsonStream(Writable.toWeb(processHandle.stdin), Readable.toWeb(processHandle.stdout) as ReadableStream<Uint8Array>);
    const updates: Notification[] = [];
    const connection = version === 1
        ? acp.client().onNotification(acp.methods.client.session.update, ({params}) => { updates.push(params); }).connect(stream)
        : acpV2.client().onNotification(acpV2.methods.client.session.update, ({params}) => { updates.push(params); }).connect(stream);
    const context = connection.agent as {request(method: string, params: unknown, options: acp.SendRequestOptions): Promise<unknown>};
    const request = async <T>(method: string, params: unknown): Promise<T> => {
        try { return await context.request(method, params, {cancellationSignal: AbortSignal.timeout(15_000)}) as T; }
        catch (error) {
            if (error instanceof Error) error.message = `${method}: ${error.message}\n${stderr}`;
            throw error;
        }
    };
    return {
        async initialize(baseUrl: string) {
            const auth = {_meta: {gateway: true}};
            const result = await request("initialize", version === 1
                ? {protocolVersion: 1, clientCapabilities: {session: {cursors: {}}, auth}}
                : {protocolVersion: 2, info: {name: "session-read-test", version: "1"}, capabilities: {auth}});
            expect(result).toMatchObject({_meta: {sessionRead: {supported: true, replayFromCursor: {}}}});
            await request(version === 1 ? "authenticate" : "auth/login", {
                methodId: "gateway", _meta: {gateway: {baseUrl, headers: {}}},
            });
        },
        open(sessionId: string, cwd: string) {
            return request(version === 1 ? "session/load" : "session/resume", {sessionId, cwd, mcpServers: []});
        },
        async read(sessionId: string, replayFrom?: {type: "start"} | {type: "cursor"; cursorId: string}) {
            const from = updates.length;
            const result = await request<{cursorId?: string}>("_session/read", {sessionId, replayFrom});
            const replayed = updates.slice(from);
            return {result, messages: agentTexts(replayed).map(([, text]) => text), output: terminalOutput(replayed)};
        },
        async dispose() {
            connection.close();
            if (!processHandle.stdin.destroyed && !processHandle.stdin.writableEnded) processHandle.stdin.end();
            if (processHandle.exitCode === null && processHandle.signalCode === null) {
                const timeout = setTimeout(() => processHandle.kill(), 4_000);
                try { await once(processHandle, "exit"); }
                finally { clearTimeout(timeout); }
            }
        },
    };
}

it.each([1, 2] as const)("follows another process's session across a reader restart (ACP v%i)", async version => {
    const mock = await startMockResponsesServer();
    mock.enqueue(textResponse("FIRST REPLY"), execCommandResponse("session-read-output", {
        cmd: "printf 'SESSION READ OUTPUT\\n'",
    }), textResponse("SECOND REPLY"));
    let writer: SpawnedAgentFixture | undefined;
    let reader: ReturnType<typeof spawnReader> | undefined;
    try {
        writer = await createSpawnedAgentFixture(async () => {}, {INITIAL_AGENT_MODE: AgentMode.AgentFullAccess.id});
        await connectAndLogin(writer, mock.baseUrl);
        const sessionId = await openSession(writer);
        expect((await sendPrompt(writer, sessionId, "first preview test")).stopReason).toBe("end_turn");
        reader = spawnReader(version, writer.codexHome);
        await reader.initialize(mock.baseUrl);
        await expect(reader.open(sessionId, writer.workspaceDir)).rejects.toMatchObject({data: {reason: "thread_active_writer"}});

        const first = await reader.read(sessionId, {type: "start"});
        expect(first).toEqual({result: {cursorId: expect.any(String)}, messages: ["FIRST REPLY"], output: []});
        const saved = {type: "cursor", cursorId: first.result.cursorId!} as const;
        await expect(reader.read(sessionId, saved)).resolves.toEqual({result: {cursorId: saved.cursorId}, messages: [], output: []});

        await reader.dispose();
        expect((await sendPrompt(writer, sessionId, "second preview test")).stopReason).toBe("end_turn");
        reader = spawnReader(version, writer.codexHome);
        await reader.initialize(mock.baseUrl);
        const appended = await reader.read(sessionId, saved);
        expect(appended).toEqual({
            result: {cursorId: expect.any(String)},
            messages: ["SECOND REPLY"],
            output: [version === 1 ? "SESSION READ OUTPUT\n" : "SESSION READ OUTPUT\r\n"],
        });
        expect(appended.result.cursorId).not.toBe(saved.cursorId);
        await expect(reader.read(sessionId)).resolves.toEqual({
            result: {}, messages: [...first.messages, ...appended.messages], output: appended.output,
        });
        expectNoUnscriptedModelRequests(mock);
    } finally {
        await reader?.dispose();
        await stopAll(writer, mock);
    }
}, 90_000);
