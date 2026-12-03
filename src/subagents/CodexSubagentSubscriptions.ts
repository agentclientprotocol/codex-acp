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

type SessionEntry = {
    current: Subscription;
    children: Set<string>;
    childParents: Map<string, string>;
    releasedChildren: Set<string>;
};

/** Discovers child threads and keeps their output/interaction boundary negotiated. */
export class CodexSubagentSubscriptions {
    private readonly sessions = new Map<string, SessionEntry>();

    constructor(private readonly client: CodexAppServerClient) {}

    subscribe(subscription: Subscription): void {
        const existing = this.sessions.get(subscription.rootSessionId);
        if (existing) {
            existing.current = subscription;
            return;
        }

        const session = {
            current: subscription,
            children: new Set<string>(),
            childParents: new Map<string, string>(),
            releasedChildren: new Set<string>(),
        };
        this.sessions.set(subscription.rootSessionId, session);
        this.client.onServerNotification(subscription.rootSessionId, (event) => {
            if (this.sessions.get(subscription.rootSessionId) !== session) return;
            // Register synchronously: app-server may emit child output directly
            // after the spawning collaboration item.
            this.discover(session, event);
            session.current.observeWorkEnd?.(event);
            session.current.dispatch(event);
        });
        this.registerInteractiveHandlers(session, subscription.rootSessionId);
    }

    capture(rootSessionId: string): object | null {
        return this.sessions.get(rootSessionId) ?? null;
    }

    isCurrent(rootSessionId: string, captured: object | null): boolean {
        return (this.sessions.get(rootSessionId) ?? null) === captured;
    }

    commitChildRelease(rootSessionId: string, captured: object | null, childThreadId: string): boolean {
        const session = this.sessions.get(rootSessionId);
        if (!captured || session !== captured || !session.children.has(childThreadId)) return false;
        session.releasedChildren.add(childThreadId);
        return true;
    }

    clearCaptured(
        rootSessionId: string,
        captured: object | null,
    ): boolean {
        if (!this.isCurrent(rootSessionId, captured)) return false;
        this.clear(rootSessionId);
        return true;
    }

    clear(rootSessionId: string): void {
        const session = this.sessions.get(rootSessionId);
        const children = [...session?.children ?? []];
        this.sessions.delete(rootSessionId);
        for (const childSessionId of children) {
            const parent = [...this.sessions.entries()].find(([ownerRoot]) =>
                this.verifiedChildThreadIds(ownerRoot).includes(childSessionId))?.[1];
            if (this.sessions.has(childSessionId)) continue;
            if (parent) this.registerChildHandlers(parent, childSessionId);
            else this.client.clearThreadHandlers(childSessionId);
        }
        const parent = [...this.sessions.entries()].find(([ownerRoot]) =>
            this.verifiedChildThreadIds(ownerRoot).includes(rootSessionId))?.[1];
        if (parent) this.registerChildHandlers(parent, rootSessionId);
        else this.client.clearThreadHandlers(rootSessionId);
    }

    hasOtherOwner(
        threadId: string,
        closingRootSessionId: string,
        isRootOpenReserved: (sessionId: string) => boolean = () => false,
    ): boolean {
        if (threadId !== closingRootSessionId && this.sessions.has(threadId) && !isRootOpenReserved(threadId)) return true;
        return [...this.sessions.entries()].some(([rootId, session]) =>
            rootId !== closingRootSessionId && this.verifiedChildThreadIds(rootId).includes(threadId));
    }

