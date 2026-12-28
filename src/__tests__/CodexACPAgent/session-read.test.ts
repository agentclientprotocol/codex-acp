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
import type {SessionReadReplayFrom, SessionReadRequest, SessionReadResponse} from "../../SessionRead";
import type {Thread, ThreadItemEntry, Turn} from "../../app-server/v2";
import {createTestModel, deferred} from "../acp-test-utils";
import {createMockConnections} from "./test-utils";
import {commandExecutionItem} from "./v2-prompt-harness";
import {checkV2SessionUpdate, expectConformingV2SessionUpdates} from "./v2-session-update-guard";

const sessionId = "019c6e27-e55b-73d1-87d8-4e01f1f75043";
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
            fileEnvironment: null,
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

const appendedCommand: ThreadItemEntry = {
    ...sampleEntries[4]!,
    item: {...commandExecutionItem("cmd-2", "completed"), aggregatedOutput: "APPENDED OUTPUT\n", exitCode: 0},
};

function agentMessage(id: string, text: string): ThreadItemEntry {
    return {...sampleEntries[4]!, item: {
        type: "agentMessage", id, text, phase: null, moderation: null, memoryCitation: null, fileEnvironment: null, delivery: null, questions: null,
    }};
}

const latestTurn: Turn = {
    id: sampleEntries[4]!.turnId, clientTurnId: null, rootTurnId: null, items: [], itemsView: "notLoaded", status: "completed", error: null,
    startedAt: null, completedAt: null, durationMs: null,
};

function mockPagedItems(appServer: CodexAppServerClient, entriesForThread: (threadId: string) => ThreadItemEntry[]) {
    return vi.spyOn(appServer, "threadItemsList").mockImplementation(async ({threadId, sortDirection, cursor}) => {
        const entries = entriesForThread(threadId);
        if (sortDirection === "desc") {
            const last = entries.at(-1);
            return {data: last ? [last] : [], nextCursor: null, backwardsCursor: last?.item.id ?? null};
        }
        const start = Number(cursor ?? 0);
        return {data: entries.slice(start, start + 2), nextCursor: start + 2 < entries.length ? String(start + 2) : null, backwardsCursor: null};
    });
}

type Notification = acp.SessionNotification | acpV2.UpdateSessionNotification;

function agentTexts(updates: Notification[]): Array<[string, string]> {
    return updates.flatMap(({sessionId, update}) => {
        if (update.sessionUpdate === "agent_message") {
            const {content} = update as acpV2.AgentMessage;
            return (content ?? []).flatMap(block => acpV2.ContentBlock.isText(block) ? [[sessionId, block.text]] : []);
        }
        if (update.sessionUpdate === "agent_message_chunk") {
            const {content} = update as acpV2.ContentChunk;
            return acpV2.ContentBlock.isText(content) ? [[sessionId, content.text]] : [];
        }
        return [];
    });
}

function terminalOutput(updates: Notification[]): string[] {
    return updates.flatMap(({update}) => {
        if (update.sessionUpdate === "terminal_update") {
            const {output} = update as acpV2.TerminalUpdate;
            return output?.data ? [Buffer.from(output.data, "base64").toString()] : [];
        }
        if (update.sessionUpdate === "terminal_output_chunk") {
            return [Buffer.from((update as acpV2.TerminalOutputChunk).data, "base64").toString()];
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            const {_meta} = update as acp.ToolCallUpdate;
            const output = (_meta?.["terminal_output"] ?? _meta?.["terminal_output_delta"]) as {data?: string} | undefined;
            return output?.data ? [output.data] : [];
        }
        return [];
    });
}

function transcript(updates: Notification[]): Notification[] {
    return updates.filter(update => !["session_info_update", "cursor_update", "replay_complete"].includes(update.update.sessionUpdate)
        && !isChildState(update));
}

/** A read sends the `disconnected` state of a native child after the history. */
function isChildState({update}: Notification): boolean {
    return update.sessionUpdate === "subagent_state_update" && (update as {state?: unknown}).state === "disconnected";
}

const invalidCursor = {code: -32602, data: {reason: "invalid_cursor"}};

