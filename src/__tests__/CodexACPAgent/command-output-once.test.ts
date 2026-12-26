import {describe, expect, it} from "vitest";
import type {ServerNotification} from "../../app-server";
import type {ThreadItem} from "../../app-server/v2";
import {AcpToolCallRenderer} from "../../tool-calls/AcpToolCallRenderer";
import {ClientCapabilities} from "../../tool-calls/ClientCapabilities";
import {CommandReporter} from "../../tool-calls/reporters/CommandReporter";
import {McpStartupReporter} from "../../tool-calls/reporters/McpStartupReporter";
import {createCodexMockTestFixture, createTestSessionState, setupPromptAndSendNotifications} from "../acp-test-utils";

const runningCommand: Extract<ThreadItem, {type: "commandExecution"}> = {
    type: "commandExecution",
    id: "cmd-1",
    pluginId: null,
    scriptPath: null,
    command: "ls",
    cwd: "/workspace",
    processId: null,
    source: "agent",
    status: "inProgress",
    commandActions: [],
    aggregatedOutput: null,
    exitCode: null,
    durationMs: null,
};
const finishedCommand = {
    ...runningCommand,
    status: "completed" as const,
    aggregatedOutput: "a.txt\nb.txt\n",
    exitCode: 0,
    durationMs: 1,
};

describe("command output at exit", () => {
    it.each([
        ["AIR", ClientCapabilities.from({_meta: {terminal_output_delta: true, jetbrains: {air: {version: 1}}}})],
        ["the default client", ClientCapabilities.DEFAULT],
    ] as const)("replaces partial output with the full text for %s", (_, capabilities) => {
        const reporter = new CommandReporter();
        const renderer = new AcpToolCallRenderer(capabilities);
        reporter.started(runningCommand);
        const chunk = renderer.render(reporter.outputDelta(runningCommand.id, "b.txt\n"));

        expect(chunk._meta).toMatchObject({terminal_output_delta: {data: "b.txt\n"}});
        expect(renderer.render(reporter.completed(finishedCommand))).toEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            name: "exec_command",
            status: "completed",
            content: [{type: "content", content: {type: "text", text: "a.txt\nb.txt\n"}}],
            _meta: {terminal_exit: {exit_code: 0, signal: null, terminal_id: "cmd-1"}},
        });
    });

    it("omits both streamed and final output when AIR has not requested terminal output", () => {
        const capabilities = ClientCapabilities.from({_meta: {jetbrains: {air: {version: 1}}}});
        const renderer = new AcpToolCallRenderer(capabilities);
        const reporter = new CommandReporter();
        reporter.started(runningCommand);

        expect(renderer.render(reporter.outputDelta(runningCommand.id, "b.txt\n"))._meta).toBeUndefined();
        expect(renderer.render(reporter.completed(finishedCommand))).toEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            name: "exec_command",
            status: "completed",
            _meta: {terminal_exit: {exit_code: 0, signal: null, terminal_id: "cmd-1"}},
        });
    });

    it("sends the final output to Zed when only stdin was streamed", () => {
        const renderer = new AcpToolCallRenderer(ClientCapabilities.from({_meta: {terminal_output: true}}));
        const reporter = new CommandReporter();
        reporter.started(runningCommand);
        reporter.terminalInput(runningCommand.id, "yes");

        expect(renderer.render(reporter.completed(finishedCommand))._meta).toMatchObject({
            terminal_output: {data: "a.txt\nb.txt\n", terminal_id: "cmd-1"},
        });
    });
});

describe("late output deltas", () => {
    it("drops command and MCP output that arrives after completion", async () => {
        const fixture = createCodexMockTestFixture();
        const sessionId = "late-output";
        const notifications: ServerNotification[] = [
            {
                method: "item/started",
                params: {threadId: sessionId, turnId: "turn-1", startedAtMs: 0, item: runningCommand},
            },
            {
                method: "item/completed",
                params: {threadId: sessionId, turnId: "turn-1", completedAtMs: 1, item: finishedCommand},
            },
            {
                method: "item/commandExecution/outputDelta",
                params: {threadId: sessionId, turnId: "turn-1", itemId: "cmd-1", delta: "late-command-output"},
            },
            {
                method: "item/mcpToolCall/progress",
                params: {threadId: sessionId, turnId: "turn-1", itemId: "cmd-1", message: "late-mcp-output"},
            },
        ];

        await setupPromptAndSendNotifications(fixture, sessionId, createTestSessionState({sessionId}), notifications);

        const dump = fixture.getAcpConnectionDump([]);
        expect(dump).not.toContain("late-command-output");
        expect(dump).not.toContain("late-mcp-output");
    });
});

describe("MCP startup tool call ids", () => {
    it("gives each startup report a unique tool call id", () => {
        const event = {ready: [], failed: [{server: "broken", error: "boom", failureReason: null}], cancelled: ["slow"]};
        const first = McpStartupReporter.failures(event as never);
        const second = McpStartupReporter.failures(event as never);
        const ids = [...first, ...second].map(facts => facts.toolCallId);

        expect(new Set(ids).size).toBe(4);
        expect(ids[0]).toMatch(/^mcp_startup\.broken\./);
        expect(ids[1]).toMatch(/^mcp_startup\.slow\./);
    });
});