    retainedThreadIds(
        rootSessionId: string,
        candidates: Iterable<string>,
        additionalRetained: Iterable<string> = [],
        isRootOpenReserved: (sessionId: string) => boolean = () => false,
    ): Set<string> {
        const retained = new Set(additionalRetained);
        for (const threadId of candidates) {
            if (this.hasOtherOwner(threadId, rootSessionId, isRootOpenReserved)) retained.add(threadId);
        }
        return retained;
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

    async readChildThread(threadId: string): Promise<Thread | null> {
        const owners = [...this.sessions.values()].filter(session => session.children.has(threadId));
        const {thread} = await this.client.threadRead({threadId});
        if (!thread || thread.id !== threadId) return null;
        for (const session of owners) {
            if (this.sessions.get(session.current.rootSessionId) === session) this.rememberParent(session, thread);
        }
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
        const released = this.sessions.get(rootSessionId)?.releasedChildren ?? new Set<string>();
        return [...owned].filter(threadId => !released.has(threadId));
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

    private discover(session: SessionEntry, event: ServerNotification): void {
        if (event.method === "thread/started") {
            const {thread} = event.params;
            if (session.releasedChildren.delete(thread.id) && session.children.has(thread.id)
                && !this.hasOtherOwner(thread.id, session.current.rootSessionId)) {
                this.registerChildHandlers(session, thread.id);
            }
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
        for (const childSessionId of childSessionIds) {
            if (childSessionId.trim() === "") continue;
            if (childSessionId === session.current.rootSessionId
                || childSessionId === event.params.threadId
                || session.children.has(childSessionId) && !session.releasedChildren.delete(childSessionId)) {
                continue;
            }
            if (session.children.has(childSessionId)) {
                if (!this.hasOtherOwner(childSessionId, session.current.rootSessionId)) this.registerChildHandlers(session, childSessionId);
            } else {
                this.attachChild(session, childSessionId);
            }
        }
    }

    private attachChild(session: SessionEntry, childSessionId: string): boolean {
        if (childSessionId === session.current.rootSessionId || session.children.has(childSessionId)) return false;
        const hasExistingOwner = this.hasOtherOwner(childSessionId, session.current.rootSessionId);
        session.children.add(childSessionId);
        for (const other of this.sessions.values()) {
            if (other === session || !other.children.has(childSessionId)) continue;
            this.copyVerifiedDescendants(other, session, childSessionId);
        }
        if (!hasExistingOwner) this.registerChildHandlers(session, childSessionId);
        return true;
    }

    private registerChildHandlers(session: SessionEntry, childSessionId: string): void {
        this.client.onServerNotification(childSessionId, event => {
            if (this.sessions.get(session.current.rootSessionId) !== session || !session.children.has(childSessionId)
                || (event.params as {threadId?: unknown}).threadId !== childSessionId) return;
            this.discover(session, event);
            session.current.observeWorkEnd?.(event);
            if (session.current.subagentProtocol !== "hidden") session.current.dispatch(event);
            else session.current.enqueueInteraction(this.rootAttributed(event, session.current.rootSessionId));
        });
        this.registerInteractiveHandlers(session, childSessionId);
    }

    private detachChild(session: SessionEntry, childSessionId: string): void {
        if (this.sessions.get(session.current.rootSessionId) !== session || !session.children.delete(childSessionId)) return;
        session.childParents.delete(childSessionId);
        if (!this.sessions.has(childSessionId)) this.client.clearThreadHandlers(childSessionId);
    }

    private rememberParent(session: SessionEntry, thread: Thread): void {
        if (thread.status.type === "notLoaded" || thread.parentThreadId === null) session.childParents.delete(thread.id);
        else session.childParents.set(thread.id, thread.parentThreadId);
        const rootThreadId = session.current.rootSessionId;
        for (const owner of this.sessions.values()) {
            if (owner === session || !owner.children.has(rootThreadId)) continue;
            this.copyVerifiedDescendants(session, owner, rootThreadId);
        }
    }

    private copyVerifiedDescendants(source: SessionEntry, target: SessionEntry, rootThreadId: string): void {
        const reachable = new Set([rootThreadId]);
        let changed: boolean;
        do {
            changed = false;
            for (const [threadId, parentId] of source.childParents) {
                if (!reachable.has(parentId) || target.children.has(threadId)) continue;
                target.children.add(threadId);
                target.childParents.set(threadId, parentId);
                reachable.add(threadId);
                changed = true;
            }
        } while (changed);
    }

    private registerInteractiveHandlers(session: SessionEntry, targetSessionId: string): void {
        this.client.onApprovalRequest(targetSessionId, {
            handleCommandExecution: async (params) => {
                await session.current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(session, targetSessionId);
                if (sessionId === null) return {decision: "cancel"};
                const current = session.current;
                const request = () => this.isCurrentRoute(session, targetSessionId)
                    ? current.approvalHandler.handleCommandExecution({...params, threadId: sessionId})
                    : Promise.resolve({decision: "cancel" as const});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
            handleFileChange: async (params) => {
                await session.current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(session, targetSessionId);
                if (sessionId === null) return {decision: "cancel"};
                const current = session.current;
                const request = () => this.isCurrentRoute(session, targetSessionId)
                    ? current.approvalHandler.handleFileChange({...params, threadId: sessionId})
                    : Promise.resolve({decision: "cancel" as const});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
            handlePermissionsRequest: async (params) => {
                await session.current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(session, targetSessionId);
                if (sessionId === null) return {permissions: {}, scope: "turn", strictAutoReview: false};
                const current = session.current;
                const request = () => this.isCurrentRoute(session, targetSessionId)
                    ? current.approvalHandler.handlePermissionsRequest({...params, threadId: sessionId})
                    : Promise.resolve({permissions: {}, scope: "turn" as const, strictAutoReview: false});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
        });
        this.client.onElicitationRequest(targetSessionId, {
            handleElicitation: async (params) => {
                await session.current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(session, targetSessionId);
                if (sessionId === null) return {action: "cancel", content: null, _meta: null};
                const current = session.current;
                const request = () => this.isCurrentRoute(session, targetSessionId)
                    ? current.elicitationHandler.handleElicitation({...params, threadId: sessionId})
                    : Promise.resolve({action: "cancel" as const, content: null, _meta: null});
                return current.withUserAction ? current.withUserAction(sessionId, undefined, request, params.turnId) : request();
            },
            handleUserInput: async (params) => {
                await session.current.waitForRootNotifications();
                const sessionId = await this.interactionSessionId(session, targetSessionId);
                if (sessionId === null) return {answers: {}};
                const current = session.current;
                const request = () => this.isCurrentRoute(session, targetSessionId)
                    ? current.elicitationHandler.handleUserInput({...params, threadId: sessionId})
                    : Promise.resolve({answers: {}});
                return current.withUserAction ? current.withUserAction(sessionId, params.itemId, request, params.turnId) : request();
            },
        });
    }

    private async interactionSessionId(
        session: SessionEntry,
        targetSessionId: string,
    ): Promise<string | null> {
        if (!this.isCurrentRoute(session, targetSessionId)) return null;
        const subscription = session.current;
        if (targetSessionId === subscription.rootSessionId) return targetSessionId;
        if (subscription.subagentProtocol === "hidden") return subscription.rootSessionId;
        const childSessionId = await subscription.waitForChildSession(targetSessionId);
        if (!this.isCurrentRoute(session, targetSessionId)) return null;
        return childSessionId;
    }

    private isCurrentRoute(session: SessionEntry, targetSessionId: string): boolean {
        if (this.sessions.get(session.current.rootSessionId) !== session) return false;
        return targetSessionId === session.current.rootSessionId
            || session.children.has(targetSessionId) && !session.releasedChildren.has(targetSessionId);
    }

    private rootAttributed(event: ServerNotification, rootSessionId: string): ServerNotification {
        if (typeof (event.params as {threadId?: unknown}).threadId !== "string") return event;
        return {
            ...event,
            params: {...event.params, threadId: rootSessionId},
        } as ServerNotification;
    }
}
