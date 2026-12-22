import fs from "node:fs";
import path from "node:path";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {describe, expect, vi} from "vitest";
import {AgentMode} from "../../AgentMode";
import {ModelId} from "../../ModelId";
import {legacySetSessionModel} from "../../AcpExtensions";
import type {ApprovalOptionId} from "../../permissions/option-ids";
import {createPermissionResponder} from "../CodexACPAgent/e2e/permission-responders";
import {createSpawnedAgentFixture, initializeClient, type SpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import type {MockResponsesServer} from "./mock-responses-server";

// gpt-5.5 exposes exec_command/apply_patch directly; newer bundled models wrap tools in code-mode `exec`.
export const INTEGRATION_MODEL_ID = ModelId.create("gpt-5.5", "low");

const DEFAULT_INTEGRATION_TIMEOUT_MS = 30_000;

export function describeIntegration(name: string, factory: () => void, timeoutMs = DEFAULT_INTEGRATION_TIMEOUT_MS): void {
    describe(name, {timeout: timeoutMs}, factory);
}

export type ToolCallUpdate = Extract<acp.SessionUpdate, {sessionUpdate: "tool_call" | "tool_call_update"}>;

// ---- Setup stages ----

/**
 * Spawns codex-acp (`src/index.ts`) as a child process; it starts the real `codex app-server` itself.
 * Read-only mode by default, so shell commands and edits ask for permission.
 */
export async function spawnAgent(mode: AgentMode = AgentMode.ReadOnly): Promise<SpawnedAgentFixture> {
    return await createSpawnedAgentFixture(async () => {}, {
        INITIAL_AGENT_MODE: mode.id,
        // AIR suggestions would consume the next scripted reply.
        CODEX_ACP_PROMPT_SUGGESTIONS: "false",
    });
}

/** ACP `initialize` + `authenticate` over the agent's stdin/stdout; `gateway` points Codex's model calls at the mock. */
export async function connectAndLogin(
    agent: SpawnedAgentFixture,
    mockBaseUrl: string,
    meta?: acp.ClientCapabilities["_meta"],
): Promise<void> {
    await initializeClient(agent.connection, meta);
    await agent.connection.request(acp.methods.agent.authenticate, {
        methodId: "gateway",
        _meta: {gateway: {baseUrl: mockBaseUrl, headers: {}}},
    });
}

/** ACP `session/new` in a temp workspace, switched to the integration model. */
export async function openSession(agent: SpawnedAgentFixture): Promise<string> {
    const {sessionId} = await agent.createSession();
    await legacySetSessionModel(agent.connection, {sessionId, modelId: INTEGRATION_MODEL_ID.toString()});
    return sessionId;
}

/** Stops codex-acp + Codex, removes the temp dirs, and closes the mock. */
export async function stopAll(agent: SpawnedAgentFixture | undefined, mock: MockResponsesServer | undefined): Promise<void> {
    try {
        await agent?.dispose();
    } finally {
        await mock?.close();
    }
}

// ---- Test steps ----

/** Sets the test user's answer to permission requests of this kind. */
export function answerPermissions(agent: SpawnedAgentFixture, kind: acp.ToolKind, optionId: ApprovalOptionId): void {
    agent.setPermissionResponder(createPermissionResponder(kind, optionId));
}

/** ACP `session/prompt`; resolves when the turn ends. */
export async function sendPrompt(agent: SpawnedAgentFixture, sessionId: string, text: string): Promise<acp.PromptResponse> {
    return await agent.connection.request(acp.methods.agent.session.prompt, {sessionId, prompt: [{type: "text", text}]});
}

// ---- What the client received ----

export async function runningPid(cwd: string, name: string) {
    return vi.waitFor(() => {
        const pid = Number(fs.readFileSync(path.join(cwd, `${name}.pid`), "utf8"));
        expect(pid).toBeGreaterThan(0);
        expect(processStatus(pid).running).toBe(true);
        return pid;
    }, {timeout: 10_000});
}

/** Whether the process `pid` still executes. */
export function processStatus(pid: number): {running: boolean; state: string} {
    try {
        process.kill(pid, 0);
        if (process.platform === "linux") {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
            const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]!;
            // kill(pid, 0) also succeeds for zombies, which have exited but are not reaped yet.
            return {running: state !== "Z" && state !== "X", state};
        }
        return {running: true, state: "present"};
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ESRCH" && code !== "ENOENT") throw error;
        return {running: false, state: "gone"};
    }
}

/** All agent text the client received, joined. */
export function agentText(agent: SpawnedAgentFixture, sessionId: string): string {
    return agent.readSessionUpdates(sessionId)
        .flatMap((u) => u.sessionUpdate === "agent_message_chunk" && u.content.type === "text" ? [u.content.text] : [])
        .join("");
}

/** `tool_call` and `tool_call_update` notifications the client received. */
export function toolCallUpdates(agent: SpawnedAgentFixture, sessionId: string): ToolCallUpdate[] {
    return agent.readSessionUpdates(sessionId)
        .filter((u): u is ToolCallUpdate => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update");
}

// ---- What Codex sent to the model ----

/** Input items of the n-th model request (0-based). */
export function modelRequestInput(mock: MockResponsesServer, n: number): any[] {
    return (mock.promptRequests[n] as {input: any[]}).input;
}

/** Fails if Codex made a model request the test did not script a reply for. */
export function expectNoUnscriptedModelRequests(mock: MockResponsesServer): void {
    expect(mock.unexpectedRequests).toBe(0);
}
