import {appendFile, mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, onTestFinished, vi} from "vitest";
import type {ClientCapabilities, SessionNotification} from "@agentclientprotocol/sdk/unstable";
import type {ServerNotification} from "../../app-server";
import type {Thread, ThreadItem, ThreadRevertParams, Turn, TurnStatus} from "../../app-server/v2";
import {OPENAI_PROVIDER_ID} from "../../CodexAcpClient";
import {stubGatewayModelListing} from "../acp-test-utils";
import {
    connectSession, createReplacementCodexAcpClient, createThread, createTurn, dump, indexOf,
    itemCompleted, itemStarted, runTurn, sessionId, sessionUpdates, settle, turnFinished, turnStarted,
    userMessageItem, type PromptSession,
} from "./v2-prompt-harness";

stubGatewayModelListing(["gpt-5"]);

const REWIND = "_session/rewind";
const airCapabilities = (capabilities: string[]) => ({_meta: {jetbrains: {air: {version: 1, capabilities}}}});
const rewindClient = {session: {cursors: {}}, ...airCapabilities(["sessionRewind"])};
const mcpServers = [{name: "tools", type: "http", url: "http://127.0.0.1:1/mcp", headers: []}];

function turn(id: string, status: TurnStatus, items: ThreadItem[]): Turn {
    return {...createTurn(status, id), itemsView: "summary", items};
}

const planImplementationClientId = "codex-acp:plan-implementation:test";

const agentItem: ThreadItem = {type: "agentMessage", id: "agent-1", text: "Steered", phase: null, memoryCitation: null, fileEnvironment: null, moderation: null, delivery: null, questions: null};

const initialTurns = (): Turn[] => [
    turn("turn-1", "completed", [userMessageItem("c1", "First")]),
    turn("turn-2", "completed", [userMessageItem("c2", "Second")]),
    turn("turn-steer", "completed", [agentItem]),
    turn("turn-3", "completed", [userMessageItem("c3", "Third")]),
    turn("turn-hidden", "completed", [userMessageItem(planImplementationClientId, "Implement the plan")]),
    turn("turn-running", "inProgress", [userMessageItem("c5", "Fifth")]),
    turn("turn-after-running", "completed", [userMessageItem("c6", "Sixth")]),
];

/** Read the wire because the v1 SDK strips AIR's rewind capability. */
function beforeCursors(client: PromptSession) {
    return client.wireMessages.flatMap(message => {
        if (!("method" in message) || message.method !== "session/update") return [];
        const {update} = message.params as SessionNotification;
        return update.sessionUpdate === "cursor_update" && update.cursorId.startsWith("before:") ? [update] : [];
    });
}

