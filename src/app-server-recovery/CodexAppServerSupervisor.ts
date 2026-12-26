import type {CodexConnection} from "../CodexJsonRpcConnection";
import {startCodexConnection} from "../CodexJsonRpcConnection";
import {type ProviderStartupConfig, NO_PROVIDER_STARTUP_CONFIG} from "../CodexConfigOverride";
import {logger} from "../Logger";
import {type AppServerExit, describeExit, likelyOutOfMemory} from "./AppServerExit";

/** The part of `CodexProcessState` that the supervisor owns. */
export interface SupervisedProcessState {
    connection: CodexConnection;
    codexPath: string | undefined;
    /** The arguments the app-server starts with, such as the hook trust override; `app-server` alone when unset. */
    appServerStartupArgs?: string[];
    /** The provider routing that the next app-server starts with; none when unset. */
    providerStartupConfig?: ProviderStartupConfig;
    stderr: string;
}

/** The arguments and the added environment that an app-server of `state` starts with. */
export function appServerStartup(state: Pick<SupervisedProcessState, "appServerStartupArgs" | "providerStartupConfig">): {
    args: string[];
    env: Record<string, string>;
} {
    const providerStartupConfig = state.providerStartupConfig ?? NO_PROVIDER_STARTUP_CONFIG;
    return {args: [...(state.appServerStartupArgs ?? ["app-server"]), ...providerStartupConfig.args], env: providerStartupConfig.env};
}

/** Provider changes request shutdown. A handshake timeout or loss of stdout triggers a failure. */
export type AppServerStopReason = "shutdown" | "failure";

/** One Codex app-server child and its connection. */
export interface SupervisedChild {
    readonly generation: number;
    readonly connection: CodexConnection;
    readonly startedAt: number;
    /** The provider routing the child started with. */
    readonly providerStartupConfig: ProviderStartupConfig;
    /** Set when the supervisor finishes waiting for the child and its output. */
    exit: AppServerExit | null;
    /** True once the child exits or the supervisor stops waiting. Only pending messages can still arrive. */
    dead: boolean;
    /** Settles with the exit once the connection is disposed. Never rejects. */
    readonly exited: Promise<AppServerExit>;
    /** Starts the stop sequence. The first call sets the reason for the exit. */
    terminate(reason: AppServerStopReason): void;
}

/** Time limits in milliseconds for stopping a child and reading its remaining output. */
export interface SupervisorTimings {
    /** How long to wait for the child's output streams to close after it exits. */
    closeGraceMs: number;
    /** After `close`, how long the JSON-RPC connection gets to handle the messages it has read. */
    drainMs: number;
    /** How long to wait after closing stdin before sending `SIGTERM`. */
    terminateAfterMs: number;
    /** How long to wait after `SIGTERM` before sending `SIGKILL` or closing a wrapper's pipes. */
    abandonAfterMs: number;
    /** How long to wait for an exit after sending `SIGKILL`. */
    killGraceMs: number;
    /** How long to wait before stopping a child that closed stdout but kept running. */
    wedgedAfterMs: number;
}

const DEFAULT_TIMINGS: SupervisorTimings = {
    closeGraceMs: 1_000,
    drainMs: 50,
    terminateAfterMs: 2_000,
    abandonAfterMs: 5_000,
    killGraceMs: 1_000,
    wedgedAfterMs: 5_000,
};

export type ExitListener = (exit: AppServerExit, child: SupervisedChild) => void;

/** At most this many exits are kept for the error messages of late failures. */
const KEPT_EXITS = 16;

/**
 * Starts and stops the Codex app-server and tracks each child's exit.
 *
 * After an exit, the supervisor lets the connection deliver the child's last messages, such as
 * `turn/completed`, before disposing it. A child that closes stdout but keeps running is stopped.
 */
export class CodexAppServerSupervisor {
    private child: SupervisedChild;
    private nextGeneration = 1;
    private isShuttingDown = false;
    private readonly exitListeners = new Set<ExitListener>();
    private readonly deathListeners = new Set<(child: SupervisedChild) => void>();
    private readonly exits = new Map<number, AppServerExit>();
    private readonly timings: SupervisorTimings;

    constructor(
        private readonly state: SupervisedProcessState,
        private readonly spawnConnection: (
            codexPath: string | undefined,
            appServerStartupArgs: string[],
            env: Record<string, string>,
        ) => CodexConnection =
            (codexPath, appServerStartupArgs, env) =>
                startCodexConnection(codexPath, {...process.env, ...env}, appServerStartupArgs, {disposeOnExit: false}),
        timings: Partial<SupervisorTimings> = {},
        private readonly now: () => number = Date.now,
    ) {
        this.timings = {...DEFAULT_TIMINGS, ...timings};
        this.child = this.watch(state.connection);
    }