function connectTestRouter(onUpdate?: (notification: Notification) => void | Promise<void>) {
    const mocks = createMockConnections();
    const model = createTestModel();
    let appServer!: CodexAppServerClient;
    let server!: CodexAcpServer;
    const router = createAcpAgentRouter((connection, toHttp) => {
        appServer = new CodexAppServerClient(mocks.mockCodexConnection as any);
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        const client = new CodexAcpClient(appServer, undefined, undefined, toHttp);
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        vi.spyOn(client, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
        server = new CodexAcpServer(connection, client);
        return server;
    });
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const stream = acp.ndJsonStream(agentToClient.writable, clientToAgent.readable);
    if (onUpdate) {
        const writer = stream.writable.getWriter();
        router.connect({
            readable: stream.readable,
            writable: new WritableStream<acp.AnyMessage>({
                async write(message) {
                    await writer.write(message);
                    if ("method" in message && message.method === "session/update") {
                        await onUpdate(message.params as Notification);
                    }
                },
                close: () => writer.close(),
                abort: reason => writer.abort(reason),
            }),
        });
    } else {
        router.connect(stream);
    }
    return {
        appServer: () => appServer,
        server: () => server,
        clientStream: acp.ndJsonStream(clientToAgent.writable, agentToClient.readable),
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

    async function connectReader(version: 1 | 2, subagents: boolean | "native" = false, onUpdate?: (notification: Notification) => Promise<void>) {
        const updates: Notification[] = [];
        const h = connectTestRouter(notification => {
            // Read capabilities are extensions the SDK can strip when decoding cursor updates.
            updates.push(notification);
            return onUpdate?.(notification);
        });
        const connection = version === 1 ? acp.client().connect(h.clientStream) : acpV2.client()
            .onNotification(acpV2.methods.client.session.update, ({params}) => checkV2SessionUpdate(params.update))
            .connect(h.clientStream);
        closeClient = () => connection.close();
        const request = connection.agent.request.bind(connection.agent) as (
            method: string, params: unknown, options?: acp.SendRequestOptions,
        ) => Promise<unknown>;
        const initialized = await request("initialize", version === 1 ? {
            protocolVersion: 1, clientCapabilities: {session: {cursors: {}}, ...(subagents === true ? {subagents: {}} : {}),
                ...(subagents === "native" ? {_meta: {jetbrains: {air: {version: 1, capabilities: ["nativeSubagentSessions"]}}}} : {})},
        } : {protocolVersion: 2, info: {name: "test-client", version: "1"}});
        expect(initialized).toHaveProperty("_meta.sessionRead", {supported: true});
        return {
            appServer: h.appServer(),
            updates,
            async read(replayFrom?: SessionReadReplayFrom, options?: acp.SendRequestOptions, extra?: Partial<SessionReadRequest>) {
                const start = updates.length;
                const result = await request(SESSION_READ_METHOD, {sessionId, replayFrom, ...extra}, options) as SessionReadResponse;
                return {result, updates: updates.slice(start)};
            },
        };
    }

    function expectCursor(read: {result: SessionReadResponse; updates: Notification[]}, version: 1 | 2) {
        const {result, updates} = read;
        expect(result).toEqual({cursorId: expect.any(String)});
        const index = updates.findIndex(({sessionId: target, update}) => target === sessionId
            && update.sessionUpdate === "cursor_update" && update.cursorId === result.cursorId);
        expect(index).toBeGreaterThan(updates.lastIndexOf(transcript(updates).at(-1)!));
        const cursor = updates[index]!.update as acp.CursorUpdate;
        expect(cursor).toMatchObject({capabilities: {read: {}}, anchor: {position: "after"}});
        if (version === 2) {
            expect(updates.findIndex(({update}) => update.sessionUpdate === "replay_complete")).toBeGreaterThan(index);
        }
        return cursor;
    }

    it.each([1, 2] as const)(
        "reads paginated history without thread/resume even when another writer holds the thread (ACP v%i)",
        async protocolVersion => {
            const h = connectTestRouter();
            const v1Updates: acp.SessionNotification[] = [];
            const v2Updates: acpV2.UpdateSessionNotification[] = [];

            let openSession!: () => Promise<unknown>;
            let requestRead!: (params: Record<string, unknown>, options?: acp.SendRequestOptions) => Promise<unknown>;
            if (protocolVersion === 1) {
                const conn = acp.client()
                    .onNotification(acp.methods.client.session.update, ({params}) => {
                        v1Updates.push(params);
                    })
                    .connect(h.clientStream);
                closeClient = () => conn.close();
                const init = await conn.agent.request(acp.methods.agent.initialize, {
                    protocolVersion: 1,
                    clientCapabilities: {session: {cursors: {}}},
                });
                expect(init._meta).toMatchObject({sessionRead: {supported: true}});
                openSession = () => conn.agent.request(acp.methods.agent.session.load, {sessionId, cwd, mcpServers: []});
                requestRead = (params, options) => conn.agent.request(SESSION_READ_METHOD, params, options);
            } else {
                const conn = acpV2.client({name: "test-client"})
                    .onNotification(acpV2.methods.client.session.update, ({params}) => {
                        checkV2SessionUpdate(params.update);
                        v2Updates.push(params);
                    })
                    .connect(h.clientStream);
                closeClient = () => conn.close();
                const init = await conn.agent.request(acpV2.methods.agent.initialize, {
                    protocolVersion: 2,
                    info: {name: "test-client", version: "1.0.0"},
                });
                expect(init._meta).toMatchObject({sessionRead: {supported: true}});
                openSession = () => conn.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd});
                requestRead = (params, options) => conn.agent.request(SESSION_READ_METHOD, params, options);
            }

            const thread = createThread({name: null});
            const appServer = h.appServer();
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

            const result = await requestRead({sessionId, cwd: null, _meta: null, replayFrom: null});
            expect(result).toEqual({});
            const firstReplay = [...v1Updates, ...v2Updates].map(({update}) => update.sessionUpdate);
            v1Updates.length = 0;
            v2Updates.length = 0;
            await expect(requestRead({sessionId})).resolves.toEqual({});
            expect([...v1Updates, ...v2Updates].map(({update}) => update.sessionUpdate)).toEqual(firstReplay);
            expect(appServer.threadResume).not.toHaveBeenCalled();

            if (protocolVersion === 1) {
                const kinds = v1Updates.map(u => u.update.sessionUpdate);
                expect(kinds).toContain("session_info_update");
                expect(kinds).toContain("user_message_chunk");
                expect(kinds).toContain("agent_thought_chunk");
                expect(kinds).toContain("tool_call");
                expect(kinds).toContain("agent_message_chunk");
                expect(kinds).toContain("cursor_update");

                const agentMsg = v1Updates.find(u => u.update.sessionUpdate === "agent_message_chunk");
                expect(agentMsg?.update).toMatchObject({
                    sessionUpdate: "agent_message_chunk",
                    content: {type: "text", text: "Checked [src/index.ts](/workspace/src/index.ts)."},
                });

                const cursor = v1Updates.find(u => u.update.sessionUpdate === "cursor_update");
                expect(cursor?.update).toMatchObject({
                    sessionUpdate: "cursor_update",
                    cursorId: "before:019c6e27-0000-7000-8000-000000000002",
                    capabilities: {fork: {}},
                });
            } else {
                expectConformingV2SessionUpdates();
                const kinds = v2Updates.map(u => u.update.sessionUpdate);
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
                clientTurnId: null,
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

        await expect(conn.agent.request(SESSION_READ_METHOD, {
            sessionId, cwd: "/override/root", replayFrom: {type: "start"},
        })).resolves.toEqual({});
        const readAgentChunk = updates.find(u => u.update.sessionUpdate === "agent_message_chunk");
        expect(readAgentChunk?.update).toMatchObject({
            content: {type: "text", text: "Checked [src/index.ts](/override/root/src/index.ts)."},
        });

        updates.length = 0;
        await expect(conn.agent.request(SESSION_READ_METHOD, {
            sessionId, replayFrom: {type: "cursor", cursorId: "saved"},
        })).rejects.toMatchObject(invalidCursor);
        expect(updates).toEqual([]);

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
        await conn.agent.request(acp.methods.agent.initialize, {protocolVersion: 1, clientCapabilities: {session: {cursors: {}}}});
        h.appServer().threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        h.appServer().threadItemsList = vi.fn().mockRejectedValue(new Error(`thread ${sessionId} is not materialized yet`));
        await expect(conn.agent.request(SESSION_READ_METHOD, {sessionId})).resolves.toEqual({});
        await expect(conn.agent.request(SESSION_READ_METHOD, {sessionId, replayFrom: {type: "start"}})).resolves.toEqual({});
    });

    it.each([1, 2] as const)("rejects an incremental read after its replay anchor disappears (ACP v%i)", async version => {
        const {appServer, read, updates} = await connectReader(version);
        let entries = sampleEntries;
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        appServer.threadItemEntryPages = vi.fn(async function* () { yield entries; });

        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, version);
        entries = [];
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject(invalidCursor);
        expect(updates.slice(first.updates.length)).toEqual([]);
        expect((await read({type: "start"})).result).toEqual({});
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

    it.each([1, 2] as const)("polls a warm cursor with only thread metadata and the newest item (ACP v%i)", async version => {
        const {appServer, read} = await connectReader(version);
        const entries: ThreadItemEntry[] = sampleEntries.map(entry => ({...entry, completedAtMs: null}));
        const metadata = vi.spyOn(appServer, "threadRead").mockResolvedValue({thread: createThread()});
        const newestTurn = {...latestTurn, id: "open-turn", status: "inProgress" as const};
        const turns = vi.spyOn(appServer, "threadTurnsList").mockResolvedValue({data: [latestTurn], nextCursor: null, backwardsCursor: "turn"});
        const items = mockPagedItems(appServer, () => entries);
        const {cursorId} = expectCursor(await read({type: "start"}), version);
        const saved = {type: "cursor", cursorId} as const;
        metadata.mockClear();
        // Opening an empty turn leaves the persisted item stream unchanged.
        turns.mockResolvedValue({data: [newestTurn], nextCursor: null, backwardsCursor: "turn"});
        items.mockClear();

        expect(await read(saved)).toEqual({
            result: {cursorId}, updates: version === 1 ? [] : [
                {sessionId, update: {sessionUpdate: "replay_complete"}},
                {sessionId, update: {sessionUpdate: "session_info_update", title: "Saved thread title"}},
            ],
        });
        expect(metadata.mock.calls).toEqual([[{threadId: sessionId}]]);
        expect(turns).not.toHaveBeenCalled();
        expect(items.mock.calls).toEqual([[{threadId: sessionId, turnId: null, cursor: null, limit: 1, sortDirection: "desc"}]]);
        await expect(read(saved, undefined, {cwd: "/different"})).rejects.toMatchObject(invalidCursor);

        entries.push({...agentMessage("a-2", "APPENDED MESSAGE"), turnId: newestTurn.id});
        const next = await read(saved);
        const appendedCursor = expectCursor(next, version).cursorId;
        expect(appendedCursor).not.toBe(cursorId);
        expect(agentTexts(next.updates)).toEqual([[sessionId, "APPENDED MESSAGE"]]);
        expect(items.mock.calls.some(([params]) => params.sortDirection === "asc")).toBe(true);
        entries.pop();
        await expect(read({type: "cursor", cursorId: appendedCursor})).rejects.toMatchObject(invalidCursor);
        expect(turns).not.toHaveBeenCalled();
    });

    it("validates a saved cursor with a full replay after a reader restart", async () => {
        const configureStorage = (appServer: CodexAppServerClient) => {
            appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
            return mockPagedItems(appServer, () => sampleEntries);
        };
        const first = await connectReader(1);
        configureStorage(first.appServer);
        const {cursorId} = expectCursor(await first.read({type: "start"}), 1);
        closeClient?.();
        const second = await connectReader(1);
        const items = configureStorage(second.appServer);
        const saved = {type: "cursor", cursorId} as const;

        expect(await second.read(saved)).toEqual({result: {cursorId}, updates: []});
        expect(items.mock.calls.some(([params]) => params.sortDirection === "asc")).toBe(true);
        items.mockClear();
        expect(await second.read(saved)).toEqual({result: {cursorId}, updates: []});
        expect(items.mock.calls.map(([params]) => params.sortDirection)).toEqual(["desc"]);
    });

    it("does not cache an item appended after the storage check of a read", async () => {
        const {appServer, read} = await connectReader(2);
        const entries = [...sampleEntries];
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        const items = mockPagedItems(appServer, () => entries);
        const readPage = items.getMockImplementation()!;
        let scanned = false;
        let appended = false;
        items.mockImplementation(async params => {
            const page = await readPage(params);
            if (params.sortDirection === "asc" && page.nextCursor === null) scanned = true;
            else if (params.sortDirection === "desc" && scanned && !appended) {
                // The item arrives after the storage check that follows the scan.
                appended = true;
                entries.push(agentMessage("a-2", "APPENDED AFTER SCAN"));
            }
            return page;
        });

        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, 2);
        expect(agentTexts(first.updates)).not.toContainEqual([sessionId, "APPENDED AFTER SCAN"]);
        const next = await read({type: "cursor", cursorId});
        expect(expectCursor(next, 2).cursorId).not.toBe(cursorId);
        expect(agentTexts(next.updates)).toEqual([[sessionId, "APPENDED AFTER SCAN"]]);
    });

    it.each([1, 2] as const)("reads an append with one scan when storage does not change during the read (ACP v%i)", async version => {
        const {appServer, read} = await connectReader(version);
        const entries = [...sampleEntries];
        let thread = createThread();
        const metadata = vi.spyOn(appServer, "threadRead").mockImplementation(async () => ({thread}));
        const items = mockPagedItems(appServer, () => entries);
        const scans = () => items.mock.calls.filter(([params]) => params.sortDirection === "asc" && params.cursor === null).length;
        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, version);
        expect(scans()).toBe(1);

        entries.push(agentMessage("a-2", "APPENDED MESSAGE"));
        thread = {...thread, updatedAt: 300};
        items.mockClear();
        const delta = await read({type: "cursor", cursorId});
        const next = expectCursor(delta, version).cursorId;
        expect(scans()).toBe(1);
        expect(agentTexts(delta.updates)).toEqual([[sessionId, "APPENDED MESSAGE"]]);

        // A metadata change during the read gives the confirmation replay. Its result is the same.
        metadata.mockImplementationOnce(async () => ({thread})).mockImplementation(async () => ({thread: {...thread, updatedAt: 400}}));
        items.mockClear();
        const confirmed = await read({type: "start"});
        expect(scans()).toBe(2);
        expect(expectCursor(confirmed, version).cursorId).toBe(next);
        expect(transcript(confirmed.updates)).toEqual([...transcript(first.updates), ...transcript(delta.updates)]);
    });

    it("fully validates a paginated cursor with an earlier pending item", async () => {
        const {appServer, read} = await connectReader(2);
        const entries = [...sampleEntries, {...appendedCommand, item: commandExecutionItem("cmd-2")}, agentMessage("anchor", "ANCHOR")];
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        mockPagedItems(appServer, () => entries);

        const {cursorId} = expectCursor(await read({type: "start"}), 2);
        entries[entries.length - 2] = appendedCommand;
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject(invalidCursor);
    });

    it.each([
        ["a native subagent session", 1, "native"],
        ["a standard subagent on ACP v1", 1, true],
        ["a standard subagent on ACP v2", 2, true],
    ] as const)("polls a quiet cursor with %s without a full replay", async (_label, version, subagents) => {
        const {appServer, read} = await connectReader(version, subagents);
        const childId = "019c6e27-e55b-73d1-87d8-4e01f1f75044";
        const start: ThreadItemEntry = {...sampleEntries[4]!, item: subagents === "native" ? {
            type: "subAgentActivity", id: "activity-child", kind: "started", agentThreadId: childId, agentPath: "/root/worker",
            model: null, reasoningEffort: null,
        } : {
            type: "collabAgentToolCall", id: "spawn-child", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
            receiverThreadIds: [childId], prompt: "Check the workspace", model: null, reasoningEffort: null, agentsStates: {},
        }};
        const root = [...sampleEntries, start, agentMessage("anchor", "ROOT ANCHOR")];
        const childTurn: Turn = {...latestTurn, id: "child-turn"};
        const child = [{...agentMessage("child-a-1", "CHILD HISTORY"), turnId: childTurn.id}];
        let childName = "Worker";
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: threadId === childId
            ? createThread({id: childId, sessionId: childId, parentThreadId: sessionId, agentRole: "worker", name: childName})
            : createThread()}));
        appServer.threadTurnsList = vi.fn(async ({threadId}) => ({
            data: threadId === childId ? [childTurn] : [latestTurn], nextCursor: null, backwardsCursor: null,
        }));
        const items = mockPagedItems(appServer, threadId => threadId === childId ? child : root);
        const fullReplays = () => items.mock.calls.filter(([params]) => params.threadId === sessionId && params.sortDirection === "asc").length;
        const {cursorId} = expectCursor(await read({type: "start"}), version);
        items.mockClear();

        const quiet = await read({type: "cursor", cursorId});
        expect(quiet.result).toEqual({cursorId});
        expect(transcript(quiet.updates)).toEqual([]);
        expect(fullReplays()).toBe(0);

        child.push({...agentMessage("child-a-2", "CHILD APPEND"), turnId: childTurn.id});
        const delta = await read({type: "cursor", cursorId});
        const next = expectCursor(delta, version).cursorId;
        expect(next).not.toBe(cursorId);
        expect(agentTexts(delta.updates)).toEqual([[expect.any(String), "CHILD APPEND"]]);
        expect(fullReplays()).toBeGreaterThan(0);

        // The newest turn of a child can change without a new item.
        expect((await read({type: "cursor", cursorId: next})).result).toEqual({cursorId: next});
        items.mockClear();
        childTurn.status = "interrupted";
        await read({type: "cursor", cursorId: next}).catch(() => undefined);
        expect(fullReplays()).toBeGreaterThan(0);

        // A rename of a child changes its metadata without a new item.
        const latest = await read({type: "start"});
        const saved = expectCursor(latest, version).cursorId;
        expect((await read({type: "cursor", cursorId: saved})).result).toEqual({cursorId: saved});
        items.mockClear();
        childName = "Renamed worker";
        await read({type: "cursor", cursorId: saved}).catch(() => undefined);
        expect(fullReplays()).toBeGreaterThan(0);
    });

    it("stops the probes of a quiet poll when the read is cancelled", async () => {
        const {appServer, read} = await connectReader(1, true);
        const childId = "019c6e27-e55b-73d1-87d8-4e01f1f75044";
        const spawn: ThreadItemEntry = {...sampleEntries[4]!, item: {
            type: "collabAgentToolCall", id: "spawn-child", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
            receiverThreadIds: [childId], prompt: "Check the workspace", model: null, reasoningEffort: null, agentsStates: {},
        }};
        const root = [...sampleEntries, spawn, agentMessage("anchor", "ROOT ANCHOR")];
        const child = [agentMessage("child-a-1", "CHILD HISTORY")];
        const metadata = vi.fn(async ({threadId}: {threadId: string}) => ({thread: threadId === childId
            ? createThread({id: childId, sessionId: childId, parentThreadId: sessionId, agentRole: "worker"})
            : createThread()}));
        appServer.threadRead = metadata as typeof appServer.threadRead;
        appServer.threadTurnsList = vi.fn().mockResolvedValue({data: [latestTurn], nextCursor: null, backwardsCursor: null});
        const items = mockPagedItems(appServer, threadId => threadId === childId ? child : root);
        const pagedItems = items.getMockImplementation()!;
        const {cursorId} = expectCursor(await read({type: "start"}), 1);

        // The quiet poll waits in the probe of the root until the read is cancelled.
        const reached = deferred<void>();
        const release = deferred<void>();
        items.mockImplementation(async params => {
            if (params.threadId === sessionId && params.sortDirection === "desc") {
                reached.resolve();
                await release.promise;
            }
            return pagedItems(params);
        });
        const controller = new AbortController();
        const cancelled = read({type: "cursor", cursorId}, {cancellationSignal: controller.signal});
        await reached.promise;
        metadata.mockClear();
        controller.abort();
        await expect(cancelled).rejects.toMatchObject({code: -32800});
        release.resolve();
        for (let i = 0; i < 10; i++) await setImmediate();
        expect(metadata.mock.calls.filter(([params]) => params.threadId === childId)).toEqual([]);
    });

    it("replays a standard subagent whose older text finishes behind its newest item", async () => {
        const {appServer, read} = await connectReader(1, true);
        const childId = "019c6e27-e55b-73d1-87d8-4e01f1f75044";
        const spawn: ThreadItemEntry = {...sampleEntries[4]!, item: {
            type: "collabAgentToolCall", id: "spawn-child", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
            receiverThreadIds: [childId], prompt: "Check the workspace", model: null, reasoningEffort: null, agentsStates: {},
        }};
        const root = [...sampleEntries, spawn, agentMessage("anchor", "ROOT ANCHOR")];
        const childTurn: Turn = {...latestTurn, id: "child-turn"};
        const child: ThreadItemEntry[] = [
            {...agentMessage("child-a-1", "OLDER CHILD TEXT"), turnId: childTurn.id, completedAtMs: null},
            {...agentMessage("child-a-2", "NEWEST CHILD TEXT"), turnId: childTurn.id},
        ];
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: threadId === childId
            ? createThread({id: childId, sessionId: childId, parentThreadId: sessionId, agentRole: "worker"})
            : createThread()}));
        appServer.threadTurnsList = vi.fn(async ({threadId}) => ({
            data: threadId === childId ? [childTurn] : [latestTurn], nextCursor: null, backwardsCursor: null,
        }));
        mockPagedItems(appServer, threadId => threadId === childId ? child : root);
        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, 1);
        expect(agentTexts(first.updates).map(([, text]) => text)).not.toContain("OLDER CHILD TEXT");

        // The older text finishes. The metadata, the newest item and the newest turn of the child stay the same.
        child[0] = {...child[0]!, completedAtMs: 2200};
        // The text comes before the newest item, so the saved cursor no longer matches the history.
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject(invalidCursor);
        const fresh = await read({type: "start"});
        expect(expectCursor(fresh, 1).cursorId).not.toBe(cursorId);
        expect(agentTexts(fresh.updates).map(([, text]) => text)).toContain("OLDER CHILD TEXT");
    });

    it("checks a recorded subagent whose history was empty when the cursor was saved", async () => {
        const {appServer, read} = await connectReader(1, true);
        const childId = "019c6e27-e55b-73d1-87d8-4e01f1f75044";
        const spawn: ThreadItemEntry = {...sampleEntries[4]!, item: {
            type: "collabAgentToolCall", id: "spawn-child", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
            receiverThreadIds: [childId], prompt: "Check the workspace", model: null, reasoningEffort: null, agentsStates: {},
        }};
        const root = [...sampleEntries, spawn, agentMessage("anchor", "ANCHOR")];
        const child: ThreadItemEntry[] = [];
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: threadId === childId
            ? createThread({id: childId, sessionId: childId, parentThreadId: sessionId, agentRole: "worker"})
            : createThread()}));
        appServer.threadTurnsList = vi.fn(async ({threadId}) => ({
            data: threadId === sessionId ? [latestTurn] : [], nextCursor: null, backwardsCursor: "turn",
        }));
        mockPagedItems(appServer, threadId => threadId === sessionId ? root : child);
        const {cursorId} = expectCursor(await read({type: "start"}), 1);
        child.push(agentMessage("child-a-1", "CHILD HISTORY"));

        const next = await read({type: "cursor", cursorId});
        expect(expectCursor(next, 1).cursorId).not.toBe(cursorId);
        expect(agentTexts(next.updates)).toEqual([[expect.any(String), "CHILD HISTORY"]]);
    });

    it.each([1, 2] as const)("keeps quiet cursors and catches up after a child read failure (ACP v%i)", async version => {
        const {appServer, read, updates} = await connectReader(version, true);
        const childId = "019c6e27-e55b-73d1-87d8-4e01f1f75044";
        const spawn: ThreadItemEntry = {...sampleEntries[4]!, item: {
            type: "collabAgentToolCall", id: "spawn-child", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
            receiverThreadIds: [childId], prompt: "Check the workspace", model: null, reasoningEffort: null, agentsStates: {},
        }};
        const root = [...sampleEntries, spawn, agentMessage("a-2", "ROOT ANCHOR")];
        const child = [agentMessage("child-a-1", "CHILD HISTORY")];
        let failChild = false;
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: threadId === childId
            ? createThread({id: childId, sessionId: childId, parentThreadId: sessionId, agentRole: "worker"})
            : createThread()}));
        appServer.threadTurnsList = vi.fn().mockResolvedValue({data: [], nextCursor: null, backwardsCursor: null});
        appServer.threadItemEntryPages = vi.fn(async function* (threadId) {
            if (threadId === childId) {
                yield child.slice(0, 1);
                if (failChild) throw new Error("Temporary child read failure");
                yield child.slice(1);
            } else {
                yield root;
            }
        });

        const first = await read({type: "start"});
        const cursor = expectCursor(first, version);
        const saved = {type: "cursor", cursorId: cursor.cursorId} as const;
        const childAnnouncement = first.updates.find(({sessionId: target, update}) => target === sessionId && update.sessionUpdate === "subagent_update");
        const childSessionId = (childAnnouncement?.update as acpV2.SubagentUpdate | undefined)?.sessionId;
        expect(childSessionId).toEqual(expect.any(String));
        expect(agentTexts(first.updates)).toContainEqual([childSessionId, "CHILD HISTORY"]);

        const quiet = await read(saved);
        expect(quiet.result).toEqual({cursorId: cursor.cursorId});
        expect(transcript(quiet.updates)).toEqual([]);
        if (version === 2) {
            expect(quiet.updates.filter(({update}) => update.sessionUpdate === "replay_complete"))
                .toEqual([{sessionId, update: {sessionUpdate: "replay_complete"}}]);
        }

        child.push(agentMessage("child-a-2", "CHILD APPEND"));
        const beforeFailure = updates.length;
        failChild = true;
        await expect(read(saved)).rejects.toBeInstanceOf(acp.RequestError);
        expect(updates.slice(beforeFailure)).toEqual([]);
        failChild = false;

        const delta = await read(saved);
        const next = expectCursor(delta, version);
        expect(next.cursorId).not.toBe(cursor.cursorId);
        expect(next.anchor).toEqual(cursor.anchor);
        expect(agentTexts(delta.updates)).toEqual([[childSessionId, "CHILD APPEND"]]);
        const full = await read();
        for (const id of [sessionId, childSessionId]) {
            const below = (notifications: Notification[]) => transcript(notifications).filter(update => update.sessionId === id);
            expect([...below(first.updates), ...below(delta.updates)]).toEqual(below(full.updates));
        }
    });

    it("sends the disconnected state of a native subagent session after the history", async () => {
        const {appServer, read} = await connectReader(1, "native");
        const childIds = ["019c6e27-e55b-73d1-87d8-4e01f1f75044", "019c6e27-e55b-73d1-87d8-4e01f1f75046"];
        const started = (childId: string): ThreadItemEntry => ({...sampleEntries[4]!, item: {
            type: "subAgentActivity", id: `activity-${childId}`, kind: "started", agentThreadId: childId, agentPath: `/root/worker_${childId.slice(-2)}`,
            model: null, reasoningEffort: null,
        }});
        const root = [...sampleEntries];
        const childTurn: Turn = {...latestTurn, id: "child-turn", status: "inProgress"};
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: childIds.includes(threadId)
            ? createThread({id: threadId, sessionId: threadId, parentThreadId: sessionId, agentRole: "worker"})
            : createThread()}));
        appServer.threadTurnsList = vi.fn(async ({threadId}) => ({
            data: childIds.includes(threadId) ? [childTurn] : [latestTurn], nextCursor: null, backwardsCursor: null,
        }));
        mockPagedItems(appServer, threadId => childIds.includes(threadId)
            ? [{...agentMessage(`child-${threadId}`, "CHILD HISTORY"), turnId: childTurn.id}] : root);
        const disconnected = (updates: Notification[]) => updates.filter(isChildState).map(({update}) => (update as {subagentSessionId?: string}).subagentSessionId);

        const before = expectCursor(await read({type: "start"}), 1).cursorId;
        root.push(started(childIds[0]!), agentMessage("anchor", "ROOT ANCHOR"));
        // A lost response: the retry with the same cursor gets the state again.
        for (let attempt = 0; attempt < 2; attempt++) {
            const delta = await read({type: "cursor", cursorId: before});
            expect(disconnected(delta.updates)).toEqual([childIds[0]]);
            expect(isChildState(delta.updates.at(-1)!)).toBe(true);
        }
        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, 1);
        expect(disconnected(first.updates)).toEqual([childIds[0]]);
        expect(isChildState(first.updates.at(-1)!)).toBe(true);

        // A later root item does not move the state, so the cursor stays valid.
        root.push(agentMessage("a-2", "ROOT APPEND"));
        const append = await read({type: "cursor", cursorId});
        const next = expectCursor(append, 1).cursorId;
        expect(next).not.toBe(cursorId);
        expect(agentTexts(append.updates)).toEqual([[sessionId, "ROOT APPEND"]]);
        expect(disconnected(append.updates)).toEqual([]);

        // A new child sends only its own state.
        root.push(started(childIds[1]!), agentMessage("a-3", "SECOND CHILD"));
        const second = await read({type: "cursor", cursorId: next});
        expectCursor(second, 1);
        expect(disconnected(second.updates)).toEqual([childIds[1]]);
    });

    it.each([1, 2] as const)("invalidates a cursor when a finished child starts a new turn (ACP v%i)", async version => {
        const {appServer, read} = await connectReader(version, true);
        const childId = "019c6e27-e55b-73d1-87d8-4e01f1f75044";
        const spawn: ThreadItemEntry = {...sampleEntries[4]!, item: {
            type: "collabAgentToolCall", id: "spawn-child", tool: "spawnAgent", status: "completed", senderThreadId: sessionId,
            receiverThreadIds: [childId], prompt: "Check the workspace", model: null, reasoningEffort: null, agentsStates: {},
        }};
        const root = [...sampleEntries, spawn, agentMessage("anchor", "ROOT ANCHOR")];
        let childTurn: Turn = {...latestTurn, id: "child-turn-1", status: "completed"};
        const child = [{...agentMessage("child-a-1", "CHILD HISTORY"), turnId: childTurn.id}];
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: threadId === childId
            ? createThread({id: childId, sessionId: childId, parentThreadId: sessionId, agentRole: "worker"})
            : createThread()}));
        appServer.threadTurnsList = vi.fn(async ({threadId}) => ({
            data: threadId === childId ? [childTurn] : [latestTurn], nextCursor: null, backwardsCursor: null,
        }));
        mockPagedItems(appServer, threadId => threadId === childId ? child : root);

        const {cursorId} = expectCursor(await read({type: "start"}), version);
        // The outcome of the last child turn is history: a running new turn removes it.
        childTurn = {...latestTurn, id: "child-turn-2", status: "inProgress"};
        child.push({...agentMessage("child-a-2", "CHILD FOLLOW-UP"), turnId: childTurn.id});
        root.push(agentMessage("a-2", "ROOT APPEND"));
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject(invalidCursor);
    });

    it.each([1, 2] as const)("invalidates the cursor when the assistant supplies an exit-only review (ACP v%i)", async version => {
        const {appServer, read, updates} = await connectReader(version);
        const finding = "Missing bounds check.";
        const entries: ThreadItemEntry[] = [
            sampleEntries[4]!,
            {...sampleEntries[4]!, item: {type: "exitedReviewMode", id: "review-exit", review: finding}},
        ];
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        mockPagedItems(appServer, () => entries);

        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, version);
        const separator = version === 1 ? "\n\n" : "";
        expect(agentTexts(first.updates)).toEqual([[sessionId, `Exited review mode: ${finding}${separator}`]]);

        const boundary = updates.length;
        entries.push(agentMessage("review-reply", finding));
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject(invalidCursor);
        expect(updates.slice(boundary)).toEqual([]);

        const full = await read({type: "start"});
        expect(agentTexts(full.updates)).toEqual([[sessionId, `Exited review mode.${separator}`], [sessionId, finding]]);
    });

    it.each([1, 2] as const)("invalidates an earlier tool call that finished under the same ID (ACP v%i)", async version => {
        const {appServer, read, updates} = await connectReader(version);
        let command = commandExecutionItem("cmd-2");
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread({historyMode: "legacy"})});
        appServer.threadReadWithHistory = vi.fn(async () => ({thread: createThread({historyMode: "legacy", turns: [{
            id: appendedCommand.turnId, clientTurnId: null, rootTurnId: null, itemsView: "full", status: "completed", error: null,
            startedAt: null, completedAt: null, durationMs: null, items: [command, agentMessage("a-2", "ROOT ANCHOR").item],
        }]})}));

        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, version);
        expect(first.updates.map(({update}) => update)).toContainEqual(expect.objectContaining({toolCallId: "cmd-2", status: "in_progress"}));
        command = {...command, status: "completed", aggregatedOutput: "APPENDED OUTPUT\n", exitCode: 0};
        const beforeFailure = updates.length;
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject(invalidCursor);
        expect(updates.slice(beforeFailure)).toEqual([]);

        const full = await read({type: "start"});
        expect(expectCursor(full, version).cursorId).not.toBe(cursorId);
        expect(full.updates.map(({update}) => update)).toContainEqual(expect.objectContaining({toolCallId: "cmd-2", status: "completed"}));
        expect(terminalOutput(full.updates)).toEqual([version === 1 ? "APPENDED OUTPUT\n" : "APPENDED OUTPUT\r\n"]);
    });

    it.each([1, 2] as const)("reads a renamed session with a saved cursor (ACP v%i)", async version => {
        const {appServer, read} = await connectReader(version);
        const thread = createThread({preview: "", name: "Original"});
        const metadata = vi.spyOn(appServer, "threadRead").mockImplementation(async () => ({thread: {...thread}}));
        if (version === 2) {
            // The first scan publishes the old title. Its confirmation already sees the rename.
            metadata.mockResolvedValueOnce({thread: {...thread}});
            thread.name = "Renamed";
        }
        mockPagedItems(appServer, () => [agentMessage("a-1", "Answer")]);
        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, version);
        expect(first.updates.map(({update}) => update)).toContainEqual({sessionUpdate: "session_info_update", title: "Original"});
        thread.name = "Renamed";
        const saved = {type: "cursor", cursorId} as const;
        if (version === 1) {
            await expect(read(saved)).rejects.toMatchObject(invalidCursor);
        } else {
            const renamed = await read(saved);
            expect(renamed.result).toEqual({cursorId});
            expect(renamed.updates.map(({update}) => update)).toEqual([
                {sessionUpdate: "replay_complete"},
                {sessionUpdate: "session_info_update", title: "Renamed"},
            ]);
            expect(await read(saved)).toEqual(renamed);
            thread.name = null;
            const cleared = await read(saved);
            expect(cleared.result).toEqual({cursorId});
            expect(cleared.updates.at(-1)?.update).toEqual({sessionUpdate: "session_info_update", title: null});
        }
    });

    it("rejects a fork cursor and a read cursor from another session", async () => {
        const {appServer, read} = await connectReader(1);
        appServer.threadRead = vi.fn(async ({threadId}) => ({thread: createThread({id: threadId, sessionId: threadId})}));
        appServer.threadItemEntryPages = vi.fn(async function* () { yield sampleEntries; });

        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, 1);
        const fork = first.updates.map(({update}) => update).find(update => update.sessionUpdate === "cursor_update"
            && (update as acp.CursorUpdate).capabilities?.fork != null) as acp.CursorUpdate;
        expect(fork.capabilities).toEqual({fork: {}});
        await expect(read({type: "cursor", cursorId: fork.cursorId})).rejects.toMatchObject(invalidCursor);
        await expect(read({type: "cursor", cursorId}, undefined, {sessionId: "019c6e27-e55b-73d1-87d8-4e01f1f75045"}))
            .rejects.toMatchObject(invalidCursor);
    });

    it("rejects a replay assembled across a rewrite between pages", async () => {
        const {appServer, read, updates} = await connectReader(2);
        const entries = [...sampleEntries];
        let rewriteBetweenPages = false;
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        appServer.threadItemEntryPages = vi.fn(async function* () {
            yield entries.slice(0, 4);
            if (rewriteBetweenPages) {
                rewriteBetweenPages = false;
                entries[3] = {...entries[3]!, item: agentMessage("a-1", "REPLACED PREFIX").item};
            }
            yield entries.slice(4);
        });

        const {cursorId} = expectCursor(await read({type: "start"}), 2);
        entries.push(agentMessage("a-2", "LATER REPLY"));
        rewriteBetweenPages = true;
        const beforeFailure = updates.length;
        await expect(read({type: "cursor", cursorId})).rejects.toBeInstanceOf(acp.RequestError);
        await expect(read({type: "cursor", cursorId})).rejects.toMatchObject(invalidCursor);
        expect(updates.slice(beforeFailure)).toEqual([]);
        const full = await read({type: "start"});
        expect(agentTexts(full.updates)).toEqual([[sessionId, "REPLACED PREFIX"], [sessionId, "LATER REPLY"]]);
    });

    it.each([1, 2] as const)("retries a cancelled delta from the last successful cursor (ACP v%i)", async version => {
        const controller = new AbortController();
        const {appServer, read, updates} = await connectReader(version, false, async notification => {
            if (!controller.signal.aborted && agentTexts([notification]).some(([, text]) => text === "APPENDED MESSAGE")) {
                controller.abort();
                // Let the cancellation reach the adapter before it sends the next frame.
                await setImmediate();
            }
        });
        const entries = [...sampleEntries];
        appServer.threadRead = vi.fn().mockResolvedValue({thread: createThread()});
        appServer.threadItemEntryPages = vi.fn(async function* () { yield entries; });

        const first = await read({type: "start"});
        const {cursorId} = expectCursor(first, version);
        const saved = {type: "cursor", cursorId} as const;
        const turnId = "019c6e27-0000-7000-8000-000000000003";
        entries.push(
            {...sampleEntries[4]!, turnId, item: {type: "userMessage", id: "u-3", clientId: "client-u-3",
                content: [{type: "text", text: "Third turn", text_elements: []}]}},
            {...agentMessage("a-2", "APPENDED MESSAGE"), turnId},
            {...appendedCommand, turnId},
        );
        await expect(read(saved, {cancellationSignal: controller.signal})).rejects.toMatchObject({code: -32800});
        const staged = updates.slice(first.updates.length);
        expect(agentTexts(staged)).toEqual([[sessionId, "APPENDED MESSAGE"]]);
        expect(terminalOutput(staged)).toEqual([]);
        expect(staged.some(({update}) => update.sessionUpdate === "replay_complete")).toBe(false);

        const retry = await read(saved);
        expect(expectCursor(retry, version).cursorId).not.toBe(cursorId);
        const sent = retry.updates.map(({update}) => update);
        const user = sent.findIndex(update => update.sessionUpdate === "user_message_chunk");
        expect(user).toBeGreaterThanOrEqual(0);
        expect(sent[user + 1]).toMatchObject({cursorId: `before:${turnId}`, capabilities: {fork: {}}, anchor: {position: "before"}});
        expect(agentTexts(retry.updates)).toEqual([[sessionId, "APPENDED MESSAGE"]]);
        expect(terminalOutput(retry.updates)).toEqual([version === 1 ? "APPENDED OUTPUT\n" : "APPENDED OUTPUT\r\n"]);
        expect([...transcript(first.updates), ...transcript(retry.updates)]).toEqual(transcript((await read()).updates));
    });
});