describe("_session/rewind", () => {
    let client: PromptSession;
    let turns: Turn[];
    let revertParams: ThreadRevertParams[];
    let revert: (params: ThreadRevertParams) => Promise<unknown>;
    afterEach(() => client?.connection.close());

    /** Codex cuts the turn and everything after it. */
    const cut = (beforeTurnId: string) => {
        turns = turns.slice(0, turns.findIndex(candidate => candidate.id === beforeTurnId));
    };

    async function connect(options: {capabilities?: ClientCapabilities; historyMode?: Thread["historyMode"]; ephemeral?: boolean; path?: string} = {}) {
        turns = initialTurns();
        revertParams = [];
        revert = async params => {
            cut(params.beforeTurnId);
            return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
        };
        client = await connectSession(1, {
            v1ClientCapabilities: options.capabilities ?? rewindClient,
            codexResponses: {
                "thread/start": async () => ({
                    thread: {...createThread(), historyMode: options.historyMode ?? "paginated", ephemeral: options.ephemeral ?? false, path: options.path ?? null},
                    model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
                }),
                "thread/turns/list": async () => ({data: turns, nextCursor: null}),
                "thread/revert": params => {
                    const request = params as ThreadRevertParams;
                    revertParams.push(request);
                    return revert(request);
                },
            },
        });
    }

    const rewind = (cursorId: string, id = sessionId) => client.request(REWIND, {sessionId: id, cursorId});

    it("reverts before the cursor's turn, and the cut cursor is gone", async () => {
        await connect();

        await expect(rewind("before:turn-2")).resolves.toEqual({rewound: true});

        expect(revertParams).toEqual([{threadId: sessionId, beforeTurnId: "turn-2"}]);
        await expect(rewind("before:turn-3")).rejects.toMatchObject({code: -32602});
        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32602});
    });

    it.each([
        {file: "new.jsonl", fails: false},
        {file: "old.jsonl", fails: false},
        {file: "new.jsonl", fails: true},
    ])("reports a later compaction from the rollout that Codex names, $file, revert fails after the cut: $fails", async ({file, fails}) => {
        const directory = await mkdtemp(join(tmpdir(), "rewind-compaction-"));
        onTestFinished(() => rm(directory, {recursive: true, force: true}));
        const oldPath = join(directory, "old.jsonl");
        const path = join(directory, file);
        const compactedTurn = (id: string, tokens: number) => [
            {type: "token_usage_record", payload: {thread_id: sessionId, turn_id: id, usage: {input_tokens: tokens, total_tokens: tokens}}},
            {type: "event_msg", payload: {type: "task_complete", turn_id: id}},
        ].map(row => JSON.stringify(row) + "\n").join("");
        const compact = async (id: string) => {
            const item = {type: "contextCompaction", id: `compaction-${id}`} as const;
            for (const event of [turnStarted(id), itemStarted(item, id), itemCompleted(item, id), turnFinished("completed", id)]) client.emit(event);
            await client.waitForNotifications();
        };
        await writeFile(oldPath, "");
        await connect({path: oldPath, capabilities: {...rewindClient, session: {...rewindClient.session, tokenUsage: {}}}});
        revert = async params => {
            cut(params.beforeTurnId);
            await writeFile(path, "");
            if (fails) throw new Error("The reload failed");
            return {thread: {...createThread(), path}, turnsBackwardsCursor: null, itemsBackwardsCursor: null};
        };
        client.setCodexResponse("thread/read", async () => ({thread: {...createThread(), path}}));
        await appendFile(oldPath, compactedTurn("turn-before", 1000));
        await compact("turn-before");

        await expect(rewind("before:turn-2")).resolves.toEqual({rewound: true});
        await appendFile(path, compactedTurn("turn-after", 2000));
        await compact("turn-after");
        await settle();

        const calls = sessionUpdates(client).filter(update => update.sessionUpdate === "token_usage");
        expect(calls).toMatchObject([{usage: {totalTokens: 1000}}, {usage: {totalTokens: 2000}}]);
    });

    it("keeps the session usable, with no update from the reload of the thread", async () => {
        await connect();
        revert = async params => {
            cut(params.beforeTurnId);
            // What Codex reports while `thread/revert` reloads the thread.
            const status = (type: "notLoaded" | "idle") => ({method: "thread/status/changed", params: {threadId: sessionId, status: {type}}}) as ServerNotification;
            client.emit(status("notLoaded"));
            client.emit({method: "mcpServer/startupStatus/updated", params: {name: "x", status: "starting", error: null}} as ServerNotification);
            client.emit(status("idle"));
            return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
        };

        await expect(rewind("before:turn-2")).resolves.toEqual({rewound: true});
        await settle();

        expect(sessionUpdates(client)).toEqual([]);
    });

    describe("refuses before it calls thread/revert", () => {
        it("while a prompt runs", async () => {
            await connect();
            client.setTurnStart(async () => ({turn: createTurn("inProgress", "turn-run")}));
            const prompt = client.sendPrompt([{type: "text", text: "Work"}]);
            await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
            client.emit(turnStarted("turn-run"));

            await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "busy"});

            expect(revertParams).toEqual([]);
            client.emit(turnFinished("completed", "turn-run"));
            await prompt;
        });

        it("while Codex runs a turn that no prompt started", async () => {
            await connect();
            client.emit(turnStarted("goal-turn"));
            await settle();

            await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "busy"});

            expect(revertParams).toEqual([]);
        });

        it("while a steering request is queued", async () => {
            await connect();
            const queues = (client.agent as unknown as {steeringQueues: Map<string, {isIdle: boolean}>}).steeringQueues;
            queues.set(sessionId, {isIdle: false});

            await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "busy"});

            queues.delete(sessionId);
            expect(revertParams).toEqual([]);
        });

        it.each([
            {systemPrompt: {mode: "append", content: [{type: "text", text: "New"}]}},
            {mcpServers},
        ])("while a session reload is pending for %j", async options => {
            await connect();
            let result;
            client.setCodexResponse("thread/read", async () => {
                result = await rewind("before:turn-2");
                return {thread: {...createThread(), status: {type: "notLoaded"}}};
            });
            await client.request("session/resume", {sessionId, cwd: "/workspace", ...options});

            expect(result).toEqual({rewound: false, reason: "busy"});
            expect(revertParams).toEqual([]);
        });

        it("while a background terminal runs", async () => {
            await connect();
            client.setCodexResponse("thread/backgroundTerminals/list", async () => ({
                data: [{itemId: "cmd-1", processId: "1", command: "sleep 100", cwd: "/workspace"}],
                nextCursor: null,
            }));

            await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "backgroundWork"});

            expect(revertParams).toEqual([]);
        });

        it.each([
            ["thread/backgroundTerminals/list", {data: [], nextCursor: null}],
            ["thread/turns/list", null],
        ] as const)("when Codex starts a turn during %s", async (method, response) => {
            await connect();
            client.setCodexResponse(method, async () => {
                client.emit(turnStarted("goal-turn"));
                await settle();
                return response ?? {data: turns, nextCursor: null};
            });

            await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "busy"});

            expect(revertParams).toEqual([]);
        });

        it("when a native subagent starts during the awaits", async () => {
            await connect();
            const subagents = (client.agent as unknown as {sessions: Map<string, {subagents: {hasOutstanding(): boolean}}>}).sessions.get(sessionId)!.subagents;
            let running = false;
            vi.spyOn(subagents, "hasOutstanding").mockImplementation(() => running);
            client.setCodexResponse("thread/turns/list", async () => {
                running = true;
                return {data: turns, nextCursor: null};
            });

            await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "backgroundWork"});

            expect(revertParams).toEqual([]);
        });

        it("while a native subagent runs, also blocking an MCP reload", async () => {
            await connect();
            vi.spyOn(client.agent.getSessionState(sessionId).subagents, "hasOutstanding").mockReturnValue(true);

            await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "backgroundWork"});
            await expect(client.request("session/resume", {sessionId, cwd: "/workspace", mcpServers}))
                .rejects.toMatchObject({code: -32602});

            expect(revertParams).toEqual([]);
        });
    });

    it("answers providerRefused when Codex refuses and the turn stays", async () => {
        await connect();
        revert = async () => { throw new Error("turn not found: turn-2"); };

        await expect(rewind("before:turn-2")).resolves.toEqual({rewound: false, reason: "providerRefused"});

        expect(revertParams).toHaveLength(1);
    });

    it.each([{readFails: false}, {readFails: true}])("counts a failed thread/revert as the cut when the turn is gone, thread/read fails: $readFails", async ({readFails}) => {
        await connect();
        if (readFails) client.setCodexResponse("thread/read", async () => { throw new Error("read exploded"); });
        revert = async params => {
            cut(params.beforeTurnId);
            throw new Error("the response got lost");
        };

        await expect(rewind("before:turn-2")).resolves.toEqual({rewound: true});
    });

    it("fails with the revert error when the thread cannot be read to check it", async () => {
        await connect();
        revert = async () => { throw new Error("revert exploded"); };
        client.setCodexResponse("thread/turns/list", async () => {
            if (revertParams.length > 0) throw new Error("list exploded");
            return {data: turns, nextCursor: null};
        });

        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32603, data: {details: "revert exploded"}});
    });

    it("clears the prediction that the client holds", async () => {
        await connect();
        client.setCodexResponse("thread/sample", async params => ({
            sourceTurnId: (params as {expectedTurnId: string}).expectedTurnId, responseId: "r",
            text: JSON.stringify({suggestion: "Run the tests"}),
            inputTokens: null, cachedInputTokens: null, outputTokens: null,
        }));
        const suggestions = () => client.scopedUpdates.flatMap(({update}) => {
            const meta = (update as {_meta?: Record<string, unknown>})._meta;
            return update.sessionUpdate === "session_info_update" && meta?.["promptSuggestions"] !== undefined ? [meta["promptSuggestions"]] : [];
        });
        client.agent.getSessionState(sessionId).promptSuggestions?.onTurnCompleted(sessionId, "turn-3");
        await vi.waitFor(() => expect(suggestions()).toEqual([{suggestions: [{text: "Run the tests"}]}]));

        await expect(rewind("before:turn-2")).resolves.toEqual({rewound: true});

        expect(suggestions()).toEqual([{suggestions: [{text: "Run the tests"}]}, {suggestions: []}]);
    });

    it("is not found for a client that did not declare sessionRewind", async () => {
        await connect({capabilities: {session: {cursors: {}}, ...airCapabilities(["diffPatch"])}});

        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32601});

        expect(revertParams).toEqual([]);
    });

    it("is not found on ACP v2", async () => {
        client = await connectSession(2, {clientCapabilities: airCapabilities(["sessionRewind"])});

        await expect(client.request(REWIND, {sessionId, cursorId: "before:turn-2"})).rejects.toMatchObject({code: -32601});
    });

    it("is not found for a client that is not AIR", async () => {
        await connect({capabilities: {session: {cursors: {}}}});

        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32601});
    });

    it("fails with resource not found for a session the agent does not hold", async () => {
        await connect();

        await expect(rewind("before:turn-2", "thread-unknown")).rejects.toMatchObject({code: -32002});
    });

    it.each([
        ["an unknown cursor", "before:turn-nope"],
        ["an id that is no cursor", "turn-2"],
        ["the cursor of the first turn", "before:turn-1"],
        ["the cursor of a steer-only turn", "before:turn-steer"],
        ["the cursor of a turn whose first message is hidden", "before:turn-hidden"],
        ["the cursor of a turn that still runs", "before:turn-running"],
        ["the cursor of the turn after one that still runs", "before:turn-after-running"],
    ])("rejects %s", async (_name, cursorId) => {
        await connect();

        await expect(rewind(cursorId)).rejects.toMatchObject({code: -32602});

        expect(revertParams).toEqual([]);
    });

    it("rejects a subagent session", async () => {
        await connect();
        vi.spyOn(client.agent as unknown as {isRestrictedChild(id: string): boolean}, "isRestrictedChild").mockReturnValue(true);

        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32602});

        expect(revertParams).toEqual([]);
    });

    it.each([
        ["legacy history", {historyMode: "legacy"}],
        ["an ephemeral thread", {ephemeral: true}],
    ] as const)("rejects a session whose history Codex cannot revert: %s", async (_name, options) => {
        await connect(options);

        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32602});

        expect(revertParams).toEqual([]);
    });

    it("reports busy only while Codex applies permissions for a goal", async () => {
        await connect();
        await client.request("session/set_mode", {sessionId, modeId: "read-only"});
        let duringUpdate;
        client.setCodexResponse("thread/settings/update", async () => {
            duringUpdate = await rewind("before:turn-2");
            throw new Error("Settings failed");
        });
        await expect(client.request("_session/goal", {sessionId, action: "resume"})).rejects.toMatchObject({code: -32603});
        expect(duringUpdate).toEqual({rewound: false, reason: "busy"});
        expect(revertParams).toEqual([]);
        await expect(rewind("before:turn-2")).resolves.toEqual({rewound: true});
    });

    it.each(["set", "resume", "pause", "clear"])("goal action %s during the rewind", async action => {
        await connect();
        let finishRevert: () => void = () => {};
        const reverting = new Promise<void>(resolve => { finishRevert = resolve; });
        revert = async revertRequest => {
            await reverting;
            cut(revertRequest.beforeTurnId);
            return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
        };
        const goalCalls = action === "clear"
            ? vi.spyOn(client.appServer, "runGoalClear").mockResolvedValue(undefined)
            : vi.spyOn(client.appServer, "runGoalSet").mockResolvedValue(null);
        const rewinding = rewind("before:turn-2");
        await vi.waitFor(() => expect(revertParams).toHaveLength(1));

        const goal = client.request("_session/goal", {sessionId, action, ...(action === "set" && {objective: "Ship"})});
        if (action === "pause" || action === "clear") {
            await expect(goal).resolves.toEqual({});
            expect(goalCalls).toHaveBeenCalledTimes(1);
        } else {
            await expect(goal).rejects.toMatchObject({code: -32600});
            expect(goalCalls).not.toHaveBeenCalled();
        }
        finishRevert();
        await expect(rewinding).resolves.toEqual({rewound: true});
    });

    it("leaves the records of a session that was replaced during the revert", async () => {
        await connect();
        let finishRevert: () => void = () => {};
        const reverting = new Promise<void>(resolve => { finishRevert = resolve; });
        revert = async params => {
            await reverting;
            cut(params.beforeTurnId);
            return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
        };
        const server = client.agent as unknown as {
            sessions: Map<string, unknown>;
            clientDelivery: {entities: {rewind: (sessionId: string, cursorId: string) => void}};
        };
        const entitiesRewind = vi.spyOn(server.clientDelivery.entities, "rewind");
        const rewinding = rewind("before:turn-2");
        await vi.waitFor(() => expect(revertParams).toHaveLength(1));

        // A same-id `session/load` puts a new state in the map.
        server.sessions.set(sessionId, {...(server.sessions.get(sessionId) as object)});
        finishRevert();

        await expect(rewinding).resolves.toEqual({rewound: true});
        expect(entitiesRewind).not.toHaveBeenCalled();
    });

    it("does not revert a session that is closed during the rewind", async () => {
        await connect();
        let listed: () => void = () => {};
        const listing = new Promise<void>(resolve => { listed = resolve; });
        let release: () => void = () => {};
        const released = new Promise<void>(resolve => { release = resolve; });
        client.setCodexResponse("thread/turns/list", async () => {
            listed();
            await released;
            return {data: turns, nextCursor: null};
        });
        const rewinding = rewind("before:turn-2");
        const outcome = rewinding.then(() => null, (error: unknown) => error);
        await listing;

        await client.request("session/close", {sessionId});
        release();

        await expect(outcome).resolves.toMatchObject({code: -32002});
        expect(revertParams).toEqual([]);
    });

    it("does not revert when a same-id session/load begins during the rewind", async () => {
        await connect();
        let listed: () => void = () => {};
        const listing = new Promise<void>(resolve => { listed = resolve; });
        let release: () => void = () => {};
        const released = new Promise<void>(resolve => { release = resolve; });
        client.setCodexResponse("thread/turns/list", async () => {
            listed();
            await released;
            return {data: turns, nextCursor: null};
        });
        const rewinding = rewind("before:turn-2");
        const outcome = rewinding.then(() => null, (error: unknown) => error);
        await listing;

        let resumeStarted: () => void = () => {};
        const resuming = new Promise<void>(resolve => { resumeStarted = resolve; });
        let finishResume: () => void = () => {};
        const resumeHeld = new Promise<void>(resolve => { finishResume = resolve; });
        client.setCodexResponse("thread/resume", async () => {
            resumeStarted();
            await resumeHeld;
            return {
                thread: createThread(), model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
            } as never;
        });
        const loading = client.request("session/load", {sessionId, cwd: "/workspace", mcpServers: []}).catch(() => {});
        await resuming;
        release();

        await expect(outcome).resolves.toMatchObject({code: -32002});
        expect(revertParams).toEqual([]);
        finishResume();
        await loading;
    });

    it("does not revert when a same-id session/load begins while the rewind waits for the app-server", async () => {
        await connect();
        let appServerReady: () => void = () => {};
        const waiting = new Promise<void>(resolve => { appServerReady = resolve; });
        vi.spyOn(client.agent as unknown as {ensureAppServer(): Promise<void>}, "ensureAppServer").mockReturnValueOnce(waiting);
        const rewinding = rewind("before:turn-2");
        const outcome = rewinding.then(() => null, (error: unknown) => error);
        await settle();

        let finishResume: () => void = () => {};
        const resumeHeld = new Promise<void>(resolve => { finishResume = resolve; });
        let resumeStarted = false;
        client.setCodexResponse("thread/resume", async () => {
            resumeStarted = true;
            await resumeHeld;
            return {
                thread: createThread(), model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
            } as never;
        });
        const loading = client.request("session/load", {sessionId, cwd: "/workspace", mcpServers: []}).catch(() => {});
        await vi.waitFor(() => expect(resumeStarted).toBe(true));
        appServerReady();

        await expect(outcome).resolves.toMatchObject({code: -32002});
        expect(revertParams).toEqual([]);
        finishResume();
        await loading;
    });

    describe("with a provider update", () => {
        const setProvider = () => client.request("providers/set", {
            providerId: OPENAI_PROVIDER_ID, apiType: "openai", baseUrl: "https://gateway.example/v1",
        });

        it("restarts the app-server only after a rewind in flight settled", async () => {
            await connect();
            let finishRevert: () => void = () => {};
            const reverting = new Promise<void>(resolve => { finishRevert = resolve; });
            revert = async params => {
                await reverting;
                cut(params.beforeTurnId);
                return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
            };
            const restart = vi.spyOn(client.agent as unknown as {restartCodexClient(): Promise<unknown>}, "restartCodexClient")
                .mockResolvedValue(createReplacementCodexAcpClient().codexAcpClient);
            const rewinding = rewind("before:turn-2");
            await vi.waitFor(() => expect(revertParams).toHaveLength(1));

            const providerSet = setProvider();
            await settle();
            expect(restart).not.toHaveBeenCalled();

            finishRevert();
            await expect(rewinding).resolves.toEqual({rewound: true});
            await providerSet;
            expect(restart).toHaveBeenCalledTimes(1);
        });

        it("makes a rewind that is sent during the update wait for it", async () => {
            await connect();
            let finishRestart: (replacement: unknown) => void = () => {};
            const restarting = new Promise<unknown>(resolve => { finishRestart = resolve; });
            const restart = vi.spyOn(client.agent as unknown as {restartCodexClient(): Promise<unknown>}, "restartCodexClient")
                .mockReturnValue(restarting);
            const providerSet = setProvider();
            await vi.waitFor(() => expect(restart).toHaveBeenCalledTimes(1));

            const rewinding = rewind("before:turn-2").catch(() => null);
            await settle();
            expect(revertParams).toEqual([]);

            finishRestart(createReplacementCodexAcpClient().codexAcpClient);
            await providerSet;
            await rewinding;
            expect(revertParams).toEqual([]);
        });
    });

    it("runs a prompt that is sent during the rewind after the cut", async () => {
        await connect();
        let finishRevert: () => void = () => {};
        const reverting = new Promise<void>(resolve => { finishRevert = resolve; });
        revert = async params => {
            await reverting;
            cut(params.beforeTurnId);
            return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
        };
        const rewinding = rewind("before:turn-2");
        await vi.waitFor(() => expect(revertParams).toHaveLength(1));

        client.setTurnStart(async () => ({turn: createTurn("inProgress", "turn-after")}));
        const prompt = client.sendPrompt([{type: "text", text: "After"}]);
        await settle();
        expect(client.turnStartParams).toEqual([]);

        finishRevert();
        await expect(rewinding).resolves.toEqual({rewound: true});
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted("turn-after"));
        client.emit(turnFinished("completed", "turn-after"));
        await prompt;
        expect(turns.map(candidate => candidate.id)).toEqual(["turn-1"]);
    });
});

