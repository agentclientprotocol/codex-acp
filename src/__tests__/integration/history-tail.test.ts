// Real codex-acp + two real `codex app-server` processes on one temporary Codex home; the model is a local mock.
// The first agent holds the thread. The second one reads it with `_session/history_tail`.
import * as acp from "@agentclientprotocol/sdk/unstable";
import {afterEach, expect, it} from "vitest";
import {createSpawnedAgentFixture, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {describeIntegration, openSession, sendPrompt, stopAll} from "./integration-fixture";
import {type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";
import type {HistoryTailResponse} from "../../HistoryTail";

const TAIL = "_session/history_tail";

async function connectAir(connection: acp.ClientContext, baseUrl: string): Promise<void> {
    await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
            fs: {readTextFile: true, writeTextFile: true},
            terminal: true,
            auth: {_meta: {gateway: true}},
            _meta: {jetbrains: {air: {version: 1, capabilities: ["loadReplayEnd", "historyTail"]}}},
        },
        clientInfo: {name: "vitest", version: "1.0.0"},
    } as acp.InitializeRequest);
    await connection.request(acp.methods.agent.authenticate, {methodId: "gateway", _meta: {gateway: {baseUrl, headers: {}}}});
}

/** The text of the message chunks of `updates`, by kind. */
function texts(answer: HistoryTailResponse, kind: "user_message_chunk" | "agent_message_chunk"): string[] {
    return answer.updates.flatMap(({update}) =>
        update.sessionUpdate === kind && update.content.type === "text" ? [update.content.text] : []);
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 15_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (done(value) || Date.now() > deadline) return value;
        await new Promise(resolve => setTimeout(resolve, 200));
    }
}

describeIntegration("integration: _session/history_tail", () => {
    let mock: MockResponsesServer | undefined;
    let holder: SpawnedAgentFixture | undefined;
    let reader: SpawnedAgentFixture | undefined;

    afterEach(async () => {
        await reader?.dispose();
        await stopAll(holder, mock);
    });

    it("reads a thread that another app-server holds, and follows its turns", async () => {
        const server = mock = await startMockResponsesServer();
        let release!: () => void;
        const slow = new Promise<void>(resolve => { release = resolve; });
        server.setResponseHandler(async request => {
            if (JSON.stringify((request as {input: unknown}).input).includes("SLOW")) await slow;
            return textResponse("answer");
        });
        holder = await createSpawnedAgentFixture(connection => connectAir(connection, server.baseUrl));
        const sessionId = await openSession(holder);
        await sendPrompt(holder, sessionId, "first question");

        reader = await createSpawnedAgentFixture(connection => connectAir(connection, server.baseUrl), {CODEX_HOME: holder.codexHome});
        const cwd = holder.workspaceDir;
        await expect(reader.connection.request(acp.methods.agent.session.load, {sessionId, cwd, mcpServers: []}))
            .rejects.toMatchObject({code: -32600, data: {reason: "thread_active_writer", held: {}}});

        const tail = (cursor?: unknown) => reader!.connection.request(TAIL, {sessionId, cwd, ...(cursor ? {cursor} : {})}) as Promise<HistoryTailResponse>;
        const whole = await tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(texts(whole, "user_message_chunk")).toEqual(["first question"]);
        expect(texts(whole, "agent_message_chunk")).toEqual(["answer"]);
        expect(whole.turnOpen).toBe(false);
        expect(whole).not.toHaveProperty("held");
        expect(await tail(whole.cursor)).toMatchObject({status: "unchanged", turnOpen: false});

        // The turn of the holder runs: another app-server sees it as interrupted with no end time.
        const running = sendPrompt(holder, sessionId, "SLOW second question");
        const open = await until(() => tail(whole.cursor), answer => answer.status === "ok" && answer.turnOpen === true);
        expect(open).toMatchObject({status: "ok", turnOpen: true});
        if (open.status !== "ok") throw new Error(`unexpected ${open.status}`);
        expect(texts(open, "user_message_chunk")).toEqual(["SLOW second question"]);
        expect(texts(open, "agent_message_chunk")).toEqual([]);

        release();
        await running;
        const ended = await until(() => tail(open.cursor), answer => answer.status === "ok" && answer.turnOpen === false);
        if (ended.status !== "ok") throw new Error(`unexpected ${ended.status}`);
        expect(texts(ended, "user_message_chunk")).toEqual([]);
        expect(texts(ended, "agent_message_chunk")).toEqual(["answer"]);
    }, 60_000);
});
