import type {ServerNotification} from "../app-server";
import type {ACPSessionConnection} from "../ACPSessionConnection";
import type {CodexAppServerClient} from "../CodexAppServerClient";
import {stripShellPrefix} from "../CommandUtils";
import {isAbsoluteProtocolPath} from "../PathUtils";
import {
    AIR_ASYNC_TASKS_BACKGROUNDED_KEY,
    AIR_ASYNC_TASKS_KEY,
    AIR_META_KEY,
    JETBRAINS_META_KEY,
} from "../AirExtension";
import {logger} from "../Logger";
import type {ThreadBackgroundTerminal} from "./BackgroundTerminalApi";

type ObservedTerminal = Omit<ThreadBackgroundTerminal, "processId"> & {processId: string | null};
type TerminalState = "completed" | "failed" | "stopped";

type Task = {
    threadId: string;
    sessionId: string;
    asyncTaskId: string;
    processId: string | null;
    launch: {turnId: string; returned: boolean} | null;
    itemId: string;
    name: string;
    publication: "unpublished" | "publishing" | "published";
    announcement: Promise<void> | null;
    terminalUpdate: Promise<void> | null;
    terminalPublished: boolean;
    state: "running" | "stopping" | TerminalState;
    cwd?: string;
    standardPublished: boolean;
    reportedExit: boolean;
    standardSend: Promise<void>;
};

type PendingSync = {
    requested: boolean;
    sessionId: string;
    discover: boolean;
    promise: Promise<void>;
};

const LIVE_POLL_MS = 1_000;
const MAX_INVENTORY_RETRY_MS = 30_000;

/** Tracks foreground commands on both protocols and reports background tasks for AIR and ACP v2. */
export class CodexBackgroundTasks {
    /** The live tasks. A task leaves the map when it ends, so the map holds only the running commands. */
    private readonly tasks = new Map<string, Task>();
    /**
     * The thread of each task that ended while Codex can still list it, for example from a list that started
     * before the end. A task leaves the map when a list of its thread no longer names it.
     */
    private readonly ended = new Map<string, string>();
    /** A terminated command can still send output and an exit after its turn has ended. */
    private readonly stoppedForeground = new Map<string, string>();
    /** Codex can report a command start between turn/interrupt and the final usage update. */
    private readonly lastInterruptedTurn = new Map<string, string>();
    private readonly tracksBackground: boolean;
    private readonly syncs = new Map<string, PendingSync>();
    private readonly unverifiedInventories = new Map<string, string>();
    private appServerGeneration = 0;
    private appServerQueriesEnabled = true;
    private disposed = false;
    private poll: ReturnType<typeof setTimeout> | undefined;

    constructor(
        readonly enabled: boolean,
        private readonly rootSessionId: string,
        private appServer: CodexAppServerClient,
        private readonly session: ACPSessionConnection,
        private readonly standard = false,
        private readonly standardChildren = false,
    ) {
        this.tracksBackground = enabled || standard;
    }