describe("_session/rewind, cursor anchors", () => {
    let client: PromptSession;
    afterEach(() => client?.connection.close());

    it("anchors the next prompt after the entity before the removed message", async () => {
        const turns: Turn[] = [];
        client = await connectSession(1, {
            v1ClientCapabilities: rewindClient,
            codexResponses: {
                "thread/start": paginatedThreadStart,
                "thread/turns/list": async () => ({data: turns, nextCursor: null}),
                "thread/revert": async params => {
                    turns.splice(turns.findIndex(candidate => candidate.id === (params as {beforeTurnId: string}).beforeTurnId));
                    return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
                },
            },
        });
        for (const [index, id] of ["turn-1", "turn-2", "turn-3"].entries()) {
            turns.push(turn(id, "completed", [userMessageItem(`c${index + 1}`, `Prompt ${index + 1}`)]));
            await runTurn(client, id);
        }

        await expect(client.request(REWIND, {sessionId, cursorId: "before:turn-3"})).resolves.toEqual({rewound: true});
        turns.push(turn("turn-3b", "completed", [userMessageItem("c4", "Prompt 3, edited")]));
        await runTurn(client, "turn-3b");

        await expect(dump(beforeCursors(client))).toMatchFileSnapshot("data/session-rewind-cursors-live-v1.json");
    });
});

