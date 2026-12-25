import type * as acp from "@agentclientprotocol/sdk/unstable";
import type {UpdateSessionEvent} from "../ACPSessionConnection";
import {AIR_CONTEXT_COMPACTION_KEY, AIR_SUBAGENT_KEY, withAirMeta} from "../AirExtension";
import type {ClientCapabilities} from "./ClientCapabilities";
import type {PermissionToolFacts, StandardToolCallFields, ToolFacts} from "./ToolFacts";

type ToolCallReport = Extract<UpdateSessionEvent, {sessionUpdate: "tool_call" | "tool_call_update"}>;

/** Selects fields for this client. `ToolCallReports` then removes unchanged fields and keeps every output chunk. */
export class AcpToolCallRenderer {
    constructor(readonly capabilities: ClientCapabilities) {}

    /** Builds a report in ACP v1 format. ACP v2 converts its terminal metadata to native updates before delivery. */
    render(facts: ToolFacts): ToolCallReport {
        const rendered: Record<string, unknown> = {
            toolCallId: facts.toolCallId,
            ...(facts.name === undefined ? {} : {name: facts.name}),
            ...(facts.kind === undefined ? {} : {kind: facts.kind}),
            ...(facts.title === undefined ? {} : {title: facts.title}),
            ...(facts.status === undefined ? {} : {status: facts.status}),
            ...this.contentField(facts),
            ...(facts.locations === undefined ? {} : {locations: facts.locations.map(path => ({path}))}),
            ...(facts.input === undefined ? {} : {rawInput: facts.input}),
            ...(facts.opaqueResult === undefined ? {} : {rawOutput: facts.opaqueResult}),
        };
        const {airToolCallContract, terminalOutputFormat} = this.capabilities;
        if (!airToolCallContract) applyStandardFields(rendered, facts.standard);
        const meta = this.metadata(facts);
        const completion = airToolCallContract ? facts.commandEnd : facts.standard?.commandEnd;
        if (completion) {
            const {hasTerminal, output, streamedLength, exitCode} = completion;
            const key = this.capabilities.terminalOutputKey(hasTerminal);
            if (key === null) {
                if (!airToolCallContract && output) rendered["content"] = [textContent(output)];
            } else if (streamedLength < output.length) {
                // Only ACP v2 can replace a terminal's contents. Appending the full text would repeat earlier chunks.
                if (streamedLength === 0 || terminalOutputFormat === "acpV2") {
                    meta[key] = {data: output, terminal_id: facts.toolCallId};
                } else {
                    rendered["content"] = [textContent(output)];
                }
            }
            if (hasTerminal) meta["terminal_exit"] = {exit_code: exitCode, signal: null, terminal_id: facts.toolCallId};
        }
        // A `tool_call` requires a title.
        if (facts.report === "start" && rendered["title"] === undefined) rendered["title"] = "";
        const fields = {
            ...rendered,
            ...(Object.keys(meta).length > 0 ? {_meta: meta} : {}),
        } as Omit<ToolCallReport, "sessionUpdate">;
        if (facts.report === "start") {
            return {sessionUpdate: "tool_call", ...fields} as ToolCallReport;
        }
        return {sessionUpdate: "tool_call_update", ...fields};
    }

    /** Builds the tool call for a permission request. The client merges it with any earlier report. */
    renderPermissionToolCall(facts: PermissionToolFacts): acp.ToolCallUpdate {
        const rendered: Record<string, unknown> = {
            toolCallId: facts.toolCallId,
            ...(facts.name === undefined ? {} : {name: facts.name}),
            ...(facts.kind === undefined ? {} : {kind: facts.kind}),
            ...(facts.status === undefined ? {} : {status: facts.status}),
            ...(facts.title === undefined ? {} : {title: facts.title}),
            ...(facts.input === undefined ? {} : {rawInput: facts.input}),
            ...(facts.mcp ? {_meta: mcpMeta(facts)} : {}),
            ...locationsField(facts.locations),
            ...this.contentField(facts),
        };
        if (!this.capabilities.airToolCallContract) applyStandardFields(rendered, facts.standard);
        return rendered as acp.ToolCallUpdate;
    }

    private contentField(facts: PermissionToolFacts & {terminal?: unknown}): {content?: acp.ToolCallContent[]} {
        const readableInput = facts.readableInput !== undefined && !this.capabilities.air.rawInputRendering
            ? [textContent(facts.readableInput)]
            : [];
        if (facts.terminal === undefined && readableInput.length === 0 && facts.result === undefined) {
            return {};
        }
        return {
            content: [
                ...(facts.terminal === undefined ? [] : [{type: "terminal" as const, terminalId: facts.toolCallId}]),
                ...readableInput,
                ...(facts.result ?? []),
            ],
        };
    }

    private metadata(facts: ToolFacts): Record<string, unknown> {
        const {toolCallId, terminal, standard} = facts;
        const {airToolCallContract} = this.capabilities;
        let meta = mcpMeta(facts);
        if (terminal) meta["terminal_info"] = {cwd: terminal.cwd, terminal_id: toolCallId};

        const data = airToolCallContract ? facts.terminalOutput : standard?.commandOutput?.data;
        if (data !== undefined) {
            const hasTerminal = airToolCallContract || standard?.commandOutput?.hasTerminal === true;
            const key = this.capabilities.terminalOutputKey(hasTerminal);
            if (key) meta[key] = {data, terminal_id: toolCallId};
        }
        if (!airToolCallContract) {
            if (standard?.mcpProgress !== undefined) meta["mcp_output_delta"] = {data: standard.mcpProgress};
            return meta;
        }
        if (facts.terminalInput !== undefined) meta["terminal_input"] = {data: facts.terminalInput, terminal_id: toolCallId};
        if (facts.subagent) meta = withAirMeta(meta, AIR_SUBAGENT_KEY, true);
        if (facts.contextCompaction !== undefined) {
            meta = withAirMeta(meta, AIR_CONTEXT_COMPACTION_KEY, facts.contextCompaction);
        }
        return meta;
    }
}

function mcpMeta(facts: Pick<ToolFacts, "mcp">): Record<string, unknown> {
    return facts.mcp ? {is_mcp_tool_call: true} : {};
}

/** Applies standard ACP overrides before adding terminal output. */
function applyStandardFields(
    rendered: Record<string, unknown>,
    standard: StandardToolCallFields | undefined,
): void {
    if (standard === undefined) return;
    const locations = standard.locations === undefined || standard.locations === null
        ? standard.locations
        : locationsField(standard.locations).locations ?? null;
    const fields: Array<[string, unknown]> = [
        ["title", standard.title],
        ["kind", standard.kind],
        ["status", standard.status],
        ["locations", locations],
        ["content", standard.content],
        ["rawInput", standard.rawInput],
        ["rawOutput", standard.rawOutput],
    ];
    for (const [name, value] of fields) {
        if (value === undefined) continue;
        if (value === null) delete rendered[name];
        else rendered[name] = value;
    }
}

export function textContent(text: string): acp.ToolCallContent {
    return {type: "content", content: {type: "text", text}};
}

/** The locations of a permission request. An empty list sends nothing, because the request adds only new facts. */
function locationsField(paths: string[] | undefined): {locations?: acp.ToolCallLocation[]} {
    return paths === undefined || paths.length === 0 ? {} : {locations: paths.map(path => ({path}))};
}