    /** A child without an ACP session only needs foreground tracking for cancellation. */
    async handleNotification(
        notification: ServerNotification,
        sessionId: string | null,
        commandTitle?: string,
    ): Promise<void> {
        if (this.disposed) return;
        const tracksBackground = sessionId !== null && this.tracksBackground;
        if (notification.method === "item/started") {
            const {threadId, turnId, item} = notification.params;
            if (item.type === "commandExecution") {
                const modelCommand = item.source === "agent" || item.source === "unifiedExecStartup";
                const processId = item.processId ?? null;
                if (!modelCommand && (processId === null || !tracksBackground)) return;
                const task = this.remember(threadId, sessionId ?? threadId, {
                    itemId: item.id, processId, command: item.command, cwd: item.cwd,
                }, commandTitle);
                if (modelCommand) {
                    task.launch ??= {turnId, returned: false};
                    if (this.lastInterruptedTurn.get(threadId) === turnId) await this.stopForeground(threadId, turnId);
                }
            } else if (tracksBackground && this.enabled && [...this.tasks.values()].some(task => task.threadId === threadId && task.state === "running")) {
                this.refresh(threadId, sessionId);
            }
        } else if (notification.method === "item/completed" && notification.params.item.type === "commandExecution") {
            const {threadId, item} = notification.params;
            const key = wireTaskId(this.rootSessionId, threadId, item.id);
            if (sessionId === null) {
                this.stoppedForeground.delete(key);
                this.tasks.delete(key);
                return;
            }
            const task = this.tasks.get(key);
            if (!task) return;
            // The v2 event handler has already sent the exit and remaining output.
            task.reportedExit = this.standard;
            await this.finish(task, item.status === "completed" ? "completed" : "failed");
        } else if (notification.method === "thread/tokenUsage/updated" || notification.method === "turn/completed") {
            const {threadId} = notification.params;
            const turnEnded = notification.method === "turn/completed";
            if (turnEnded && tracksBackground) {
                if (this.reportsStandard(sessionId) && notification.params.turn.status !== "inProgress") await this.reconcile(threadId, sessionId);
                else if (this.enabled) this.refresh(threadId, sessionId);
                return;
            }
            // Codex sends usage after the step's tools return. The list may already include the next step's tools.
            const turnId = turnEnded ? notification.params.turn.id : notification.params.turnId;
            let checkTerminals = false;
            for (const task of this.tasks.values()) {
                if (task.threadId !== threadId || task.launch?.turnId !== turnId || task.standardPublished) continue;
                // AIR can replay the buffered command start when the child gets its session.
                if (tracksBackground || sessionId === null && !turnEnded) task.launch.returned = true;
                else this.tasks.delete(task.asyncTaskId);
                checkTerminals = true;
            }
            if (checkTerminals && tracksBackground && this.reportsStandard(sessionId)) await this.reconcile(threadId, sessionId, false);
        }
    }

    refresh(threadId: string = this.rootSessionId, sessionId: string = this.rootSessionId): void {
        void this.reconcile(threadId, sessionId, false);
    }

    async reconcile(threadId: string = this.rootSessionId, sessionId: string = this.rootSessionId, discover = true): Promise<void> {
        try {
            await this.sync(threadId, sessionId, discover);
        } catch (error) {
            if (!this.disposed) logger.error(`Failed to list background terminals for ${threadId}`, error);
        }
    }

    setAppServer(appServer: CodexAppServerClient): void {
        this.appServer = appServer;
        this.appServerGeneration += 1;
        this.appServerQueriesEnabled = true;
    }

    /** Reannounce current entities for a client that did not keep the previous transcript. */
    async snapshot(threadId: string, sessionId: string): Promise<void> {
        if (!this.reportsStandard(sessionId)) return;
        const idle = this.session.forSession(sessionId).isForegroundIdle();
        const seen = [...this.tasks.values()].filter(task => task.threadId === threadId && task.standardPublished);
        // On an active resume, a process whose launch we missed could still be a foreground call.
        if (!idle) await this.setInventoryKnown(threadId, sessionId, false);
        await this.reconcile(threadId, sessionId, idle);
        for (const task of seen) {
            await this.publishStandard(task, this.appServerGeneration, true);
        }
    }

    prepareForAppServerReplacement(): void {
        this.appServerGeneration += 1;
        this.appServerQueriesEnabled = false;
        this.stoppedForeground.clear();
        this.lastInterruptedTurn.clear();
        clearTimeout(this.poll);
        this.poll = undefined;
    }

    async recover(threadId: string, sessionId: string, itemIds: ReadonlySet<string>): Promise<void> {
        if (!this.enabled || !this.canQueryAppServer() || itemIds.size === 0) return;
        const generation = this.appServerGeneration;
        const terminals = await this.listAll(threadId, generation);
        for (const terminal of terminals) {
            if (!this.queryIsCurrent(generation)) return;
            if (!itemIds.has(terminal.itemId)) continue;
            if (this.ended.has(wireTaskId(this.rootSessionId, threadId, terminal.itemId))) continue;
            const task = this.remember(threadId, sessionId, terminal);
            if (task.publication === "unpublished" && task.state === "running") await this.announce(task);
        }
    }