    get current(): SupervisedChild {
        return this.child;
    }

    get generation(): number {
        return this.child.generation;
    }

    get shuttingDown(): boolean {
        return this.isShuttingDown;
    }

    /** True while the child of `generation` (default: the current one) runs and the agent is not shutting down. */
    isAlive(generation = this.child.generation): boolean {
        return generation === this.child.generation && !this.child.dead && !this.isShuttingDown;
    }

    /** The exit of `generation`, while it is among the last kept exits. */
    exitOf(generation: number): AppServerExit | undefined {
        return this.exits.get(generation);
    }

    /** The most recent exit, or undefined. */
    get lastExit(): AppServerExit | undefined {
        let last: AppServerExit | undefined;
        for (const exit of this.exits.values()) last = exit;
        return last;
    }

    /**
     * Calls `listener` for every exit, right before the connection of the child is disposed: pending requests of the
     * child are still pending, and their error mapping can already see the exit. Listeners must not throw.
     */
    onExit(listener: ExitListener): () => void {
        this.exitListeners.add(listener);
        return () => {
            this.exitListeners.delete(listener);
        };
    }

    /**
     * Calls `listener` when the child exits or the stop times out, before its output drains and before
     * {@link CodexAppServerSupervisor.onExit}.
     * Listeners must not throw.
     */
    onDeath(listener: (child: SupervisedChild) => void): () => void {
        this.deathListeners.add(listener);
        return () => {
            this.deathListeners.delete(listener);
        };
    }

    /** Starts a replacement once the previous connection has finished draining or timed out. */
    spawn(): SupervisedChild {
        if (this.isShuttingDown) throw new Error("The agent is shutting down");
        if (this.child.exit === null) throw new Error("The Codex app-server is still running or draining");
        this.state.stderr = "";
        const {args, env} = appServerStartup(this.state);
        const connection = this.spawnConnection(this.state.codexPath, args, env);
        this.state.connection = connection;
        this.child = this.watch(connection);
        logger.log("[APP-SERVER START]", {generation: this.child.generation, pid: connection.process.pid ?? null});
        return this.child;
    }

    /**
     * Closes stdin, then sends `SIGTERM` if the child is still running. If that times out,
     * the supervisor sends `SIGKILL` only when the child is the native app-server.
     * It never signals a process group or the app-server's MCP servers.
     *
     * Resolves after the connection is disposed. If the stop times out, {@link AppServerExit.error}
     * explains why the supervisor stopped waiting. Repeated calls share the same result.
     */
    stop(child: SupervisedChild = this.child): Promise<AppServerExit> {
        child.terminate("shutdown");
        return child.exited;
    }

    /** The ACP client is gone: stop the child and never start another one. */
    shutdown(): void {
        if (this.isShuttingDown) return;
        this.isShuttingDown = true;
        logger.log("[APP-SERVER SHUTDOWN]", {generation: this.child.generation});
        void this.stop(this.child);
    }

