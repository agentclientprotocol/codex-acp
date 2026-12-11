import {describe, expect, it, vi} from "vitest";
import {isDeepStrictEqual} from "node:util";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type {
    Thread,
    ThreadItem,
    ThreadItemsListParams,
    ThreadReadParams,
    ThreadTurnsListParams,
    Turn,
} from "../../app-server/v2";
import {createCodexMockTestFixture, createTestModel} from "../acp-test-utils";
import {HistoryRecorder, HistoryTails, type HistoryCursor, type HistorySource, type HistoryTailResponse} from "../../HistoryTail";

const threadId = "019c6e27-e55b-73d1-87d8-4e01f1f75043";
const cwd = "/workspace";
const airCapabilities = {
    session: {cursors: {}},
    _meta: {jetbrains: {air: {version: 1, capabilities: ["loadReplayEnd", "historyTail", "sessionRewind"]}}},
};
const subagentCapabilities = {
    session: {cursors: {}},
    _meta: {jetbrains: {air: {version: 1, capabilities: ["loadReplayEnd", "historyTail", "nativeSubagentSessions"]}}},
};

type StoredTurn = {id: string; items: ThreadItem[]; completedAt: number | null; status?: Turn["status"]};

function userMessage(id: string, text: string): ThreadItem {
    return {type: "userMessage", id, clientId: null, content: [{type: "text", text, text_elements: []}]};
}

function agentMessage(id: string, text: string): ThreadItem {
    return {type: "agentMessage", id, text, phase: "final_answer", moderation: null, memoryCitation: null, delivery: null, questions: null};
}

function command(id: string, text: string): ThreadItem {
    return {
        type: "commandExecution", id, pluginId: null, scriptPath: null, command: text, cwd, processId: null,
        source: "agent", status: "completed", commandActions: [], aggregatedOutput: `ran ${text}`, exitCode: 0, durationMs: 5,
    } as ThreadItem;
}

function subagentActivity(id: string, kind: "started" | "interacted" | "completed", agentThreadId: string): ThreadItem {
    return {type: "subAgentActivity", id, kind, agentThreadId, agentPath: `/root/${agentThreadId}`, model: null, reasoningEffort: null};
}

function messageTurn(id: string, completedAt: number | null = 100): StoredTurn {
    return {id, completedAt, items: [userMessage(`${id}-input`, `Question ${id}`), agentMessage(`${id}-answer`, `Answer ${id}`)]};
}

/**
 * A fake of the read-only Codex thread API over one stored thread. A descending read of
 * thread/items/list without a cursor starts at the newest item, and the cursor `item:<id>`
 * starts at that item. An ascending read gives pages of at most 100 items.
 */
class ThreadStore {
    turns: StoredTurn[];

    constructor(turns: StoredTurn[], readonly historyMode: "paginated" | "legacy" = "paginated", readonly id = threadId) {
        this.turns = turns;
    }

    /** What `thread/revert` leaves: the turns before `turnId`. */
    revert(turnId: string): void {
        this.turns = this.turns.slice(0, this.turns.findIndex(turn => turn.id === turnId));
    }

    private entries(turnId?: string | null) {
        return this.turns
            .filter(turn => !turnId || turn.id === turnId)
            .flatMap(turn => turn.items.map(item => ({turnId: turn.id, item, startedAtMs: null, completedAtMs: null})));
    }

    private turn(turn: StoredTurn, full: boolean): Turn {
        return {
            id: turn.id, clientTurnId: null, rootTurnId: null, items: full ? turn.items : [], itemsView: full ? "full" : "notLoaded",
            status: turn.status ?? (turn.completedAt === null ? "interrupted" : "completed"), error: null,
            startedAt: 1, completedAt: turn.completedAt, durationMs: null,
        };
    }

    thread(): Thread {
        return {
            id: this.id, sessionId: threadId, parentThreadId: this.id === threadId ? null : threadId, threadSource: null, originator: null, forkedFromId: null,
            preview: "Question first", ephemeral: false, modelProvider: "openai", model: "gpt-5", reasoningEffort: "medium",
            createdAt: 1, updatedAt: 2, recencyAt: null, status: {type: "notLoaded"}, path: null, cwd, cliVersion: "0",
            section: null, sectionEnteredAt: null, projectId: null, historyMode: this.historyMode, source: "cli",
            agentNickname: null, agentRole: null, gitInfo: null, name: "Saved conversation", turns: [],
        };
    }

    newestItemId(): string | null {
        return this.entries().at(-1)?.item.id ?? null;
    }

    read = async ({includeTurns}: ThreadReadParams) => ({
        thread: {...this.thread(), turns: includeTurns ? this.turns.map(turn => this.turn(turn, true)) : []},
    });

    itemsList = async ({turnId, cursor, limit, sortDirection}: ThreadItemsListParams) => {
        if (this.historyMode === "legacy") throw new Error("thread/items/list is not supported yet");
        const entries = this.entries(turnId);
        if (sortDirection === "desc") {
            const index = cursor === null || cursor === undefined
                ? entries.length - 1
                : entries.findIndex(entry => `item:${entry.item.id}` === cursor);
            return {data: index < 0 ? [] : [entries[index]!], nextCursor: null, backwardsCursor: null};
        }
        const start = typeof cursor === "string" ? Number(cursor.slice("asc:".length)) : 0;
        const end = start + Math.min(limit ?? 100, 100);
        return {data: entries.slice(start, end), nextCursor: end < entries.length ? `asc:${end}` : null, backwardsCursor: null};
    };

    turnsList = async ({cursor, limit, sortDirection, itemsView}: ThreadTurnsListParams) => {
        const full = itemsView === "full";
        if (sortDirection === "desc") {
            const start = typeof cursor === "string" ? Number(cursor.slice("desc:".length)) : 0;
            const end = start + (limit ?? 1);
            const data = [...this.turns].reverse().slice(start, end).map(turn => this.turn(turn, full));
            return {data, nextCursor: end < this.turns.length ? `desc:${end}` : null, backwardsCursor: null};
        }
        return {data: this.turns.map(turn => this.turn(turn, full)), nextCursor: null, backwardsCursor: null};
    };
}

function setUp(store: ThreadStore, ...children: ThreadStore[]) {
    const stores = new Map([store, ...children].map(each => [each.id, each]));
    const storeOf = (id: string): ThreadStore => {
        const found = stores.get(id);
        if (!found) throw new Error(`no rollout found for thread id ${id}`);
        return found;
    };
    const fixture = createCodexMockTestFixture();
    const agent = fixture.getCodexAcpAgent();
    const client = fixture.getCodexAcpClient();
    const appServer = fixture.getCodexAppServerClient();
    client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
    client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
    client.listSkills = vi.fn().mockResolvedValue({data: []});
    vi.spyOn(appServer, "skillsExtraRootsSet").mockResolvedValue(undefined);
    vi.spyOn(appServer, "listModels").mockResolvedValue({data: [createTestModel({id: "gpt-5"})], nextCursor: null});
    const read = vi.spyOn(appServer, "threadRead").mockImplementation(params => storeOf(params.threadId).read(params));
    const items = vi.spyOn(appServer, "threadItemsList").mockImplementation(params => storeOf(params.threadId).itemsList(params));
    const turns = vi.spyOn(appServer, "threadTurnsList").mockImplementation(params => storeOf(params.threadId).turnsList(params));
    const resume = vi.spyOn(appServer, "threadResume").mockImplementation(async () => {
        const newest = store.newestItemId();
        return {
            thread: store.thread(), itemsBackwardsCursor: newest === null ? null : `item:${newest}`,
            model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null, cwd,
            approvalPolicy: "never", sandbox: {type: "dangerFullAccess"},
        } as any;
    });
    const tail = (cursor?: unknown, limit?: number): Promise<HistoryTailResponse> =>
        agent.historyTail({sessionId: threadId, cwd, ...(cursor !== undefined ? {cursor} : {}), ...(limit !== undefined ? {limit} : {})});
    return {fixture, agent, appServer, read, items, turns, resume, tail};
}

