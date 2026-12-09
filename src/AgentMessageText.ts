/** Agent message text as ACP clients see it: without the Codex App heartbeat block, with file citations as links. */
import {FileCitationStream, renderFileCitations} from "./CodexFileCitations";
import {HeartbeatBlockStream, stripHeartbeatBlock} from "./CodexHeartbeat";

/** Converts streamed agent message text, holding back what a later delta may still change. */
export class AgentMessageTextStream {
    private readonly heartbeat = new HeartbeatBlockStream();
    private readonly citations = new FileCitationStream();

    push(delta: string, cwd: string): string {
        return this.citations.push(this.heartbeat.push(delta), cwd);
    }

    /** Returns the held-back text once the message is complete. */
    flush(cwd: string): string {
        return this.citations.push(this.heartbeat.flush(), cwd) + this.citations.flush();
    }
}

/** Converts a complete agent message. */
export function renderAgentMessageText(text: string, cwd: string): string {
    return renderFileCitations(stripHeartbeatBlock(text), cwd);
}
