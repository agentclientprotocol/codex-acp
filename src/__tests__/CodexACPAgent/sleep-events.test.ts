import {afterEach, describe, expect, it, vi} from "vitest";
import {
    connectSession, createThread, createTurn, cwd, dump, itemCompleted, itemStarted, sessionId,
    turnCompleted, turnFinished, turnStarted, userMessageItem, type PromptSession,
} from "./v2-prompt-harness";
import {expectConformingV2SessionUpdates} from "./v2-session-update-guard";

function toolCalls(client: PromptSession) {
    return client.scopedUpdates.map(({update}) => update)
        .filter(update => update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update");
}

let client: PromptSession;
afterEach(() => {
    client?.connection.close();
    expectConformingV2SessionUpdates();
});

describe.each([1, 2] as const)("ACP v%s sleep items", version => {
    it("reports each sleep before it finishes, even when the duration repeats", async () => {
        client = await connectSession(version);
        const response = client.sendPrompt([{type: "text", text: "Sleep three times"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted());
        if (version === 2) {
            client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string)));
            await response;
        }

        for (const id of ["sleep-1", "sleep-2", "sleep-3"]) {
            const item = {type: "sleep", id, durationMs: 60_000} as const;
            client.emit(itemStarted(item));
            await vi.waitFor(() => expect(toolCalls(client).at(-1)).toEqual({
                sessionUpdate: version === 1 ? "tool_call" : "tool_call_update",
                toolCallId: id, kind: "other", title: "Sleep 60s", rawInput: {durationMs: 60_000}, status: "in_progress",
            }));
            client.emit(itemCompleted(item));
            await vi.waitFor(() => expect(toolCalls(client).at(-1)).toEqual({
                sessionUpdate: "tool_call_update", toolCallId: id, status: "completed",
            }));
        }
        client.emit(turnCompleted());
        await client.promptRunFinished();
        await response;
        expect(toolCalls(client)).toHaveLength(6);
    });

    it("replays a sleep as one completed tool call", async () => {
        client = await connectSession(version, {openSession: false});
        const thread = createThread();
        thread.turns = [{...createTurn("completed"), itemsView: "full", items: [
            {type: "sleep", id: "short", durationMs: 500},
        ]}];
        client.setCodexResponse("thread/read", async () => ({thread}));
        if (version === 1) await client.request("session/load", {sessionId, cwd, mcpServers: []});
        else await client.request("session/resume", {sessionId, cwd, replayFrom: {type: "start"}});

        await expect(dump(toolCalls(client))).toMatchFileSnapshot(`data/sleep-replay-v${version}.json`);
    });
});

it("closes an unfinished sleep when a v2 turn is interrupted", async () => {
    client = await connectSession(2);
    client.emit(turnStarted());
    client.emit(itemStarted({type: "sleep", id: "unfinished", durationMs: 60_000}));
    client.emit(turnFinished("interrupted"));
    await vi.waitFor(() => expect(toolCalls(client).at(-1)).toEqual({
        sessionUpdate: "tool_call_update", toolCallId: "unfinished", status: "failed",
    }));
});