/** The updates of a `session/load` from its first replayed update to its load replay end, and the cursor of the end. */
async function loadReplay(setup: ReturnType<typeof setUp>): Promise<{updates: unknown[]; cursor: HistoryCursor}> {
    setup.fixture.clearAcpConnectionDump();
    await setup.agent.loadSession({sessionId: threadId, cwd, mcpServers: []});
    const updates = setup.fixture.getAcpConnectionEvents([])
        .filter(event => event.method === "sessionUpdate")
        .map(event => event.args[0]);
    const end = updates.findIndex(notification => notification.update._meta?.jetbrains?.air?.loadReplayEnd === true);
    expect(end).toBeGreaterThanOrEqual(0);
    // The history replay starts with the title of the thread.
    const start = updates.findIndex(notification => notification.update.sessionUpdate === "session_info_update"
        && notification.update.title === "Saved conversation");
    const cursor = updates[end].update._meta.jetbrains.air.historyCursor as HistoryCursor;
    await setup.agent.closeSession({sessionId: threadId});
    return {updates: updates.slice(start, end), cursor};
}

/** A short label of each update: the message id, the spawned session, or the session and state of a subagent state. */
function labels(updates: unknown[]): string[] {
    return (updates as Array<{sessionId: string; update: any}>).flatMap(({sessionId, update}) => {
        if (update.sessionUpdate === "subagent_spawned") return [`spawn ${update.subagentSessionId}`];
        if (update.sessionUpdate === "subagent_state_update") return [`${update.subagentSessionId} ${update.state}`];
        return update.messageId ? [`${sessionId} ${update.messageId}`] : [];
    });
}

/**
 * The updates of the answers of a read in pages of `limit` updates. Each page must go on from the page before it, so a
 * read that repeats a page fails.
 */
async function pagedUpdates(setup: ReturnType<typeof setUp>, cursor: unknown, limit: number): Promise<unknown[]> {
    const updates: unknown[] = [];
    const cursors = new Set<string>();
    for (;;) {
        const page = await setup.tail(cursor, limit);
        if (page.status !== "ok") throw new Error(`unexpected ${page.status}`);
        updates.push(...page.updates);
        if (!page.more) return updates;
        const next = JSON.stringify(page.cursor);
        if (cursors.has(next) || page.updates.length === 0) throw new Error(`the page after ${JSON.stringify(cursor)} does not go on`);
        cursors.add(next);
        cursor = page.cursor;
    }
}

/** Replays `items` of the root session into `recorder`, one update for each item. */
async function replayItems(recorder: HistoryRecorder, items: string[]): Promise<void> {
    recorder.beginThread(false);
    const connection = recorder.connection({notify: async () => {}, request: async () => { throw new Error("no request"); }} as any);
    for (const id of items) {
        recorder.beginItem(threadId, {id});
        await connection.notify(acp.methods.client.session.update, {
            sessionId: threadId, update: {sessionUpdate: "agent_message_chunk", messageId: id, content: {type: "text", text: id}},
        } as never);
    }
}

/** The updates of each session, in their order. */
function bySession(updates: unknown[]): Record<string, unknown[]> {
    const sessions: Record<string, unknown[]> = {};
    for (const notification of updates as Array<{sessionId: string}>) (sessions[notification.sessionId] ??= []).push(notification);
    return sessions;
}

async function initialized(setup: ReturnType<typeof setUp>, clientCapabilities: acp.ClientCapabilities = airCapabilities) {
    await setup.agent.initialize({protocolVersion: 1, clientCapabilities});
    return setup;
}

