// Real codex-acp + real `codex app-server`; the model is a local mock.
// With REWIND_REAL_MODEL=1 it is the real model instead, using the real `~/.codex` (auth and config).
import * as acp from "@agentclientprotocol/sdk/unstable";
import os from "node:os";
import path from "node:path";
import {afterEach, expect, it} from "vitest";
import {legacySetSessionModel} from "../../AcpExtensions";
import {deferred} from "../acp-test-utils";
import {createSpawnedAgentFixture, DEFAULT_TEST_MODEL_ID, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {
    agentText, describeIntegration, expectNoUnscriptedModelRequests, INTEGRATION_MODEL_ID, openSession,
    sendPrompt, stopAll,
} from "./integration-fixture";
import {type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

const REWIND = "_session/rewind";
const MARKERS = ["ZEBRA", "MANGO", "COBALT"];
const REAL_MODEL = process.env["REWIND_REAL_MODEL"] === "1";
const REAL_MODEL_TIMEOUT_MS = 300_000;
const RECALL_PROMPT = "RECALL: list every secret word I asked you to remember earlier in this conversation. Reply with only those words.";
const SLOW_PROMPT = REAL_MODEL ? "SLOW work: write a 600-word story about a lighthouse keeper." : "SLOW work";

async function initializeAir(connection: acp.ClientContext, baseUrl?: string): Promise<void> {
    await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
            fs: {readTextFile: true, writeTextFile: true},
            terminal: true,
            auth: {_meta: {gateway: true}},
            session: {cursors: {}, tokenUsage: {}},
            _meta: {jetbrains: {air: {version: 1, capabilities: ["sessionRewind"]}}},
        },
        clientInfo: {name: "vitest", version: "1.0.0"},
    });
    if (baseUrl) await connection.request(acp.methods.agent.authenticate, {
        methodId: "gateway",
        _meta: {gateway: {baseUrl, headers: {}}},
    });
}

/** The recalled marker words are loose: the real model words its reply freely. */
function expectRecalled(reply: string, expected: string[]): void {
    const text = reply.toUpperCase();
    for (const marker of MARKERS) {
        if (expected.includes(marker)) expect(text).toContain(marker);
        else expect(text).not.toContain(marker);
    }
}

