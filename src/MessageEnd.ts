import type {ServerNotification} from "./app-server";
import type {UpdateSessionEvent} from "./ACPSessionConnection";
import {AIR_MESSAGE_END_KEY, withAirMeta} from "./AirExtension";
import {createAgentTextMessageChunk, createAgentTextThoughtChunk} from "./ContentChunks";

/** `completed` when the message is whole, `dropped` when Codex discarded it and answers again in another message. */
export type MessageEnd = "completed" | "dropped";

/** An agent message or thought that the client has text of. */
export type SentMessage = {
    readonly messageId: string;
    readonly thought: boolean;
};

/**
 * Tells how each agent message and thought ends.
 *
 * Codex keeps only the items that it completes. When a steered message comes in, or the connection to
 * the model breaks, it discards the item that it streams and answers again under a new item id. It
 * sends no notification about the discarded item. A thread streams one such item at a time, so the
 * item was discarded when the thread moves on without completing it.
 */
export class MessageEnds {
    /** Per thread: the last message with text at the client, until it ends. */
    private readonly open = new Map<string, SentMessage>();

    /** Records an update that went to the client. */
    sent(threadId: string, update: UpdateSessionEvent): void {
        if (update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk") return;
        if (update.messageId) {
            this.open.set(threadId, {messageId: update.messageId, thought: update.sessionUpdate === "agent_thought_chunk"});
        }
    }

    /** The message that `notification` shows to be discarded. */
    droppedBy(notification: ServerNotification): SentMessage | null {
        switch (notification.method) {
            case "item/started": {
                const {threadId, item} = notification.params;
                // A user message starts once the answer that it interrupted is over. Other items, such as
                // a tool call or the question of an async one, can start while a message streams.
                const ends = item.type === "reasoning" || item.type === "userMessage"
                    || item.type === "agentMessage" && item.delivery !== "async";
                if (!ends) return null;
                return this.open.get(threadId)?.messageId === item.id ? null : this.take(threadId);
            }
            case "error":
                return notification.params.willRetry ? this.take(notification.params.threadId) : null;
            case "turn/completed":
                // An interrupted or failed turn keeps what the client shows of it.
                this.take(notification.params.threadId);
                return null;
            default:
                return null;
        }
    }

    /** The message that `notification` completes. */
    completedBy(notification: ServerNotification): SentMessage | null {
        if (notification.method !== "item/completed") return null;
        const {threadId, item} = notification.params;
        return this.open.get(threadId)?.messageId === item.id ? this.take(threadId) : null;
    }

    private take(threadId: string): SentMessage | null {
        const message = this.open.get(threadId) ?? null;
        this.open.delete(threadId);
        return message;
    }
}

/** The v1 report of a message's end, for a client that declares `messageEnd`: a chunk without text. */
export function messageEndChunk({messageId, thought}: SentMessage, end: MessageEnd): UpdateSessionEvent {
    const meta = withAirMeta(undefined, AIR_MESSAGE_END_KEY, end);
    return thought ? createAgentTextThoughtChunk("", messageId, meta) : createAgentTextMessageChunk("", messageId, meta);
}

/** The v2 update that removes the text of a dropped message. v1 has no such update. */
export function clearedMessage({messageId, thought}: SentMessage): UpdateSessionEvent {
    return {sessionUpdate: thought ? "agent_thought" : "agent_message", messageId, content: []};
}
