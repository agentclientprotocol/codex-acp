import type {ACPSessionConnection} from "./ACPSessionConnection";
import {AIR_SESSION_STATE_KEY, publishAirSessionMetadata} from "./AirExtension";
import {logger} from "./Logger";

/** One piece of the work that a session has while no turn runs. Both fields are display text. */
export type AirBackgroundWork = {type: string; title: string};

type State = "running" | "idle" | "ended";

/**
 * The session state report for an AIR client on ACP v1, which has no `state_update`.
 * `docs/air-extensions.md` has the wire contract.
 */
export class AirSessionState {
    private state: State | null = null;
    /** A client reads a session that sent no report as idle with no background work. */
    private sent = JSON.stringify({state: "idle", background: []});
    private queue: Promise<void> = Promise.resolve();

    constructor(
        private readonly session: ACPSessionConnection,
        private readonly background: () => AirBackgroundWork[],
    ) {}

    report(state: State): Promise<void> {
        return this.enqueue(() => {
            this.state = state;
            return this.send(state);
        });
    }

    /** An idle session reports its background work again when that work changed. */
    backgroundChanged(): Promise<void> {
        return this.enqueue(() => this.state === "idle" ? this.send("idle") : Promise.resolve());
    }

    /**
     * A session that ran no turn is idle, and only a goal can give it background work:
     * a command and a subagent start in a turn.
     */
    goalChanged(): Promise<void> {
        return this.enqueue(() => {
            this.state ??= "idle";
            return this.state === "idle" ? this.send("idle") : Promise.resolve();
        });
    }

    private async send(state: State): Promise<void> {
        const report = state === "idle" ? {state, background: this.background()} : {state};
        const text = JSON.stringify(report);
        if (text === this.sent) return;
        await publishAirSessionMetadata(this.session, AIR_SESSION_STATE_KEY, report);
        this.sent = text;
    }

    /** Reports reach the client in the order of their causes, and each one reads the background work when it is sent. */
    private enqueue(step: () => Promise<void>): Promise<void> {
        this.queue = this.queue.then(step).catch(error => logger.error("Failed to report the session state", error));
        return this.queue;
    }
}