describe("_session/rewind, cursor anchors after a load", () => {
    it("anchors the next prompt after the entity before a replayed message", async () => {
        const turns = (): Turn[] => [
            {...createTurn("completed", "turn-1"), itemsView: "full", items: [userMessageItem("c1", "First"), agentItem]},
            {...createTurn("completed", "turn-2"), itemsView: "full", items: [{...userMessageItem("c2", "Second"), id: "user-2"}, {...agentItem, id: "agent-2"}]},
        ];
        const client = await connectSession(1, {openSession: false, v1ClientCapabilities: rewindClient});
        try {
            client.setCodexResponse("thread/resume", async () => ({
                thread: {...createThread(), historyMode: "paginated"},
                model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
                itemsBackwardsCursor: "last",
            }));
            client.setCodexResponse("thread/items/list", async params => {
                const entries = turns().flatMap(replayed => replayed.items.map(item => ({turnId: replayed.id, item, startedAtMs: null, completedAtMs: null})));
                return {data: (params as {sortDirection: string}).sortDirection === "desc" ? entries.slice(-1) : entries, nextCursor: null, backwardsCursor: null};
            });
            client.setCodexResponse("thread/turns/list", async () => ({data: turns(), nextCursor: null}));
            client.setCodexResponse("thread/revert", async () => ({thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null}));
            await client.request("session/load", {sessionId, cwd: "/workspace", mcpServers: []});
            await settle();

            await expect(client.request(REWIND, {sessionId, cursorId: "before:turn-2"})).resolves.toEqual({rewound: true});
            client.setTurnStart(async () => ({turn: createTurn("inProgress", "turn-2b")}));
            const prompt = client.sendPrompt([{type: "text", text: "Second, edited"}]);
            await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
            client.emit(turnStarted("turn-2b"));
            client.emit(turnFinished("completed", "turn-2b"));
            await prompt;
            await settle();

            expect(beforeCursors(client).at(-1)).toMatchObject({
                cursorId: "before:turn-2b",
                anchor: {type: "agent_message", messageId: "agent-1", position: "after"},
            });
        } finally {
            client.connection.close();
        }
    });
});

