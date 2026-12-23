import {afterEach, describe, expect, it, vi} from 'vitest';
import * as acp from '@agentclientprotocol/sdk/unstable';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {createAcpAgentRouter} from '../../AcpAgentRouter';
import {CodexAcpServer} from '../../CodexAcpServer';
import {CodexAcpClient} from '../../CodexAcpClient';
import {CodexAppServerClient} from '../../CodexAppServerClient';
import {AIR_NATIVE_SUBAGENT_SESSIONS_KEY} from '../../AirExtension';
import type {Thread} from '../../app-server/v2';
import {createCodexMockTestFixture, createTestModel} from '../acp-test-utils';
import {createMockConnections} from './test-utils';
import {commandExecutionItem, createTurn} from './v2-prompt-harness';
import {checkV2SessionUpdate, expectConformingV2SessionUpdates} from './v2-session-update-guard';

const sessionId = "thread-1";
const cwd = "/workspace";

// UUIDv7-shaped turn ids (version nibble '7'), constructed so a plain string compare recovers
// chronological order except where a turn is deliberately minted "later" than its neighbor.
const P_ID = "01990000-0000-7000-8000-000000000001"; // review turn
const T_ID = "01990000-0000-7000-8000-000000000002"; // reviewer-prompt turn, minted after P_ID
const T2_ID = "01990000-0000-7000-8000-000000000003"; // an ordinary turn
const P2_ID = "01990000-0000-7000-8000-000000000004"; // a later review turn, T2_ID predates it normally

function createThread(overrides?: Partial<Thread>): Thread {
    return {
        id: sessionId,
        sessionId,
        parentThreadId: null,
        threadSource: null,
        originator: null,
        forkedFromId: null,
        preview: "Earlier session",
        ephemeral: false,
        modelProvider: "openai",
        model: null,
        reasoningEffort: null,
        createdAt: 100,
        updatedAt: 200,
        recencyAt: null,
        status: {type: "idle"},
        path: null,
        cwd,
        cliVersion: "0.0.0",
        section: null,
        sectionEnteredAt: null,
        projectId: null,
        historyMode: "legacy",
        source: "cli",
        agentNickname: null,
        agentRole: null,
        gitInfo: null,
        name: null,
        turns: [],
        ...overrides,
    };
}

/**
 * A thread shaped like real 0.156.1 `/review` history: a reviewer-prompt turn T immediately before its review turn P, with T
 * minted after P so its turn id sorts higher; plus an ordinary turn T2 that also happens to sit
 * right before a later review turn P2, but in chronological order (T2's id is lower), which must
 * NOT be hidden.
 */
const reviewReplayTurns: Thread["turns"] = [
    {
        id: T_ID,
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "full",
        status: "interrupted",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [
            {
                type: "userMessage",
                id: "reviewer-prompt",
                clientId: null,
                content: [{type: "text", text: "Please review my changes", text_elements: []}],
            },
            {type: "reasoning", id: "reviewer-reasoning", summary: ["Reviewing the diff"], content: []},
        ],
    },
    {
        id: P_ID,
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "full",
        status: "completed",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [
            {type: "enteredReviewMode", id: "review-entered", review: "Review the diff"},
            {type: "exitedReviewMode", id: "review-exited", review: "Review complete."},
            {
                type: "agentMessage",
                id: "review-summary",
                text: "Review complete.",
                phase: null,
                moderation: null,
                memoryCitation: null,
                fileEnvironment: null,
                delivery: null,
                questions: null,
            },
        ],
    },
    {
        id: T2_ID,
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "full",
        status: "completed",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [
            {
                type: "userMessage",
                id: "ordinary-prompt",
                clientId: null,
                content: [{type: "text", text: "Reply with just OK.", text_elements: []}],
            },
            {
                type: "agentMessage",
                id: "ordinary-reply",
                text: "OK",
                phase: null,
                moderation: null,
                memoryCitation: null,
                fileEnvironment: null,
                delivery: null,
                questions: null,
            },
        ],
    },
    {
        id: P2_ID,
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "full",
        status: "completed",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [
            {type: "enteredReviewMode", id: "review2-entered", review: "Second review"},
            {type: "exitedReviewMode", id: "review2-exited", review: "All good"},
            {
                type: "agentMessage",
                id: "review2-summary",
                text: "Second review complete.",
                phase: null,
                moderation: null,
                memoryCitation: null,
                fileEnvironment: null,
                delivery: null,
                questions: null,
            },
        ],
    },
    // A reply in a later turn can independently repeat an earlier review's findings.
    {
        ...createTurn("completed", "legacy-review"),
        itemsView: "full",
        items: [{type: "exitedReviewMode", id: "legacy-exit", review: "Earlier finding."}],
    },
    {
        ...createTurn("completed", "later-turn"),
        itemsView: "full",
        items: [
            {type: "agentMessage", id: "later-reply", text: "Earlier finding.",
                phase: null, moderation: null, memoryCitation: null, fileEnvironment: null, delivery: null, questions: null},
            {type: "exitedReviewMode", id: "interrupted-exit", review: "Reviewer failed to output a response."},
            {type: "agentMessage", id: "interrupted-reply", text: "Review was interrupted. Please re-run /review and wait for it to complete.",
                phase: null, moderation: null, memoryCitation: null, fileEnvironment: null, delivery: null, questions: null},
            {type: "exitedReviewMode", id: "last-exit", review: "Final finding."},
        ],
    },
];