    async finishAll(state: TerminalState): Promise<void> {
        const errors: unknown[] = [];
        for (const task of [...this.tasks.values()]) {
            try {
                await this.finish(task, state);
            } catch (error) {
                errors.push(error);
            }
        }
        if (errors.length > 0) {
            throw new AggregateError(errors, `Failed to finish ${errors.length} background terminal task(s)`);
        }
    }

    async sync(
        threadId: string = this.rootSessionId,
        sessionId: string = this.rootSessionId,
        discover = true,
    ): Promise<void> {
        if (!this.tracksBackground || !this.canQueryAppServer()) return;
        const current = this.syncs.get(threadId);
        if (current) {
            current.requested = true;
            current.sessionId = sessionId;
            current.discover ||= discover;
            return await current.promise;
        }

        const pending: PendingSync = {
            requested: false,
            sessionId,
            discover,
            promise: Promise.resolve(),
        };
        pending.promise = this.syncUntilCurrent(threadId, pending).finally(() => {
            if (this.syncs.get(threadId) === pending) this.syncs.delete(threadId);
        });
        this.syncs.set(threadId, pending);
        await pending.promise;
    }

    async stopForeground(threadId: string, turnId: string): Promise<void> {
        this.lastInterruptedTurn.set(threadId, turnId);
        const commands = [...this.tasks.values()].filter(task =>
            task.threadId === threadId && task.launch?.turnId === turnId && !task.launch.returned
            && !task.standardPublished && task.publication === "unpublished");
        if (commands.length === 0 || !this.canQueryAppServer()) return;
        // The start can omit the process ID, and Codex can reuse a handle after the command exits.
        const generation = this.appServerGeneration;
        const terminals = await this.listAll(threadId, generation);
        if (!this.queryIsCurrent(generation)) return;
        await Promise.all(commands.map(async task => {
            const terminal = terminals.find(entry => entry.itemId === task.itemId
                && (task.processId === null || entry.processId === task.processId));
            if (!terminal) return;
            task.processId = terminal.processId;
            try {
                if (await this.stopTask(task)) this.stoppedForeground.set(task.asyncTaskId, turnId);
            } catch (error) {
                logger.error(`Failed to stop foreground command ${task.itemId}`, error);
            }
        }));
    }

    isStoppedCommand(threadId: string, turnId: string, itemId: string, completed: boolean): boolean {
        const key = wireTaskId(this.rootSessionId, threadId, itemId);
        if (this.stoppedForeground.get(key) !== turnId) return false;
        if (completed) this.stoppedForeground.delete(key);
        return true;
    }

    async stop(taskId: string): Promise<boolean> {
        const task = this.tasks.get(taskId);
        if (!task) return false;
        if (this.standard) return this.cancelTerminal(task.sessionId, task.itemId);
        if (task.publication !== "published") return false;
        return this.stopTask(task);
    }

    async cancelTerminal(sessionId: string, terminalId: string): Promise<boolean> {
        const task = [...this.tasks.values()].find(task => task.sessionId === sessionId && task.itemId === terminalId);
        if (!task) return false;
        await task.standardSend;
        return task.standardPublished && await this.stopTask(task, true);
    }

