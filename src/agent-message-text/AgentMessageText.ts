/**
 * Agent message text as ACP clients see it. Every change the adapter makes to Codex answer text is a step in
 * `STEPS`, and every consumer (live streaming, replay, the stored transcript text) runs all of them in order.
 */
import {FileCitationStream, renderFileCitations} from "./CodexFileCitations";
import {HeartbeatBlockStream, stripHeartbeatBlock} from "./CodexHeartbeat";

/** Converts one streamed message: `push` returns the text that is safe to send now, `flush` the held-back rest. */
interface TextStream {
    push(delta: string, cwd: string): string;
    flush(): string;
}

/** One change to agent message text. `render` gives the same result as one `push` and `flush`, only faster. */
interface AgentMessageTextStep {
    createStream(): TextStream;
    render(text: string, cwd: string): string;
}

/** The steps in the order they run. The heartbeat block goes first, so nothing inside it gets rendered. */
const STEPS: readonly AgentMessageTextStep[] = [
    {createStream: () => new HeartbeatBlockStream(), render: stripHeartbeatBlock},
    {createStream: () => new FileCitationStream(), render: renderFileCitations},
];

/** Converts streamed agent message text, holding back what a later delta may still change. */
export class AgentMessageTextStream {
    private readonly streams = STEPS.map(step => step.createStream());

    push(delta: string, cwd: string): string {
        return this.streams.reduce((text, stream) => stream.push(text, cwd), delta);
    }

    /** Returns the held-back text once the message is complete. */
    flush(cwd: string): string {
        // Each step gets the rest of the previous step as its last delta, then releases its own rest.
        return this.streams.reduce((text, stream) => stream.push(text, cwd) + stream.flush(), "");
    }
}

/** Converts a complete agent message. */
export function renderAgentMessageText(text: string, cwd: string): string {
    return STEPS.reduce((current, step) => step.render(current, cwd), text);
}