/**
 * Canned Codex app-server responses, keyed by method. A paginated history lists one item per
 * `thread/items/list` page, so every turn boundary is also a page boundary.
 */
function codexResponse(
    method: string,
    params: {cursor?: string | null; sortDirection?: string} | undefined,
    replayTurns: Thread["turns"] = [],
    paginated = false,
): unknown {
    const entries = replayTurns.flatMap(turn => turn.items.map(item => ({
        turnId: turn.id,
        item,
        startedAtMs: null,
        completedAtMs: null,
    })));
    switch (method) {
        case "thread/items/list": {
            if (params?.sortDirection === "desc") {
                return {data: entries.slice(-1), nextCursor: null, backwardsCursor: null};
            }
            const index = Number(params?.cursor ?? 0);
            return {
                data: entries.slice(index, index + 1),
                nextCursor: index + 1 < entries.length ? String(index + 1) : null,
                backwardsCursor: null,
            };
        }
        case "thread/start":
        case "thread/resume":
            return {
                thread: createThread(paginated ? {historyMode: "paginated"} : {}),
                model: "gpt-5",
                modelProvider: "openai",
                reasoningEffort: "medium",
                serviceTier: null,
                itemsBackwardsCursor: paginated ? "last" : null,
            };
        case "thread/read":
            return {thread: createThread({turns: replayTurns})};
        case "model/list":
            return {data: [createTestModel({id: "gpt-5"})], nextCursor: null};
        case "skills/list":
            return {data: []};
        case "config/read":
            return {config: {}, origins: {}, layers: []};
        case "thread/list":
            return {data: [createThread()], nextCursor: null};
        case "thread/goal/get":
            return {goal: null};
        default:
            return {};
    }
}

/** Connects a v2 client to the agent through the router, over a mocked Codex app-server. */
async function connectV2Client(options?: {
    replayTurns?: Thread["turns"];
    capabilities?: acpV2.ClientCapabilities;
    paginated?: boolean;
}) {
    const mocks = createMockConnections();
    mocks.mockCodexConnection.sendRequest.mockImplementation(async (method: string, params?: any) => (
        codexResponse(method, params, options?.replayTurns, options?.paginated)
    ));
    const codexAcpClient = new CodexAcpClient(new CodexAppServerClient(mocks.mockCodexConnection as any));
    vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(codexAcpClient, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
    vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockResolvedValue({ready: [], failed: [], cancelled: []});
    const router = createAcpAgentRouter((connection) => new CodexAcpServer(connection, codexAcpClient));
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    router.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable));

    const updates: acpV2.UpdateSessionNotification[] = [];
    const connection = acpV2.client({name: "test-client"})
        .onNotification(acpV2.methods.client.session.update, (ctx) => {
            checkV2SessionUpdate(ctx.params.update);
            updates.push(ctx.params);
        })
        .connect(acp.ndJsonStream(clientToAgent.writable, agentToClient.readable));
    await connection.agent.request(acpV2.methods.agent.initialize, {
        protocolVersion: 2,
        info: {name: "test-client", version: "1.0.0"},
        ...(options?.capabilities ? {capabilities: options.capabilities} : {}),
    });
    const codexMethods = () => mocks.mockCodexConnection.sendRequest.mock.calls.map((call: unknown[]) => call[0] as string);
    return {connection, updates, codexMethods};
}

