import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {appendFileSync, mkdirSync, mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable, Writable} from "node:stream";
import {fileURLToPath} from "node:url";
import {expect, it, vi} from "vitest";
import {createAcpAgentRouter} from "../../AcpAgentRouter";
import {AgentMode} from "../../AgentMode";
import {CodexAcpClient} from "../../CodexAcpClient";
import {CodexAcpServer} from "../../CodexAcpServer";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {startCodexConnection} from "../../CodexJsonRpcConnection";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID} from "./integration-fixture";
import {startHttpMcpServer} from "../mock-http-mcp-server";
import {functionCallResponse, startMockResponsesServer, textResponse} from "./mock-responses-server";

async function connectClient(
    version: 1 | 2, stream: acp.Stream, provider: acp.McpOverAcpProvider, capabilities: Record<string, unknown> = {},
) {
    const {agent} = version === 1
        ? acp.client().onRequest(acp.methods.client.mcp.message, provider.handleRequest).connect(stream)
        : acpV2.client().onRequest(acpV2.methods.client.mcp.message, provider.handleRequest).connect(stream);
    const rpc: {request(method: string, params: unknown, options: acp.SendRequestOptions): Promise<unknown>} = agent;
    const request = (method: string, params: unknown) =>
        rpc.request(method, params, {cancellationSignal: AbortSignal.timeout(20_000)});
    await request("initialize", version === 1 ? {protocolVersion: 1, clientCapabilities: capabilities}
        : {protocolVersion: 2, info: {name: "test", version: "1"}, capabilities});
    return {agent, request};
}

/** Passes the adapter's output on, and gives `observe` each JSON-RPC message in it, in the order the adapter wrote them. */
function observed(output: ReadableStream<Uint8Array>, observe: (message: any) => void): ReadableStream<Uint8Array> {
    const decoder = new TextDecoder();
    let unfinished = "";
    return output.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            const lines = (unfinished + decoder.decode(chunk, {stream: true})).split("\n");
            unfinished = lines.pop()!;
            for (const line of lines) if (line.trim()) observe(JSON.parse(line));
            controller.enqueue(chunk);
        },
    }));
}

const progress = {progressToken: "missing-tool", progress: 1};
const error = {code: -32000, message: "Unknown tool", data: null};
const cache = {ttlMs: 0, cacheScope: "private"};

async function serve(request: acp.McpOperationContext): Promise<acp.McpOutcome> {
    switch (request.method) {
        case "server/discover":
            return {result: {
                resultType: "complete", supportedVersions: [acp.MCP_PROTOCOL_VERSION], capabilities: {tools: {}},
                _meta: {"io.modelcontextprotocol/serverInfo": {name: "test", version: "1"}}, ...cache,
            }};
        case "tools/list":
            return {result: {resultType: "complete", tools: [{name: "echo", inputSchema: {type: "object"}}], ...cache}};
        case "tools/call":
            if (request.params?.["name"] === "echo") {
                return {result: {resultType: "complete", content: [{type: "text", text: "hello from ACP"}]}};
            }
            await request.notify("notifications/progress", progress);
            return {error};
        default:
            throw new acp.McpProtocolError(-32601, `Unknown method: ${request.method}`);
    }
}

/** Inspect the HTTP stream directly: the app-server tool-call response contains only its final result. */
async function callMissingTool(http: acp.McpServerHttp) {
    const response = await fetch(http.url, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
        headers: {
            ...Object.fromEntries(http.headers.map(h => [h.name, h.value])),
            "Content-Type": "application/json", Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": acp.MCP_PROTOCOL_VERSION, "MCP-Method": "tools/call", "MCP-Name": "missing",
        },
        body: JSON.stringify({jsonrpc: "2.0", id: 7, method: "tools/call",
            params: acp.withMcpRequestMeta({name: "missing", _meta: {progressToken: progress.progressToken}})}),
    });
    const type = response.headers.get("content-type");
    if (type?.includes("application/json")) return [await response.json()];
    expect(type).toContain("text/event-stream");
    const data = (await response.text()).split("\n").filter(line => line.startsWith("data:"));
    return data.map(line => JSON.parse(line.slice(5)));
}

