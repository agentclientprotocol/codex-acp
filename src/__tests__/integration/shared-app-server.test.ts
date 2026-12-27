import * as acp from "@agentclientprotocol/sdk/experimental/v2/unstable";
import * as acpV1 from "@agentclientprotocol/sdk/unstable";
import {type ChildProcess, execFileSync, spawn} from "node:child_process";
import {once} from "node:events";
import {appendFile, mkdir, mkdtemp, rm, stat} from "node:fs/promises";
import {createConnection} from "node:net";
import {dirname, join} from "node:path";
import {Readable, Writable} from "node:stream";
import {expect, it, vi} from "vitest";
import {WebSocket} from "ws";
import {z} from "zod";
import {steerSessionWithFallback} from "../../AcpExtensions";
import {AIR_NATIVE_SUBAGENT_SESSIONS_KEY, withAirMeta} from "../../AirExtension";
import {settledWithin} from "../../StdUtils";
import type {ServerNotification} from "../../app-server";
import type {ThreadItemsListResponse, ThreadResumeResponse, ThreadStartResponse, TurnStartResponse} from "../../app-server/v2";
import {deferred, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID} from "./integration-fixture";
import {functionCallResponse, type MockResponsesServer, startMockResponsesServer, textResponse} from "./mock-responses-server";

const WAIT_MS = 8_000;
const SUPPORTED_RUNTIME = !process.versions["bun"] && (process.platform === "darwin" || process.platform === "linux");

async function stopChild(child: ChildProcess | undefined): Promise<void> {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit", {signal: AbortSignal.timeout(2_000)});
    child.kill("SIGTERM");
    try { await exited; }
    catch (error) {
        if (!(error instanceof Error) || error.name !== "AbortError") throw error;
        const killed = once(child, "exit", {signal: AbortSignal.timeout(2_000)});
        child.kill("SIGKILL");
        await killed;
    }
}

/** A second, native App Server connection in place of the opted-in remote client. */
async function connectAppServer(socket: string) {
    const ws = new WebSocket("ws://localhost/rpc", {createConnection: () => createConnection(socket), handshakeTimeout: WAIT_MS});
    const notifications: ServerNotification[] = [];
    const replies = new Map<number, {result?: unknown; error?: {message: string}}>();
    let nextId = 0;
    let socketError: Error | undefined;
    ws.on("error", error => { socketError = error; });
    ws.on("message", data => {
        const message = JSON.parse(data.toString());
        if (typeof message.id === "number" && ("result" in message || "error" in message)) replies.set(message.id, message);
        else if (!("id" in message)) notifications.push(message);
    });
    const request = async <T>(method: string, params: object): Promise<T> => {
        const id = ++nextId;
        ws.send(JSON.stringify({id, method, params}));
        const reply = await vi.waitFor(() => {
            if (socketError) throw socketError;
            if (!replies.has(id)) throw new Error(`No App Server reply for ${method}`);
            return replies.get(id)!;
        }, {timeout: WAIT_MS});
        replies.delete(id);
        if (reply.error) throw new Error(`${method}: ${reply.error.message}`);
        return reply.result as T;
    };
    try {
        await once(ws, "open", {signal: AbortSignal.timeout(WAIT_MS)});
        await request("initialize", {clientInfo: {name: "fixture-peer", version: "1"}});
        ws.send(JSON.stringify({method: "initialized"}));
        return {ws, request, notifications};
    } catch (error) {
        ws.terminate();
        throw error;
    }
}

