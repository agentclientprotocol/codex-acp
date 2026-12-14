import * as acp from "@agentclientprotocol/sdk/unstable";
import {expect, it} from "vitest";
import type {SessionReadReplayFrom, SessionReadResponse} from "../../SessionRead";
import {createSpawnedAgentFixture, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {connectAndLogin, openSession, sendPrompt, stopAll} from "./integration-fixture";
import {startMockResponsesServer, textResponse} from "./mock-responses-server";

it("follows a session owned by another process across a reader restart", async () => {
    const mock = await startMockResponsesServer();
    mock.enqueue(textResponse("FIRST REPLY"), textResponse("SECOND REPLY"));
    let writer: SpawnedAgentFixture | undefined;
    let reader: SpawnedAgentFixture | undefined;
    try {
        writer = await createSpawnedAgentFixture(async () => {});
        await connectAndLogin(writer, mock.baseUrl);
        const sessionId = await openSession(writer);
        await sendPrompt(writer, sessionId, "first preview test");
        reader = await createSpawnedAgentFixture(async connection => {
            await connection.request(acp.methods.agent.initialize, {
                protocolVersion: 1, clientCapabilities: {session: {cursors: {}}, auth: {_meta: {gateway: true}}},
            });
            await connection.request(acp.methods.agent.authenticate, {
                methodId: "gateway", _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}},
            });
        }, {CODEX_HOME: writer.codexHome});
        await expect(reader.connection.request(acp.methods.agent.session.load, {
            sessionId, cwd: writer.workspaceDir, mcpServers: [],
        })).rejects.toMatchObject({data: {reason: "thread_active_writer"}});

        const preview = async (replayFrom?: SessionReadReplayFrom) => {
            const observer = reader!;
            const start = observer.readSessionUpdates(sessionId).length;
            const result = await observer.connection.request("_session/read", {sessionId, replayFrom}) as SessionReadResponse;
            const messages = observer.readSessionUpdates(sessionId).slice(start).flatMap(u =>
                u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : []);
            return {result, messages};
        };
        await expect(preview()).resolves.toEqual({result: {}, messages: ["FIRST REPLY"]});
        const initial = await preview({type: "start"});
        expect(initial).toEqual({result: {cursorId: expect.any(String)}, messages: ["FIRST REPLY"]});
        const saved = {type: "cursor", cursorId: initial.result.cursorId!} as const;
        await expect(preview(saved)).resolves.toEqual({result: {cursorId: saved.cursorId}, messages: []});

        await sendPrompt(writer, sessionId, "second preview test");
        reader = await reader.restart();
        const appended = await preview(saved);
        expect(appended).toEqual({result: {cursorId: expect.any(String)}, messages: ["SECOND REPLY"]});
        expect(appended.result.cursorId).not.toBe(saved.cursorId);
        await expect(preview()).resolves.toEqual({result: {}, messages: ["FIRST REPLY", "SECOND REPLY"]});
    } finally {
        await reader?.dispose();
        await stopAll(writer, mock);
    }
}, 90_000);