// Drive the bundled Codex MCP client directly, with a local model for persisting the session.
describeIntegration("integration: MCP-over-ACP", () => {
    it.each([1, 2] as const)("calls and replaces an ACP v%i client tool alongside legacy HTTP and stdio servers", async version => {
        const cwd = mkdtempSync(join(tmpdir(), "codex-acp-mcp-"));
        const mock = await startMockResponsesServer();
        writeCodexHomeConfig(cwd, {
            model: INTEGRATION_MODEL_ID.model, model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
            model_provider: "offline",
            "model_providers.offline.name": "Offline test",
            "model_providers.offline.base_url": mock.baseUrl,
            "model_providers.offline.wire_api": "responses",
        });
        const legacy = await startHttpMcpServer();
        const overrides = {mcp_servers: {legacy_stdio: {
            command: process.execPath, args: [fileURLToPath(import.meta.resolve("mcp-hello-world/build/stdio.js"))],
        }}};
        const codex = startCodexConnection(process.env["CODEX_PATH"], {...process.env, CODEX_HOME: cwd});
        const exited = once(codex.process, "exit");
        const appServer = new CodexAppServerClient(codex.connection);
        const incoming = new TransformStream<Uint8Array, Uint8Array>();
        const outgoing = new TransformStream<Uint8Array, Uint8Array>();
        let endpoint!: acp.McpServerHttp;
        const router = createAcpAgentRouter((connection, toHttp) => {
            const client = new CodexAcpClient(appServer, overrides, undefined, async server => {
                const http = await toHttp(server);
                endpoint = http;
                return http;
            });
            return new CodexAcpServer(connection, client);
        });
        const outerErrors: number[] = [];
        const routed = router.connect(acp.ndJsonStream(outgoing.writable, observed(incoming.readable, message => {
            if (message.error) outerErrors.push(message.error.code);
        })));
        const stream = acp.ndJsonStream(incoming.writable, outgoing.readable);
        const provider = new acp.McpOverAcpProvider();
        const requests: acp.McpOperationContext[] = [];
        try {
            if (version === 1) {
                // Retry at v1 on the same stream after the agent selects v2.
                const writer = stream.writable.getWriter();
                const reader = stream.readable.getReader();
                try {
                    await writer.write({jsonrpc: "2.0", id: "negotiate", method: "initialize", params: {
                        protocolVersion: 3, info: {name: "test", version: "1"},
                    }});
                    expect((await reader.read()).value).toMatchObject({id: "negotiate", result: {protocolVersion: 2}});
                } finally {
                    reader.releaseLock();
                    writer.releaseLock();
                }
            }
            const {agent, request} = await connectClient(version, stream, provider);
            const registration = provider.registerServer(agent, {name: "client tools", handler: request => {
                requests.push(request);
                return serve(request);
            }});
            const {declaration} = registration;
            const http = {type: "http" as const, name: "legacy_http", url: legacy.url, headers: []};
            const session = await agent.buildSession(cwd)
                .withMcpServer(declaration)
                .withMcpServer(http)
                .start();
            const names = ["client_tools", "legacy_http", "legacy_stdio"];
            const startup = await appServer.mcpStartup.await(names, 0, {
                threadId: session.sessionId, signal: AbortSignal.timeout(10000),
            });
            expect(startup.ready).toEqual(names);
            expect(legacy.methods).toContain("initialize");
            const call = () => codex.connection.sendRequest("mcpServer/tool/call", {
                threadId: session.sessionId, server: "client_tools", tool: "echo", arguments: {message: "hello"},
            });
            expect(await call()).toMatchObject({content: [{type: "text", text: "hello from ACP"}]});
            expect(requests[0]?.method).toBe("server/discover");
            expect(requests.map(r => r.method)).toContain("tools/list");
            // A call through the app-server API is no tool call of the session. Codex names only its thread.
            expect(requests.filter(r => r.method === "tools/call")).toMatchObject([{
                serverId: declaration.serverId, sessionId: session.sessionId, params: {name: "echo", arguments: {message: "hello"}},
            }]);
            expect(requests.some(r => r.toolCallId !== undefined)).toBe(false);
            expect(requests.every(r => r.protocolVersion === acp.MCP_PROTOCOL_VERSION)).toBe(true);
            expect(new Set(requests.map(r => r.requestId)).size).toBe(requests.length);

            const {sessionId} = session;
            const resume = (mcpServers: acp.McpServer[]) => request("session/resume", {
                sessionId, cwd, mcpServers, _meta: {mcpStartupAwaitTimeoutMs: 10_000},
            });
            // Before the first user message Codex has no saved thread to reopen.
            await expect(resume([])).rejects.toMatchObject({code: -32602, message: expect.stringContaining("mcpServers")});
            mock.enqueue(textResponse("OK"));
            await session.prompt("Persist this session");
            if ("readTextUntilIdle" in session) await session.readTextUntilIdle();
            requests.length = 0;
            await resume([declaration, http]);
            expect(requests.map(r => r.method)).toContain("tools/list");

            const replacement = provider.registerServer(agent, {name: declaration.name, handler: serve});
            await resume([replacement.declaration]);
            await registration.dispose();
            expect(await call()).toMatchObject({content: [{type: "text", text: "hello from ACP"}]});
            await request(version === 1 ? "session/load" : "session/resume", {
                sessionId, cwd, ...(version === 1 ? {mcpServers: []} : {replayFrom: {type: "start"}}),
            });
            const status = await appServer.listMcpServerStatus({threadId: sessionId});
            expect(status.data.map(server => server.name)).toEqual(["legacy_stdio"]);
            await request("session/close", {sessionId});
            expect((await fetch(endpoint.url)).status).toBe(401);
            expect(await callMissingTool(endpoint)).toEqual([
                {jsonrpc: "2.0", method: "notifications/progress", params: progress},
                {jsonrpc: "2.0", id: 7, error},
            ]);
            expect(outerErrors).toEqual([]);
            await replacement.dispose();
            expect(await callMissingTool(endpoint)).toMatchObject([{id: 7, error: {code: -33001}}]);
            expect(outerErrors).toEqual([-32002]);
        } finally {
            await incoming.writable.close();
            await routed.closed;
            await outgoing.writable.close();
            codex.process.stdin.end();
            await exited;
            await mock.close();
            legacy.server.closeAllConnections();
            await new Promise<void>(done => legacy.server.close(() => done()));
            removeDirectoryWithRetry(cwd);
        }
        await expect(fetch(endpoint.url)).rejects.toThrow();
    });

    // The mock model makes the root agent call the client's tool, then a subagent call it.
    it.each([
        {version: 1, childSessions: "standard"},
        {version: 2, childSessions: "standard"},
        {version: 1, childSessions: "air"},
        {version: 1, childSessions: "none"},
    ] as const)("names the session and tool call of a tool call (ACP v$version, child sessions: $childSessions)", async ({version, childSessions}) => {
        const mock = await startMockResponsesServer();
        const scripts = {root: 0, worker: 0};
        mock.setResponseHandler(async request => {
            // Title generation can run between the root agent's tool calls.
            if (!mock.promptRequests.includes(request)) return textResponse('{"title":"MCP tool calls"}');
            const metadata = (request as {client_metadata?: Record<string, string>}).client_metadata?.["x-codex-turn-metadata"];
            const agentName = metadata ? (JSON.parse(metadata) as {agent_name?: string}).agent_name : undefined;
            if (agentName === "/root/worker") {
                return scripts.worker++ === 0
                    ? functionCallResponse("child-echo", "echo", {message: "from child"}, "mcp__client_tools")
                    : textResponse("CHILD_DONE");
            }
            switch (scripts.root++) {
                case 0: return functionCallResponse("root-echo", "echo", {message: "from root"}, "mcp__client_tools");
                case 1: return functionCallResponse("delegate-once", "spawn_agent", {
                    message: "Call echo", task_name: "worker", fork_turns: "none",
                }, "collaboration");
                default: return textResponse("ROOT_DONE");
            }
        });
        const temporaryRoot = join(process.cwd(), "node_modules", ".cache", "codex-acp-tests");
        mkdirSync(temporaryRoot, {recursive: true});
        const root = mkdtempSync(join(temporaryRoot, "mcp-attribution-"));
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
        // Full access, so that Codex does not ask before it calls the tool.
        const adapter = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
            cwd: process.cwd(), env: {...process.env, CODEX_HOME: codexHome, INITIAL_AGENT_MODE: AgentMode.AgentFullAccess.id},
            stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        adapter.stderr.on("data", chunk => { stderr += chunk.toString(); });
        const provider = new acp.McpOverAcpProvider();
        // The child sessions and tool calls that the adapter had told the client about when it wrote each request.
        const announced = new Set<string>();
        const reported = new Set<string>();
        const requests: Array<Record<string, unknown>> = [];
        const output = observed(Readable.toWeb(adapter.stdout) as ReadableStream<Uint8Array>, ({id, method, params}) => {
            if (method === "session/update") {
                const {sessionId, update} = params;
                if (update.sessionUpdate === "subagent_update") announced.add(update.sessionId);
                if (update.sessionUpdate === "subagent_spawned") announced.add(update.subagentSessionId);
                if (update.toolCallId) reported.add(`${sessionId} ${update.toolCallId}`);
            } else if (method === "mcp/message" && id !== undefined) {
                const {sessionId, toolCallId} = params;
                requests.push({
                    method: params.method, sessionId, toolCallId,
                    ...(params.method === "tools/call" ? {
                        message: params.params.arguments.message,
                        toolCallReported: reported.has(`${sessionId} ${toolCallId}`),
                        childAnnounced: announced.has(sessionId),
                    } : {}),
                });
            }
        });
        try {
            const {agent, request} = await connectClient(version, acp.ndJsonStream(Writable.toWeb(adapter.stdin), output), provider, {
                auth: {_meta: {gateway: true}},
                ...(version === 1 && childSessions === "standard" ? {subagents: {}} : {}),
                ...(childSessions === "air" ? {_meta: {jetbrains: {air: {version: 1, capabilities: ["nativeSubagentSessions"]}}}} : {}),
            });
            await request(version === 1 ? "authenticate" : "auth/login", {
                methodId: "gateway", _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}},
            });
            const {declaration} = provider.registerServer(agent, {name: "client tools", handler: serve});
            const {sessionId} = await agent.buildSession(cwd).withMcpServer(declaration).start();
            await request("session/prompt", {sessionId, prompt: [{type: "text", text: "Call echo, then delegate"}]});
            await vi.waitFor(() => expect(requests.filter(r => r["method"] === "tools/call"), stderr).toHaveLength(2), {timeout: 15_000});

            const calls = requests.filter(r => r["method"] === "tools/call");
            const fromRoot = {method: "tools/call", message: "from root", sessionId, toolCallId: "root-echo",
                toolCallReported: true, childAnnounced: false};
            if (childSessions !== "none") {
                expect(calls).toEqual([fromRoot, {method: "tools/call", message: "from child",
                    sessionId: expect.any(String), toolCallId: "child-echo",
                    toolCallReported: true, childAnnounced: true}]);
            } else {
                // The client has no session for the subagent and no report of its tool call.
                expect(calls).toEqual([fromRoot, {method: "tools/call", message: "from child",
                    sessionId, toolCallId: undefined, toolCallReported: false, childAnnounced: false}]);
            }
            // Discovery and listing are not part of a tool call. Codex does not say which thread sent them.
            const others = requests.filter(r => r["method"] !== "tools/call");
            expect(others.map(r => r["method"])).toEqual(expect.arrayContaining(["server/discover", "tools/list"]));
            expect(others.every(r => r["sessionId"] === undefined && r["toolCallId"] === undefined)).toBe(true);
        } finally {
            adapter.kill();
            await mock.close();
            removeDirectoryWithRetry(root);
        }
    });
});
