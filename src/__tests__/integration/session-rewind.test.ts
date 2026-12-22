// Real codex-acp + real `codex app-server`; the model is a local mock.
// With REWIND_REAL_MODEL=1 it is the real model instead, using the real `~/.codex` (auth and config).
import * as acp from "@agentclientprotocol/sdk/unstable";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {afterEach, expect, it} from "vitest";
import {legacySetSessionModel} from "../../AcpExtensions";
import {AgentMode} from "../../AgentMode";
import {ApprovalOptionId} from "../../permissions/option-ids";
import {createSpawnedAgentFixture, DEFAULT_TEST_MODEL_ID, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {
    agentText, answerPermissions, describeIntegration, expectNoUnscriptedModelRequests, INTEGRATION_MODEL_ID, openSession,
    processStatus, sendPrompt, stopAll,
} from "./integration-fixture";
import {execCommandResponse, type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

const REWIND = "_session/rewind";
const MARKERS = ["ZEBRA", "MANGO", "COBALT"];
const REAL_MODEL = process.env["REWIND_REAL_MODEL"] === "1";
const REAL_MODEL_TIMEOUT_MS = 300_000;
const RECALL_PROMPT = "RECALL: list every secret word I asked you to remember earlier in this conversation. Reply with only those words.";

/** The mock model: it answers a `RECALL` prompt with the marker words that Codex sent in the conversation. */
function recallingModel(mock: MockResponsesServer, slow?: {prompt: string; release: Promise<void>}): void {
    mock.setResponseHandler(async request => {
        const input = JSON.stringify((request as {input: unknown}).input);
        if (slow && input.includes(slow.prompt)) await slow.release;
        const recalled = MARKERS.filter(marker => input.includes(marker));
        return textResponse(input.includes("RECALL") ? `seen:${recalled.join(",")}` : "ok");
    });
}

async function connectAir(connection: acp.ClientContext, baseUrl: string, standard: boolean): Promise<void> {
    await initializeAir(connection, standard);
    await connection.request(acp.methods.agent.authenticate, {
        methodId: "gateway",
        _meta: {gateway: {baseUrl, headers: {}}},
    });
}

/** `standard` declares `session.rewind` for `session/rewind`. Otherwise the client is AIR with `_session/rewind`. */
async function initializeAir(connection: acp.ClientContext, standard: boolean): Promise<void> {
    await connection.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
            fs: {readTextFile: true, writeTextFile: true},
            terminal: true,
            auth: {_meta: {gateway: true}},
            session: {cursors: {}, ...(standard && {rewind: {}})},
            ...(!standard && {_meta: {jetbrains: {air: {version: 1, capabilities: ["sessionRewind"]}}}}),
        },
        clientInfo: {name: "vitest", version: "1.0.0"},
    } as acp.InitializeRequest);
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

    async function start(slow?: {prompt: string; release: Promise<void>}, standard = false): Promise<void> {
        if (REAL_MODEL) {
            // Authentication stays whatever `~/.codex` already has, so there is no `authenticate` call.
            agent = await createSpawnedAgentFixture(
                connection => initializeAir(connection, standard),
                {CODEX_HOME: path.join(os.homedir(), ".codex")},
            );
            ({sessionId} = await agent.createSession());
            await legacySetSessionModel(agent.connection, {sessionId, modelId: DEFAULT_TEST_MODEL_ID.toString()});
            console.log(`[rewind real model] ${DEFAULT_TEST_MODEL_ID} thread ${sessionId}`);
            return;
        }
        const server = mock = await startMockResponsesServer();
        recallingModel(server, slow);
        agent = await createSpawnedAgentFixture(connection => connectAir(connection, server.baseUrl, standard));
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
        expect((await sendPrompt(agent, sessionId, RECALL_PROMPT)).stopReason).toBe("end_turn");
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
        let release: () => void = () => {};
        await start({prompt: "SLOW", release: new Promise<void>(resolve => { release = resolve; })});
        await markedTurns();
        const endOfSecond = allCursorIds().filter(id => id.startsWith("after:"))[1]!;
        const slow = sendPrompt(agent, sessionId, REAL_MODEL
            ? "SLOW work: write a 600-word story about a lighthouse keeper."
            : "SLOW work");
        if (mock) await expect.poll(() => mock!.requests.some(request => JSON.stringify(request).includes("SLOW work"))).toBe(true);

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

        release();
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
        let release: () => void = () => {};
        await start({prompt: "SLOW", release: new Promise<void>(resolve => { release = resolve; })});
        const [beforeSecond] = await markedTurns().then(cursors => cursors);
        const slow = sendPrompt(agent, sessionId, REAL_MODEL
            ? "SLOW work: write a 600-word story about a lighthouse keeper."
            : "SLOW work");
        const chunks = () => agent.readSessionUpdates(sessionId).filter(update => update.sessionUpdate === "agent_message_chunk").length;
        if (REAL_MODEL) {
            const chunksBefore = chunks();
            await expect.poll(chunks, {timeout: 60_000}).toBeGreaterThan(chunksBefore);
        } else {
            await expect.poll(() => mock!.requests.some(request => JSON.stringify(request).includes("SLOW work"))).toBe(true);
        }

        await expect(rewind(beforeSecond!)).resolves.toEqual({rewound: false, reason: "busy"});

        release();
        expect((await slow).stopReason).toBe("end_turn");
        expectRecalled(await recall(), MARKERS);
        if (mock) expectNoUnscriptedModelRequests(mock);
    });

    it("session/rewind cancels a running prompt, then cuts at its cursor: the model no longer sees it", async () => {
        let release: () => void = () => {};
        await start({prompt: "SLOW", release: new Promise<void>(resolve => { release = resolve; })}, true);
        await markedTurns();
        const slow = sendPrompt(agent, sessionId, REAL_MODEL
            ? "SLOW work: write a 600-word story about a lighthouse keeper."
            : "SLOW work");
        if (mock) await expect.poll(() => mock!.requests.some(request => JSON.stringify(request).includes("SLOW work"))).toBe(true);
        await expect.poll(cursorIds).toHaveLength(3);
        const beforeSlow = cursorIds().at(-1)!;

        await expect(agent.connection.request(acp.methods.agent.session.rewind, {sessionId, cursorId: beforeSlow})).resolves.toEqual({});

        expect((await slow).stopReason).toBe("cancelled");
        expect(agent.readSessionUpdates(sessionId).at(-1)).toEqual({sessionUpdate: "session_rewound", cursorId: beforeSlow});
        release();
        const requestsBefore = mock?.requests.length ?? 0;
        expectRecalled(await recall(), MARKERS);
        if (mock) {
            expect(JSON.stringify(mock.requests.slice(requestsBefore))).not.toContain("SLOW work");
            expectNoUnscriptedModelRequests(mock);
        }
    });

    // Scripted: the mock model starts the process.
    it.skipIf(REAL_MODEL)("session/rewind stops a background terminal before it cuts", async () => {
        const server = mock = await startMockResponsesServer();
        // Read-only mode, so the command asks the client for permission.
        agent = await createSpawnedAgentFixture(connection => connectAir(connection, server.baseUrl, true), {INITIAL_AGENT_MODE: AgentMode.ReadOnly.id});
        sessionId = await openSession(agent);
        answerPermissions(agent, "execute", ApprovalOptionId.AllowOnce);
        server.setResponseHandler(async request => {
            const input = JSON.stringify((request as {input: unknown}).input);
            return input.includes("BACKGROUND") && !input.includes("background-call")
                ? execCommandResponse("background-call", {
                    cmd: "echo $$ > background.pid; exec sleep 120",
                    workdir: agent.workspaceDir,
                    yield_time_ms: 1000,
                    sandbox_permissions: "require_escalated",
                    justification: "Test background-process cleanup on session rewind",
                })
                : textResponse("ok");
        });
        await sendPrompt(agent, sessionId, "First");
        expect((await sendPrompt(agent, sessionId, "BACKGROUND: start the test process")).stopReason).toBe("end_turn");
        const pid = Number(fs.readFileSync(path.join(agent.workspaceDir, "background.pid"), "utf8").trim());
        try {
            expect(processStatus(pid).running).toBe(true);

            await expect(agent.connection.request(acp.methods.agent.session.rewind, {sessionId, cursorId: cursorIds()[0]!})).resolves.toEqual({});

            const status = processStatus(pid);
            expect(status.running, `Background PID ${pid} is still executing after the rewind (state: ${status.state})`).toBe(false);
            expect((await sendPrompt(agent, sessionId, "Third")).stopReason).toBe("end_turn");
            expect(JSON.stringify(server.requests.at(-1))).not.toContain("BACKGROUND");
        } finally {
            if (processStatus(pid).running) process.kill(pid, "SIGTERM");
        }
    });
}, REAL_MODEL ? REAL_MODEL_TIMEOUT_MS : undefined);