describe("_session/history_tail", () => {
    it("advertises historyTail to AIR on v1, and not to a client with standard subagent sessions, which it refuses", async () => {
        const setup = setUp(new ThreadStore([]));
        const response = await setup.agent.initialize({protocolVersion: 1, clientCapabilities: airCapabilities});
        expect((response._meta as any).jetbrains.air.capabilities).toContain("historyTail");

        const standard = setUp(new ThreadStore([]));
        const refused = await standard.agent.initialize({protocolVersion: 1, clientCapabilities: {subagents: {}} as acp.ClientCapabilities});
        // Only an AIR client gets AIR capabilities, and AIR on v1 never uses standard subagent sessions.
        expect((refused._meta as any)?.jetbrains?.air?.capabilities ?? []).not.toContain("historyTail");
        await expect(standard.tail()).rejects.toMatchObject({code: -32600});
    });

    it("gives the history replay of a load with no cursor, and the suffix of a later load after a load cursor", async () => {
        const store = new ThreadStore([
            messageTurn("first"),
            {id: "second", completedAt: 100, items: [userMessage("second-input", "Run it"), command("second-command", "ls"), agentMessage("second-answer", "Done")]},
        ]);
        const setup = await initialized(setUp(store));

        const firstLoad = await loadReplay(setup);
        const whole = await setup.tail();
        expect(whole.status).toBe("ok");
        expect(whole.updates).toEqual(firstLoad.updates);
        expect(firstLoad.cursor).toEqual({v: 1, s: {[threadId]: [expect.any(Number), "second-answer"]}});

        store.turns.push({id: "third", completedAt: 100, items: [userMessage("third-input", "More"), command("third-command", "pwd"), agentMessage("third-answer", "Here")]});
        const secondLoad = await loadReplay(setup);
        const tail = await setup.tail(firstLoad.cursor);

        expect(tail.status).toBe("ok");
        expect(tail.updates.length).toBeGreaterThan(0);
        expect(tail.updates.flatMap(notification => {
            const update = notification.update as {messageId?: string; sessionUpdate: string};
            return update.messageId ? [update.messageId] : [];
        })).toEqual(["third-input", "third-answer"]);
        expect(tail.updates.some(notification => notification.update.sessionUpdate === "tool_call")).toBe(true);
        expect(tail.updates.filter(notification => notification.update.sessionUpdate === "cursor_update"))
            .toHaveLength(2);
        expect(tail).toMatchObject({cursor: {v: 1, s: {[threadId]: [secondLoad.cursor.s[threadId]![0], "third-answer"]}, end: "third-answer", turn: "third@100", turnOpen: false}, turnOpen: false});
        expect(tail).not.toHaveProperty("held");
    });

    it("answers unchanged with one small read when the thread did not change", async () => {
        const store = new ThreadStore([messageTurn("first"), messageTurn("second")]);
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        setup.items.mockClear();
        setup.turns.mockClear();

        const unchanged = await setup.tail(whole.cursor);

        expect(unchanged).toEqual({status: "unchanged", cursor: whole.cursor, turnOpen: false, updates: []});
        expect(setup.items.mock.calls).toEqual([[{threadId, cursor: null, limit: 1, sortDirection: "desc"}]]);
        expect(setup.turns.mock.calls).toEqual([[{threadId, cursor: null, limit: 1, sortDirection: "desc", itemsView: "notLoaded"}]]);

        store.turns.push(messageTurn("third"));
        const grown = await setup.tail(whole.cursor);
        expect(grown.status).toBe("ok");
        expect(grown.updates.map(notification => (notification.update as {messageId?: string}).messageId))
            .toEqual(expect.arrayContaining(["third-input", "third-answer"]));
        expect(grown.updates.some(notification => (notification.update as {messageId?: string}).messageId === "second-answer")).toBe(false);
    });

    it("gives the subagent history of a load, ends with the states of open subagents, and follows a running subagent", async () => {
        const activity = (id: string, kind: "started" | "completed", agentThreadId: string): ThreadItem => ({
            type: "subAgentActivity", id, kind, agentThreadId, agentPath: `/root/${agentThreadId}`, model: null, reasoningEffort: null,
        });
        const store = new ThreadStore([
            {id: "first", completedAt: 100, items: [
                userMessage("first-input", "Delegate"), activity("a-started", "started", "child-a"),
                agentMessage("first-answer", "Delegated"), activity("a-completed", "completed", "child-a"),
            ]},
            {id: "second", completedAt: null, items: [
                userMessage("second-input", "Delegate more"), activity("b-started", "started", "child-b"),
            ]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: 50, items: [agentMessage("a-1", "Child A done")]}], "paginated", "child-a");
        const childB = new ThreadStore([{id: "b-turn", completedAt: null, items: [command("b-1", "make")]}], "paginated", "child-b");
        const setup = await initialized(setUp(store, childA, childB), subagentCapabilities);

        const load = await loadReplay(setup);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        // The tail gives the root session first, then each child session: the same updates of each session as the load.
        expect(bySession(whole.updates)).toEqual(bySession(load.updates));
        expect(Object.keys(bySession(whole.updates))).toEqual([threadId, "child-a", "child-b"]);
        expect(whole.updates.at(-1)).toEqual({sessionId: threadId, update: {sessionUpdate: "subagent_state_update", subagentSessionId: "child-b", state: "disconnected"}});
        expect(whole.cursor).toMatchObject({end: "b-started", turn: "second@", c: {"child-b": "b-1"}, turnOpen: true, s: {"child-a": [expect.any(Number), "a-1"], "child-b": [expect.any(Number), "b-1"]}});

        setup.items.mockClear();
        expect(await setup.tail(whole.cursor)).toEqual({status: "unchanged", cursor: whole.cursor, turnOpen: true, updates: []});
        expect(setup.items.mock.calls.map(([params]) => params.threadId)).toEqual([threadId, "child-b"]);

        childB.turns[0]!.items.push(agentMessage("b-2", "Child B progress"));
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        // The trailer comes again in each last answer: the subagent still has not ended.
        expect(grown.updates).toEqual([
            {sessionId: "child-b", update: expect.objectContaining({sessionUpdate: "agent_message_chunk", messageId: "b-2"})},
            {sessionId: threadId, update: {sessionUpdate: "subagent_state_update", subagentSessionId: "child-b", state: "disconnected"}},
        ]);
        expect(grown.cursor.c).toEqual({"child-b": "b-2"});

        // Pages of one update give each spawn once.
        const pages: unknown[] = [];
        let cursor: unknown = undefined;
        for (;;) {
            const page = await setup.tail(cursor, 1);
            if (page.status !== "ok") throw new Error(`unexpected ${page.status}`);
            pages.push(...page.updates);
            cursor = page.cursor;
            if (!page.more) break;
        }
        expect(pages).toEqual((await setup.tail()).updates);
    });

    it.each<[string, ThreadItem]>([
        ["a reasoning item with no text", {type: "reasoning", id: "a-quiet", summary: [], content: []}],
        ["a sleep", {type: "sleep", id: "a-quiet", durationMs: 10}],
        ["a hook prompt", {type: "hookPrompt", id: "a-quiet", fragments: [{text: "Check the style", hookRunId: "hook-1"}]}],
        ["an interaction with the open grandchild", subagentActivity("a-quiet", "interacted", "grandchild")],
    ])("answers ok to an append to a child whose last item is %s and that has an open grandchild", async (_, quiet) => {
        const store = new ThreadStore([
            {id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a")]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: null, items: [
            agentMessage("a-1", "Child A works"), subagentActivity("g-started", "started", "grandchild"), quiet,
        ]}], "paginated", "child-a");
        const grandchild = new ThreadStore([{id: "g-turn", completedAt: null, items: [agentMessage("g-1", "Grandchild works")]}], "paginated", "grandchild");
        const setup = await initialized(setUp(store, childA, grandchild), subagentCapabilities);

        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        // The `disconnected` state of the grandchild comes after the last item of child A, which sends no update.
        expect(whole.cursor.s["child-a"]).toEqual([expect.any(Number), "a-quiet"]);

        childA.turns[0]!.items.push(agentMessage("a-2", "Child A goes on"));
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        expect(grown.updates.filter(({sessionId}) => sessionId === "child-a").map(({update}) => update.sessionUpdate === "subagent_state_update"
            ? `${update.subagentSessionId}:${update.state}` : (update as {messageId?: string}).messageId))
            .toEqual(["a-2", "grandchild:disconnected"]);
    });

    it("gives the spawn of the next session of an ended child when the turn of a queued interaction starts", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: 100, items: [
                userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a"),
                subagentActivity("a-completed", "completed", "child-a"),
            ]},
            {id: "second", completedAt: 100, items: [
                userMessage("second-input", "Ask A again"), subagentActivity("a-interacted", "interacted", "child-a"),
                agentMessage("second-answer", "Asked"),
            ]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: 50, items: [agentMessage("a-1", "Child A done")]}], "paginated", "child-a");
        const setup = await initialized(setUp(store, childA), subagentCapabilities);

        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(Object.keys(bySession(whole.updates))).toEqual([threadId, "child-a"]);
        // The ended child waits for the turn of the queued interaction, so the signature watches it.
        expect(whole.cursor.c).toEqual({"child-a": "a-1"});
        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged"});

        // The child starts the turn of the interaction: the root thread gets no new item.
        childA.turns.push({id: "a-turn-2", completedAt: 60, items: [agentMessage("a-2", "Child A again")]});
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        const spawn = grown.updates.findIndex(({update}) => update.sessionUpdate === "subagent_spawned");
        const message = grown.updates.findIndex(({update}) => (update as {messageId?: string}).messageId === "a-2");
        expect(grown.updates[spawn]).toMatchObject({sessionId: threadId, update: {subagentSessionId: "child-a:generation:2"}});
        expect(grown.updates[message]).toMatchObject({sessionId: "child-a:generation:2"});
        expect(spawn).toBeLessThan(message);
        expect(grown.updates.filter(({update}) => update.sessionUpdate === "subagent_spawned")).toHaveLength(1);
        // The new session has not ended.
        expect(grown.cursor.c).toEqual({"child-a": "a-2"});
    });

    it("gives the updates after the cursor in replay order, as a load, also in pages", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), subagentActivity("b-started", "started", "child-b")]},
        ]);
        const childB = new ThreadStore([{id: "b-turn", completedAt: null, items: [agentMessage("b-1", "Child B works")]}], "paginated", "child-b");
        const setup = await initialized(setUp(store, childB), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        childB.turns[0]!.items.push(agentMessage("b-2", "Child B done"));
        childB.turns[0]!.completedAt = 60;
        store.turns[0]!.items.push(subagentActivity("b-completed", "completed", "child-b"), agentMessage("first-answer", "Done"));
        store.turns[0]!.completedAt = 100;
        const load = await loadReplay(setup);
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);

        // The last frame of the child comes before its end, as in a load.
        expect(labels(grown.updates)).toEqual(["child-b b-2", "child-b completed", `${threadId} first-answer`]);
        expect(labels(load.updates).slice(-3)).toEqual(labels(grown.updates));
        expect(await pagedUpdates(setup, whole.cursor, 1)).toEqual(grown.updates);
    });

    it("gives the spawn of the next session of a child before its frames and its end", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: 100, items: [
                userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a"),
                subagentActivity("a-completed", "completed", "child-a"),
                userMessage("second-input", "Ask A again"), subagentActivity("a-interacted", "interacted", "child-a"),
            ]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: 50, items: [agentMessage("a-1", "Child A done")]}], "paginated", "child-a");
        const setup = await initialized(setUp(store, childA), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        childA.turns.push({id: "a-turn-2", completedAt: 60, items: [agentMessage("a-2", "Child A again")]});
        store.turns.push({id: "second", completedAt: 100, items: [subagentActivity("a-completed-2", "completed", "child-a")]});
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        expect(labels(grown.updates)).toEqual([
            "spawn child-a:generation:2", "child-a:generation:2 a-2", "child-a:generation:2 completed",
        ]);
        expect(await pagedUpdates(setup, whole.cursor, 1)).toEqual(grown.updates);
    });

    it("gives the spawn of the next session of a child that starts with an item that sends no update", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: 100, items: [
                userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a"),
                subagentActivity("a-completed", "completed", "child-a"),
                userMessage("second-input", "Ask A again"), subagentActivity("a-interacted", "interacted", "child-a"),
            ]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: 50, items: [agentMessage("a-1", "Child A done")]}], "paginated", "child-a");
        const setup = await initialized(setUp(store, childA), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        childA.turns.push({id: "a-turn-2", completedAt: null, items: [{type: "reasoning", id: "a-quiet", summary: [], content: []}]});
        const started = await setup.tail(whole.cursor);
        if (started.status !== "ok") throw new Error(`unexpected ${started.status}`);
        expect(labels(started.updates)).toEqual(["spawn child-a:generation:2", "child-a:generation:2 disconnected"]);

        childA.turns[1]!.items.push(agentMessage("a-2", "Child A again"));
        const grown = await setup.tail(started.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        expect(labels(grown.updates)).toEqual(["child-a:generation:2 a-2", "child-a:generation:2 disconnected"]);
    });

    it("gives the spawn of a child with no update once, after a read and after a load", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), subagentActivity("m-started", "started", "child-missing")]},
        ]);
        const setup = await initialized(setUp(store), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(whole.cursor.s["child-missing"]).toEqual([0, ""]);
        const load = await loadReplay(setup);
        expect(load.cursor.s["child-missing"]).toEqual([0, ""]);

        store.turns[0]!.items.push(agentMessage("first-answer", "Waiting"));
        for (const cursor of [whole.cursor, load.cursor]) {
            const grown = await setup.tail(cursor);
            if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
            expect(labels(grown.updates)).toEqual([`${threadId} first-answer`, "child-missing disconnected"]);
        }
    });

    it("fails with a retryable error and no cursor when a child read fails, and the next tail gives what a load gives", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: 100, items: [
                userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a"),
                subagentActivity("a-completed", "completed", "child-a"),
                userMessage("second-input", "Ask A again"), subagentActivity("a-interacted", "interacted", "child-a"),
            ]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: 50, items: [agentMessage("a-1", "Child A done")]}], "paginated", "child-a");
        let broken = false;
        for (const method of ["read", "itemsList", "turnsList"] as const) {
            const real = childA[method] as (params: never) => Promise<unknown>;
            (childA as any)[method] = async (params: never) => {
                if (broken) throw new Error("database is locked");
                return await real(params);
            };
        }
        const setup = await initialized(setUp(store, childA), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        childA.turns.push({id: "a-turn-2", completedAt: 60, items: [agentMessage("a-2", "Child A again")]});
        store.turns.push({id: "second", completedAt: 100, items: [
            subagentActivity("a-completed-2", "completed", "child-a"), agentMessage("second-answer", "Both done"),
        ]});
        broken = true;
        const retryable = {code: -32603, data: {reason: "history_read_failed", retryable: true, sessionId: threadId, threadIds: ["child-a"]}};
        await expect(setup.tail(whole.cursor)).rejects.toMatchObject(retryable);
        await expect(setup.tail()).rejects.toMatchObject(retryable);

        broken = false;
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        expect(labels(grown.updates)).toEqual([
            "spawn child-a:generation:2", "child-a:generation:2 a-2", "child-a:generation:2 completed", `${threadId} second-answer`,
        ]);
        // The updates that a load adds to the first read, in the order of the load.
        const load = await loadReplay(setup);
        expect(grown.updates).toEqual(load.updates.filter(update => !whole.updates.some(old => isDeepStrictEqual(old, update))));
    });

    it("fails with the retryable error when the read of the models fails", async () => {
        const started = {...subagentActivity("b-started", "started", "child-b"), model: "gpt-5"} as ThreadItem;
        const store = new ThreadStore([{id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), started]}]);
        const childB = new ThreadStore([{id: "b-turn", completedAt: null, items: []}], "paginated", "child-b");
        const setup = await initialized(setUp(store, childB), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        // The client has only the model of the child: an update before its first item.
        expect(whole.cursor.s["child-b"]).toEqual([1, "#0"]);

        const models = vi.spyOn(setup.appServer, "listModels").mockRejectedValue(new Error("model/list failed"));
        childB.turns[0]!.items.push(agentMessage("b-1", "Child B works"));
        await expect(setup.tail(whole.cursor)).rejects.toMatchObject({code: -32603, data: {reason: "history_read_failed", retryable: true, models: true}});

        models.mockResolvedValue({data: [createTestModel({id: "gpt-5"})], nextCursor: null});
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        expect(labels(grown.updates)).toEqual(["child-b b-1", "child-b disconnected"]);
    });

    it("sends the load replay end without a cursor after a failed read of a subagent", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: 100, items: [userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a")]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: 50, items: [agentMessage("a-1", "Child A done")]}], "paginated", "child-a");
        childA.read = async () => { throw new Error("database is locked"); };
        const setup = await initialized(setUp(store, childA), subagentCapabilities);
        await setup.agent.loadSession({sessionId: threadId, cwd, mcpServers: []});
        const ends = setup.fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0].update)
            .filter(update => update._meta?.jetbrains?.air?.loadReplayEnd === true);
        expect(ends).toEqual([{sessionUpdate: "session_info_update", _meta: {jetbrains: {air: {version: 1, loadReplayEnd: true}}}}]);
    });

    it("answers from a fresh replay when the kept replay is older than the cursor", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a")]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: null, items: [
            agentMessage("a-1", "Child A works"), subagentActivity("g-started", "started", "grandchild"),
        ]}], "paginated", "child-a");
        const grandchild = new ThreadStore([{id: "g-turn", completedAt: null, items: [agentMessage("g-1", "Grandchild works")]}], "paginated", "grandchild");
        const setup = await initialized(setUp(store, childA, grandchild), subagentCapabilities);
        expect(await setup.tail()).toMatchObject({status: "ok"});

        // The signature does not watch the grandchild, so the kept replay still holds. A load cursor names the new item.
        grandchild.turns[0]!.items.push(agentMessage("g-2", "Grandchild goes on"));
        const load = await loadReplay(setup);
        expect(load.cursor.s["grandchild"]).toEqual([expect.any(Number), "g-2"]);

        expect(await setup.tail(load.cursor)).toMatchObject({status: "ok"});
    });

    it("fails when Codex says a thread is not materialized on a later page or for a later run of a child", async () => {
        const store = new ThreadStore(Array.from({length: 60}, (_, index) => messageTurn(`turn-${index}`)));
        const setup = await initialized(setUp(store));
        const notMaterialized = new Error(`thread ${threadId} is not materialized yet; thread/turns/list is unavailable before first user message`);
        const real = setup.items.getMockImplementation()!;
        setup.items.mockImplementation(async params => {
            if (params.sortDirection === "asc" && params.cursor === "asc:100") throw notMaterialized;
            return await real(params);
        });
        await expect(setup.tail()).rejects.toMatchObject({code: -32603, data: {reason: "history_read_failed", retryable: true, sessionId: threadId}});

        const root = new ThreadStore([
            {id: "first", completedAt: 100, items: [
                userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a"),
                subagentActivity("a-completed", "completed", "child-a"),
                userMessage("second-input", "Ask A again"), subagentActivity("a-interacted", "interacted", "child-a"),
            ]},
        ]);
        const childA = new ThreadStore([
            {id: "a-turn", completedAt: 50, items: [agentMessage("a-1", "Child A done")]},
            {id: "a-turn-2", completedAt: 60, items: [agentMessage("a-2", "Child A again")]},
        ], "paginated", "child-a");
        let reads = 0;
        const realRead = childA.read;
        // The read of the second run of the child says that the thread has no rollout: a thread with a turn has one.
        childA.read = async params => {
            if (reads++ % 2 === 1) throw new Error("thread child-a is not materialized yet; includeTurns is unavailable before first user message");
            return await realRead(params);
        };
        const children = await initialized(setUp(root, childA), subagentCapabilities);
        await expect(children.tail()).rejects.toMatchObject({code: -32603, data: {retryable: true, threadIds: ["child-a"]}});
    });

    it("gives the spawn and the state of a new session of a grandchild when its parent has no new item", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a")]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: null, items: [
            agentMessage("a-1", "Child A works"), subagentActivity("g-started", "started", "grandchild"),
            subagentActivity("g-completed", "completed", "grandchild"), subagentActivity("g-interacted", "interacted", "grandchild"),
        ]}], "paginated", "child-a");
        const grandchild = new ThreadStore([{id: "g-turn", completedAt: 40, items: [agentMessage("g-1", "Grandchild done")]}], "paginated", "grandchild");
        const setup = await initialized(setUp(store, childA, grandchild), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        // The next run of the grandchild starts with no item. The root gets an item, so the signature changes.
        grandchild.turns.push({id: "g-turn-2", completedAt: null, items: []});
        store.turns[0]!.items.push(agentMessage("first-answer", "Waiting"));
        const started = await setup.tail(whole.cursor);
        if (started.status !== "ok") throw new Error(`unexpected ${started.status}`);
        expect(labels(started.updates)).toEqual([
            "spawn grandchild:generation:2", "grandchild:generation:2 disconnected", `${threadId} first-answer`, "child-a disconnected",
        ]);
        // Pages give what one answer gives, also the state of the new session after a cut.
        expect(await pagedUpdates(setup, whole.cursor, 1)).toEqual(started.updates);
        expect(await pagedUpdates(setup, whole.cursor, 2)).toEqual(started.updates);

        grandchild.turns[1]!.items.push(agentMessage("g-2", "Grandchild again"));
        store.turns[0]!.items.push(agentMessage("second-answer", "Still waiting"));
        const grown = await setup.tail(started.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        expect(labels(grown.updates)).toEqual(["grandchild:generation:2 g-2", `${threadId} second-answer`, "child-a disconnected"]);
    });

    it("gives in pages the state of a new session of a grandchild that comes before the cursor of its parent", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), subagentActivity("a-started", "started", "child-a")]},
        ]);
        const childA = new ThreadStore([{id: "a-turn", completedAt: null, items: [
            agentMessage("a-1", "Child A works"), subagentActivity("g-started", "started", "grandchild"),
            subagentActivity("g-completed", "completed", "grandchild"), subagentActivity("g-interacted", "interacted", "grandchild"),
        ]}], "paginated", "child-a");
        const grandchild = new ThreadStore([{id: "g-turn", completedAt: 40, items: [agentMessage("g-1", "Grandchild done")]}], "paginated", "grandchild");
        const setup = await initialized(setUp(store, childA, grandchild), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        grandchild.turns.push({id: "g-turn-2", completedAt: null, items: [agentMessage("g-2", "Grandchild again"), agentMessage("g-3", "Grandchild more")]});
        store.turns[0]!.items.push(agentMessage("first-answer", "Waiting"));
        const grown = await setup.tail(whole.cursor);
        if (grown.status !== "ok") throw new Error(`unexpected ${grown.status}`);
        expect(labels(grown.updates)).toEqual([
            "spawn grandchild:generation:2", "grandchild:generation:2 g-2", "grandchild:generation:2 g-3",
            "grandchild:generation:2 disconnected", `${threadId} first-answer`, "child-a disconnected",
        ]);
        expect(await pagedUpdates(setup, whole.cursor, 1)).toEqual(grown.updates);
        expect(await pagedUpdates(setup, whole.cursor, 2)).toEqual(grown.updates);
        // A page whose replay another read replaced answers rewritten.
        const first = await setup.tail(whole.cursor, 1);
        if (first.status !== "ok" || !first.more) throw new Error("expected a page with more");
        await setup.tail();
        expect(await setup.tail(first.cursor, 1)).toEqual({status: "rewritten", updates: []});
    });

    it("fails with the retryable error when a read of the root fails", async () => {
        const store = new ThreadStore([messageTurn("first"), messageTurn("second")]);
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        const retryable = {code: -32603, data: {reason: "history_read_failed", retryable: true, sessionId: threadId}};

        // The read of the metadata of the thread.
        setup.read.mockRejectedValueOnce(new Error("database is locked"));
        await expect(setup.tail(whole.cursor)).rejects.toMatchObject(retryable);
        // The read of the newest turn of the root.
        setup.turns.mockRejectedValueOnce(new Error("database is locked"));
        await expect(setup.tail(whole.cursor)).rejects.toMatchObject(retryable);
        // The read of the history in the replay.
        const real = setup.items.getMockImplementation()!;
        setup.items.mockImplementation(async params => {
            if (params.sortDirection === "asc") throw new Error("database is locked");
            return await real(params);
        });
        await expect(setup.tail()).rejects.toMatchObject(retryable);
        setup.items.mockImplementation(real);
        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged"});
    });

    it("reads the whole history for a null cursor", async () => {
        const setup = await initialized(setUp(new ThreadStore([messageTurn("first")])));
        const whole = await setup.tail();
        expect(await setup.agent.historyTail({sessionId: threadId, cwd, cursor: null})).toEqual(whole);
    });

    it("takes turnOpen from the newest turn of now when the turn ends with no end time and no new item", async () => {
        const store = new ThreadStore([messageTurn("first"), messageTurn("second", null)]);
        const setup = await initialized(setUp(store));
        const load = await loadReplay(setup);
        const whole = await setup.tail();
        expect(whole).toMatchObject({status: "ok", turnOpen: true});
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        store.turns[1]!.status = "failed";
        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged", turnOpen: false, cursor: {turnOpen: false}});
        // A load cursor has no signature, so the answer comes from the kept replay.
        expect(await setup.tail(load.cursor)).toMatchObject({status: "ok", turnOpen: false, cursor: {turnOpen: false}});
    });

    it("answers unchanged for a legacy thread whose newest turn has no item yet", async () => {
        const store = new ThreadStore([messageTurn("first"), {id: "second", completedAt: null, items: []}], "legacy");
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(whole.cursor.end).toMatch(/^first-answer:/);
        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged", turnOpen: true});
    });

    it("answers rewritten when a legacy subagent runs again after a rollback and ends with the same item", async () => {
        const store = new ThreadStore([{id: "rollout-1", completedAt: null, items: [
            userMessage("item-1", "Delegate"), subagentActivity("item-2", "started", "child-a"),
        ]}], "legacy");
        const childA = new ThreadStore([{id: "rollout-1", completedAt: null, items: [
            userMessage("item-1", "Look at the tests"), agentMessage("item-2", "Done"),
        ]}], "legacy", "child-a");
        const setup = await initialized(setUp(store, childA), subagentCapabilities);
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged"});

        // The rollback and the new run keep the turn and the last item, but not the items before it.
        childA.turns = [{id: "rollout-1", completedAt: null, items: [userMessage("item-1", "Look at the docs"), agentMessage("item-2", "Done")]}];
        expect(await setup.tail(whole.cursor)).toEqual({status: "rewritten", updates: []});
    });

    it("fails with the retryable error when the Codex process exits during a read", async () => {
        const store = new ThreadStore([messageTurn("first")]);
        const setup = await initialized(setUp(store));
        (setup.agent as any).getExitCode = () => 1;
        setup.read.mockRejectedValueOnce(new Error("connection closed"));
        await expect(setup.tail()).rejects.toMatchObject({code: -32603, data: {
            reason: "history_read_failed", retryable: true, sessionId: threadId,
            cause: {code: 1001, message: expect.stringContaining("Codex process has exited")},
        }});
    });

    it("keeps the data of a process exit in the cause of the retryable error", async () => {
        const store = new ThreadStore([messageTurn("first")]);
        const setup = await initialized(setUp(store));
        const exit = new acp.RequestError(1001, "Codex process has exited", {restartable: false, retryAfterMs: 5000});
        setup.read.mockRejectedValueOnce(exit);
        await expect(setup.tail()).rejects.toMatchObject({code: -32603, data: {
            reason: "history_read_failed", retryable: true,
            cause: {code: 1001, message: "Codex process has exited", data: {restartable: false, retryAfterMs: 5000}},
        }});
    });

    it("fails with the retryable error when Codex repeats a cursor of the turns of a legacy thread", async () => {
        const store = new ThreadStore([messageTurn("first"), {id: "second", completedAt: null, items: []}], "legacy");
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        const empty = {id: "second", items: [], status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null};
        setup.turns.mockImplementation(async params => params.sortDirection === "desc"
            ? {data: [empty], nextCursor: "desc:1", backwardsCursor: null} as any
            : store.turnsList(params));
        await expect(setup.tail(whole.cursor)).rejects.toMatchObject({code: -32603, data: {reason: "history_read_failed", retryable: true}});
    });

    it("tells an open turn by its status and its end time", async () => {
        const store = new ThreadStore([messageTurn("first"), {...messageTurn("second", null), status: "failed"}]);
        const setup = await initialized(setUp(store));
        expect(await setup.tail()).toMatchObject({status: "ok", turnOpen: false});

        store.turns.push(messageTurn("third", null));
        expect(await setup.tail()).toMatchObject({status: "ok", turnOpen: true});
    });

    it("answers rewritten for a legacy thread whose rollback reused the item ids of the cursor", async () => {
        const legacyTurn = (id: string, first: number, text: string): StoredTurn => ({
            id, completedAt: 100, items: [userMessage(`item-${first}`, `Question ${text}`), agentMessage(`item-${first + 1}`, `Answer ${text}`)],
        });
        const store = new ThreadStore([legacyTurn("rollout-1", 1, "first"), legacyTurn("rollout-5", 3, "second")], "legacy");
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(whole.cursor.s[threadId]![1]).toMatch(/^item-4:[\w-]{12}$/);

        // A rollback of the second turn, then a new turn with as many items: Codex counts the item ids again.
        store.revert("rollout-5");
        store.turns.push(legacyTurn("rollout-9", 3, "other"));

        expect(await setup.tail(whole.cursor)).toEqual({status: "rewritten", updates: []});
    });

    it("answers rewritten for a legacy thread whose rollback ends with the same last item at the same index", async () => {
        const turn = (id: string, question: string): StoredTurn => ({
            id, completedAt: 100, items: [userMessage("item-3", question), agentMessage("item-4", "The same answer")],
        });
        const store = new ThreadStore([
            {id: "rollout-1", completedAt: 100, items: [userMessage("item-1", "Question first"), agentMessage("item-2", "Answer first")]},
            turn("rollout-5", "Question second"),
        ], "legacy");
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        store.revert("rollout-5");
        store.turns.push(turn("rollout-9", "Question other"));

        expect(await setup.tail(whole.cursor)).toEqual({status: "rewritten", updates: []});
    });

    it("does not answer unchanged after Codex appends to the last reasoning item of a legacy thread in place", async () => {
        const reasoning = {type: "reasoning", id: "item-2", summary: ["Thinking"], content: []} as ThreadItem & {summary: string[]};
        const store = new ThreadStore([{id: "rollout-1", completedAt: null, items: [userMessage("item-1", "Question"), reasoning]}], "legacy");
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged"});

        reasoning.summary.push("Thinking more");

        expect(await setup.tail(whole.cursor)).toEqual({status: "rewritten", updates: []});
    });

    it("reads the root when Codex cannot read the thread of an open subagent", async () => {
        const store = new ThreadStore([
            {id: "first", completedAt: null, items: [userMessage("first-input", "Delegate"), subagentActivity("m-started", "started", "child-missing")]},
        ]);
        const setup = await initialized(setUp(store), subagentCapabilities);

        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(whole.cursor.c).toEqual({"child-missing": ""});
        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged"});
    });

    it("shares one replay between overlapping reads, and starts none for a cancelled read", async () => {
        const store = new ThreadStore([messageTurn("first"), messageTurn("second")]);
        const setup = await initialized(setUp(store));
        const replays = () => setup.items.mock.calls.filter(([params]) => params.sortDirection === "asc").length;

        const [first, second] = await Promise.all([setup.tail(), setup.tail()]);
        expect(second).toEqual(first);
        expect(replays()).toBe(1);

        // The kept replay no longer holds, so the read needs a new one.
        store.turns.push(messageTurn("third"));
        await expect(setup.agent.historyTail({sessionId: threadId, cwd, cursor: {v: 1, s: {}}}, AbortSignal.abort()))
            .rejects.toMatchObject({code: -32800});
        expect(replays()).toBe(1);
    });

    it("runs two replays at one time, and does not start a waiting replay whose read was cancelled", async () => {
        const tails = new HistoryTails();
        let release!: () => void;
        const slow = new Promise<void>(resolve => { release = resolve; });
        const started: string[] = [];
        const source = (name: string): HistorySource => ({
            legacy: async () => false,
            head: async () => ({item: "", turn: "", turnOpen: false}),
            replay: async () => { started.push(name); await slow; },
        });
        const read = (name: string, signal?: AbortSignal) => tails.read({sessionId: name, cwd}, source(name), signal);

        const first = read("first");
        const second = read("second");
        const controller = new AbortController();
        const third = read("third", controller.signal);
        await vi.waitFor(() => expect(started).toEqual(["first", "second"]));
        controller.abort();
        await expect(third).rejects.toMatchObject({code: -32800});

        release();
        await expect(first).resolves.toMatchObject({status: "ok"});
        await expect(second).resolves.toMatchObject({status: "ok"});
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(started).toEqual(["first", "second"]);
        tails.dispose();
    });

    it("keeps a replay that ends after its only read was cancelled", async () => {
        const tails = new HistoryTails();
        let release!: () => void;
        const slow = new Promise<void>(resolve => { release = resolve; });
        let replays = 0;
        const source: HistorySource = {
            legacy: async () => false,
            head: async () => ({item: "", turn: "", turnOpen: false}),
            replay: async () => { replays++; await slow; },
        };
        const controller = new AbortController();
        const cancelled = tails.read({sessionId: threadId, cwd}, source, controller.signal);
        await vi.waitFor(() => expect(replays).toBe(1));
        controller.abort();
        await expect(cancelled).rejects.toMatchObject({code: -32800});
        release();
        await new Promise(resolve => setTimeout(resolve, 10));

        await expect(tails.read({sessionId: threadId, cwd, cursor: {v: 1, s: {}}}, source)).resolves.toMatchObject({status: "ok"});
        expect(replays).toBe(1);
        tails.dispose();
    });

    it("joins no running replay that read its head before the read, with a cursor or with none", async () => {
        const tails = new HistoryTails();
        let items = ["a"];
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let replays = 0;
        const source: HistorySource = {
            legacy: async () => false,
            head: async () => ({item: "", turn: "", turnOpen: false}),
            replay: async recorder => {
                const snapshot = [...items];
                if (replays++ === 0) await gate;
                await replayItems(recorder, snapshot);
            },
        };
        const first = tails.read({sessionId: threadId, cwd}, source);
        await vi.waitFor(() => expect(replays).toBe(1));

        items = ["a", "b"];
        const withCursor = await tails.read({sessionId: threadId, cwd, cursor: {v: 1, s: {[threadId]: [2, "b"]}}}, source);
        expect(withCursor).toMatchObject({status: "ok", cursor: {s: {[threadId]: [2, "b"]}}});
        expect(replays).toBe(2);

        release();
        expect(await first).toMatchObject({status: "ok", cursor: {s: {[threadId]: [1, "a"]}}});
        // A read with no cursor does not use the kept replay either.
        expect(await tails.read({sessionId: threadId, cwd}, source)).toMatchObject({status: "ok", cursor: {s: {[threadId]: [2, "b"]}}});
        expect(replays).toBe(3);
        tails.dispose();
    });

    it("does not answer unchanged when the read of the newest item of a subagent fails", async () => {
        const tails = new HistoryTails();
        let replays = 0;
        const source: HistorySource = {
            legacy: async () => false,
            head: async threadId => {
                if (threadId === "child-x") throw new Error("database is locked");
                return {item: "", turn: "", turnOpen: false};
            },
            replay: async () => { replays++; },
        };
        const cursor = {v: 1, s: {}, end: "", turn: "", c: {"child-x": ""}};
        expect(await tails.read({sessionId: threadId, cwd, cursor}, source)).toMatchObject({status: "ok"});
        expect(replays).toBe(1);
        tails.dispose();
    });

    it("answers rewritten when thread/revert dropped the item of the cursor", async () => {
        const store = new ThreadStore([messageTurn("first"), messageTurn("second")]);
        const setup = await initialized(setUp(store));
        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);

        store.revert("second");

        expect(await setup.tail(whole.cursor)).toEqual({status: "rewritten", updates: []});
        expect(await setup.tail({v: 99, s: {}})).toEqual({status: "rewritten", updates: []});
    });

    it("reads a history of more than 100 items in pages, and answers in pages with limit", async () => {
        const store = new ThreadStore(Array.from({length: 130}, (_, index) => messageTurn(`turn-${index}`)));
        const setup = await initialized(setUp(store));

        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        const ascending = setup.items.mock.calls.filter(([params]) => params.sortDirection === "asc");
        expect(ascending.map(([params]) => params.cursor)).toEqual([null, "asc:100", "asc:200"]);
        expect(whole.updates.filter(notification => notification.update.sessionUpdate === "agent_message_chunk")).toHaveLength(130);

        const pages: HistoryTailResponse[] = [];
        let cursor: unknown = undefined;
        for (;;) {
            const page = await setup.tail(cursor, 50);
            pages.push(page);
            if (page.status !== "ok") throw new Error(`unexpected ${page.status}`);
            cursor = page.cursor;
            if (!page.more) break;
        }
        expect(pages.length).toBeGreaterThan(2);
        expect(pages.flatMap(page => page.updates)).toEqual(whole.updates);
        expect(pages.slice(0, -1).every(page => page.status === "ok" && page.cursor.p !== undefined && page.turnOpen === undefined)).toBe(true);
    });

    it("reads a thread that another Codex process holds, whose load refusal carries data.held", async () => {
        const store = new ThreadStore([messageTurn("first"), messageTurn("running", null)]);
        const setup = await initialized(setUp(store));
        setup.resume.mockRejectedValue(Object.assign(new Error(`thread ${threadId} already has an active writer`), {code: -32600}));

        const error = await setup.agent.loadSession({sessionId: threadId, cwd, mcpServers: []}).catch(caught => caught);
        expect(error).toBeInstanceOf(acp.RequestError);
        expect(error.data).toMatchObject({reason: "thread_active_writer", threadId, held: {}});

        const tail = await setup.tail();
        expect(tail.status).toBe("ok");
        expect(tail).not.toHaveProperty("held");
        // Another process sees its running turn as interrupted with no end time: the turn stays open.
        expect(tail).toMatchObject({turnOpen: true, cursor: {turn: "running@", turnOpen: true}});
        expect(setup.resume).toHaveBeenCalledTimes(1);
    });

    it("reads a legacy thread with thread/read and no thread/items/list", async () => {
        const store = new ThreadStore([messageTurn("first"), messageTurn("second")], "legacy");
        const setup = await initialized(setUp(store));
        const load = await loadReplay(setup);
        setup.items.mockClear();

        const whole = await setup.tail();
        if (whole.status !== "ok") throw new Error(`unexpected ${whole.status}`);
        expect(whole.updates).toEqual(load.updates);
        expect(whole.cursor).toMatchObject({end: expect.stringMatching(/^second-answer:[\w-]{12}$/), turn: "second@100"});
        expect(setup.items).not.toHaveBeenCalled();

        expect(await setup.tail(whole.cursor)).toMatchObject({status: "unchanged"});
        store.turns.push(messageTurn("third"));
        const grown = await setup.tail(load.cursor);
        expect(grown.status).toBe("ok");
        expect(grown.updates.map(notification => notification.update.sessionUpdate))
            .toEqual(["user_message_chunk", "cursor_update", "agent_message_chunk", "cursor_update"]);
    });

    it("answers -32002 for a thread that Codex does not have", async () => {
        const setup = await initialized(setUp(new ThreadStore([], "paginated", "other-thread")));
        await expect(setup.tail()).rejects.toMatchObject({code: -32002, data: {sessionId: threadId}});
    });

    it("sends the load replay end without a cursor to a client without historyTail", async () => {
        const setup = setUp(new ThreadStore([messageTurn("first")]));
        await setup.agent.initialize({protocolVersion: 1, clientCapabilities: {_meta: {jetbrains: {air: {version: 1, capabilities: ["loadReplayEnd"]}}}}});
        await setup.agent.loadSession({sessionId: threadId, cwd, mcpServers: []});
        const ends = setup.fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0].update)
            .filter(update => update._meta?.jetbrains?.air?.loadReplayEnd === true);
        expect(ends).toEqual([{sessionUpdate: "session_info_update", _meta: {jetbrains: {air: {version: 1, loadReplayEnd: true}}}}]);
    });
});

