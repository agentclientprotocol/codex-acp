import type * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";

export type Notification = acp.SessionNotification | acpV2.UpdateSessionNotification;

export function agentTexts(updates: Notification[]): Array<[string, string]> {
    return updates.flatMap(({sessionId, update}) => {
        if (update.sessionUpdate === "agent_message") {
            const {content} = update as acpV2.AgentMessage;
            return (content ?? []).flatMap(block => acpV2.ContentBlock.isText(block) ? [[sessionId, block.text]] : []);
        }
        if (update.sessionUpdate === "agent_message_chunk") {
            const {content} = update as acpV2.ContentChunk;
            return acpV2.ContentBlock.isText(content) ? [[sessionId, content.text]] : [];
        }
        return [];
    });
}

export function terminalOutput(updates: Notification[]): string[] {
    return updates.flatMap(({update}) => {
        if (update.sessionUpdate === "terminal_update") {
            const {output} = update as acpV2.TerminalUpdate;
            return output?.data ? [Buffer.from(output.data, "base64").toString()] : [];
        }
        if (update.sessionUpdate === "terminal_output_chunk") {
            return [Buffer.from((update as acpV2.TerminalOutputChunk).data, "base64").toString()];
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            const {_meta} = update as acp.ToolCallUpdate;
            const output = (_meta?.["terminal_output"] ?? _meta?.["terminal_output_delta"]) as {data?: string} | undefined;
            return output?.data ? [output.data] : [];
        }
        return [];
    });
}
