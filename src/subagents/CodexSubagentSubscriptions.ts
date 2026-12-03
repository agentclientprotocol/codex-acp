import type {
    ApprovalHandler,
    CodexAppServerClient,
    ElicitationHandler,
} from "../CodexAppServerClient";
import type {ServerNotification} from "../app-server";
import type {Thread} from "../app-server/v2";
import {logger} from "../Logger";
import type {SubagentProtocol} from "./AcpSubagents";
import {isRootAgentPath, threadSpawnSource} from "./CodexAgentPath";

export type SubagentInteraction = <T>(
    sessionId: string, itemId: string | undefined, request: () => Promise<T>, turnId?: string | null,
) => Promise<T>;

type Subscription = {
    rootSessionId: string;
    subagentProtocol: SubagentProtocol;
    dispatch(event: ServerNotification): void;
    handleNotification(event: ServerNotification): void | Promise<void>;
    enqueueInteraction(event: ServerNotification): void;
    approvalHandler: ApprovalHandler;
    elicitationHandler: ElicitationHandler;
    waitForRootNotifications(): Promise<void>;
    waitForChildSession(childThreadId: string): Promise<string | null>;
    withUserAction?: SubagentInteraction;
    observeWorkEnd?: (event: ServerNotification) => void;
};

type SessionSubscription = {
    current: Subscription;
    children: Set<string>;
    childParents: Map<string, string>;
    /** The agent path that Codex gave a child, when an activity item named it. */
    childPaths: Map<string, string>;
    /** The children that a spawn named and whose first turn has not started. */
    starting: Set<string>;
};

/** Discovers child threads and keeps their output/interaction boundary negotiated. */
export class CodexSubagentSubscriptions {
    private readonly sessions = new Map<string, SessionSubscription>();

    constructor(private readonly client: CodexAppServerClient) {}

    subscribe(subscription: Subscription): void {
        const existing = this.sessions.get(subscription.rootSessionId);
        if (existing) {
            existing.current = subscription;
            return;
        }

        const session = {
            current: subscription, children: new Set<string>(), childParents: new Map<string, string>(),
            childPaths: new Map<string, string>(), starting: new Set<string>(),
        };
        this.sessions.set(subscription.rootSessionId, session);
        this.client.onServerNotification(subscription.rootSessionId, (event) => {
            // Register synchronously: app-server may emit child output directly
            // after the spawning collaboration item.
            this.discover(session, event);
            session.current.observeWorkEnd?.(event);
            session.current.dispatch(event);
        });
        this.registerInteractiveHandlers(session, subscription.rootSessionId);
    }

    clear(rootSessionId: string): void {
        for (const childSessionId of this.sessions.get(rootSessionId)?.children ?? []) {
            this.client.clearThreadHandlers(childSessionId);
        }
        this.sessions.delete(rootSessionId);
    }

    /** Already on the notification lane; buffered events precede later live events. */
    async drain(rootSessionId: string, notifications: ServerNotification[]): Promise<void> {
        const session = this.sessions.get(rootSessionId);
        if (!session) return;
        for (const notification of notifications) {
            try { await session.current.handleNotification(notification); }
            catch (error) { logger.error("Error handling buffered Codex session notification", error); }
        }
    }

    isChildThread(threadId: string): boolean {
        return [...this.sessions.values()].some(session => session.children.has(threadId));
    }

    childThreadIds(rootSessionId: string): string[] {
        return [...this.sessions.get(rootSessionId)?.children ?? []];
    }

    /**
     * The children of a session that work: a turn of the child runs, or a spawn named the child and its first
     * turn has not started. Each entry is the agent path of the child, or `null` when no activity item named it.
     */
    workingChildren(rootSessionId: string): Array<string | null> {
        const session = this.sessions.get(rootSessionId);
        if (!session) return [];
        return [...session.children]
            .filter(id => session.starting.has(id) || this.client.runningTurnId?.(id) !== undefined)
            .map(id => session.childPaths.get(id) ?? null);
    }

    async readChildThread(threadId: string): Promise<Thread | null> {
        const session = [...this.sessions.values()].find(session => session.children.has(threadId));
        const {thread} = await this.client.threadRead({threadId});
        if (!thread || thread.id !== threadId) return null;
        if (session && this.sessions.get(session.current.rootSessionId) === session) this.rememberParent(session, thread);
        return thread;
    }

    /** Use observed ownership, without waiting on unrelated metadata reads during close. */
    verifiedChildThreadIds(rootSessionId: string): string[] {
        const parents = this.sessions.get(rootSessionId)?.childParents ?? new Map<string, string>();
        const owned = new Set([rootSessionId]);
        let changed: boolean;
        do {
            changed = false;
            for (const [threadId, parentId] of parents) {
                if (!owned.has(threadId) && owned.has(parentId)) {
                    owned.add(threadId);
                    changed = true;
                }
            }
        } while (changed);
        owned.delete(rootSessionId);
        return [...owned];
    }

    async restoreChild(rootSessionId: string, parentThreadId: string, thread: Thread): Promise<Thread | null> {
        const session = this.sessions.get(rootSessionId);
        if (!session || session.children.has(thread.id) || thread.parentThreadId !== parentThreadId
            || (parentThreadId !== rootSessionId && !session.children.has(parentThreadId))) return null;
        if (!this.attachChild(session, thread.id)) return null;
        this.rememberParent(session, thread);
        if (thread.status.type === "notLoaded") return null;
        try {
            const response = await this.client.threadResume({threadId: thread.id, excludeTurns: true});
            if (this.sessions.get(rootSessionId) === session && response.thread.id === thread.id
                && response.thread.parentThreadId === parentThreadId && response.thread.status.type !== "notLoaded") return response.thread;
        } catch (error) {
            this.detachChild(session, thread.id);
            throw error;
        }
        this.detachChild(session, thread.id);
        return null;
    }

