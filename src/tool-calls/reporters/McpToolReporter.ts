import type {ThreadItem} from "../../app-server/v2";
import type {PermissionToolFacts, ToolFacts} from "../ToolFacts";
import {toTerminalToolStatus, toToolStatus} from "./ToolStatus";

export type McpToolCallItem = ThreadItem & {type: "mcpToolCall"};

/**
 * Reports a Codex MCP tool call.
 * Every client gets the whole Codex result and error in `rawOutput = {result, error}`, and no `content`.
 * AIR shows the text of `rawOutput.result` and `rawOutput.error.message`.
 */
export class McpToolReporter {
    static started(item: McpToolCallItem): ToolFacts {
        return {...facts(item, "start"), kind: "execute", status: toToolStatus(item.status)};
    }

    static permission(item: McpToolCallItem): PermissionToolFacts {
        return {...mcpIdentity(item), kind: "execute", status: "pending"};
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
    const {server, tool, result, error} = item;
    return {
        ...mcpIdentity(item),
        report,
        title: `${server}: ${tool}`,
        ...(result === null && error === null ? {} : {opaqueResult: {result, error}}),
    };
}

function mcpIdentity(item: McpToolCallItem): Pick<ToolFacts, "toolCallId" | "input" | "mcp"> {
    return {
        toolCallId: item.id,
        mcp: true,
        input: {server: item.server, tool: item.tool, arguments: item.arguments},
    };
}