describe("_session/rewind, advertisement", () => {
    let client: PromptSession;
    afterEach(() => client?.connection.close());

    it.each([
        ["v1 declared", 1, ["sessionRewind"], true],
        ["v1 not declared", 1, ["diffPatch"], false],
        ["v2 declared", 2, ["sessionRewind"], false],
    ] as const)("%s", async (_name, version, declared, listed) => {
        const capabilities = airCapabilities([...declared]);
        client = await connectSession(version, {
            openSession: false,
            ...(version === 1 ? {v1ClientCapabilities: capabilities} : {clientCapabilities: capabilities}),
        });
        expect(client.initialize._meta.jetbrains.air.capabilities.includes("sessionRewind")).toBe(listed);
    });
});

const paginatedThreadStart = async () => ({
    thread: {...createThread(), historyMode: "paginated"},
    model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
});

describe("_session/rewind, cursor capabilities", () => {
    let client: PromptSession;
    afterEach(() => client?.connection.close());

    const replayedTurns = (): Turn[] => [
        {...createTurn("completed", "turn-1"), itemsView: "full", items: [userMessageItem("c1", "First"), agentItem]},
        {...createTurn("completed", "turn-2"), itemsView: "full", items: [{...userMessageItem("c2", "Second"), id: "user-2"}]},
    ];

    it.each([
        ["declared, paginated", rewindClient, "paginated", {fork: {}, rewind: {}}],
        ["declared, legacy history", rewindClient, "legacy", {fork: {}}],
        ["not declared", {session: {cursors: {}}, ...airCapabilities(["diffPatch"])}, "paginated", {fork: {}}],
    ] as const)("a replayed cursor, %s", async (_name, capabilities, historyMode, expected) => {
        client = await connectSession(1, {openSession: false, v1ClientCapabilities: capabilities});
        client.setCodexResponse("thread/resume", async () => ({
            thread: {...createThread(), historyMode},
            model: "gpt-5", modelProvider: "openai", reasoningEffort: "medium", serviceTier: null,
            itemsBackwardsCursor: "last",
        }));
        client.setCodexResponse("thread/items/list", async params => {
            const entries = replayedTurns().flatMap(replayed => replayed.items.map(item => ({turnId: replayed.id, item, startedAtMs: null, completedAtMs: null})));
            const data = (params as {sortDirection: string}).sortDirection === "desc" ? entries.slice(-1) : entries;
            return {data, nextCursor: null, backwardsCursor: null};
        });
        client.setCodexResponse("thread/read", async () => ({thread: {...createThread(), historyMode, turns: replayedTurns()}}));
        client.setCodexResponse("thread/turns/list", async () => ({data: replayedTurns(), nextCursor: null}));
        await client.request("session/load", {sessionId, cwd: "/workspace", mcpServers: []});
        await settle();

        expect(beforeCursors(client).map(cursor => cursor.capabilities)).toEqual([expected]);
    });

    it.each([
        ["the old session.rewind capability", {
            v1ClientCapabilities: {session: {cursors: {}, rewind: {}}},
            codexResponses: {"thread/start": paginatedThreadStart},
        }],
        ["AIR with legacy history", {v1ClientCapabilities: rewindClient}],
    ] as const)("keeps live v1 cursors fork-only for %s", async (_name, options) => {
        client = await connectSession(1, options);
        await runTurn(client, "turn-1");
        await runTurn(client, "turn-2");

        expect(beforeCursors(client).map(cursor => cursor.capabilities)).toEqual([{fork: {}}]);
        await expect(client.request("session/rewind", {sessionId, cursorId: "before:turn-2"})).rejects.toMatchObject({code: -32601});
    });
});