    private discover(session: SessionSubscription, event: ServerNotification): void {
        if (event.method === "thread/started") {
            const {thread} = event.params;
            if (session.current.subagentProtocol === "standard" && !session.children.has(thread.id) && thread.id !== session.current.rootSessionId) {
                const spawn = threadSpawnSource(thread);
                if (spawn && (spawn.parent_thread_id === session.current.rootSessionId || session.children.has(spawn.parent_thread_id))) {
                    this.attachChild(session, thread.id);
                }
            }
            if (session.children.has(thread.id)) this.rememberParent(session, thread);
            return;
        }
        if (event.method !== "item/started" && event.method !== "item/completed") {
            return;
        }
        const item = event.params.item;
        const childSessionIds = item.type === "collabAgentToolCall" && item.tool === "spawnAgent"
            ? item.receiverThreadIds
            : item.type === "subAgentActivity" && item.kind !== "interrupted" && !isRootAgentPath(item.agentPath)
                ? [item.agentThreadId]
                : [];
        const spawn = item.type === "collabAgentToolCall" || item.type === "subAgentActivity" && item.kind === "started";
        for (const childSessionId of childSessionIds) {
            if (childSessionId.trim() === "") continue;
            if (childSessionId === session.current.rootSessionId || childSessionId === event.params.threadId) continue;
            // Codex starts the first turn of a child after the spawn, and that can be after the turn of its parent ended.
            if (!session.children.has(childSessionId) && this.attachChild(session, childSessionId)
                && spawn && this.client.runningTurnId?.(childSessionId) === undefined) {
                session.starting.add(childSessionId);
            }
            if (item.type === "subAgentActivity" && session.children.has(childSessionId)) {
                session.childPaths.set(childSessionId, item.agentPath);
            }
        }
    }

    private attachChild(session: SessionSubscription, childSessionId: string): boolean {
        if ([...this.sessions.values()].some(other => other !== session
            && (other.current.rootSessionId === childSessionId || other.children.has(childSessionId)))) return false;
        session.children.add(childSessionId);
        this.client.onServerNotification(childSessionId, event => {
            if ((event.params as {threadId?: unknown}).threadId !== childSessionId) return;
            if (event.method === "turn/started" || event.method === "thread/closed") session.starting.delete(childSessionId);
            this.discover(session, event);
            session.current.observeWorkEnd?.(event);
            if (session.current.subagentProtocol !== "hidden") session.current.dispatch(event);
            else session.current.enqueueInteraction(this.rootAttributed(event, session.current.rootSessionId));
        });
        this.registerInteractiveHandlers(session, childSessionId);
        return true;
    }

    private detachChild(session: SessionSubscription, childSessionId: string): void {
        if (this.sessions.get(session.current.rootSessionId) !== session || !session.children.delete(childSessionId)) return;
        session.childParents.delete(childSessionId);
        session.childPaths.delete(childSessionId);
        session.starting.delete(childSessionId);
        if (!this.sessions.has(childSessionId)) this.client.clearThreadHandlers(childSessionId);
    }

    private rememberParent(session: SessionSubscription, thread: Thread): void {
        if (thread.status.type === "notLoaded" || thread.parentThreadId === null) session.childParents.delete(thread.id);
        else session.childParents.set(thread.id, thread.parentThreadId);
    }

    private registerInteractiveHandlers(session: SessionSubscription, targetSessionId: string): void {
        this.client.onApprovalRequest(targetSessionId, {
            handleCommandExecution: async (params) => {
                const current = session.current;
                await current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(current, targetSessionId);
                if (sessionId === null) return {decision: "cancel"};
                const request = () => current.approvalHandler.handleCommandExecution({...params, threadId: sessionId});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
            handleFileChange: async (params) => {
                const current = session.current;
                await current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(current, targetSessionId);
                if (sessionId === null) return {decision: "cancel"};
                const request = () => current.approvalHandler.handleFileChange({...params, threadId: sessionId});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
            handlePermissionsRequest: async (params) => {
                const current = session.current;
                await current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(current, targetSessionId);
                if (sessionId === null) return {permissions: {}, scope: "turn", strictAutoReview: false};
                const request = () => current.approvalHandler.handlePermissionsRequest({...params, threadId: sessionId});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
        });
        this.client.onElicitationRequest(targetSessionId, {
            handleElicitation: async (params) => {
                const current = session.current;
                await current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(current, targetSessionId);
                if (sessionId === null) return {action: "cancel", content: null, _meta: null};
                const request = () => current.elicitationHandler.handleElicitation({...params, threadId: sessionId});
                return current.withUserAction ? current.withUserAction(sessionId, undefined, request, params.turnId) : request();
            },
            handleUserInput: async (params) => {
                const current = session.current;
                await current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(current, targetSessionId);
                if (sessionId === null) return {answers: {}};
                const request = () => current.elicitationHandler.handleUserInput({...params, threadId: sessionId});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
        });
    }

    private async interactionSessionId(
        subscription: Subscription,
        targetSessionId: string,
    ): Promise<string | null> {
        if (targetSessionId === subscription.rootSessionId) return targetSessionId;
        if (subscription.subagentProtocol === "hidden") return subscription.rootSessionId;
        return await subscription.waitForChildSession(targetSessionId);
    }

    private rootAttributed(event: ServerNotification, rootSessionId: string): ServerNotification {
        if (typeof (event.params as {threadId?: unknown}).threadId !== "string") return event;
        return {
            ...event,
            params: {...event.params, threadId: rootSessionId},
        } as ServerNotification;
    }
}
