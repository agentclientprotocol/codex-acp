import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {spawn, type ChildProcess} from "node:child_process";
import {once} from "node:events";
import {mkdirSync, mkdtempSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {Readable, Writable} from "node:stream";
import {expect, it, vi} from "vitest";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration, INTEGRATION_MODEL_ID} from "./integration-fixture";
import {startMockResponsesServer, textResponse, type MockResponsesServer} from "./mock-responses-server";
import {findPromptRequest} from "./model-request";

const SKILLS = ["view-skill-a", "view-skill-b"];

function writeSkill(directory: string, name: string): void {
    const skill = join(directory, ".agents", "skills", name);
    mkdirSync(skill, {recursive: true});
    // Codex cuts the body of some skills to 8,000 bytes. The end of the body shows whether a turn gets all of it.
    const filler = `Instructions of ${name}.\n`.repeat(500);
    writeFileSync(join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: Marker skill ${name}.\n---\n${filler}End of ${name}.\n`);
}

/** Starts codex-acp, which starts its own `codex app-server`, and signs it in to the mock model provider. */
async function startAdapter(version: 1 | 2, codexHome: string, mock: MockResponsesServer) {
    const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: process.cwd(), env: {...process.env, CODEX_HOME: codexHome}, stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk.toString(); });
    const updates: Array<{sessionId: string; update: any}> = [];
    const stream = acp.ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>);
    const connection = version === 1
        ? acp.client().onNotification(acp.methods.client.session.update, ctx => { updates.push(ctx.params); }).connect(stream)
        : acpV2.client().onNotification(acpV2.methods.client.session.update, ctx => { updates.push(ctx.params); }).connect(stream);
    // The untyped request overload is shared by both protocol contexts.
    const context = connection.agent as {
        request(method: string, params: unknown, options: {cancellationSignal: AbortSignal}): Promise<unknown>;
    };
    const request = async (method: string, params: unknown): Promise<any> => {
        try {
            return await context.request(method, params, {cancellationSignal: AbortSignal.timeout(15_000)});
        } catch (error) {
            if (error instanceof Error) error.message = `${method} ${JSON.stringify(params)}: ${error.message}\n${stderr}`;
            throw error;
        }
    };
    await request("initialize", version === 1
        ? {protocolVersion: 1, clientInfo: {name: "skill-roots-test", version: "1"}, clientCapabilities: {auth: {_meta: {gateway: true}}}}
        : {protocolVersion: 2, info: {name: "skill-roots-test", version: "1"}, capabilities: {auth: {_meta: {gateway: true}}}});
    await request(version === 1 ? "authenticate" : "auth/login", {methodId: "gateway", _meta: {gateway: {baseUrl: mock.baseUrl, headers: {}}}});

    /** Sends a prompt and returns what it made the agent show and, unless it is a local command, send to the model. */
    async function prompt(sessionId: string, text: string): Promise<{shown: string; modelRequest: string | null}> {
        const before = mock.requests.length;
        const updateStart = updates.length;
        if (!text.startsWith("/")) mock.enqueue(textResponse("Done"));
        const response = await request("session/prompt", {sessionId, prompt: [{type: "text", text}]});
        if (version === 2) {
            await vi.waitFor(() => {
                const completed = updates.slice(updateStart).find(entry => entry.sessionId === sessionId
                    && entry.update.sessionUpdate === "state_update" && entry.update.state === "idle"
                    && entry.update.stopReason !== undefined);
                expect(completed?.update.stopReason, stderr).toBe("end_turn");
            }, {timeout: 10_000});
        } else {
            expect(response.stopReason, stderr).toBe("end_turn");
        }
        const shown = JSON.stringify(updates.slice(updateStart).filter(entry => entry.sessionId === sessionId));
        const modelRequest = text.startsWith("/") ? null : findPromptRequest(mock.requests.slice(before), text);
        if (!text.startsWith("/")) expect(modelRequest, `No model request contained the user message: ${text}`).toBeDefined();
        return {shown, modelRequest: modelRequest === null ? null : JSON.stringify(modelRequest)};
    }

    return {
        request,
        prompt,
        async stop() {
            child.kill();
            if (child.exitCode === null) await once(child, "exit");
        },
    };
}

const skillsIn = (text: string | null) => SKILLS.filter(skill => text?.includes(skill));

describeIntegration("integration: skills of additional directories", () => {
    it.each([1, 2] as const)("keeps the skills of each session to its own directories through ACP v%s", async (version) => {
        const mock = await startMockResponsesServer();
        const temporaryRoot = join(process.cwd(), "node_modules", ".cache", "codex-acp-tests");
        mkdirSync(temporaryRoot, {recursive: true});
        const root = mkdtempSync(join(temporaryRoot, "skill-roots-"));
        const codexHome = join(root, "codex-home");
        const [cwdA, cwdB, viewA, viewB] = [join(root, "cwd-a"), join(root, "cwd-b"), join(root, "view-a"), join(root, "view-b")] as const;
        for (const directory of [codexHome, cwdA, cwdB]) mkdirSync(directory, {recursive: true});
        writeSkill(viewA, "view-skill-a");
        writeSkill(viewB, "view-skill-b");
        writeCodexHomeConfig(codexHome, {
            model: INTEGRATION_MODEL_ID.model,
            model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
            web_search: "disabled",
            model_provider: "integration",
            "model_providers.integration.name": "Local integration mock",
            "model_providers.integration.base_url": mock.baseUrl,
            "model_providers.integration.wire_api": "responses",
        });
        let adapter = await startAdapter(version, codexHome, mock);
        try {
            const {sessionId: a} = await adapter.request("session/new", {cwd: cwdA, additionalDirectories: [viewA], mcpServers: []});
            const {sessionId: b} = await adapter.request("session/new", {cwd: cwdB, additionalDirectories: [viewB], mcpServers: []});
            // Both sessions start their turns together, as the skill roots of one process used to mix them.
            const [turnA, turnB] = await Promise.all([adapter.prompt(a, "Turn of A"), adapter.prompt(b, "Turn of B")]);
            expect(skillsIn(turnA.modelRequest)).toEqual(["view-skill-a"]);
            expect(skillsIn(turnB.modelRequest)).toEqual(["view-skill-b"]);
            const mention = await adapter.prompt(a, "$view-skill-a use it");
            expect(mention.modelRequest).toContain("End of view-skill-a.");
            expect(mention.modelRequest).not.toContain("exceeded the main prompt context limit");
            expect(skillsIn((await adapter.prompt(a, "/skills")).shown)).toEqual(["view-skill-a"]);

            // A fork gets the skills of the directories of its own request.
            const fork = await adapter.request("session/fork", {sessionId: a, cwd: cwdA, additionalDirectories: [viewB], mcpServers: []});
            const forkTurn = await adapter.prompt(fork.sessionId, "$view-skill-b in the fork");
            expect(forkTurn.modelRequest).toContain("End of view-skill-b.");
            expect(skillsIn((await adapter.prompt(fork.sessionId, "/skills")).shown)).toEqual(["view-skill-b"]);
            // The source session keeps its own skills.
            expect((await adapter.prompt(a, "$view-skill-a again")).modelRequest).toContain("End of view-skill-a.");

            // A new adapter process resumes the thread with the directories of the resume request.
            await adapter.stop();
            adapter = await startAdapter(version, codexHome, mock);
            await adapter.request("session/resume", {sessionId: b, cwd: cwdB, additionalDirectories: [viewA], mcpServers: []});
            const resumed = await adapter.prompt(b, "$view-skill-a after a restart");
            expect(resumed.modelRequest).toContain("End of view-skill-a.");
            expect(skillsIn((await adapter.prompt(b, "/skills")).shown)).toEqual(["view-skill-a"]);
        } finally {
            await adapter.stop();
            await mock.close();
            await removeDirectoryWithRetry(root);
        }
    }, 120_000);
});