    private async stopTask(task: Task, verifyLive = false): Promise<boolean> {
        if (!this.canQueryAppServer() || task.processId === null) return false;
        if (!verifyLive && task.state === "stopped" && !task.terminalPublished) {
            await this.finish(task, "stopped");
            return true;
        }
        if (task.state !== "running") return false;
        task.state = "stopping";
        const generation = this.appServerGeneration;
        const processId = task.processId;
        try {
            if (verifyLive) {
                // Codex can accept termination for an exited process that still holds pipes.
                // Check that this item still owns the live handle before asking Codex to stop it.
                const terminals = await this.listAll(task.threadId, generation);
                if (!this.queryIsCurrent(generation) || task.state !== "stopping") return false;
                if (task.processId !== processId) return false;
                if (!terminals.some(entry => entry.itemId === task.itemId && entry.processId === processId)) {
                    await this.finish(task, "stopped");
                    return false;
                }
            }
            const response = await this.appServer.threadBackgroundTerminalsTerminate({
                threadId: task.threadId,
                processId,
            });
            if (!this.queryIsCurrent(generation) || task.processId !== processId) return response.terminated;
            if (!response.terminated) {
                if (task.state === "stopping") task.state = "running";
                if (task.standardPublished) await this.reconcile(task.threadId, task.sessionId, false);
                return false;
            }
            await this.finish(task, "stopped");
            return true;
        } finally {
            if (task.state === "stopping") task.state = "running";
        }
    }

    clear(): void {
        this.disposed = true;
        this.prepareForAppServerReplacement();
        this.tasks.clear();
        this.ended.clear();
        this.syncs.clear();
        this.unverifiedInventories.clear();
    }

    /** Forgets a task that ended and whose end the client has, or never needs. */
    private forget(task: Task): void {
        if (this.tasks.get(task.asyncTaskId) !== task) return;
        this.tasks.delete(task.asyncTaskId);
        if (this.tracksBackground) this.ended.set(task.asyncTaskId, task.threadId);
    }

    private async syncThread(threadId: string, sessionId: string, discover: boolean): Promise<void> {
        const generation = this.appServerGeneration;
        // A list started before a tool returned cannot confirm that its process survived the return.
        const returned = new Set([...this.tasks.values()].filter(task => task.threadId === threadId && task.launch?.returned));
        let terminals: ThreadBackgroundTerminal[];
        try {
            terminals = await this.listAll(threadId, generation);
        } catch (error) {
            if (this.queryIsCurrent(generation)) await this.setInventoryKnown(threadId, sessionId, false);
            throw error;
        }
        if (!this.queryIsCurrent(generation)) return;

        // A new foreground turn may start while the RPC is in flight. Its processes are
        // visible to the list before their start events are delivered on our notification lane.
        const verifying = this.unverifiedInventories.has(threadId);
        const discoverDetached = (discover || verifying && this.session.forSession(sessionId).isForegroundIdle())
            && this.appServer.runningTurnId?.(threadId) === undefined;
        let inventoryKnown = true;
        const listedTaskIds = new Set(terminals.map(terminal => wireTaskId(this.rootSessionId, threadId, terminal.itemId)));
        for (const [taskId, taskThreadId] of [...this.ended]) {
            if (taskThreadId === threadId && !listedTaskIds.has(taskId)) this.ended.delete(taskId);
        }
        for (const terminal of terminals) {
            if (!this.queryIsCurrent(generation)) return;
            if (this.ended.has(wireTaskId(this.rootSessionId, threadId, terminal.itemId))) continue;
            const task = this.remember(threadId, sessionId, terminal);
            if (this.enabled && task.publication === "unpublished" && task.state === "running") await this.announce(task);
            if (this.reportsStandard(sessionId) && (discoverDetached || returned.has(task))
                && task.state === "running" && !task.standardPublished) {
                await this.publishStandard(task, generation);
            }
            if (verifying && !task.standardPublished && task.launch === null) inventoryKnown = false;
        }

        for (const task of [...this.tasks.values()]) {
            if (!this.queryIsCurrent(generation)) return;
            if (task.threadId === threadId
                && (task.publication === "published" || task.standardPublished || this.standard && discoverDetached)
                && (task.state === "running" || task.state === "stopping")
                && !listedTaskIds.has(task.asyncTaskId)) {
                await this.finish(task, "stopped");
            }
        }
        if (this.queryIsCurrent(generation)) await this.setInventoryKnown(threadId, sessionId, inventoryKnown);
    }

