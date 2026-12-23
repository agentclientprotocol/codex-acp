import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, onTestFinished, vi} from "vitest";
import type {Thread, ThreadItem, Turn, TurnStatus} from "../../app-server/v2";
import {connectSession, createThread, createTurn, dump, sessionId, userMessageItem, type PromptSession} from "./v2-prompt-harness";

const forkId = "fork-1";

function turn(id: string, status: TurnStatus, items: ThreadItem[]): Turn {
    return {...createTurn(status, id), itemsView: "summary", items};
}

const agentItem: ThreadItem = {type: "agentMessage", id: "agent-1", text: "Steered", phase: null, memoryCitation: null, moderation: null, delivery: null, questions: null};

const turns: Turn[] = [
    turn("turn-1", "completed", [userMessageItem("c1", "First")]),
    turn("turn-2", "completed", [userMessageItem("c2", "Second")]),
    turn("turn-steer", "completed", [agentItem]),
    turn("turn-hidden", "completed", [{type: "userMessage", id: "item-empty", clientId: "c4", content: []}]),
    turn("turn-3", "completed", [userMessageItem("c5", "Third")]),
    turn("turn-running", "inProgress", [userMessageItem("c6", "Fourth")]),
];

describe.each([1, 2] as const)("session/fork at a cursor, ACP v%s", version => {
    let client: PromptSession;
    let forkParams: unknown[];
    afterEach(() => client?.connection.close());

    async function connect(codexHome?: string) {
        client = await connectSession(version, {
            v1ClientCapabilities: {session: {cursors: {}}},
            codexResponses: {initialize: async () => ({codexHome})},
        });
        forkParams = [];
        client.setCodexResponse("thread/turns/list", async () => ({data: turns, nextCursor: null}));
        client.setCodexResponse("thread/fork", async params => {
            forkParams.push(params);
            const thread: Thread = createThread();
            const id = (params as {threadId: string}).threadId === forkId ? "fork-2" : forkId;
            return {
                thread: {...thread, id, sessionId: id},
                model: "gpt-5",
                modelProvider: "openai",
                reasoningEffort: "medium",
                serviceTier: null,
            };
        });
    }

    const fork = (extra: Record<string, unknown>) => client.request("session/fork", {sessionId, cwd: "/workspace", mcpServers: [], ...extra});

    it("forks with every turn before the cursor's turn", async () => {
        await connect();

        const response = await fork({cursorId: "before:turn-3"});

        expect(response.sessionId).toBe(forkId);
        await expect(dump(forkParams)).toMatchFileSnapshot(`data/session-fork-cursor-v${version}.json`);
    });

    it("forks with every turn up to the turn of an end cursor", async () => {
        await connect();

        await fork({cursorId: "after:turn-3"});

        expect(forkParams).toMatchObject([{threadId: sessionId, lastTurnId: "turn-3"}]);
    });

    it("keeps a closed fork's cursors separate without a writable Codex home", async () => {
        await connect(import.meta.filename); // A file cannot hold the fork's record.
        await fork({cursorId: "after:turn-1"});
        await client.request("session/close", {sessionId: forkId});
        await expect(fork({sessionId: forkId, cursorId: "after:turn-1"})).rejects.toMatchObject({code: -32602});
    });

    it("remembers which copied cursors a fork announced across connections", async () => {
        const home = await mkdtemp(join(tmpdir(), "codex-acp-fork-"));
        onTestFinished(() => rm(home, {recursive: true, force: true}));
        await connect(home);
        await fork({});
        client.connection.close();

        await connect(home);
        const copied = {sessionId: forkId, cursorId: "before:turn-2"};
        await expect(fork(copied)).rejects.toMatchObject({code: -32602});
        const thread = {...createThread(), id: forkId, sessionId: forkId, turns: turns.slice(0, 2)};
        client.setCodexResponse("thread/resume", async () => ({
            thread, model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
        }));
        client.setCodexResponse("thread/read", async () => ({thread}));
        await client.request(version === 1 ? "session/load" : "session/resume", {
            sessionId: forkId, cwd: "/workspace", mcpServers: [], ...(version === 2 ? {replayFrom: {type: "start"}} : {}),
        });
        client.connection.close();

        await connect(home);
        await expect(fork({...copied, cursorId: "after:turn-1"})).rejects.toMatchObject({code: -32602});
        await expect(fork(copied)).resolves.toMatchObject({sessionId: "fork-2"});
    });

    it.each([
        ["an unknown cursor", {cursorId: "before:turn-nope"}],
        ["the end cursor of an unknown turn", {cursorId: "after:turn-nope"}],
        ["the end cursor of a turn in progress", {cursorId: "after:turn-running"}],
        ["a malformed cursor id", {cursorId: "turn-2"}],
        ["the cursor of the first turn", {cursorId: "before:turn-1"}],
        ["the cursor of a steer-only turn", {cursorId: "before:turn-steer"}],
        ["the cursor of a turn whose first message is hidden", {cursorId: "before:turn-hidden"}],
        ["the cursor of a turn in progress", {cursorId: "before:turn-running"}],
        ["a cursor with an AIR fork point", {
            cursorId: "before:turn-2",
            _meta: {jetbrains: {air: {fork: {version: 1, messageId: "item-user"}}}},
        }],
    ])("rejects %s", async (_name, extra) => {
        await connect();

        await expect(fork(extra)).rejects.toMatchObject({code: -32602});
        expect(forkParams).toEqual([]);
    });

    it("reports the missing source session ID even when no cursor was requested", async () => {
        await connect();
        client.setCodexResponse("thread/fork", async () => { throw new Error("no rollout found for thread id unknown-source"); });
        const error = await fork({sessionId: "unknown-source"}).then(() => null, err =>
            ({code: err.code, message: err.message, data: err.data}));
        await expect(dump(error)).toMatchFileSnapshot("data/session-fork-unknown-source.json");
    });

    it("rejects a cursor on a subagent session", async () => {
        await connect();
        vi.spyOn(client.agent as unknown as {isRestrictedChild(id: string): boolean}, "isRestrictedChild").mockReturnValue(true);

        await expect(fork({cursorId: "before:turn-3"})).rejects.toMatchObject({code: -32602});
        expect(forkParams).toEqual([]);
    });
});