describeIntegration("integration: _session/rewind", () => {
    let mock: MockResponsesServer | undefined;
    let agent: SpawnedAgentFixture;
    let sessionId: string;

    afterEach(async () => {
        await stopAll(agent, mock);
    });

    async function start(releaseSlowPrompt?: Promise<void>): Promise<void> {
        if (REAL_MODEL) {
            // Authentication stays whatever `~/.codex` already has, so there is no `authenticate` call.
            agent = await createSpawnedAgentFixture(
                initializeAir,
                {CODEX_HOME: path.join(os.homedir(), ".codex")},
            );
            ({sessionId} = await agent.createSession());
            await legacySetSessionModel(agent.connection, {sessionId, modelId: DEFAULT_TEST_MODEL_ID.toString()});
            console.log(`[rewind real model] ${DEFAULT_TEST_MODEL_ID} thread ${sessionId}`);
            return;
        }
        const server = mock = await startMockResponsesServer();
        server.setResponseHandler(async request => {
            const input = JSON.stringify((request as {input: unknown}).input);
            if (input.includes(SLOW_PROMPT)) await releaseSlowPrompt;
            const recalled = MARKERS.filter(marker => input.includes(marker));
            return textResponse(input.includes("RECALL") ? `seen:${recalled.join(",")}` : "ok");
        });
        agent = await createSpawnedAgentFixture(connection => initializeAir(connection, server.baseUrl));
        sessionId = await openSession(agent);
    }

    const allCursorIds = (): string[] => agent.readSessionUpdates(sessionId)
        .flatMap(update => update.sessionUpdate === "cursor_update" ? [update.cursorId] : []);
    /** The cursors before a turn, which a rewind takes: not the end cursors. */
    const cursorIds = (): string[] => allCursorIds().filter(id => id.startsWith("before:"));
    const rewind = (cursorId: string) => agent.connection.request(REWIND, {sessionId, cursorId});

    /** Three turns, one marker word each. Returns the cursor before each turn but the first. */
    async function markedTurns(): Promise<string[]> {
        for (const marker of MARKERS) await sendPrompt(agent, sessionId, `remember the secret word ${marker}. Reply with just "ok".`);
        const cursors = cursorIds();
        expect(cursors).toHaveLength(2);
        return cursors;
    }

    async function recall(): Promise<string> {
        const before = agentText(agent, sessionId).length;
        const start = agent.readSessionUpdates(sessionId).length;
        const response = await sendPrompt(agent, sessionId, RECALL_PROMPT);
        expect(response.stopReason).toBe("end_turn");
        if (mock) {
            // Replacing a turn with an equally expensive one leaves the thread total unchanged.
            const calls = agent.readSessionUpdates(sessionId).slice(start).filter(update => update.sessionUpdate === "token_usage");
            expect(calls.map(call => call.usage.totalTokens)).toEqual([2]);
            expect(response._meta?.["quota"]).toMatchObject({token_count: {totalTokens: 2}});
        }
        const reply = agentText(agent, sessionId).slice(before);
        if (REAL_MODEL) console.log(`[rewind real model] recall reply: ${JSON.stringify(reply)}`);
        return reply;
    }

    it("rewinds the last turn: the model no longer sees it", async () => {
        await start();
        const [, beforeThird] = await markedTurns();

        // Title generation from the first prompt can still be in flight after these turns.
        await expect.poll(() => agent.readSessionUpdates(sessionId).some(update =>
            update.sessionUpdate === "session_info_update" && Boolean(update.title),
        ), {timeout: 10_000}).toBe(true);

        const updatesBefore = agent.readSessionUpdates(sessionId).length;
        await expect(rewind(beforeThird!)).resolves.toEqual({rewound: true});

        // The reload that `thread/revert` makes is not the client's business.
        expect(agent.readSessionUpdates(sessionId).slice(updatesBefore)).toEqual([]);
        expectRecalled(await recall(), ["ZEBRA", "MANGO"]);
        await expect(rewind(beforeThird!)).rejects.toMatchObject({code: -32602});
        if (mock) expectNoUnscriptedModelRequests(mock);
    });

    it("forks at the end cursor of a turn while a later turn runs: the fork has the turns up to it only", async () => {
        const hold = deferred<void>();
        await start(hold.promise);
        await markedTurns();
        const endOfSecond = allCursorIds().filter(id => id.startsWith("after:"))[1]!;
        const slow = sendPrompt(agent, sessionId, SLOW_PROMPT);
        if (mock) await expect.poll(() => mock!.requests.some(request => JSON.stringify(request).includes(SLOW_PROMPT))).toBe(true);

        // The third turn has ended and the fourth runs: neither is in the fork.
        const fork = await agent.connection.request(acp.methods.agent.session.fork, {
            sessionId, cwd: agent.workspaceDir, mcpServers: [], cursorId: endOfSecond,
        });
        await legacySetSessionModel(agent.connection, {
            sessionId: fork.sessionId,
            modelId: (REAL_MODEL ? DEFAULT_TEST_MODEL_ID : INTEGRATION_MODEL_ID).toString(),
        });
        expect((await sendPrompt(agent, fork.sessionId, RECALL_PROMPT)).stopReason).toBe("end_turn");
        expectRecalled(agentText(agent, fork.sessionId), ["ZEBRA", "MANGO"]);

        hold.resolve();
        expect((await slow).stopReason).toBe("end_turn");
        if (mock) expectNoUnscriptedModelRequests(mock);
    });

    it("rewinds a middle turn: the model sees only the turns before it, and the next turn gets a new cursor", async () => {
        await start();
        const [beforeSecond] = await markedTurns();

        await expect(rewind(beforeSecond!)).resolves.toEqual({rewound: true});

        expectRecalled(await recall(), ["ZEBRA"]);
        expect(cursorIds()).toHaveLength(3);
        expect(cursorIds().at(-1)).not.toBe(beforeSecond);
        if (mock) expectNoUnscriptedModelRequests(mock);
    });

    it("persists the cut: a restarted agent loads the cut history", async () => {
        await start();
        const [beforeSecond] = await markedTurns();
        await expect(rewind(beforeSecond!)).resolves.toEqual({rewound: true});

        agent = await agent.restart();
        // The old app-server may still hold the thread's writer lock; with the shared `~/.codex` that rejects the load.
        if (REAL_MODEL) await new Promise(resolve => setTimeout(resolve, 5_000));
        const replayed = agent.readSessionUpdates(sessionId).length;
        await agent.connection.request(acp.methods.agent.session.load, {sessionId, cwd: agent.workspaceDir, mcpServers: []});

        const replayedUserText = agent.readSessionUpdates(sessionId).slice(replayed)
            .flatMap(update => update.sessionUpdate === "user_message_chunk" && update.content.type === "text" ? [update.content.text] : [])
            .join(" ");
        expect(replayedUserText).toContain("ZEBRA");
        expect(replayedUserText).not.toContain("MANGO");
        expect(replayedUserText).not.toContain("COBALT");
        expectRecalled(await recall(), ["ZEBRA"]);
        if (mock) expectNoUnscriptedModelRequests(mock);
    });

    it("is busy while a prompt runs: nothing is reverted and the turn goes on", async () => {
        const hold = deferred<void>();
        await start(hold.promise);
        const [beforeSecond] = await markedTurns();
        const slow = sendPrompt(agent, sessionId, SLOW_PROMPT);
        const chunks = () => agent.readSessionUpdates(sessionId).filter(update => update.sessionUpdate === "agent_message_chunk").length;
        if (REAL_MODEL) {
            const chunksBefore = chunks();
            await expect.poll(chunks, {timeout: 60_000}).toBeGreaterThan(chunksBefore);
        } else {
            await expect.poll(() => mock!.requests.some(request => JSON.stringify(request).includes(SLOW_PROMPT))).toBe(true);
        }

        await expect(rewind(beforeSecond!)).resolves.toEqual({rewound: false, reason: "busy"});

        hold.resolve();
        expect((await slow).stopReason).toBe("end_turn");
        expectRecalled(await recall(), MARKERS);
        if (mock) expectNoUnscriptedModelRequests(mock);
    });
}, REAL_MODEL ? REAL_MODEL_TIMEOUT_MS : undefined);