    private async setInventoryKnown(threadId: string, sessionId: string, known: boolean): Promise<void> {
        const wasKnown = !this.unverifiedInventories.has(threadId);
        if (known === wasKnown || !this.reportsStandard(sessionId)) return;
        if (known) this.unverifiedInventories.delete(threadId);
        else {
            this.unverifiedInventories.set(threadId, sessionId);
            this.schedulePoll();
        }
        await this.session.forSession(sessionId).setTerminalInventoryKnown(known);
    }

    private async syncUntilCurrent(threadId: string, pending: PendingSync): Promise<void> {
        do {
            pending.requested = false;
            try {
                await this.syncThread(threadId, pending.sessionId, pending.discover);
            } catch (error) {
                if (!pending.requested || !this.canQueryAppServer()) throw error;
            }
        } while (pending.requested && this.canQueryAppServer());
    }

    private async announce(task: Task): Promise<void> {
        if (task.publication === "published") return;
        if (task.announcement !== null) {
            await task.announcement;
            return;
        }

        task.publication = "publishing";
        const announcement = this.publishAnnouncement(task);
        task.announcement = announcement;
        try {
            await announcement;
        } finally {
            if (task.announcement === announcement) task.announcement = null;
        }
        if (isTerminalState(task.state)) await this.publishTerminalState(task);
    }

    private async publishAnnouncement(task: Task): Promise<void> {
        try {
            await this.publishSpawn(task);
            task.publication = "published";
        } catch (error) {
            task.publication = "unpublished";
            throw error;
        }
    }

    private async publishSpawn(task: Task): Promise<void> {
        await this.session.update({
            sessionUpdate: "tool_call_update",
            toolCallId: task.itemId,
            _meta: {
                [JETBRAINS_META_KEY]: {
                    [AIR_META_KEY]: {
                        [AIR_ASYNC_TASKS_KEY]: {
                            [AIR_ASYNC_TASKS_BACKGROUNDED_KEY]: true,
                        },
                    },
                },
            },
        }, task.sessionId);
        await this.session.update({
            sessionUpdate: "async_task_spawned",
            asyncTaskId: task.asyncTaskId,
            name: task.name,
            taskType: "shell",
            showInTranscript: false,
            canStop: true,
            toolCallId: task.itemId,
        }, task.sessionId);
    }

    private publishStandard(task: Task, generation: number, reannounce = false): Promise<void> {
        return this.serializeStandard(task, async () => {
            if (!this.queryIsCurrent(generation) || isTerminalState(task.state)
                || this.tasks.get(task.asyncTaskId) !== task || task.standardPublished && !reannounce) return;
            const view = this.session.forSession(task.sessionId);
            await view.updateTerminal({
                terminalId: task.itemId,
                command: stripShellPrefix(task.name),
                ...(task.cwd !== undefined && isAbsoluteProtocolPath(task.cwd) ? {cwd: task.cwd} : {}),
                capabilities: {cancel: {}},
            });
            if (this.disposed) return;
            task.standardPublished = true;
            if (!isTerminalState(task.state)) {
                await view.setBackgroundItem({type: "terminal", terminalId: task.itemId}, true);
                this.schedulePoll();
            }
        });
    }

    private serializeStandard(task: Task, send: () => Promise<void>): Promise<void> {
        const sent = task.standardSend.then(send);
        task.standardSend = sent.catch(() => {});
        return sent;
    }

    private schedulePoll(delay = LIVE_POLL_MS): void {
        if (this.poll !== undefined || !this.canQueryAppServer()) return;
        this.poll = setTimeout(() => {
            this.poll = undefined;
            const scopes = new Map(this.unverifiedInventories);
            for (const task of this.tasks.values()) {
                if (task.standardPublished && !isTerminalState(task.state)) scopes.set(task.threadId, task.sessionId);
            }
            if (scopes.size === 0) return;
            void Promise.all([...scopes].map(([threadId, sessionId]) => this.reconcile(threadId, sessionId, false))).then(() => {
                if ([...this.tasks.values()].some(task => task.standardPublished)) this.schedulePoll();
                else if (this.unverifiedInventories.size > 0) this.schedulePoll(Math.min(delay * 2, MAX_INVENTORY_RETRY_MS));
            });
        }, delay);
        this.poll.unref();
    }

