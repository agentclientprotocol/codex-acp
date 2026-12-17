import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {once} from "node:events";
import {mkdtempSync} from "node:fs";
import {createConnection} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it, vi} from "vitest";
import {createAcpAgentRouter} from "../../AcpAgentRouter";
import {CodexAcpClient} from "../../CodexAcpClient";
import {CodexAcpServer} from "../../CodexAcpServer";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {startCodexConnection} from "../../CodexJsonRpcConnection";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration} from "./integration-fixture";

async function listenerIsReady(port: number): Promise<boolean> {
    return new Promise(resolve => {
        const socket = createConnection({host: "127.0.0.1", port});
        const finish = (ready: boolean) => { socket.destroy(); resolve(ready); };
        socket.once("connect", () => finish(true));
        socket.once("error", () => finish(false));
        socket.setTimeout(1000, () => finish(false));
    });
}

describeIntegration("integration: remote browser authentication", () => {
    it.each([1, 2] as const)("delegates a live Codex callback and releases it after decline (ACP v%i)", async version => {
        const codexHome = mkdtempSync(join(tmpdir(), "codex-acp-browser-auth-"));
        writeCodexHomeConfig(codexHome, {cli_auth_credentials_store: "file"});
        const env: NodeJS.ProcessEnv = {...process.env, CODEX_HOME: codexHome};
        delete env["CODEX_API_KEY"];
        delete env["OPENAI_API_KEY"];
        const codex = startCodexConnection(undefined, env);
        const exited = once(codex.process, "exit");
        const appServer = new CodexAppServerClient(codex.connection);
        const incoming = new TransformStream<Uint8Array, Uint8Array>();
        const outgoing = new TransformStream<Uint8Array, Uint8Array>();
        const router = createAcpAgentRouter(connection => new CodexAcpServer(connection, new CodexAcpClient(appServer)));
        const routed = router.connect(acp.ndJsonStream(outgoing.writable, incoming.readable));
        const stream = acp.ndJsonStream(incoming.writable, outgoing.readable);
        const capabilities = {elicitation: {url: {}}, _meta: {"user-colocated": false, "loopback-ports": true}};
        let callbackPort: number | undefined;
        let readyAtElicitation = false;
        let requestId: acp.JsonRpcId | undefined;
        const elicit = async (request: acp.CreateElicitationRequest): Promise<{action: "decline"}> => {
            if (!acp.CreateElicitationRequest.isUrl(request) || !("requestId" in request)) throw new Error("Expected a request-scoped URL");
            requestId = request.requestId;
            const callback = new URL(new URL(request.url).searchParams.get("redirect_uri")!);
            callbackPort = Number(callback.port);
            expect(request._meta?.["loopback-ports"]).toEqual([callbackPort]);
            readyAtElicitation = await listenerIsReady(callbackPort);
            return {action: "decline"};
        };
        try {
            if (version === 1) {
                const {agent} = acp.client().onRequest(acp.methods.client.elicitation.create, ctx => elicit(ctx.params)).connect(stream);
                await agent.request(acp.methods.agent.initialize, {protocolVersion: 1, clientCapabilities: capabilities});
                await expect(agent.request(acp.methods.agent.authenticate, {methodId: "chat-gpt"}))
                    .rejects.toMatchObject({code: -32000});
            } else {
                const {agent} = acpV2.client().onRequest(acpV2.methods.client.elicitation.create, ctx => elicit(ctx.params)).connect(stream);
                await agent.request(acpV2.methods.agent.initialize, {
                    protocolVersion: 2, info: {name: "test", version: "1"}, capabilities,
                });
                await expect(agent.request(acpV2.methods.agent.auth.login, {methodId: "chat-gpt"}))
                    .rejects.toMatchObject({code: -32000});
            }
            expect(requestId).toBeDefined();
            expect(readyAtElicitation).toBe(true);
            await vi.waitFor(async () => expect(await listenerIsReady(callbackPort!)).toBe(false), {timeout: 5000});
        } finally {
            await incoming.writable.close();
            await routed.closed;
            await outgoing.writable.close();
            codex.process.stdin.end();
            await exited;
            removeDirectoryWithRetry(codexHome);
        }
    });
});
