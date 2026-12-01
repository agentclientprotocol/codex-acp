import type {ThreadItem} from "../../app-server/v2";
import type {ToolFacts} from "../ToolFacts";
import {toTerminalToolStatus, toToolStatus} from "./ToolStatus";

type McpToolCallItem = ThreadItem & {type: "mcpToolCall"};

/**
 * Reports a Codex MCP tool call.
 * Every client gets the whole Codex result and error in `rawOutput = {result, error}`, and no `content`.
 * AIR shows the text of `rawOutput.result` and `rawOutput.error.message`.
 */
export class McpToolReporter {
    static started(item: McpToolCallItem): ToolFacts {
        return {...facts(item, "start"), kind: "execute", status: toToolStatus(item.status)};
    }

    static completed(item: McpToolCallItem): ToolFacts {
        return {...facts(item, "update"), status: toTerminalToolStatus(item.status)};
    }

    /** MCP progress text, trimmed, for a client that is not AIR. The event handler sends no progress to AIR. */
    static progress(itemId: string, message: string): ToolFacts {
        return {toolCallId: itemId, report: "update", standard: {mcpProgress: message.trim()}};
    }
}

function facts(item: McpToolCallItem, report: ToolFacts["report"]): ToolFacts {
    const {id, server, tool, result, error} = item;
    return {
        toolCallId: id,
        report,
        title: `${server}: ${tool}`,
        mcp: true,
        input: {server, tool, arguments: item.arguments},
        ...(result === null && error === null ? {} : {opaqueResult: {result, error}}),
    };
}
