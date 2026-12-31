import type {AnyMessage, JsonRpcId, Stream} from "@agentclientprotocol/sdk/experimental/v2/unstable";

export const ELICITATION_RESOLUTION_META = "io.github.biggerpan/elicitationResolution";
export const SHARED_FORM_CANCELLATION_SIGNAL = Symbol("shared form cancellation signal");
export const FORM_ANSWERED_BY_PEER = Symbol("form answered by peer");

/** Observes writes after the SDK has assigned the JSON-RPC IDs. */
export class AcpResponseDelivery {
    private readonly callbacks = new Map<JsonRpcId, (successful: boolean) => void>();
    private readonly sharedForms = new Map<JsonRpcId, AbortSignal>();
    private disposed = false;

    afterWrite(requestId: JsonRpcId, callback: (successful: boolean) => void): void {
        if (!this.disposed) this.callbacks.set(requestId, callback);
    }

    observe(stream: Stream): Stream {
        return {
            readable: stream.readable.pipeThrough(new TransformStream<AnyMessage, AnyMessage>({
                transform: (message, controller) => {
                    // Incoming request IDs are independent of our outgoing form IDs.
                    if (this.sharedForms.size > 0 && message !== null && typeof message === "object"
                        && !("method" in message) && "id" in message) {
                        this.sharedForms.delete(message.id);
                    }
                    controller.enqueue(message);
                },
            })),
            writable: new WritableStream<AnyMessage>({
                write: async message => {
                    const writer = stream.writable.getWriter();
                    try { await writer.write(this.prepareFormMessage(message)); }
                    finally { writer.releaseLock(); }
                    if ("method" in message || message.id === null) return;
                    const callback = this.callbacks.get(message.id);
                    this.callbacks.delete(message.id);
                    callback?.("result" in message);
                },
                close: async () => {
                    const writer = stream.writable.getWriter();
                    try { await writer.close(); }
                    finally { this.dispose(); writer.releaseLock(); }
                },
                abort: async reason => {
                    const writer = stream.writable.getWriter();
                    try { await writer.abort(reason); }
                    finally { this.dispose(); writer.releaseLock(); }
                },
            }),
        };
    }

    private prepareFormMessage(message: AnyMessage): AnyMessage {
        if (!("method" in message) || message.params == null || typeof message.params !== "object") return message;
        if (message.method === "elicitation/create" && "id" in message) {
            const {[SHARED_FORM_CANCELLATION_SIGNAL]: signal, ...params} = message.params as {
                [SHARED_FORM_CANCELLATION_SIGNAL]?: AbortSignal;
            };
            if (signal === undefined) return message;
            // Associate the local signal with the SDK's ID and keep it out of the wire payload.
            this.sharedForms.set(message.id, signal);
            return {...message, params};
        }
        if (message.method !== "$/cancel_request" || "id" in message) return message;
        const params = message.params as {requestId?: unknown; _meta?: Record<string, unknown> | null};
        const {requestId} = params;
        if (typeof requestId !== "string" && typeof requestId !== "number") return message;
        const signal = this.sharedForms.get(requestId);
        this.sharedForms.delete(requestId);
        // The SDK handles cancellation and late responses. Only add the optional UI reason.
        if (signal?.reason !== FORM_ANSWERED_BY_PEER) return message;
        return {...message, params: {...params, _meta: {
            ...params._meta,
            [ELICITATION_RESOLUTION_META]: {outcome: "answered"},
        }}};
    }

    dispose(): void {
        this.disposed = true;
        this.callbacks.clear();
        this.sharedForms.clear();
    }
}