    private watch(connection: CodexConnection): SupervisedChild {
        const process = connection.process;
        const generation = this.nextGeneration++;
        let resolveExited: (exit: AppServerExit) => void = () => {};
        const exited = new Promise<AppServerExit>(resolve => {
            resolveExited = resolve;
        });
        let closed = false;
        let stdoutEnded = false;
        let stopReason: AppServerStopReason | null = null;
        let forceKillSent = false;
        let stopTimer: ReturnType<typeof setTimeout> | undefined;

        const sendSignal = (signal: "SIGTERM" | "SIGKILL") => {
            logger.log(`[APP-SERVER STOP] sending ${signal}`, {generation});
            try {
                return process.kill(signal);
            } catch (error) {
                logger.log(`[APP-SERVER STOP] could not send ${signal}`, {generation, error: String(error)});
                return false;
            }
        };
        const onSigtermTimeout = () => {
            if (!connection.canForceKill) return finishWithoutExit("it did not stop after SIGTERM");
            stopTimer = setTimeout(finishWithoutExit, this.timings.killGraceMs, "no exit observed after attempting SIGKILL");
            // The exit listener needs to know who sent the signal even if the child exits immediately.
            forceKillSent = true;
            if (!sendSignal("SIGKILL")) forceKillSent = false;
        };

        const child: SupervisedChild = {
            generation,
            connection,
            startedAt: this.now(),
            providerStartupConfig: this.state.providerStartupConfig ?? NO_PROVIDER_STARTUP_CONFIG,
            exit: null,
            dead: false,
            exited,
            terminate: reason => {
                if (child.dead || stopReason) return;
                stopReason = reason;
                clearTimeout(stopTimer);
                stopTimer = setTimeout(() => {
                    stopTimer = setTimeout(onSigtermTimeout, this.timings.abandonAfterMs);
                    sendSignal("SIGTERM");
                }, this.timings.terminateAfterMs);
                try {
                    process.stdin?.end();
                } catch {
                    // The pipe is already closed.
                }
            },
        };

        const markDead = () => {
            clearTimeout(stopTimer);
            child.dead = true;
            for (const listener of [...this.deathListeners]) {
                try {
                    listener(child);
                } catch (error) {
                    logger.error("App-server death listener failed", error);
                }
            }
        };
        const finalize = (exit: AppServerExit) => {
            if (child.exit) return;
            child.exit = exit;
            for (const listener of [...this.exitListeners]) {
                try {
                    listener(exit, child);
                } catch (error) {
                    logger.error("App-server exit listener failed", error);
                }
            }
            destroyPipes(connection);
            connection.connection.dispose();
            resolveExited(exit);
        };

        const recordExit = (code: number | null, signal: NodeJS.Signals | null, error?: string): AppServerExit => {
            const intentional = stopReason === "shutdown";
            const exit: AppServerExit = {
                generation,
                pid: process.pid,
                code,
                signal,
                ...(error !== undefined ? {error} : {}),
                ...(forceKillSent && signal === "SIGKILL" ? {killedByAdapter: true} : {}),
                intentional,
                at: this.now(),
                uptimeMs: this.now() - child.startedAt,
                stderrTail: this.state.connection === connection ? this.state.stderr : "",
            };
            // Known at once, also while the connection still drains, for the errors of requests that fail now.
            this.exits.set(generation, exit);
            while (this.exits.size > KEPT_EXITS) {
                this.exits.delete(this.exits.keys().next().value!);
            }
            const fields = {
                generation,
                pid: exit.pid ?? null,
                code,
                signal,
                uptimeMs: exit.uptimeMs,
                intentional,
                killedByAdapter: exit.killedByAdapter,
                error,
            };
            if (intentional && error) {
                logger.error(`[APP-SERVER STOP] ${error}`, JSON.stringify(fields));
            } else if (intentional) {
                logger.log("[APP-SERVER EXIT] stopped by the adapter", fields);
            } else {
                logger.error(`[APP-SERVER EXIT] The Codex app-server ${describeExit(exit)}`, JSON.stringify({
                    ...fields,
                    likelyOutOfMemory: likelyOutOfMemory(exit),
                    stderrTail: exit.stderrTail,
                }));
            }
            return exit;
        };

        const finishWithoutExit = (reason: string) => {
            markDead();
            finalize(recordExit(null, null, reason));
        };

        process.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
            if (child.dead) return;
            markDead();
            const exit = recordExit(code, signal);
            // Read what the child wrote before it died. A real connection says when it handled the last message.
            // A grandchild that inherited the pipes can hold stdout open, so wait at most `closeGraceMs`.
            if (connection.drained !== undefined) {
                // Once stdout ends, let the connection deliver every queued message, even if it takes longer.
                const grace = stdoutEnded ? undefined : setTimeout(() => finalize(exit), this.timings.closeGraceMs);
                const cancelTimeout = () => clearTimeout(grace);
                process.stdout?.once("end", cancelTimeout);
                void connection.drained.then(() => {
                    cancelTimeout();
                    process.stdout?.off("end", cancelTimeout);
                    finalize(exit);
                });
                return;
            }
            // Without that signal: wait for `close`, then give the connection a moment to handle what it has read.
            if (closed || !process.stdout) {
                setTimeout(() => finalize(exit), closed ? this.timings.drainMs : 0);
                return;
            }
            const grace = setTimeout(() => finalize(exit), this.timings.closeGraceMs);
            process.once("close", () => {
                clearTimeout(grace);
                setTimeout(() => finalize(exit), this.timings.drainMs);
            });
        });
        process.on("close", () => {
            closed = true;
        });
        process.on("error", (error: Error) => {
            if (process.pid !== undefined) {
                logger.log(`[APP-SERVER ERROR] ${error.message}`, {generation});
                return;
            }
            // The child never started (ENOENT, EACCES). Node may not emit `exit` then.
            if (!child.dead) finishWithoutExit(error.message);
        });
        process.stdout?.on("end", () => {
            stdoutEnded = true;
            if (child.dead || stopReason) return;
            // Without stdout the child can no longer answer requests.
            stopTimer = setTimeout(() => {
                logger.error("[APP-SERVER WEDGED] stdout closed while the app-server was still running", JSON.stringify({generation}));
                child.terminate("failure");
            }, this.timings.wedgedAfterMs);
        });

        return child;
    }
}

function destroyPipes(connection: CodexConnection): void {
    const process = connection.process;
    for (const stream of [process.stdin, process.stdout, process.stderr]) {
        try {
            (stream as {destroy?: () => void} | undefined)?.destroy?.();
        } catch {
            // Already closed.
        }
    }
}