function dump(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
}

/** The whole-message kind a replayed chunk restarts. */
const wholeMessageKindByChunk: Record<string, acpV2.SessionUpdate["sessionUpdate"]> = {
    user_message_chunk: "user_message",
    agent_message_chunk: "agent_message",
    agent_thought_chunk: "agent_thought",
};

/**
 * Every replayed chunk with an id must be preceded (anywhere earlier in
 * the same session's update stream) by a whole-message update of the matching kind and id with
 * `content: []` and `_meta: null`, sent exactly once per id.
 */
function assertPrimerBeforeEveryChunk(updates: acpV2.UpdateSessionNotification[]): void {
    const primed = new Set<string>();
    for (let i = 0; i < updates.length; i++) {
        const update = updates[i]!.update;
        const wholeKind = wholeMessageKindByChunk[update.sessionUpdate];
        const messageId = (update as {messageId?: string | null}).messageId;
        if (!wholeKind || !messageId) continue;
        const key = `${wholeKind}:${messageId}`;
        if (primed.has(key)) continue;
        const hasPrimer = updates.slice(0, i).some((prior) => (
            prior.update.sessionUpdate === wholeKind
            && (prior.update as {messageId?: string}).messageId === messageId
            && Array.isArray((prior.update as {content?: unknown[]}).content)
            && (prior.update as {content: unknown[]}).content.length === 0
            && prior.update._meta === null
        ));
        expect(hasPrimer, `missing '${wholeKind}' primer before the first '${update.sessionUpdate}' for id ${messageId}`)
            .toBe(true);
        primed.add(key);
    }
}

/** `(sessionUpdate, messageId)` pairs for updates that carry a replay message id. */
function messageIdSequence(updates: acpV2.UpdateSessionNotification[]): Array<[string, string | null | undefined]> {
    return updates
        .filter(({update}) => "messageId" in update)
        .map(({update}) => [update.sessionUpdate, (update as {messageId?: string | null}).messageId]);
}

describe('ACP v2 resume replay: review-mode ids, reviewer-prompt hiding, primers', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    it.each([false, true])('replays review findings with stable ids and hides the reviewer prompt (paginated: %s)', async paginated => {
        const {connection, updates, codexMethods} = await connectV2Client({replayTurns: reviewReplayTurns, paginated});
        closeClient = () => connection.close();

        await connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: {type: "start"},
        });

        const messages = updates.filter(({update}) => (
            update.sessionUpdate.endsWith("_message_chunk")
            || update.sessionUpdate === "agent_message"
            || update.sessionUpdate.endsWith("_thought_chunk")
            || update.sessionUpdate === "agent_thought"
        ));
        expect(codexMethods().includes("thread/items/list")).toBe(paginated);
        await expect(dump(messages)).toMatchFileSnapshot('data/v2-resume-replay-review-and-hide.json');
        assertPrimerBeforeEveryChunk(updates);
    });

    it.each([
        {native: false, paginated: false},
        {native: false, paginated: true},
        {native: true, paginated: false},
        {native: true, paginated: true},
    ])('resynchronizes entity metadata on every replay (AIR: $native, paginated: $paginated)', async ({native, paginated}) => {
        const replayTurns: Thread["turns"] = [{
            ...createTurn("completed"),
            itemsView: "full",
            items: [
                {...commandExecutionItem("command", "completed"), aggregatedOutput: "Recorded output"},
                {type: "mcpToolCall", id: "mcp", server: "docs", environmentId: null, tool: "lookup", status: "completed",
                    arguments: {}, appContext: null, mcpAppUi: null, pluginId: null, readOnlyHint: null,
                    result: null, error: null, durationMs: null},
                {type: "contextCompaction", id: "compaction"},
            ],
        }];
        const {connection, updates} = await connectV2Client({
            replayTurns, paginated,
            capabilities: {
                ...(native ? {_meta: {jetbrains: {air: {version: 1, capabilities: [AIR_NATIVE_SUBAGENT_SESSIONS_KEY]}}}} : {}),
            },
        });
        closeClient = () => connection.close();
        for (let replay = 0; replay < 2; replay++) {
            const start = updates.length;
            await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd, replayFrom: {type: "start"}});
            const current = updates.slice(start).map(({update}) => update);
            const metadata = (match: (update: acpV2.SessionUpdate) => boolean) =>
                current.filter(match).map(update => update._meta).filter(meta => meta !== undefined);
            expect(metadata(update => acpV2.SessionUpdate.isTerminalUpdate(update) && update.terminalId === "command")).toEqual([null]);
            expect(metadata(update => acpV2.SessionUpdate.isToolCallUpdate(update) && update.toolCallId === "command")).toEqual([null]);
            expect(metadata(update => acpV2.SessionUpdate.isToolCallUpdate(update) && update.toolCallId === "mcp"))
                .toEqual([null, {is_mcp_tool_call: true}]);
            expect(current).toContainEqual(expect.objectContaining({sessionUpdate: "tool_call_update", toolCallId: "mcp",
                title: "docs: lookup", rawInput: {server: "docs", tool: "lookup", arguments: {}}}));
            expect(metadata(update => acpV2.SessionUpdate.isCompactionUpdate(update) && update.compactionId === "compaction")).toEqual([null]);
        }
    });

    it('keeps the reviewer prompt visible and replays the review body once on v1', async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        codexAcpClient.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        codexAcpClient.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        codexAcpClient.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: createThread(),
            model: model.id,
            modelProvider: "openai",
            cwd,
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({
            thread: createThread({turns: reviewReplayTurns}),
        });

        await agent.initialize({protocolVersion: 1});
        await agent.loadSession({sessionId, cwd, mcpServers: []});

        const updates = fixture.getAcpConnectionEvents([])
            .filter((event) => event.method === "sessionUpdate")
            .map((event) => event.args[0].update);
        const texts = (kind: "agent_message_chunk" | "user_message_chunk") =>
            updates.filter(update => update.sessionUpdate === kind).map(update => update.content.text);
        expect(texts("user_message_chunk")).toEqual(["Please review my changes", "Reply with just OK."]);
        expect(texts("agent_message_chunk")).toEqual([
            "Entered review mode: Review the diff\n\n", "Exited review mode.\n\n", "Review complete.",
            "OK",
            "Entered review mode: Second review\n\n", "Exited review mode: All good\n\n", "Second review complete.",
            "Exited review mode: Earlier finding.\n\n", "Earlier finding.",
            "Exited review mode.\n\n", "Review was interrupted. Please re-run /review and wait for it to complete.",
            "Exited review mode: Final finding.\n\n",
        ]);
    });
});

