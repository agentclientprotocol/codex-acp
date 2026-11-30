import * as acp from "@agentclientprotocol/sdk/unstable";
import {expect, it} from "vitest";
import {createSpawnedAgentFixture, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {connectAndLogin, openSession, sendPrompt, stopAll} from "./integration-fixture";
import {startMockResponsesServer, textResponse} from "./mock-responses-server";

it("reads a terminal-owned session twice and includes the new turn on refresh", async () => {
    const mock = await startMockResponsesServer();
    mock.enqueue(textResponse("FIRST REPLY"), textResponse("SECOND REPLY"));
    let writer: SpawnedAgentFixture | undefined;
    let reader: SpawnedAgentFixture | undefined;
    try {
        writer = await createSpawnedAgentFixture(async () => {});
        await connectAndLogin(writer, mock.baseUrl);
        const sessionId = await openSession(writer);
        await sendPrompt(writer, sessionId, "first preview test");
        const observer = reader = await createSpawnedAgentFixture(async () => {}, {CODEX_HOME: writer.codexHome});
        await connectAndLogin(observer, mock.baseUrl);
        await expect(observer.connection.request(acp.methods.agent.session.load, {
            sessionId, cwd: writer.workspaceDir, mcpServers: [],
        })).rejects.toMatchObject({data: {reason: "thread_active_writer"}});
        const preview = async () => {
            const start = observer.readSessionUpdates(sessionId).length;
            expect(await observer.connection.request("_session/read", {sessionId})).toEqual({});
            return observer.readSessionUpdates(sessionId).slice(start).flatMap(u =>
                u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : []);
        };
        expect(await preview()).toEqual(["FIRST REPLY"]);
        await sendPrompt(writer, sessionId, "second preview test");
        expect(await preview()).toEqual(["FIRST REPLY", "SECOND REPLY"]);
    } finally {
        await reader?.dispose();
        await stopAll(writer, mock);
    }
}, 90_000);