describeIntegration("integration: shared Unix App Server", () => {
    it.skipIf(!SUPPORTED_RUNTIME)("streams a peer turn in ACP and keeps a peer turn running after ACP detaches", async ({skip}) => {
        const binary = process.env["CODEX_PATH"] ?? join(process.cwd(), "node_modules/.bin/codex");
        const path = `${dirname(process.execPath)}:/usr/bin:/bin`;
        const version = execFileSync(binary, ["--version"], {env: {PATH: path}, encoding: "utf8", timeout: 5_000}).trim();
        const parts = /^codex-cli (\d+)\.(\d+)\.(\d+)(-[^\s+]+)?(?:\+\S+)?$/.exec(version);
        if (!parts) throw new Error("Could not determine the selected Codex binary's version.");
        // The general compatibility suite uses an older Codex. The opted-in fixture needs the scoped Unix daemon.
        const [, major, minor, patch, preview] = parts;
        skip(Number(major) === 0 && (Number(minor) < 180 || (Number(minor) === 180 && Number(patch) === 0 && !!preview)),
            "Shared Unix App Server fixtures require Codex 0.180.0 or later.");

        const root = await mkdtemp("/tmp/acp-live-");
        const socket = join(root, "codex.sock");
        const codexHome = join(root, "codex");
        const cwd = join(root, "workspace");
        const sessions = join(root, "sessions");
        const env = {
            PATH: path, CODEX_HOME: codexHome,
            TMPDIR: root, CODEX_ACP_PROMPT_SUGGESTIONS: "false",
        };
        let stopMock: MockResponsesServer["close"] | undefined;
        let server: ChildProcess | undefined;
        let peer: Awaited<ReturnType<typeof connectAppServer>> | undefined;
        let adapter: ChildProcess | undefined;
        let acpConnection: {close(): void} | undefined;
        let legacyAdapter: ChildProcess | undefined;
        let legacyConnection: {close(): void} | undefined;
        let releaseHeldTurn = () => {};
        const held = new Promise<void>(resolve => { releaseHeldTurn = resolve; });
        const heldLegacyChild = deferred<void>();
        const diagnostics: string[] = [];
        const updates: acp.UpdateSessionNotification[] = [];
        try {
            const mock = await startMockResponsesServer();
            stopMock = mock.close;
            await Promise.all([mkdir(codexHome), mkdir(cwd), mkdir(sessions, {mode: 0o700})]);
            writeCodexHomeConfig(codexHome, {
                model: INTEGRATION_MODEL_ID.model, model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
                web_search: "disabled", model_provider: "integration",
                "model_providers.integration.name": "Local fixture",
                "model_providers.integration.base_url": mock.baseUrl,
                "model_providers.integration.wire_api": "responses",
            });
            await appendFile(join(codexHome, "config.toml"), "\nfeatures.multi_agent = true\nfeatures.multi_agent_v2 = true\n");
            server = spawn(binary, ["app-server", "--listen", `unix://${socket}`], {cwd, env, stdio: ["ignore", "ignore", "pipe"]});
            server.on("error", error => diagnostics.push(String(error)));
            server.stderr?.on("data", (chunk: Buffer) => diagnostics.push(chunk.toString()));
            await vi.waitFor(async () => {
                expect((await stat(socket)).isSocket()).toBe(true);
            }, {timeout: WAIT_MS});
            peer = await connectAppServer(socket);

            const bundle = process.env["CODEX_ACP_TEST_BUNDLE"];
            const launchAdapter = () => {
                const child = spawn(process.execPath, bundle ? [bundle] : ["--import", "tsx", "src/index.ts"], {
                    cwd: process.cwd(), env: {...env, CODEX_ACP_SHARED_SOCKET: socket, CODEX_ACP_SHARED_SESSIONS: sessions},
                    stdio: ["pipe", "pipe", "pipe"],
                });
                child.on("error", error => diagnostics.push(String(error)));
                child.stderr.on("data", (chunk: Buffer) => diagnostics.push(chunk.toString()));
                return child;
            };
            const app = launchAdapter();
            adapter = app;
            const connection = acp.client().onNotification(acp.methods.client.session.update, ({params}) => { updates.push(params); })
                .connect(acp.ndJsonStream(Writable.toWeb(app.stdin), Readable.toWeb(app.stdout) as ReadableStream<Uint8Array>));
            acpConnection = connection;
            const acpMethods = acp.methods.agent;
            const options = () => ({cancellationSignal: AbortSignal.timeout(WAIT_MS)});
            await connection.agent.request(acpMethods.initialize, {protocolVersion: 2, info: {name: "fixture-ide", version: "1"}}, options());
            const {sessionId} = await connection.agent.request(acpMethods.session.new, {cwd}, options());
            const unrelated = await peer.request<ThreadStartResponse>("thread/start", {cwd});
            await expect(connection.agent.request(acpMethods.session.resume, {
                sessionId: unrelated.thread.id, cwd,
            }, options())).rejects.toThrow("outside the shared adapter");
            mock.enqueue(textResponse("IDE_REPLY"));
            await connection.agent.request(acpMethods.session.prompt, {
                sessionId, prompt: [{type: "text", text: "IDE_PROMPT"}],
            }, options());
            const idleCount = () => updates.filter(({sessionId: id, update}) =>
                id === sessionId && update.sessionUpdate === "state_update" && update.state === "idle").length;
            await vi.waitFor(() => expect(idleCount()).toBe(1), {timeout: WAIT_MS});

            // Air's local client uses ACP v1 steering with no idle-fallback metadata.
            const legacyApp = launchAdapter();
            legacyAdapter = legacyApp;
            const legacyUpdates: Array<{sessionId: string; update: {sessionUpdate: string; state?: unknown}}> = [];
            // Observe Air's private child notifications on the wire before the stock SDK validates v1 updates.
            const legacyUpdate = z.object({sessionId: z.string(), update: z.object({sessionUpdate: z.string(), state: z.unknown().optional()})});
            const legacyStream = acpV1.ndJsonStream(Writable.toWeb(legacyApp.stdin), Readable.toWeb(legacyApp.stdout) as ReadableStream<Uint8Array>);
            const readable = legacyStream.readable.pipeThrough(new TransformStream({
                transform(message, controller) {
                    if ("method" in message && message.method === "session/update") {
                        const parsed = legacyUpdate.safeParse(message.params);
                        const kind = parsed.success ? parsed.data.update.sessionUpdate : null;
                        if (parsed.success && (kind === "subagent_spawned" || kind === "subagent_state_update")) {
                            legacyUpdates.push(parsed.data);
                            return;
                        }
                    }
                    controller.enqueue(message);
                },
            }));
            const legacy = acpV1.client().onNotification(acpV1.methods.client.session.update, () => {})
                .connect({...legacyStream, readable});
            legacyConnection = legacy;
            await legacy.agent.request(acpV1.methods.agent.initialize, {
                protocolVersion: acpV1.PROTOCOL_VERSION,
                clientCapabilities: {_meta: withAirMeta(undefined, "capabilities", [AIR_NATIVE_SUBAGENT_SESSIONS_KEY])},
            }, options());
            await legacy.agent.request(acpV1.methods.agent.session.resume, {sessionId, cwd, mcpServers: []}, options());
            for (let attempt = 0; attempt < 2; attempt++) {
                await expect(settledWithin(steerSessionWithFallback(legacy.agent, {
                    sessionId, prompt: [{type: "text", text: "IDLE_FOLLOW_UP"}],
                }), WAIT_MS)).resolves.toEqual({outcome: "promptRequired", reason: "noRunningTurn"});
            }

            const resumed = await peer.request<ThreadResumeResponse>("thread/resume", {threadId: sessionId, excludeTurns: true});
            expect(resumed.thread.id).toBe(sessionId);
            let delegated = false;
            mock.setResponseHandler(async request => {
                const metadata = (request as {client_metadata?: Record<string, string>}).client_metadata?.["x-codex-turn-metadata"];
                if (metadata && (JSON.parse(metadata) as {agent_name?: string}).agent_name === "/root/worker") {
                    await heldLegacyChild.promise;
                    return textResponse("LEGACY_CHILD_REPLY");
                }
                if (delegated) return textResponse("LEGACY_PARENT_REPLY");
                delegated = true;
                return functionCallResponse("delegate-legacy", "spawn_agent", {
                    message: "Reply with LEGACY_CHILD_REPLY", task_name: "worker", fork_turns: "none",
                }, "collaboration");
            });
            const legacyStart = peer.notifications.length;
            const legacyPrompt = legacy.agent.request(acpV1.methods.agent.session.prompt, {
                sessionId, prompt: [{type: "text", text: "DELEGATE_LEGACY"}],
            }, options());
            void legacyPrompt.catch(() => {});
            await vi.waitFor(() => {
                expect(legacyUpdates.some(({update}) => update.sessionUpdate === "subagent_spawned")).toBe(true);
                expect(peer!.notifications.slice(legacyStart).some(event => event.method === "turn/completed" && event.params.threadId === sessionId)).toBe(true);
            }, {timeout: WAIT_MS});
            expect(await settledWithin(legacyPrompt, 40)).toBe("pending");
            heldLegacyChild.resolve();
            await expect(settledWithin(legacyPrompt, WAIT_MS)).resolves.toMatchObject({stopReason: "end_turn"});
            expect(legacyUpdates.some(({update}) => update.sessionUpdate === "subagent_state_update" && update.state === "completed")).toBe(true);
            await vi.waitFor(() => expect(idleCount()).toBeGreaterThanOrEqual(2), {timeout: WAIT_MS});
            legacy.close();
            legacyConnection = undefined;
            await stopChild(legacyAdapter);
            legacyAdapter = undefined;

            const startPeerTurn = (text: string) => peer!.request<TurnStartResponse>("turn/start", {
                threadId: sessionId, input: [{type: "text", text}],
            });
            mock.setResponseHandler(() => textResponse("PEER_REPLY"));
            const idleBeforePeer = idleCount();
            const peerTurn = await startPeerTurn("PEER_PROMPT");
            await vi.waitFor(() => {
                expect(idleCount()).toBeGreaterThan(idleBeforePeer);
                expect(peer!.notifications.some(event => event.method === "turn/completed"
                    && event.params.threadId === sessionId && event.params.turn.id === peerTurn.turn.id)).toBe(true);
                expect(updates.filter(({sessionId: id, update}) => id === sessionId
                    && acp.SessionUpdate.isUserMessageChunk(update) && acp.ContentBlock.isText(update.content)
                    && update.content.text === "PEER_PROMPT")).toHaveLength(1);
                expect(updates.some(({sessionId: id, update}) => id === sessionId
                    && acp.SessionUpdate.isAgentMessageChunk(update) && acp.ContentBlock.isText(update.content)
                    && update.content.text === "PEER_REPLY")).toBe(true);
            }, {timeout: WAIT_MS});

            mock.setResponseHandler(async request => {
                if (!mock.promptRequests.includes(request)) return textResponse('{"title":"Shared fixture"}');
                await held;
                return textResponse("AFTER_DETACH");
            });
            const promptCount = mock.promptRequests.length;
            const heldTurn = await startPeerTurn("DETACH_PROMPT");
            await vi.waitFor(() => expect(mock.promptRequests).toHaveLength(promptCount + 1), {timeout: WAIT_MS});
            await connection.agent.request(acpMethods.session.close, {sessionId}, options());
            releaseHeldTurn();
            await vi.waitFor(() => {
                const completion = peer?.notifications.find(event => event.method === "turn/completed"
                    && event.params.threadId === sessionId && event.params.turn.id === heldTurn.turn.id);
                expect(completion?.params).toMatchObject({turn: {id: heldTurn.turn.id, status: "completed"}});
            }, {timeout: WAIT_MS});
            const items = await peer.request<ThreadItemsListResponse>("thread/items/list", {threadId: sessionId, limit: 50});
            const history = JSON.stringify(items.data);
            for (const text of ["IDE_PROMPT", "IDE_REPLY", "PEER_PROMPT", "PEER_REPLY", "DETACH_PROMPT", "AFTER_DETACH"]) {
                expect(history).toContain(text);
            }
            expect(history).not.toContain("IDLE_FOLLOW_UP");
            await connection.agent.request(acpMethods.session.resume, {sessionId, cwd}, options());
            expect(mock.unexpectedRequests).toBe(0);
        } catch (error) {
            if (error instanceof Error && diagnostics.length) error.message += `\n${diagnostics.join("").slice(-4_000)}`;
            throw error;
        } finally {
            releaseHeldTurn();
            heldLegacyChild.resolve();
            acpConnection?.close();
            legacyConnection?.close();
            peer?.ws.terminate();
            try { await Promise.all([stopChild(adapter), stopChild(legacyAdapter), stopChild(server), stopMock?.()]); }
            finally { await rm(root, {recursive: true, force: true}); }
        }
    });
});