describe("_session/history_tail pages", () => {
    /** A deterministic random source: mulberry32. */
    function random(seed: number): (bound: number) => number {
        let state = seed >>> 0;
        return bound => {
            state = (state + 0x6d2b79f5) >>> 0;
            let t = state;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * bound);
        };
    }

    /**
     * A random history of a root with subagents and their own subagents. Some subagents end and get a queued interaction,
     * so a later change starts their next session at an old item of their parent.
     */
    function randomHistory(seed: number) {
        const next = random(seed);
        let ids = 0;
        const id = (prefix: string) => `${prefix}-${ids++}`;
        const stores: ThreadStore[] = [];
        // The subagents that wait for the turn of a queued interaction, and the open turns that can grow.
        const queued: Array<{store: ThreadStore; parent: StoredTurn}> = [];
        const open: StoredTurn[] = [];
        const thread = (threadId: string, depth: number): StoredTurn => {
            const items: ThreadItem[] = [];
            const self: StoredTurn = {id: id(`${threadId}-t`), completedAt: null, items};
            const count = 1 + next(3);
            for (let index = 0; index < count; index++) {
                items.push(agentMessage(id(`${threadId}-m`), `Message ${ids}`));
                if (depth < 3 && next(2) === 0) {
                    const child = `${threadId}-c${ids++}`;
                    const store = new ThreadStore([], "paginated", child);
                    stores.push(store);
                    items.push(subagentActivity(id(`${child}-s`), "started", child));
                    const turn = thread(child, depth + 1);
                    store.turns.push(turn);
                    if (next(2) === 0) {
                        turn.completedAt = 10;
                        items.push(subagentActivity(id(`${child}-e`), "completed", child));
                        if (next(2) === 0) {
                            items.push(subagentActivity(id(`${child}-i`), "interacted", child));
                            queued.push({store, parent: self});
                        }
                    } else {
                        open.push(turn);
                    }
                }
            }
            return self;
        };
        const root = thread(threadId, 0);
        root.items.unshift(userMessage(id("input"), "Go"));
        open.push(root);
        const change = () => {
            for (const {store, parent} of queued) {
                if (next(3) === 0) continue;
                const items = Array.from({length: next(4)}, () => agentMessage(id(`${store.id}-n`), `New ${ids}`));
                const ended = next(3) === 0;
                store.turns.push({id: id(`${store.id}-t`), completedAt: ended ? 20 : null, items});
                // The end of the new run comes as a new item of its parent.
                if (ended) parent.items.push(subagentActivity(id(`${store.id}-e2`), "completed", store.id));
            }
            for (const turn of open) {
                if (next(2) === 0) turn.items.push(agentMessage(id("grown"), `Grown ${ids}`));
            }
            // The root always changes, so the tail replays.
            root.items.push(agentMessage(id("root"), `Root ${ids}`));
        };
        return {root: new ThreadStore([root]), stores, change};
    }

    it("gives in pages what one answer gives, goes on with each page, and answers rewritten for a page of a replaced replay", async () => {
        let replaced = 0;
        for (let seed = 1; seed <= 300; seed++) {
            const history = randomHistory(seed);
            const setup = await initialized(setUp(history.root, ...history.stores), subagentCapabilities);
            const whole = await setup.tail();
            if (whole.status !== "ok") throw new Error(`seed ${seed}: unexpected ${whole.status}`);
            history.change();
            const one = await setup.tail(whole.cursor);
            if (one.status !== "ok") throw new Error(`seed ${seed}: unexpected ${one.status}`);
            for (const limit of [1, 2, 3, 5]) {
                expect(await pagedUpdates(setup, whole.cursor, limit), `seed ${seed}, limit ${limit}`).toEqual(one.updates);
            }
            const first = await setup.tail(whole.cursor, 1);
            if (first.status === "ok" && first.more) {
                await setup.tail();
                expect(await setup.tail(first.cursor, 1), `seed ${seed}`).toEqual({status: "rewritten", updates: []});
                replaced++;
            }
        }
        expect(replaced).toBeGreaterThan(100);
    }, 120_000);
});
