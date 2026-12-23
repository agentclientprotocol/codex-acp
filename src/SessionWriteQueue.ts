/**
 * Codex may apply concurrent requests in either order. Run writes in order for each session
 * while allowing different sessions to proceed independently.
 */
export class SessionWriteQueue {
    private readonly tails = new Map<string, Promise<void>>();

    run<T>(sessionId: string, write: () => Promise<T>): Promise<T> {
        const previous = this.tails.get(sessionId) ?? Promise.resolve();
        const run = previous.then(write);
        const settled = run.then(() => undefined, () => undefined);
        this.tails.set(sessionId, settled);
        void settled.then(() => {
            if (this.tails.get(sessionId) === settled) this.tails.delete(sessionId);
        });
        return run;
    }
}
