import {describe, expect, it, onTestFinished, vi} from "vitest";
import {
    codexResponse, connectSession, cwd, itemCompleted, sessionId, turnCompleted, turnStarted, userMessageItem,
} from "./v2-prompt-harness";

describe("Ephemeral sessions", () => {
    it.each([1, 2] as const)("uses the first prompt as a preview without generating a title on ACP v%s", async version => {
        const client = await connectSession(version, {openSession: false});
        onTestFinished(() => client.connection.close());
        const start = vi.spyOn(client.appServer, "threadStart");
        const instructions = "Follow the project rules.";
        await expect(client.request("session/new", {cwd, mcpServers: [], _meta: {
            codex: {ephemeral: true}, jetbrains: {air: {customInstructions: instructions}},
        }})).resolves.toMatchObject({sessionId});

        const text = "Explain this test";
        const response = client.sendPrompt([{type: "text", text}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string, text)));
        client.emit(turnCompleted());
        await response;
        await client.promptRunFinished();
        await vi.waitFor(() => expect(client.scopedUpdates).toContainEqual({
            sessionId, update: expect.objectContaining({sessionUpdate: "session_info_update", title: text}),
        }));
        expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            ephemeral: true, developerInstructions: instructions,
        }));
        await expect(client.request("session/set_title", {sessionId, title: "Saved title"})).rejects.toMatchObject({code: -32600});
        await expect(client.request("session/fork", {sessionId, cwd, mcpServers: []})).rejects.toMatchObject({code: -32600});
    });

    it.each([
        undefined, null, {codex: null}, {codex: {other: true}},
        {codex: {ephemeral: false}}, {codex: {ephemeral: null}}, {codex: {ephemeral: "true"}},
    ])("keeps normal persistence for _meta %j", async _meta => {
        const client = await connectSession(1, {openSession: false});
        onTestFinished(() => client.connection.close());
        const start = vi.spyOn(client.appServer, "threadStart");
        await client.request("session/new", {cwd, mcpServers: [], _meta});
        expect(start.mock.calls[0]![0]).not.toHaveProperty("ephemeral");
    });

    it.each([1, 2] as const)("releases a persistent thread if Codex ignores the opt-in on ACP v%s", async version => {
        const client = await connectSession(version, {openSession: false});
        onTestFinished(() => client.connection.close());
        client.setCodexResponse("thread/start", async () => codexResponse("thread/start"));
        const unsubscribe = vi.spyOn(client.appServer, "threadUnsubscribe");
        await expect(client.request("session/new", {cwd, mcpServers: [], _meta: {codex: {ephemeral: true}}}))
            .rejects.toMatchObject({code: -32600});
        expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({threadId: sessionId});
    });
});