    private remember(
        threadId: string,
        sessionId: string,
        terminal: ObservedTerminal,
        commandTitle?: string,
    ): Task {
        const asyncTaskId = wireTaskId(this.rootSessionId, threadId, terminal.itemId);
        const existing = this.tasks.get(asyncTaskId);
        if (existing) {
            if (terminal.processId !== null) existing.processId = terminal.processId;
            if (commandTitle !== undefined) existing.name = commandTitle;
            if (terminal.cwd !== undefined) existing.cwd = terminal.cwd;
            return existing;
        }
        const task: Task = {
            threadId,
            sessionId,
            asyncTaskId,
            processId: terminal.processId,
            launch: null,
            itemId: terminal.itemId,
            name: commandTitle ?? terminal.command,
            publication: "unpublished",
            announcement: null,
            terminalUpdate: null,
            terminalPublished: false,
            state: "running",
            ...(terminal.cwd !== undefined ? {cwd: terminal.cwd} : {}),
            standardPublished: false,
            reportedExit: false,
            standardSend: Promise.resolve(),
        };
        this.tasks.set(asyncTaskId, task);
        return task;
    }

    private async finish(task: Task, state: TerminalState): Promise<void> {
        if (task.state === "running" || task.state === "stopping") {
            task.state = state;
        } else if (task.state !== state) {
            return;
        }
        if (task.announcement !== null) await task.announcement;
        if (this.standard) await this.serializeStandard(task, async () => {
            if (!task.standardPublished || this.disposed) return;
            const view = this.session.forSession(task.sessionId);
            await view.updateTerminal({
                terminalId: task.itemId,
                ...(task.reportedExit ? {} : {exitStatus: {exitCode: null, signal: null}}),
                capabilities: null,
            });
            task.standardPublished = false;
            await view.setBackgroundItem({type: "terminal", terminalId: task.itemId}, false);
        });
        if (task.publication === "published") await this.publishTerminalState(task);
        else this.forget(task);
    }

    private async publishTerminalState(task: Task): Promise<void> {
        if (!isTerminalState(task.state) || task.terminalPublished) return;
        if (task.terminalUpdate !== null) {
            await task.terminalUpdate;
            return;
        }
        const terminalUpdate = this.session.update({
            sessionUpdate: "async_task_state_update",
            asyncTaskId: task.asyncTaskId,
            state: task.state,
            toolCallId: task.itemId,
        }, task.sessionId);
        task.terminalUpdate = terminalUpdate;
        try {
            await terminalUpdate;
            task.terminalPublished = true;
            this.forget(task);
        } finally {
            if (task.terminalUpdate === terminalUpdate) task.terminalUpdate = null;
        }
    }

    private async listAll(threadId: string, generation: number): Promise<ThreadBackgroundTerminal[]> {
        const terminals: ThreadBackgroundTerminal[] = [];
        for await (const page of this.appServer.backgroundTerminalPages(threadId)) {
            if (!this.queryIsCurrent(generation)) return [];
            terminals.push(...page);
        }
        return terminals;
    }

    private reportsStandard(sessionId: string): boolean {
        return this.standard && (sessionId === this.rootSessionId || this.standardChildren);
    }

    private canQueryAppServer(): boolean {
        return !this.disposed && this.appServerQueriesEnabled;
    }

    private queryIsCurrent(generation: number): boolean {
        return this.canQueryAppServer() && generation === this.appServerGeneration;
    }
}

function isTerminalState(state: Task["state"]): state is TerminalState {
    return state === "completed" || state === "failed" || state === "stopped";
}

function wireTaskId(rootSessionId: string, threadId: string, itemId: string): string {
    return threadId === rootSessionId ? itemId : `${threadId}:${itemId}`;
}