describe('ACP v2 resume replay: native path primers and determinism', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    const nativeCapabilities: acpV2.ClientCapabilities = {
        _meta: {jetbrains: {air: {version: 1, capabilities: [AIR_NATIVE_SUBAGENT_SESSIONS_KEY]}}},
    };

    it('primes chunked messages in the native (subagent-aware) replay path too', async () => {
        const {connection, updates} = await connectV2Client({
            replayTurns: reviewReplayTurns,
            capabilities: nativeCapabilities,
        });
        closeClient = () => connection.close();

        await connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: {type: "start"},
        });

        assertPrimerBeforeEveryChunk(updates);
        // The reviewer-prompt hiding rule also applies to the native path.
        const userChunkIds = updates
            .filter(({update}) => update.sessionUpdate === "user_message_chunk")
            .map(({update}) => (update as {messageId?: string | null}).messageId);
        expect(userChunkIds).toEqual(["ordinary-prompt"]);
    });

    it('replays the same thread twice with identical message ids (native path)', async () => {
        // Every id below comes from a stable source (`item.id`/`clientId`).
        const {connection: firstConnection, updates: firstUpdates} = await connectV2Client({
            replayTurns: reviewReplayTurns,
            capabilities: nativeCapabilities,
        });
        await firstConnection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: {type: "start"},
        });
        firstConnection.close();

        const {connection: secondConnection, updates: secondUpdates} = await connectV2Client({
            replayTurns: reviewReplayTurns,
            capabilities: nativeCapabilities,
        });
        closeClient = () => secondConnection.close();
        await secondConnection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: {type: "start"},
        });

        expect(messageIdSequence(secondUpdates)).toEqual(messageIdSequence(firstUpdates));
    });
});