describe("session/rewind, ACP v2", () => {
    let client: PromptSession;
    let turns: Turn[];
    let revertedBefore: string[];
    let revert: () => Promise<void>;
    afterEach(() => client?.connection.close());

    async function connect(declared = true) {
        turns = initialTurns().slice(0, 4);
        revertedBefore = [];
        revert = async () => {};
        client = await connectSession(2, {
            ...(declared && {clientCapabilities: {session: {rewind: {}}}}),
            codexResponses: {
                "thread/start": paginatedThreadStart,
                "thread/turns/list": async () => ({data: turns, nextCursor: null}),
                "thread/revert": async params => {
                    const {beforeTurnId} = params as {beforeTurnId: string};
                    revertedBefore.push(beforeTurnId);
                    await revert();
                    turns = turns.slice(0, turns.findIndex(candidate => candidate.id === beforeTurnId));
                    return {thread: createThread(), turnsBackwardsCursor: null, itemsBackwardsCursor: null};
                },
            },
        });
    }

    const rewind = (cursorId: string) => client.request("session/rewind", {sessionId, cursorId});
    const rewound = {sessionUpdate: "session_rewound", cursorId: "before:turn-2"};

    it("refuses a rewind while resume refreshes the MCP servers", async () => {
        await connect();
        const read = vi.fn(async () => {
            await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32600});
            return {thread: {...createThread(), status: {type: "notLoaded"}}};
        });
        client.setCodexResponse("thread/read", read);
        await client.request("session/resume", {sessionId, cwd: "/workspace", mcpServers});
        expect(read).toHaveBeenCalled();
        expect(revertedBefore).toEqual([]);
    });

    it("cuts before the cursor's turn and sends session_rewound before the response, with no update from the reload of the thread", async () => {
        await connect();
        revert = async () => {
            const status = (type: "notLoaded" | "idle") => ({method: "thread/status/changed", params: {threadId: sessionId, status: {type}}}) as ServerNotification;
            client.emit(status("notLoaded"));
            client.emit(status("idle"));
        };

        await expect(rewind("before:turn-2")).resolves.toEqual({});

        expect(revertedBefore).toEqual(["turn-2"]);
        expect(sessionUpdates(client)).toEqual([rewound]);
        expect(client.wireMessages.slice(-2)).toMatchObject([{method: "session/update", params: {update: rewound}}, {result: {}}]);
        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32602});
    });

    it("cancels a running prompt first: the client has the cancelled stop reason before session_rewound", async () => {
        await connect();
        client.setTurnStart(async () => ({turn: createTurn("inProgress", "turn-run")}));
        const prompt = client.sendPrompt([{type: "text", text: "Work"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted("turn-run"));
        client.emit(itemCompleted(userMessageItem(client.turnStartParams[0]!["clientUserMessageId"] as string, "Work"), "turn-run"));
        await prompt;

        const rewinding = rewind("before:turn-2");
        await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([{threadId: sessionId, turnId: "turn-run"}]));
        expect(revertedBefore).toEqual([]);
        client.emit(turnFinished("interrupted", "turn-run"));

        await expect(rewinding).resolves.toEqual({});
        expect(revertedBefore).toEqual(["turn-2"]);
        const cancelled = indexOf(client.transcript, entry => JSON.stringify(entry).includes('"cancelled"'));
        expect(cancelled).toBeGreaterThanOrEqual(0);
        expect(indexOf(client.transcript, entry => "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "session_rewound"))
            .toBeGreaterThan(cancelled);
    });

    it("ends a turn that Codex started on its own first", async () => {
        await connect();
        client.emit(turnStarted("goal-turn"));
        await settle();

        const rewinding = rewind("before:turn-2");
        await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([{threadId: sessionId, turnId: "goal-turn"}]));
        expect(revertedBefore).toEqual([]);
        client.emit(turnFinished("interrupted", "goal-turn"));

        await expect(rewinding).resolves.toEqual({});
        expect(revertedBefore).toEqual(["turn-2"]);
    });

    it("stops the background terminals before the cut, but not for a cursor that it rejects", async () => {
        await connect();
        let running = [{itemId: "cmd-1", processId: "1", command: "sleep 100", cwd: "/workspace"}];
        const terminated: unknown[] = [];
        client.setCodexResponse("thread/backgroundTerminals/list", async () => ({data: running, nextCursor: null}));
        client.setCodexResponse("thread/backgroundTerminals/terminate", async params => {
            expect(revertedBefore).toEqual([]);
            terminated.push(params);
            running = [];
            return {terminated: true};
        });

        await expect(rewind("before:turn-nope")).rejects.toMatchObject({code: -32602});
        expect(terminated).toEqual([]);

        await expect(rewind("before:turn-2")).resolves.toEqual({});
        expect(terminated).toEqual([{threadId: sessionId, processId: "1"}]);
    });

    describe("with a subagent that runs in the background", () => {
        const workerTurn = {threadId: "worker", turnId: "worker-turn"};
        const onWorker = (status: TurnStatus) => ({
            method: status === "inProgress" ? "turn/started" : "turn/completed",
            params: {threadId: "worker", turn: createTurn(status, "worker-turn")},
        }) as ServerNotification;

        async function connectWithChild() {
            await connect();
            client.emit(itemStarted({type: "subAgentActivity", id: "spawn", kind: "started", agentThreadId: "worker",
                agentPath: "/root/worker", model: null, reasoningEffort: null}));
            client.emit(onWorker("inProgress"));
            await settle();
        }

        it("interrupts its turn, and cuts when the turn has ended", async () => {
            await connectWithChild();

            const rewinding = rewind("before:turn-2");
            await vi.waitFor(() => expect(client.turnInterruptCalls()).toContainEqual(workerTurn));
            await settle();
            expect(revertedBefore).toEqual([]);
            client.emit(onWorker("interrupted"));

            await expect(rewinding).resolves.toEqual({});
            expect(revertedBefore).toEqual(["turn-2"]);
        });

        it("forgets the children announced after the cursor until they get new work", async () => {
            const paths = {kept: "/root/kept", removed: "/root/removed", nested: "/root/removed/nested"};
            const spawn = (threadId: keyof typeof paths) => client.emit(itemCompleted({type: "subAgentActivity", id: `spawn-${threadId}`,
                kind: "started", agentThreadId: threadId, agentPath: paths[threadId], model: null, reasoningEffort: null}));
            const named = (from: number) => Object.keys(paths).filter(threadId =>
                dump(client.scopedUpdates.slice(from)).includes(`${sessionId}:subagent:${threadId}`));
            await connect();
            await runTurn(client, "turn-1");
            spawn("kept");
            await runTurn(client, "turn-2");
            spawn("removed");
            spawn("nested");
            await settle();
            expect(named(0)).toEqual(["kept", "removed", "nested"]);

            await rewind("before:turn-2");
            const boundary = client.scopedUpdates.length;
            client.emit({method: "thread/closed", params: {threadId: "nested"}} as ServerNotification);
            // Each state update of the session lists its background subagents.
            await runTurn(client, "turn-3");
            expect(named(boundary)).toEqual(["kept"]);

            spawn("removed");
            await settle();
            expect(sessionUpdates(client).slice(boundary)).toContainEqual(expect.objectContaining({sessionUpdate: "subagent_update", title: "Removed"}));
        });

        it("fails with an internal error and does not cut when the turn does not end", async () => {
            await connectWithChild();
            vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "Date"]});
            try {
                const rewinding = rewind("before:turn-2");
                const failed = expect(rewinding).rejects.toMatchObject({code: -32603});
                await vi.advanceTimersByTimeAsync(11_000);
                await failed;
            } finally {
                vi.useRealTimers();
            }

            expect(client.turnInterruptCalls()).toContainEqual(workerTurn);
            expect(revertedBefore).toEqual([]);
            expect(sessionUpdates(client).map(update => update.sessionUpdate)).not.toContain("session_rewound");
        });
    });

    it("fails with an internal error and sends no update when Codex refuses thread/revert and the turn stays", async () => {
        await connect();
        revert = async () => { throw new Error("turn not found: turn-2"); };

        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32603});

        expect(revertedBefore).toEqual(["turn-2"]);
        expect(sessionUpdates(client)).toEqual([]);
    });

    it("is not found for a client that did not declare session.rewind", async () => {
        await connect(false);

        await expect(rewind("before:turn-2")).rejects.toMatchObject({code: -32601});

        expect(revertedBefore).toEqual([]);
    });

    it("puts rewind on a live cursor", async () => {
        await connect();
        await runTurn(client, "turn-1");
        await runTurn(client, "turn-2");

        expect(beforeCursors(client).map(cursor => cursor.capabilities)).toEqual([{fork: {}, rewind: {}}]);
    });
});
