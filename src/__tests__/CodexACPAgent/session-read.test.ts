import {afterEach, describe, expect, it, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {setImmediate} from "node:timers/promises";
import {createAcpAgentRouter} from "../../AcpAgentRouter";
import {
    SESSION_ALREADY_OPEN_REASON,
    SESSION_READ_METHOD,
} from "../../AcpExtensions";
import {CodexAcpClient} from "../../CodexAcpClient";
import {CodexAcpServer} from "../../CodexAcpServer";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {threadActiveWriterRequestError} from "../../CodexThreadErrors";
import type {Thread, ThreadItemEntry} from "../../app-server/v2";
import {createTestModel, deferred} from "../acp-test-utils";
import {agentTexts, terminalOutput, type Notification} from "../session-read-test-utils";
import {createMockConnections} from "./test-utils";
import {commandExecutionItem} from "./v2-prompt-harness";
import {checkV2SessionUpdate, expectConformingV2SessionUpdates} from "./v2-session-update-guard";

const sessionId = "019c6e27-e55b-73d1-87d8-4e01f1f75043";
const childId = "019c6e27-e55b-73d1-87d8-4e01f1f75044";
const cwd = "/workspace";

function createThread(overrides?: Partial<Thread>): Thread {
    return {
        id: sessionId,
        sessionId,
        parentThreadId: null,
        threadSource: null,
        originator: null,
        forkedFromId: null,
        preview: "First question",
        ephemeral: false,
        modelProvider: "openai",
        model: "model-id",
        reasoningEffort: "medium",
        createdAt: 100,
        updatedAt: 200,
        recencyAt: null,
        status: {type: "active", activeFlags: []},
        path: "/codex/sessions/rollout.jsonl",
        cwd,
        cliVersion: "0.171.0",
        section: null,
        sectionEnteredAt: null,
        projectId: null,
        historyMode: "paginated",
        source: "vscode",
        agentNickname: null,
        agentRole: null,
        gitInfo: null,
        name: "Saved thread title",
        turns: [],
        ...overrides,
    };
}

const sampleEntries: ThreadItemEntry[] = [
    {
        turnId: "019c6e27-0000-7000-8000-000000000001",
        startedAtMs: 1000,
        completedAtMs: 1100,
        item: {
            type: "userMessage",
            id: "u-1",
            clientId: "client-u-1",
            content: [{type: "text", text: "Check src/index.ts", text_elements: []}],
        },
    },
    {
        turnId: "019c6e27-0000-7000-8000-000000000001",
        startedAtMs: 1100,
        completedAtMs: 1200,
        item: {
            type: "reasoning",
            id: "r-1",
            summary: ["Inspecting workspace"],
            content: [],
        },
    },
    {
        turnId: "019c6e27-0000-7000-8000-000000000001",
        startedAtMs: 1200,
        completedAtMs: 1300,
        item: {...commandExecutionItem("cmd-1", "completed"), command: "ls -la", aggregatedOutput: "README.md\n", exitCode: 0},
    },
    {
        turnId: "019c6e27-0000-7000-8000-000000000001",
        startedAtMs: 1300,
        completedAtMs: 1400,
        item: {
            type: "agentMessage",
            id: "a-1",
            text: 'Checked :codex-file-citation{path="src/index.ts" purpose="entry"}.',
            phase: null,
            moderation: null,
            memoryCitation: null,
            delivery: null,
            questions: null,
        },
    },
    {
        turnId: "019c6e27-0000-7000-8000-000000000002",
        startedAtMs: 2000,
        completedAtMs: 2100,
        item: {
            type: "userMessage",
            id: "u-2",
            clientId: "client-u-2",
            content: [{type: "text", text: "Second turn", text_elements: []}],
        },
    },
];

const nextCommand: ThreadItemEntry = {
    ...sampleEntries[4]!,
    item: {...commandExecutionItem("cmd-2", "completed"), aggregatedOutput: "APPENDED OUTPUT\n", exitCode: 0},
};

const spawnChild: ThreadItemEntry = {
    ...sampleEntries[4]!,
    item: {
        type: "collabAgentToolCall", id: "spawn-child", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
        receiverThreadIds: [childId], prompt: "Check the child workspace", model: null, reasoningEffort: null, agentsStates: {},
    },
};

function agentMessage(id: string, text: string): ThreadItemEntry {
    return {...sampleEntries[4]!, item: {
        type: "agentMessage", id, text, phase: null, moderation: null, memoryCitation: null, delivery: null, questions: null,
    }};
}

function turn(items: ThreadItemEntry[]): Thread["turns"][number] {
    return {
        id: items[0]!.turnId,
        rootTurnId: null,
        itemsView: "full",
        status: "completed",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: items.map(({item}) => item),
    };
}

type ChildHistory = {
    entries: ThreadItemEntry[];
    lastTurn: Thread["turns"][number];
    fail?: boolean;
};

function mockChildHistory(appServer: CodexAppServerClient, child: ChildHistory): void {
    const root = [...sampleEntries, spawnChild, agentMessage("a-2", "ROOT ANCHOR")];
    appServer.threadRead = vi.fn(async ({threadId}) => ({thread: threadId === childId
        ? createThread({id: childId, sessionId: childId, parentThreadId: sessionId, agentRole: "worker"})
        : createThread()}));
    appServer.threadItemEntryPages = vi.fn(async function* (threadId) {
        if (threadId !== childId) {
            yield root;
            return;
        }
        yield child.entries.slice(0, 1);
        if (child.fail) throw new Error("temporary child read error");
        yield child.entries.slice(1);
    });
    appServer.threadTurnsList = vi.fn(async () => ({data: [child.lastTurn], nextCursor: null, backwardsCursor: null}));
}

type ReadResult = {result: {cursorId?: string}; updates: Notification[]};

function transcript(updates: Notification[]): Notification[] {
    return updates.filter(({update}) => !["session_info_update", "cursor_update", "replay_complete"].includes(update.sessionUpdate));
}

function announcedChild(updates: Notification[]): string {
    const announcement = updates.find(({sessionId: target, update}) => target === sessionId && update.sessionUpdate === "subagent_update");
    const childSessionId = (announcement?.update as acpV2.SubagentUpdate | undefined)?.sessionId;
    expect(childSessionId).toEqual(expect.any(String));
    return childSessionId!;
}

type WireHooks = {
    onUpdate?: (notification: Notification) => void;
    afterUpdateWrite?: (notification: Notification) => Promise<void>;
};

function connectTestRouter(hooks: WireHooks = {}) {
    const mocks = createMockConnections();
    const model = createTestModel();
    let appServer!: CodexAppServerClient;
    const router = createAcpAgentRouter((connection, toHttp) => {
        appServer = new CodexAppServerClient(mocks.mockCodexConnection as any);
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        const client = new CodexAcpClient(appServer, undefined, undefined, toHttp);
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        vi.spyOn(client, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
        return new CodexAcpServer(connection, client);
    });
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const serverStream = acp.ndJsonStream(agentToClient.writable, clientToAgent.readable);
    router.connect(hooks.afterUpdateWrite ? {
        readable: serverStream.readable,
        writable: new WritableStream<acp.AnyMessage>({
            async write(message) {
                const writer = serverStream.writable.getWriter();
                try { await writer.write(message); }
                finally { writer.releaseLock(); }
                if ("method" in message && message.method === "session/update") {
                    await hooks.afterUpdateWrite?.(message.params as Notification);
                }
            },
        }),
    } : serverStream);
    const stream = acp.ndJsonStream(clientToAgent.writable, agentToClient.readable);
    return {
        appServer: () => appServer,
        clientStream: {...stream, readable: stream.readable.pipeThrough(new TransformStream({
            transform(message, controller) {
                if ("method" in message && message.method === "session/update") {
                    // The SDK projects cursor capabilities onto its current schema.
                    hooks.onUpdate?.(message.params as Notification);
                }
                controller.enqueue(message);
            },
        }))},
    };
}

describe("_session/read", () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    async function connectReader(protocolVersion: 1 | 2, options: Pick<WireHooks, "afterUpdateWrite"> & {
        cursors?: boolean;
        subagents?: boolean;
    } = {}) {
        const updates: Notification[] = [];
        const h = connectTestRouter({
            ...options,
            onUpdate: notification => { updates.push(notification); },
        });
        let request: (params: Record<string, unknown>, options?: acp.SendRequestOptions) => Promise<{cursorId?: string}>;
        let openSession: () => Promise<unknown>;
        let meta: unknown;
        if (protocolVersion === 1) {
            const conn = acp.client().connect(h.clientStream);
            closeClient = () => conn.close();
            const init = await conn.agent.request(acp.methods.agent.initialize, {
                protocolVersion,
                clientCapabilities: {
                    ...(options.cursors === false ? {} : {session: {cursors: {}}}),
                    ...(options.subagents ? {subagents: {}} : {}),
                },
            });
            meta = init._meta;
            request = (params, options) => conn.agent.request(SESSION_READ_METHOD, params, options);
            openSession = () => conn.agent.request(acp.methods.agent.session.load, {sessionId, cwd, mcpServers: []});
        } else {
            const conn = acpV2.client({name: "test-client"}).onNotification(acpV2.methods.client.session.update, ({params}) => {
                checkV2SessionUpdate(params.update);
            }).connect(h.clientStream);
            closeClient = () => conn.close();
            const init = await conn.agent.request(acpV2.methods.agent.initialize, {
                protocolVersion,
                info: {name: "test-client", version: "1.0.0"},
            });
            meta = init._meta;
            request = (params, options) => conn.agent.request(SESSION_READ_METHOD, params, options);
            openSession = () => conn.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd});
        }
        const read = async (replayFrom?: Record<string, unknown>, extra?: Record<string, unknown>) => {
            const start = updates.length;
            const result = await request({sessionId, replayFrom, ...extra});
            return {result, updates: updates.slice(start)};
        };
        return {appServer: h.appServer(), request, read, updates, meta, openSession};
    }

    function expectAnnouncedCursor(read: ReadResult, protocolVersion: 1 | 2) {
        const {result, updates} = read;
        expect(result).toEqual({cursorId: expect.any(String)});
        const cursorIndex = updates.findIndex(({sessionId: target, update}) => target === sessionId
            && update.sessionUpdate === "cursor_update" && update.cursorId === result.cursorId);
        const lastTranscript = transcript(updates).at(-1);
        expect(cursorIndex).toBeGreaterThan(lastTranscript ? updates.indexOf(lastTranscript) : -1);
        expect(updates[cursorIndex]?.update).toMatchObject({capabilities: {read: {}}, anchor: {position: "after"}});
        if (protocolVersion === 2) {
            const replayIndex = updates.findIndex(({sessionId: target, update}) => target === sessionId && update.sessionUpdate === "replay_complete");
            expect(replayIndex).toBeGreaterThan(cursorIndex);
        }
        return result.cursorId!;
    }

    it.each([1, 2] as const)("replays only appended root history and keeps quiet polls at their cursor (ACP v%i)", async protocolVersion => {
        const {appServer, meta, read} = await connectReader(protocolVersion);
        expect(meta).toMatchObject({sessionRead: {supported: true, replayFromCursor: {}}});
        let entries = [...sampleEntries];
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        const scan = vi.fn(async function* () { yield entries; });
        appServer.threadItemEntryPages = scan;

        const first = await read({type: "start"});
        const cursorId = expectAnnouncedCursor(first, protocolVersion);
        const beforeQuiet = scan.mock.calls.length;
        const quiet = await read({type: "cursor", cursorId});
        expect(quiet.result).toEqual({cursorId});
        expect(transcript(quiet.updates)).toEqual([]);
        expect(scan.mock.calls.length - beforeQuiet).toBeLessThanOrEqual(1);
        if (protocolVersion === 2) {
            expect(quiet.updates.filter(({update}) => update.sessionUpdate === "replay_complete")).toHaveLength(1);
        }

        entries = [...entries, nextCommand, agentMessage("a-2", "APPENDED MESSAGE")];
        const appended = await read({type: "cursor", cursorId});
        const nextCursor = expectAnnouncedCursor(appended, protocolVersion);
        expect(nextCursor).not.toBe(cursorId);
        expect(appended.updates.map(({update}) => update)).toContainEqual(expect.objectContaining({
            cursorId: nextCursor, anchor: {type: "agent_message", messageId: "a-2", position: "after"},
        }));
        expect(agentTexts(appended.updates)).toEqual([[sessionId, "APPENDED MESSAGE"]]);
        expect(terminalOutput(appended.updates)).toEqual([protocolVersion === 1 ? "APPENDED OUTPUT\n" : "APPENDED OUTPUT\r\n"]);

        const full = await read();
        expect(full.result).toEqual({});
        expect([...transcript(first.updates), ...transcript(appended.updates)]).toEqual(transcript(full.updates));
    });

    it.each([1, 2] as const)("reports a changed derived title on an otherwise quiet history (ACP v%i)", async protocolVersion => {
        const {appServer, read} = await connectReader(protocolVersion);
        const entries = [sampleEntries[1]!, sampleEntries[0]!, sampleEntries[3]!];
        let firstPageSize = 1;
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread({name: null, preview: "Stored preview"})});
        appServer.threadItemEntryPages = vi.fn(async function* () {
            yield entries.slice(0, firstPageSize);
            yield entries.slice(firstPageSize);
        });

        const first = await read({type: "start"});
        const cursorId = expectAnnouncedCursor(first, protocolVersion);
        const titles = (replay: ReadResult) => replay.updates.flatMap(({update}) => update.sessionUpdate === "session_info_update"
            ? [(update as acp.SessionInfoUpdate).title] : []);
        expect(titles(first)).toEqual(["Stored preview"]);

        firstPageSize = 2;
        const delta = await read({type: "cursor", cursorId});
        expect(expectAnnouncedCursor(delta, protocolVersion)).not.toBe(cursorId);
        expect(transcript(delta.updates)).toEqual([]);
        expect(titles(delta)).toEqual(["Check src/index.ts"]);
    });

    it("keeps ACP v1 replay compatible when the client did not advertise cursor support", async () => {
        const {appServer, read, updates} = await connectReader(1, {cursors: false});
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        appServer.threadItemEntryPages = vi.fn(async function* () { yield sampleEntries; });

        const explicit = await read({type: "start"});
        const implicit = await read(undefined, {replayFrom: null});
        expect(explicit).toEqual(implicit);
        expect(explicit.result).toEqual({});
        expect(explicit.updates.every(({update}) => update.sessionUpdate !== "cursor_update")).toBe(true);
        const start = updates.length;
        await expect(read({type: "cursor", cursorId: "unnegotiated"})).rejects.toMatchObject({
            code: -32602, data: {reason: "invalid_cursor"},
        });
        expect(updates.slice(start)).toEqual([]);
    });

    it("returns no cursor when the root has no anchorable entity", async () => {
        const {appServer, read} = await connectReader(2);
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        appServer.threadItemEntryPages = vi.fn(async function* () {});

        const empty = await read({type: "start"});
        expect(empty.result).toEqual({});
        expect(empty.updates.some(({update}) => update.sessionUpdate === "cursor_update")).toBe(false);
        expect(empty.updates.some(({update}) => update.sessionUpdate === "replay_complete")).toBe(true);
    });

    it.each(([1, 2] as const).flatMap(protocolVersion => [
        {protocolVersion, scope: "root"}, {protocolVersion, scope: "child"},
    ]))("reports late $scope tool completion on the original ID (ACP v$protocolVersion)", async ({protocolVersion, scope}) => {
        const {appServer, read} = await connectReader(protocolVersion, {subagents: scope === "child"});
        let command: ThreadItemEntry & {item: ReturnType<typeof commandExecutionItem>} = {
            ...nextCommand, completedAtMs: null, item: commandExecutionItem("cmd-2"),
        };
        const latest = agentMessage("a-2", "Waiting on command");
        const child: ChildHistory = {entries: [command, latest], lastTurn: {...turn([latest]), status: "inProgress", items: []}};
        if (scope === "child") {
            mockChildHistory(appServer, child);
        } else {
            appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
            appServer.threadItemEntryPages = vi.fn(async function* () { yield [...sampleEntries, command, latest]; });
        }

        const first = await read({type: "start"});
        const cursorId = expectAnnouncedCursor(first, protocolVersion);
        const owner = scope === "child" ? announcedChild(first.updates) : sessionId;
        expect(first.updates.map(({update}) => update)).toEqual(expect.arrayContaining([
            expect.objectContaining({toolCallId: "cmd-2", status: "in_progress"}),
        ]));
        expect(terminalOutput(first.updates)).not.toContainEqual(expect.stringContaining("APPENDED OUTPUT"));

        command = {
            ...command,
            completedAtMs: 2500,
            item: {...command.item, status: "completed", aggregatedOutput: "APPENDED OUTPUT\n", exitCode: 0},
        };
        child.entries = [command, latest];
        const delta = await read({type: "cursor", cursorId});
        expect(expectAnnouncedCursor(delta, protocolVersion)).not.toBe(cursorId);
        expect(agentTexts(delta.updates)).toEqual([]);
        expect(delta.updates.some(({update}) => update.sessionUpdate === "tool_call")).toBe(false);
        const toolUpdates = delta.updates.flatMap(({sessionId: target, update}) => update.sessionUpdate === "tool_call_update"
            ? [{target, tool: update as acp.ToolCallUpdate}] : []);
        expect(toolUpdates).toEqual(expect.arrayContaining([
            {target: owner, tool: expect.objectContaining({toolCallId: "cmd-2", status: "completed"})},
        ]));
        expect(toolUpdates.every(({target, tool}) => target === owner && tool.toolCallId === "cmd-2")).toBe(true);
        const full = await read();
        expect([...terminalOutput(first.updates), ...terminalOutput(delta.updates)]).toEqual(terminalOutput(full.updates));
        expect(terminalOutput(delta.updates)).toEqual([protocolVersion === 1 ? "APPENDED OUTPUT\n" : "APPENDED OUTPUT\r\n"]);
    });

    it.each([1, 2] as const)("retries a child read failure and catches up while the root is unchanged (ACP v%i)", async protocolVersion => {
        const {appServer, read, updates} = await connectReader(protocolVersion, {subagents: true});
        const entries = [agentMessage("child-a-1", "CHILD HISTORY")];
        const child: ChildHistory = {entries, lastTurn: {...turn(entries), status: "inProgress", items: []}};
        mockChildHistory(appServer, child);

        const first = await read({type: "start"});
        const cursorId = expectAnnouncedCursor(first, protocolVersion);
        const childSessionId = announcedChild(first.updates);
        expect(agentTexts(first.updates)).toContainEqual([childSessionId, "CHILD HISTORY"]);

        child.entries = [...entries, agentMessage("child-a-2", "CHILD APPEND")];
        child.fail = true;
        const beforeFailure = updates.length;
        await expect(read({type: "cursor", cursorId})).rejects.toBeInstanceOf(acp.RequestError);
        expect(updates.slice(beforeFailure).some(({update}) => update.sessionUpdate === "replay_complete")).toBe(false);

        child.fail = false;
        const delta = await read({type: "cursor", cursorId});
        const nextCursor = expectAnnouncedCursor(delta, protocolVersion);
        expect(nextCursor).not.toBe(cursorId);
        const anchor = (replay: ReadResult) => replay.updates.map(({update}) => update).find(update => update.sessionUpdate === "cursor_update"
            && update.cursorId === replay.result.cursorId) as acp.CursorUpdate;
        expect(anchor(delta).anchor).toEqual(anchor(first).anchor);
        expect(agentTexts(delta.updates)).toEqual([[childSessionId, "CHILD APPEND"]]);

        const full = await read();
        for (const id of [sessionId, childSessionId]) {
            const forSession = (notifications: Notification[]) => transcript(notifications).filter(update => update.sessionId === id);
            expect([...forSession(first.updates), ...forSession(delta.updates)]).toEqual(forSession(full.updates));
        }
    });

    it.each([1, 2] as const)("clears a previous subagent outcome when only the child starts another turn (ACP v%i)", async protocolVersion => {
        const {appServer, read} = await connectReader(protocolVersion, {subagents: true});
        const entries = [agentMessage("child-a-1", "FIRST CHILD TURN")];
        const child: ChildHistory = {entries, lastTurn: {...turn(entries), items: []}};
        mockChildHistory(appServer, child);

        const first = await read({type: "start"});
        const cursorId = expectAnnouncedCursor(first, protocolVersion);
        const childSessionId = announcedChild(first.updates);
        const outcomes = (replay: ReadResult) => replay.updates.flatMap(({sessionId: target, update}) => target === sessionId
            && update.sessionUpdate === "subagent_update" && update.sessionId === childSessionId && "state" in update
            ? [update.state] : []);
        expect(outcomes(first)).toEqual([{state: "idle", stopReason: "end_turn"}]);

        const nextEntry = {...agentMessage("child-a-2", "NEXT CHILD TURN"), turnId: "019c6e27-0000-7000-8000-000000000003"};
        child.entries = [...entries, nextEntry];
        child.lastTurn = {...turn([nextEntry]), status: "inProgress", items: []};
        const delta = await read({type: "cursor", cursorId});
        expect(expectAnnouncedCursor(delta, protocolVersion)).not.toBe(cursorId);
        expect(agentTexts(delta.updates)).toEqual([[childSessionId, "NEXT CHILD TURN"]]);
        expect(outcomes(delta)).toEqual([null]);

        const full = await read();
        expect(outcomes(full)).toEqual([]);
        expect([...agentTexts(first.updates), ...agentTexts(delta.updates)].filter(([id]) => id === childSessionId))
            .toEqual(agentTexts(full.updates).filter(([id]) => id === childSessionId));
    });

    it("rejects corrupted, foreign and fork-only cursors, and different render options", async () => {
        const {appServer, read, updates} = await connectReader(1);
        const foreignId = "019c6e27-e55b-73d1-87d8-4e01f1f75045";
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: createThread({id: threadId, sessionId: threadId})}));
        appServer.threadItemEntryPages = vi.fn(async function* () { yield sampleEntries; });

        const first = await read({type: "start"});
        const cursorId = expectAnnouncedCursor(first, 1);
        const forkCursor = first.updates.flatMap(({update}) => update.sessionUpdate === "cursor_update" ? [update as acp.CursorUpdate] : [])
            .find(update => update.capabilities?.fork != null);
        expect(forkCursor).toMatchObject({capabilities: {fork: {}}});
        expect(forkCursor).not.toHaveProperty("capabilities.read");
        const corrupted = cursorId.slice(0, -1) + (cursorId.endsWith("A") ? "B" : "A");

        for (const [invalid, extra] of [
            [cursorId, {sessionId: foreignId}],
            [cursorId, {cwd: "/different/workspace"}],
            [forkCursor!.cursorId, {}],
            [corrupted, {}],
        ] as const) {
            const start = updates.length;
            await expect(read({type: "cursor", cursorId: invalid}, extra)).rejects.toMatchObject({
                code: -32602, data: {reason: "invalid_cursor"},
            });
            expect(updates.slice(start)).toEqual([]);
        }
    });

    it.each([
        ["a rewrite under the same retained item ID", "REWRITTEN", false],
        ["a rewind past the cursor", "Checked [src/index.ts](/workspace/src/index.ts).", true],
    ] as const)("invalidates a legacy cursor after %s", async (_description, expectedMessage, rewind) => {
        const {appServer, read} = await connectReader(1);
        let turns = [turn([sampleEntries[0]!, sampleEntries[3]!]), turn([sampleEntries[4]!])];
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread({historyMode: "legacy"})});
        appServer.threadReadWithHistory = vi.fn(async () => ({thread: createThread({historyMode: "legacy", turns})}));

        const cursorId = expectAnnouncedCursor(await read({type: "start"}), 1);
        turns = rewind ? turns.slice(0, 1) : [turn([sampleEntries[0]!, agentMessage("a-1", "REWRITTEN")]), turns[1]!];
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject({code: -32602, data: {reason: "invalid_cursor"}});
        const freshRead = await read({type: "start"});
        expect(expectAnnouncedCursor(freshRead, 1)).not.toBe(cursorId);
        expect(agentTexts(freshRead.updates)).toEqual([[sessionId, expectedMessage]]);
    });

    it("does not acknowledge mixed history when an earlier page changes during validation", async () => {
        const {appServer, read, updates} = await connectReader(2);
        const entries = [...sampleEntries];
        let rewriteBetweenPages = false;
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        appServer.threadItemEntryPages = vi.fn(async function* () {
            yield entries.slice(0, 4);
            if (rewriteBetweenPages) {
                rewriteBetweenPages = false;
                entries[3] = {...agentMessage("a-1", "REPLACED PREFIX"), turnId: entries[3]!.turnId};
            }
            yield entries.slice(4);
        });

        const cursorId = expectAnnouncedCursor(await read({type: "start"}), 2);
        entries.push(agentMessage("a-2", "LATER REPLY"));
        rewriteBetweenPages = true;
        const start = updates.length;
        await expect(read({type: "cursor", cursorId})).rejects.toBeInstanceOf(acp.RequestError);
        expect(updates.slice(start).some(({update}) => update.sessionUpdate === "replay_complete")).toBe(false);

        const recovered = await read({type: "start"});
        expect(expectAnnouncedCursor(recovered, 2)).not.toBe(cursorId);
        expect(agentTexts(recovered.updates)).toEqual([[sessionId, "REPLACED PREFIX"], [sessionId, "LATER REPLY"]]);
    });

    it("can retry a cancelled streamed delta from the last successful cursor", async () => {
        const controller = new AbortController();
        let cancelOnOutput = false;
        const {appServer, read, request, updates} = await connectReader(2, {
            afterUpdateWrite: async notification => {
                if (cancelOnOutput && agentTexts([notification]).some(([, message]) => message === "APPENDED MESSAGE")) {
                    controller.abort();
                    // Deliver the cancellation before allowing the adapter to write its next frame.
                    await setImmediate();
                }
            },
        });
        let entries = [...sampleEntries];
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        appServer.threadItemEntryPages = vi.fn(async function* () { yield entries; });

        const first = await read({type: "start"});
        const cursorId = expectAnnouncedCursor(first, 2);
        entries = [...entries, agentMessage("a-2", "APPENDED MESSAGE"), nextCommand, agentMessage("a-3", "LAST MESSAGE")];
        cancelOnOutput = true;
        const start = updates.length;
        await expect(request({sessionId, replayFrom: {type: "cursor", cursorId}}, {cancellationSignal: controller.signal}))
            .rejects.toMatchObject({code: -32800});
        cancelOnOutput = false;
        expect(agentTexts(updates.slice(start))).toContainEqual([sessionId, "APPENDED MESSAGE"]);
        expect(updates.slice(start).some(({update}) => update.sessionUpdate === "replay_complete")).toBe(false);

        const retry = await read({type: "cursor", cursorId});
        expect(expectAnnouncedCursor(retry, 2)).not.toBe(cursorId);
        expect(agentTexts(retry.updates)).toEqual([[sessionId, "APPENDED MESSAGE"], [sessionId, "LAST MESSAGE"]]);
        expect(terminalOutput(retry.updates)).toEqual(["APPENDED OUTPUT\r\n"]);
        const full = await read();
        expect([...transcript(first.updates), ...transcript(retry.updates)]).toEqual(transcript(full.updates));
    });

    it.each([1, 2] as const)(
        "reads paginated history without thread/resume even when another writer holds the thread (ACP v%i)",
        async protocolVersion => {
            const {appServer, openSession, read} = await connectReader(protocolVersion);
            const thread = createThread({name: null});
            appServer.threadResume = vi.fn().mockRejectedValue(
                threadActiveWriterRequestError(sessionId, new Error(`thread ${sessionId} already has an active writer`)),
            );
            appServer.threadRead = vi.fn().mockResolvedValue({thread});
            appServer.threadItemEntryPages = vi.fn(async function* () {
                yield sampleEntries;
            });

            await expect(openSession()).rejects.toMatchObject({data: {reason: "thread_active_writer"}});
            expect(appServer.threadResume).toHaveBeenCalledTimes(1);
            vi.mocked(appServer.threadResume).mockClear();

            const first = await read(undefined, {cwd: null, _meta: null});
            expect(first.result).toEqual({});
            const second = await read();
            expect(second).toEqual(first);
            expect(appServer.threadResume).not.toHaveBeenCalled();

            const kinds = second.updates.map(({update}) => update.sessionUpdate);
            if (protocolVersion === 1) {
                expect(kinds).toContain("session_info_update");
                expect(kinds).toContain("user_message_chunk");
                expect(kinds).toContain("agent_thought_chunk");
                expect(kinds).toContain("tool_call");
                expect(kinds).toContain("agent_message_chunk");
                expect(kinds).toContain("cursor_update");

                const agentMsg = second.updates.find(u => u.update.sessionUpdate === "agent_message_chunk");
                expect(agentMsg?.update).toMatchObject({
                    sessionUpdate: "agent_message_chunk",
                    content: {type: "text", text: "Checked [src/index.ts](/workspace/src/index.ts)."},
                });

                const cursor = second.updates.find(u => u.update.sessionUpdate === "cursor_update");
                expect(cursor?.update).toMatchObject({
                    sessionUpdate: "cursor_update",
                    cursorId: "before:019c6e27-0000-7000-8000-000000000002",
                    capabilities: {fork: {}},
                });
            } else {
                expect(kinds).toContain("user_message");
                expect(kinds).toContain("agent_thought");
                expect(kinds).toContain("tool_call_update");
                expect(kinds).toContain("agent_message");
                expect(kinds).toContain("cursor_update");
                expect(kinds).toContain("replay_complete");
                expect(kinds).not.toContain("state_update");
            }
        },
    );

    it("leaves no open session state behind so a subsequent session/load succeeds cleanly", async () => {
        const h = connectTestRouter();
        const updates: acp.SessionNotification[] = [];
        const conn = acp.client()
            .onNotification(acp.methods.client.session.update, ({params}) => {
                updates.push(params);
            })
            .connect(h.clientStream);
        closeClient = () => conn.close();

        await conn.agent.request(acp.methods.agent.initialize, {protocolVersion: 1});
        const model = createTestModel();
        const legacyThread = createThread({
            historyMode: "legacy",
            turns: [{
                id: "turn-legacy-1",
                rootTurnId: null,
                itemsView: "full",
                status: "completed",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
                items: [sampleEntries[0]!.item, sampleEntries[3]!.item],
            }],
        });

        const appServer = h.appServer();
        appServer.threadRead = vi.fn().mockResolvedValue({thread: legacyThread});
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread: legacyThread});
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: legacyThread,
            model: model.id,
            modelProvider: "openai",
            cwd,
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });

        await expect(conn.agent.request(SESSION_READ_METHOD, {sessionId, cwd: "/override/root"})).resolves.toEqual({});
        const readAgentChunk = updates.find(u => u.update.sessionUpdate === "agent_message_chunk");
        expect(readAgentChunk?.update).toMatchObject({
            content: {type: "text", text: "Checked [src/index.ts](/override/root/src/index.ts)."},
        });

        updates.length = 0;
        await conn.agent.request(acp.methods.agent.session.load, {sessionId, cwd, mcpServers: []});
        expect(appServer.threadResume).toHaveBeenCalledTimes(1);
        expect(updates.some(u => u.update.sessionUpdate === "agent_message_chunk")).toBe(true);

        // Once the session is open on this connection, _session/read rejects to avoid interleaving updates.
        await expect(conn.agent.request(SESSION_READ_METHOD, {sessionId, cwd})).rejects.toMatchObject({
            code: -32600,
            data: {reason: SESSION_ALREADY_OPEN_REASON, sessionId},
        });
    });

    it.each([
        ["empty sessionId", {sessionId: "   ", cwd}, -32602],
        ["relative cwd", {sessionId, cwd: "relative/path"}, -32602],
        ["unknown session", {sessionId: "missing-session", cwd}, -32002],
        ["unknown replayFrom type", {sessionId, replayFrom: {type: "future"}}, -32602],
        ["malformed replayFrom", {sessionId, replayFrom: []}, -32602],
        ["empty read cursor", {sessionId, replayFrom: {type: "cursor", cursorId: ""}}, -32602],
    ] as const)("rejects %s (%j) with code %d", async (_label, params, expectedCode) => {
        const h = connectTestRouter();
        const conn = acp.client().connect(h.clientStream);
        closeClient = () => conn.close();
        await conn.agent.request(acp.methods.agent.initialize, {protocolVersion: 1});

        h.appServer().threadRead = vi.fn().mockRejectedValue(new Error("no rollout found for thread id missing-session"));
        await expect(conn.agent.request(SESSION_READ_METHOD, params)).rejects.toMatchObject({code: expectedCode});
    });

    it("rejects a read closed between pages", async () => {
        const h = connectTestRouter();
        const conn = acp.client().connect(h.clientStream);
        closeClient = () => conn.close();
        await conn.agent.request(acp.methods.agent.initialize, {protocolVersion: 1});

        const paused = deferred<void>();
        const resume = deferred<void>();
        h.appServer().threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        h.appServer().threadItemEntryPages = vi.fn(async function* () {
            yield [sampleEntries[0]!];
            paused.resolve();
            await resume.promise;
            yield [sampleEntries[3]!];
        });

        const read = conn.agent.request(SESSION_READ_METHOD, {sessionId});
        await paused.promise;
        try {
            await conn.agent.request(acp.methods.agent.session.close, {sessionId});
        } finally {
            resume.resolve();
        }
        await expect(read).rejects.toMatchObject({code: -32600, data: {reason: SESSION_ALREADY_OPEN_REASON}});
    });

    it("can read a session before its first item is persisted", async () => {
        const h = connectTestRouter();
        const conn = acp.client().connect(h.clientStream);
        closeClient = () => conn.close();
        await conn.agent.request(acp.methods.agent.initialize, {protocolVersion: 1});
        h.appServer().threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        h.appServer().threadItemsList = vi.fn().mockRejectedValue(new Error(`thread ${sessionId} is not materialized yet`));
        await expect(conn.agent.request(SESSION_READ_METHOD, {sessionId})).resolves.toEqual({});
    });

    it.each(["later page failed", "last item disappeared"] as const)(
        "rejects incomplete history when %s", async failure => {
            const h = connectTestRouter();
            const conn = acp.client().connect(h.clientStream);
            closeClient = () => conn.close();
            await conn.agent.request(acp.methods.agent.initialize, {protocolVersion: 1});

            h.appServer().threadRead = vi.fn().mockResolvedValue({thread: createThread()});
            h.appServer().threadItemsList = vi.fn(async ({sortDirection, cursor}) => {
                if (sortDirection === "desc") return {data: [sampleEntries[4]!], nextCursor: null, backwardsCursor: null};
                if (cursor === null) return {data: [sampleEntries[0]!], nextCursor: "next", backwardsCursor: null};
                if (failure === "later page failed") throw new Error(`thread ${sessionId} is not materialized yet`);
                return {data: [sampleEntries[3]!], nextCursor: null, backwardsCursor: null};
            });

            await expect(conn.agent.request(SESSION_READ_METHOD, {sessionId})).rejects.toBeInstanceOf(acp.RequestError);
        },
    );

    it("stops paging and returns -32800 when the client cancels _session/read", async () => {
        const h = connectTestRouter();
        const conn = acp.client().connect(h.clientStream);
        closeClient = () => conn.close();
        await conn.agent.request(acp.methods.agent.initialize, {protocolVersion: 1});

        const thread = createThread();
        const controller = new AbortController();
        let thirdPageReached = false;
        h.appServer().threadRead = vi.fn().mockResolvedValue({thread});
        h.appServer().threadItemEntryPages = vi.fn(async function* () {
            yield [sampleEntries[0]!];
            controller.abort();
            await new Promise(resolve => setTimeout(resolve, 25));
            yield [sampleEntries[1]!];
            thirdPageReached = true;
            yield [sampleEntries[3]!];
        });

        await expect(
            conn.agent.request(SESSION_READ_METHOD, {sessionId, cwd}, {cancellationSignal: controller.signal}),
        ).rejects.toMatchObject({code: -32800});
        expect(thirdPageReached).toBe(false);
    });
});