describe('resume replay of Codex file citations and heartbeat blocks', () => {
    const citationTurns: Thread["turns"] = [{
        id: T2_ID,
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "full",
        status: "completed",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [{
            type: "agentMessage",
            id: "cited-reply",
            text: 'The limit is 12.\n\n:codex-file-citation{path="policy.txt" purpose="source"}',
            phase: null,
            moderation: null,
            memoryCitation: null,
            fileEnvironment: null,
            delivery: null,
            questions: null,
        }, ...[
            ["monitor-reply", "Nothing new.\n\n<heartbeat>\n<automation_id>monitor</automation_id>\n<decision>NOTIFY</decision>\n<message>Done.</message>\n</heartbeat>"],
            ["heartbeat-only-reply", "<heartbeat><automation_id>monitor</automation_id><decision>DONT_NOTIFY</decision></heartbeat>"],
        ].map(([id, text]) => ({
            type: "agentMessage" as const, id: id!, text: text!,
            phase: null, moderation: null, memoryCitation: null, fileEnvironment: null, delivery: null, questions: null,
        }))],
    }];

    afterEach(() => {
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    it('replays citations as Markdown file links and drops heartbeat blocks on v2', async () => {
        const {connection, updates} = await connectV2Client({replayTurns: citationTurns});
        try {
            await connection.agent.request(acpV2.methods.agent.session.resume, {
                sessionId,
                cwd,
                replayFrom: {type: "start"},
            });
        } finally {
            connection.close();
        }

        const chunks = updates.filter(({update}) => update.sessionUpdate === "agent_message_chunk");
        await expect(dump(chunks)).toMatchFileSnapshot('data/v2-resume-replay-file-citations.json');
    });

    it('replays citations as Markdown file links and drops heartbeat blocks on v1', async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        codexAcpClient.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        codexAcpClient.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        codexAcpClient.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: createThread(),
            model: model.id,
            modelProvider: "openai",
            cwd,
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread: createThread({turns: citationTurns})});

        await agent.initialize({protocolVersion: 1});
        await agent.loadSession({sessionId, cwd, mcpServers: []});

        const chunks = fixture.getAcpConnectionEvents([])
            .filter((event) => event.method === "sessionUpdate")
            .map((event) => event.args[0].update)
            .filter((update: {sessionUpdate: string}) => update.sessionUpdate === "agent_message_chunk");
        await expect(dump(chunks)).toMatchFileSnapshot('data/v1-load-session-file-citations.json');
    });
});

describe('resume replay of async question answers', () => {
    const reply = '<send_user_message_question_reply>\n[{"answer":"Staging\\n\\nbut only for now","question":"Which environment?","questionItemId":"[\\"request_user_input_async\\",\\"call-question\\",0]"}]\n</send_user_message_question_reply>';
    const answerTurns: Thread["turns"] = [{
        id: T2_ID,
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "full",
        status: "completed",
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
        items: [
            {type: "userMessage", id: "answer", clientId: null, content: [{type: "text", text: reply, text_elements: []}]},
            {type: "userMessage", id: "quoted", clientId: null, content: [{type: "text", text: `Quoted: ${reply}`, text_elements: []}]},
        ],
    }];

    afterEach(() => {
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    it('replays v2 answers as completed interactions and keeps quoted envelopes as messages', async () => {
        const {connection, updates} = await connectV2Client({replayTurns: answerTurns});
        try {
            await connection.agent.request(acpV2.methods.agent.session.resume, {
                sessionId,
                cwd,
                replayFrom: {type: "start"},
            });
        } finally {
            connection.close();
        }

        const interactions = updates.filter(({update}) => update.sessionUpdate === "tool_call_update");
        const chunks = updates.filter(({update}) => update.sessionUpdate === "user_message_chunk");
        expect(chunks).toHaveLength(1);
        expect(chunks[0]?.update).toMatchObject({messageId: "quoted"});
        await expect(dump([...interactions, ...chunks])).toMatchFileSnapshot('data/v2-resume-replay-async-question-answers.json');
    });

    it('replays answers as the questions and their answers on v1', async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        codexAcpClient.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        codexAcpClient.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        codexAcpClient.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: createThread(),
            model: model.id,
            modelProvider: "openai",
            cwd,
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread: createThread({turns: answerTurns})});

        await agent.initialize({protocolVersion: 1});
        await agent.loadSession({sessionId, cwd, mcpServers: []});

        const chunks = fixture.getAcpConnectionEvents([])
            .filter((event) => event.method === "sessionUpdate")
            .map((event) => event.args[0].update)
            .filter((update: {sessionUpdate: string}) => update.sessionUpdate === "user_message_chunk");
        await expect(dump(chunks)).toMatchFileSnapshot('data/v1-load-session-async-question-answers.json');
    });
});
