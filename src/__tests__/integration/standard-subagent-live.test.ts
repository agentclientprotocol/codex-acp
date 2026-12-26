import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {appendFileSync, mkdirSync, mkdtempSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {Readable, Writable} from "node:stream";
import {expect, it, vi} from "vitest";
import {AgentMode} from "../../AgentMode";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID} from "./integration-fixture";
import {functionCallResponse, startMockResponsesServer, textResponse} from "./mock-responses-server";

function sessionMessages(entries: Array<{sessionId: string; update: acp.SessionUpdate | acpV2.SessionUpdate}>) {
    const messages = new Map<string, (acp.SessionMessage | acpV2.SessionMessage) & {owner: string}>();
    for (const {sessionId: owner, update} of entries) {
        if (update.sessionUpdate !== "session_message" || typeof update.messageId !== "string") continue;
        const id = `${owner}/${update.messageId}`;
        if (update.recipientSessionId !== undefined) expect(messages.has(id)).toBe(false);
        messages.set(id, {...messages.get(id), owner, ...update, messageId: update.messageId});
    }
    return [...messages.values()];
}

describeIntegration("integration: live standard subagents", () => {
    it.each(([1, 2] as const).flatMap(version =>
        (["complete", "cancel", "child-cancel", "close", "terminal", "exchange", "rewind"] as const)
            .filter(ending => ending !== "rewind" || version === 2)
            .map(ending => ({version, ending})),
    ))("keeps live child delivery and ownership through ACP v$version reattachment ($ending)", async ({version, ending}) => {
        const mock = await startMockResponsesServer();
        let delegated = false;
        let waiting = false;
        let childRequested = false;
        let childEffort: string | undefined;
        let releaseChild!: () => void;
        const held = new Promise<void>(resolve => { releaseChild = resolve; });
        mock.setResponseHandler(async request => {
            const metadata = (request as {client_metadata?: Record<string, string>}).client_metadata?.["x-codex-turn-metadata"];
            const name = metadata ? (JSON.parse(metadata) as {agent_name?: string}).agent_name : undefined;
            if (!childRequested && name === "/root/worker") {
                childRequested = true;
                childEffort = (request as {reasoning?: {effort?: string}}).reasoning?.effort;
                await held;
                if (ending === "terminal") {
                    const script = "console.log('STREAM_BEFORE');const t=setInterval(()=>{if(require('fs').existsSync('release-child')){console.log('STREAM_AFTER');clearInterval(t)}},25)";
                    return functionCallResponse("worker-command", "exec_command", {
                        cmd: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`, yield_time_ms: 30_000,
                    });
                }
                return textResponse("CHILD_RESULT");
            }
            // The rewind needs a turn before the one that delegates: the first turn has no cursor.
            const delegates = ending !== "rewind" || JSON.stringify((request as {input?: unknown}).input).includes("Delegate once");
            if ((request as {model?: string}).model === INTEGRATION_MODEL_ID.model && !delegated && delegates) {
                delegated = true;
                return functionCallResponse("delegate-once", "spawn_agent", {
                    message: ending === "exchange" && version === 1 ? "opaque-test-body" : "Reply with CHILD_RESULT",
                    task_name: "worker", fork_turns: "none",
                }, "collaboration", ending === "exchange" && version === 2 ? [] : undefined);
            }
            if (ending === "exchange" && name !== "/root/worker" && mock.promptRequests.includes(request) && !waiting) {
                waiting = true;
                return functionCallResponse("wait-once", "wait_agent", {timeout_ms: 30_000}, "collaboration");
            }
            return textResponse("CHILD_RESULT");
        });
        const temporaryRoot = join(process.cwd(), "node_modules", ".cache", "codex-acp-tests");
        mkdirSync(temporaryRoot, {recursive: true});
        const root = mkdtempSync(join(temporaryRoot, "standard-live-"));
        const cwd = join(root, "workspace");
        const codexHome = join(root, "codex-home");
        mkdirSync(cwd);
        mkdirSync(codexHome);
        writeCodexHomeConfig(codexHome, {
            model: INTEGRATION_MODEL_ID.model, model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
            web_search: "disabled", model_provider: "integration",
            "model_providers.integration.name": "Local integration mock",
            "model_providers.integration.base_url": mock.baseUrl, "model_providers.integration.wire_api": "responses",
        });
        appendFileSync(join(codexHome, "config.toml"), "\nfeatures.multi_agent = true\nfeatures.multi_agent_v2 = true\n");
        const processHandle = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
            cwd: process.cwd(), env: {...process.env, CODEX_HOME: codexHome,
                // Only the fixed local fixture script bypasses host sandbox restrictions.
                ...(ending === "terminal" ? {INITIAL_AGENT_MODE: AgentMode.AgentFullAccess.id} : {})},
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        processHandle.stderr.on("data", chunk => { stderr += chunk.toString(); });
        const updates: Array<{sessionId: string; update: any}> = [];
        const stream = acp.ndJsonStream(Writable.toWeb(processHandle.stdin), Readable.toWeb(processHandle.stdout) as ReadableStream<Uint8Array>);
        const connection = version === 1
            ? acp.client().onNotification(acp.methods.client.session.update, ctx => { updates.push(ctx.params); }).connect(stream)
            : acpV2.client().onNotification(acpV2.methods.client.session.update, ctx => { updates.push(ctx.params); }).connect(stream);
        const context = connection.agent as {
            request(method: string, params: unknown, options: {cancellationSignal: AbortSignal}): Promise<any>;
            notify(method: string, params: unknown): Promise<void>;
        };
        const request = async (method: string, params: unknown) => {
            try { return await context.request(method, params, {cancellationSignal: AbortSignal.timeout(15_000)}); }
            catch (error) { if (error instanceof Error) error.message = `${method}: ${error.message}\n${stderr}`; throw error; }
        };
        try {
            const rewinds = ending === "rewind";
            await request("initialize", version === 1
                ? {protocolVersion: 1, clientCapabilities: {subagents: {}, session: {tokenUsage: {}}, auth: {_meta: {gateway: true}}}}
                : {protocolVersion: 2, info: {name: "standard-live-test", version: "1"},
                    capabilities: {auth: {_meta: {gateway: true}}, ...(rewinds && {session: {rewind: {}}})}});
            await request(version === 1 ? "authenticate" : "auth/login", {
                methodId: "gateway", _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}},
            });
            const {sessionId} = await request("session/new", {cwd, mcpServers: []});
            const rootIdles = () => updates.filter(entry => entry.sessionId === sessionId
                && entry.update.sessionUpdate === "state_update" && entry.update.state === "idle").length;
            if (rewinds) {
                await request("session/prompt", {sessionId, prompt: [{type: "text", text: "First turn"}]});
                // v2 answers the prompt when it is inserted.
                await vi.waitFor(() => expect(rootIdles(), stderr).toBe(1), {timeout: 15_000});
            }
            const prompt = request("session/prompt", {sessionId, prompt: [{type: "text", text: "Delegate once"}]});
            void prompt.catch(() => {});
            await vi.waitFor(() => {
                expect(childRequested, stderr).toBe(true);
                expect(updates.some(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "subagent_update")).toBe(true);
            }, {timeout: 15_000});
            const childId = updates.find(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "subagent_update")!.update.sessionId;
            if (ending === "exchange") {
                await vi.waitFor(() => expect(updates.some(entry => entry.update.title === "Wait for agent activity"), stderr).toBe(true));
                if (version === 2) {
                    const states = updates.filter(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "state_update");
                    expect(states).toContainEqual({sessionId, update: {sessionUpdate: "state_update", state: "running",
                        background: [{type: "subagent", sessionId: childId}]}});
                    expect(states.at(-1)?.update).toMatchObject({state: "running", background: []});
                }
                releaseChild();
                await prompt;
                await vi.waitFor(() => expect(updates.some(entry => entry.sessionId === sessionId
                    && entry.update.sessionUpdate === "agent_message_chunk" && entry.update.content.text === "CHILD_RESULT"), stderr).toBe(true),
                {timeout: 15_000});
                const live = sessionMessages(updates);
                expect(live).toHaveLength(3);
                const sent = live.find(m => m.owner === sessionId && m.recipientSessionId === childId)!;
                const received = live.find(m => m.owner === childId)!;
                expect(sent.senderSessionId).toBe(sessionId);
                expect(received).toMatchObject({senderSessionId: sessionId, recipientSessionId: childId, senderMessageId: sent.messageId});
                expect(sent.recipientMessageId).toBe(received.messageId);
                const task = version === 2 ? [{type: "text", text: "Reply with CHILD_RESULT"}] : undefined;
                expect(sent.content).toEqual(task);
                expect(received.content).toEqual(task);
                expect(live).toContainEqual(expect.objectContaining({owner: sessionId, senderSessionId: childId, recipientSessionId: sessionId,
                    content: [{type: "text", text: "CHILD_RESULT"}]}));
                expect(JSON.stringify(updates)).not.toContain("opaque-test-body");
                if (version === 2) await vi.waitFor(() => expect(rootIdles()).toBeGreaterThan(0));
                // Every mock call costs the same. Repeated totals from Codex must not duplicate calls.
                const calls = updates.filter(entry => entry.update.sessionUpdate === "token_usage");
                expect(calls.filter(entry => entry.sessionId === childId)).toHaveLength(1);
                expect(calls.filter(entry => entry.sessionId === sessionId)).toHaveLength(3);
                const checkReplay = async () => {
                    const boundary = updates.length;
                    await request(version === 1 ? "session/load" : "session/resume", {
                        sessionId, cwd, mcpServers: [], ...(version === 2 ? {replayFrom: {type: "start"}} : {}),
                    });
                    expect(sessionMessages(updates.slice(boundary))).toEqual(live);
                    expect(updates.slice(boundary).some(entry => entry.update.sessionUpdate === "token_usage")).toBe(false);
                };
                await checkReplay();
                await request("session/close", {sessionId});
                await checkReplay();
                return;
            }
            const associationState = (entry: typeof updates[number]) =>
                entry.sessionId === sessionId && entry.update.sessionUpdate === "subagent_update"
                && entry.update.sessionId === childId ? entry.update.state : undefined;
            const state = (entry: typeof updates[number]) => version === 1
                ? associationState(entry)
                : entry.sessionId === childId && entry.update.sessionUpdate === "state_update" ? entry.update : undefined;
            const configuration = (entry: typeof updates[number]) =>
                entry.sessionId === childId && entry.update.sessionUpdate === "config_option_update";
            const effortReported = (entries: typeof updates) => entries.some(entry => configuration(entry)
                && entry.update.configOptions.some((option: {category?: string; currentValue: string; options: Array<{value: string}>}) =>
                    option.category === "thought_level" && option.currentValue === childEffort
                    && option.options.length === 1 && option.options[0]?.value === childEffort));
            const cancelGranted = (entries: typeof updates) => entries.some(entry =>
                entry.update.sessionUpdate === "subagent_update" && entry.update.sessionId === childId
                && entry.update.capabilities?.cancel != null);
            const directoryReported = (entries: typeof updates) => entries.some(entry =>
                entry.sessionId === sessionId && entry.update.sessionUpdate === "subagent_update"
                && entry.update.sessionId === childId && entry.update.cwd === cwd);
            await vi.waitFor(() => expect(updates.some(entry => state(entry)?.state === "running")).toBe(true));
            await vi.waitFor(() => expect(updates.some(configuration)).toBe(true));
            await vi.waitFor(() => expect(directoryReported(updates)).toBe(true));
            await vi.waitFor(() => expect(cancelGranted(updates)).toBe(true));
            expect(childEffort).toBeDefined();
            await vi.waitFor(() => expect(effortReported(updates)).toBe(true));
            await prompt;
            if (rewinds) {
                // The parent's turn has ended, and the child still waits for its model: it runs in the background.
                await vi.waitFor(() => expect(rootIdles(), stderr).toBe(2), {timeout: 15_000});
                const cursor = updates.find(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "cursor_update"
                    && entry.update.capabilities?.rewind != null)!.update;
                const boundary = updates.length;
                await request("session/rewind", {sessionId, cursorId: cursor.cursorId});
                const since = updates.slice(boundary);
                const cancelled = since.findIndex(entry => state(entry)?.state === "idle" && state(entry)?.stopReason === "cancelled");
                expect(cancelled, stderr).toBeGreaterThanOrEqual(0);
                expect(since.findIndex(entry => entry.update.sessionUpdate === "session_rewound")).toBeGreaterThan(cancelled);
                const idles = rootIdles();
                // The cut removed the turn that delegated.
                await request("session/prompt", {sessionId, prompt: [{type: "text", text: "After the rewind"}]});
                const sent = () => mock.requests.map(modelRequest => JSON.stringify(modelRequest))
                    .find(modelRequest => modelRequest.includes("After the rewind"));
                await vi.waitFor(() => expect(sent(), stderr).toBeDefined(), {timeout: 15_000});
                expect(sent()).toContain("First turn");
                expect(sent()).not.toContain("Delegate once");
                // Nor does a replay bring back the child that the turn started.
                await vi.waitFor(() => expect(rootIdles(), stderr).toBeGreaterThan(idles), {timeout: 15_000});
                const replayStart = updates.length;
                await request("session/resume", {sessionId, cwd, mcpServers: [], replayFrom: {type: "start"}});
                await request("session/list", {});
                const replay = JSON.stringify(updates.slice(replayStart));
                expect(replay).toContain("After the rewind");
                expect(replay).not.toContain(childId);
                return;
            }
            const load = (id: string) => request(version === 1 ? "session/load" : "session/resume", {
                sessionId: id, cwd, mcpServers: [], ...(version === 2 ? {replayFrom: {type: "start"}} : {}),
            });
            const before = updates.length;
            await load(sessionId);
            await vi.waitFor(() => expect(updates.slice(before).some(entry => state(entry)?.state === "running")).toBe(true));
            await vi.waitFor(() => expect(updates.slice(before).some(configuration)).toBe(true));
            await vi.waitFor(() => expect(effortReported(updates.slice(before))).toBe(true));
            await vi.waitFor(() => expect(directoryReported(updates.slice(before))).toBe(true));
            await vi.waitFor(() => expect(cancelGranted(updates.slice(before))).toBe(true));
            if (ending === "complete") {
                const fork = await request("session/fork", {sessionId, cwd, mcpServers: []});
                await load(fork.sessionId);
                const copied = updates.filter(entry => entry.sessionId === fork.sessionId && entry.update.sessionUpdate === "subagent_update");
                expect(copied.length).toBeGreaterThan(0);
                expect(copied.every(entry => entry.update.sessionId !== childId)).toBe(true);
                await request("session/close", {sessionId: fork.sessionId});
            } else if (ending === "terminal") {
                releaseChild();
                await vi.waitFor(() => expect(updates.some(entry => entry.sessionId === childId && (version === 2
                    ? entry.update.sessionUpdate === "terminal_update" && typeof entry.update.command === "string"
                    : entry.update._meta?.terminal_info)), stderr).toBe(true), {timeout: 15_000});
                if (version === 2) {
                    // This command is still waiting on the release file inside its initial tool call.
                    await request("session/resume", {sessionId, cwd});
                    const latest = updates.filter(entry => entry.sessionId === childId && entry.update.sessionUpdate === "state_update").at(-1);
                    expect(latest?.update).toMatchObject({state: "running", background: []});
                }
                await request("session/prompt", {sessionId, prompt: [{type: "text", text: "Continue independently"}]});
                const terminalStart = updates.length;
                writeFileSync(join(cwd, "release-child"), "");
                await vi.waitFor(() => {
                    const newer = updates.slice(terminalStart).filter(entry => entry.sessionId === childId);
                    expect(newer.some(entry => version === 2
                        ? entry.update.sessionUpdate === "terminal_output_chunk" && Buffer.from(entry.update.data, "base64").toString().includes("STREAM_AFTER")
                        : entry.update._meta?.terminal_output?.data?.includes("STREAM_AFTER")
                            || entry.update._meta?.terminal_output_delta?.data?.includes("STREAM_AFTER"))).toBe(true);
                    expect(newer.some(entry => version === 2
                        ? entry.update.sessionUpdate === "terminal_update" && entry.update.exitStatus?.exitCode === 0
                        : entry.update._meta?.terminal_exit?.exit_code === 0)).toBe(true);
                }, {timeout: 15_000});
            } else if (ending === "child-cancel") {
                const boundary = updates.length;
                await context.notify("session/cancel", {sessionId: childId});
                await vi.waitFor(() => expect(updates.slice(boundary).some(entry =>
                    state(entry)?.state === "idle" && state(entry)?.stopReason === "cancelled"), stderr).toBe(true), {timeout: 15_000});
                await request("session/prompt", {sessionId, prompt: [{type: "text", text: "Continue independently"}]});
            } else if (ending === "cancel" && version === 2) {
                // The child is still independent after its parent finishes the turn.
                await vi.waitFor(() => expect(updates.some(entry => entry.sessionId === sessionId
                    && entry.update.sessionUpdate === "state_update" && entry.update.state === "idle"
                    && entry.update.background?.some((item: {type: string; sessionId?: string}) =>
                        item.type === "subagent" && item.sessionId === childId)), stderr).toBe(true), {timeout: 15_000});
                const boundary = updates.length;
                await context.notify("session/cancel", {sessionId});
                await request("session/list", {});
                releaseChild();
                await vi.waitFor(() => expect(updates.slice(boundary).some(entry =>
                    state(entry)?.state === "idle" && state(entry)?.stopReason === "end_turn"), stderr).toBe(true), {timeout: 15_000});
                expect(updates.slice(boundary).some(entry => state(entry)?.stopReason === "cancelled")).toBe(false);
            } else {
                const boundary = updates.length;
                if (ending === "cancel") await context.notify("session/cancel", {sessionId});
                else await request("session/close", {sessionId});
                await vi.waitFor(() => expect(updates.slice(boundary).some(entry => {
                    const current = state(entry);
                    return ending === "close" ? current?.state === "unknown"
                        : current?.state === "idle" && current.stopReason === "cancelled";
                }), stderr).toBe(true), {timeout: 15_000});
            }
            releaseChild();
            if (ending === "complete" || ending === "terminal") await vi.waitFor(() => {
                const announcement = updates.findIndex(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "subagent_update");
                const message = updates.findIndex(entry => entry.sessionId === childId
                    && entry.update.sessionUpdate === "agent_message_chunk" && entry.update.content.text.includes("CHILD_RESULT"));
                expect(message, stderr).toBeGreaterThan(announcement);
                expect(updates.some(entry => state(entry)?.state === "idle")).toBe(true);
            }, {timeout: 15_000});
            if (ending === "complete" || ending === "terminal") {
                // A cold attachment has no cached live ending to mistake for a replayed outcome.
                if (ending === "complete") await request("session/close", {sessionId});
                const replayStart = updates.length;
                await load(sessionId);
                await vi.waitFor(() => expect(updates.slice(replayStart).some(entry => entry.sessionId === childId
                    && entry.update.sessionUpdate === "agent_message_chunk"
                    && entry.update.content.text.includes("CHILD_RESULT")), stderr).toBe(true));
                await vi.waitFor(() => {
                    const replay = updates.slice(replayStart);
                    const outcome = replay.findIndex(entry =>
                        associationState(entry)?.state === "idle" && associationState(entry)?.stopReason === "end_turn");
                    expect(outcome, stderr).toBeGreaterThanOrEqual(0);
                    if (version === 2) {
                        const boundary = replay.findIndex(entry => entry.sessionId === sessionId && entry.update.sessionUpdate === "replay_complete");
                        expect(boundary).toBeGreaterThan(outcome);
                        expect(replay.some(entry => state(entry)?.stopReason === "end_turn")).toBe(false);
                    }
                });
            }
            if (ending === "child-cancel") {
                const received = updates.find(entry => entry.sessionId === childId && entry.update.sessionUpdate === "session_message"
                    && entry.update.recipientSessionId === childId);
                expect(received?.update.senderSessionId).toBe(sessionId);
                await request("session/close", {sessionId});
                const replayStart = updates.length;
                await load(sessionId);
                expect(sessionMessages(updates.slice(replayStart))).toContainEqual(expect.objectContaining({
                    owner: childId, senderSessionId: sessionId, recipientSessionId: childId, messageId: received!.update.messageId,
                }));
            }
            expect(updates.some(entry => ["subagent_spawned", "subagent_state_update", "_subagent_update"].includes(entry.update.sessionUpdate))).toBe(false);
            expect(mock.unexpectedRequests).toBe(0);
        } finally {
            writeFileSync(join(cwd, "release-child"), "");
            releaseChild();
            connection.close();
            processHandle.kill("SIGTERM");
            if (processHandle.exitCode === null) await once(processHandle, "exit");
            await mock.close();
            await removeDirectoryWithRetry(root);
        }
    });
});
