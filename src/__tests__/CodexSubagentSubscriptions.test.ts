import {describe, expect, it, vi} from "vitest";
import type {CodexAppServerClient} from "../CodexAppServerClient";
import type {ServerNotification} from "../app-server";
import {CodexSubagentSubscriptions} from "../subagents/CodexSubagentSubscriptions";
import {createThread, itemStarted} from "./CodexACPAgent/v2-prompt-harness";

describe("Subagent cleanup ownership", () => {
    it("restores the surviving parent's child route when the child session closes first", () => {
        const handlers = new Map<string, (event: ServerNotification) => void>();
        const client = {
            onServerNotification: (id: string, handler: (event: ServerNotification) => void) => { handlers.set(id, handler); },
            onApprovalRequest: vi.fn(), onElicitationRequest: vi.fn(), clearThreadHandlers: vi.fn(),
        } as unknown as CodexAppServerClient;
        const subscriptions = new CodexSubagentSubscriptions(client);
        const parentDispatch = vi.fn();
        const subscription = (rootSessionId: string, dispatch: typeof parentDispatch) => ({
            rootSessionId, subagentProtocol: "standard" as const, dispatch, handleNotification: vi.fn(),
            enqueueInteraction: vi.fn(), approvalHandler: {} as never, elicitationHandler: {} as never,
            waitForRootNotifications: async () => {}, waitForChildSession: async () => null,
        });
        subscriptions.subscribe(subscription("root", parentDispatch));
        const childStarted = itemStarted({type: "subAgentActivity", id: "spawn", agentThreadId: "child",
            agentPath: "/root/child", model: null, reasoningEffort: null, kind: "started"});
        handlers.get("root")!(childStarted);
        handlers.get("root")!({method: "thread/started", params: {thread: {
            ...createThread(), id: "child", parentThreadId: "root",
        }}} as ServerNotification);
        const childDispatch = vi.fn();
        subscriptions.subscribe(subscription("child", childDispatch));
        parentDispatch.mockClear();

        expect(subscriptions.hasOtherOwner("child", "root")).toBe(true);
        subscriptions.clear("child");
        handlers.get("child")!({method: "thread/name/updated", params: {threadId: "child", threadName: "parent route"}} as ServerNotification);

        expect(parentDispatch).toHaveBeenCalledTimes(1);
        expect(client.clearThreadHandlers).not.toHaveBeenCalledWith("child");
    });

    it("keeps an independent child's route when the parent session closes first", () => {
        const handlers = new Map<string, (event: ServerNotification) => void>();
        const client = {
            onServerNotification: (id: string, handler: (event: ServerNotification) => void) => { handlers.set(id, handler); },
            onApprovalRequest: vi.fn(), onElicitationRequest: vi.fn(), clearThreadHandlers: vi.fn(),
        } as unknown as CodexAppServerClient;
        const subscriptions = new CodexSubagentSubscriptions(client);
        const parentDispatch = vi.fn();
        const childDispatch = vi.fn();
        const subscription = (rootSessionId: string, dispatch: typeof parentDispatch) => ({
            rootSessionId, subagentProtocol: "standard" as const, dispatch, handleNotification: vi.fn(),
            enqueueInteraction: vi.fn(), approvalHandler: {} as never, elicitationHandler: {} as never,
            waitForRootNotifications: async () => {}, waitForChildSession: async () => null,
        });
        subscriptions.subscribe(subscription("parent", parentDispatch));
        const childStarted = itemStarted({type: "subAgentActivity", id: "spawn", agentThreadId: "child",
            agentPath: "/root/child", model: null, reasoningEffort: null, kind: "started"});
        handlers.get("parent")!({...childStarted, params: {...childStarted.params, threadId: "parent"}} as ServerNotification);
        handlers.get("parent")!({method: "thread/started", params: {thread: {
            ...createThread(), id: "child", parentThreadId: "parent",
        }}} as ServerNotification);
        subscriptions.subscribe(subscription("child", childDispatch));

        subscriptions.clear("parent");
        handlers.get("child")!({method: "thread/name/updated", params: {threadId: "child", threadName: "child route"}} as ServerNotification);

        expect(childDispatch).toHaveBeenCalledTimes(1);
        expect(client.clearThreadHandlers).not.toHaveBeenCalledWith("child");
    });

    it("records parent ownership when the independent child opens before discovery", () => {
        const handlers = new Map<string, (event: ServerNotification) => void>();
        const client = {
            onServerNotification: (id: string, handler: (event: ServerNotification) => void) => { handlers.set(id, handler); },
            onApprovalRequest: vi.fn(), onElicitationRequest: vi.fn(), clearThreadHandlers: vi.fn(),
        } as unknown as CodexAppServerClient;
        const subscriptions = new CodexSubagentSubscriptions(client);
        const dispatch = vi.fn();
        const subscription = (rootSessionId: string, ownerDispatch = vi.fn()) => ({
            rootSessionId, subagentProtocol: "standard" as const, dispatch: ownerDispatch, handleNotification: vi.fn(),
            enqueueInteraction: vi.fn(), approvalHandler: {} as never, elicitationHandler: {} as never,
            waitForRootNotifications: async () => {}, waitForChildSession: async () => null,
        });
        subscriptions.subscribe(subscription("child"));
        subscriptions.subscribe(subscription("parent", dispatch));
        const childStarted = itemStarted({type: "subAgentActivity", id: "spawn", agentThreadId: "child",
            agentPath: "/root/child", model: null, reasoningEffort: null, kind: "started"});
        handlers.get("parent")!({...childStarted, params: {...childStarted.params, threadId: "parent"}} as ServerNotification);
        handlers.get("parent")!({method: "thread/started", params: {thread: {
            ...createThread(), id: "child", parentThreadId: "parent",
        }}} as ServerNotification);
        dispatch.mockClear();

        expect(subscriptions.hasOtherOwner("child", "parent")).toBe(true);
        subscriptions.clear("child");
        handlers.get("child")!({method: "thread/name/updated", params: {threadId: "child", threadName: "restored"}} as ServerNotification);
        expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it("commits child release to the captured entry and ignores stale final clear", () => {
        const handlers = new Map<string, (event: ServerNotification) => void>();
        const client = {
            onServerNotification: (id: string, handler: (event: ServerNotification) => void) => { handlers.set(id, handler); },
            onApprovalRequest: vi.fn(), onElicitationRequest: vi.fn(), clearThreadHandlers: vi.fn(),
        } as unknown as CodexAppServerClient;
        const subscriptions = new CodexSubagentSubscriptions(client);
        const subscription = (rootSessionId: string, dispatch = vi.fn()) => ({
            rootSessionId, subagentProtocol: "standard" as const, dispatch, handleNotification: vi.fn(),
            enqueueInteraction: vi.fn(), approvalHandler: {} as never, elicitationHandler: {} as never,
            waitForRootNotifications: async () => {}, waitForChildSession: async () => null,
        });
        subscriptions.subscribe(subscription("root"));
        const childStarted = itemStarted({type: "subAgentActivity", id: "spawn", agentThreadId: "child",
            agentPath: "/root/child", model: null, reasoningEffort: null, kind: "started"});
        handlers.get("root")!({...childStarted, params: {...childStarted.params, threadId: "root"}} as ServerNotification);
        handlers.get("root")!({method: "thread/started", params: {thread: {
            ...createThread(), id: "child", parentThreadId: "root",
        }}} as ServerNotification);
        const captured = subscriptions.capture("root");
        expect(subscriptions.commitChildRelease("root", captured, "child")).toBe(true);
        expect(subscriptions.verifiedChildThreadIds("root")).toEqual([]);

        subscriptions.clear("root");
        const replacementDispatch = vi.fn();
        subscriptions.subscribe(subscription("root", replacementDispatch));
        expect(subscriptions.clearCaptured("root", captured)).toBe(false);
        handlers.get("root")!({method: "thread/name/updated", params: {threadId: "root", threadName: "replacement"}} as ServerNotification);
        expect(replacementDispatch).toHaveBeenCalledTimes(1);
    });

    it("shares verified nested ownership with an independently opened child root", () => {
        const handlers = new Map<string, (event: ServerNotification) => void>();
        const client = {
            onServerNotification: (id: string, handler: (event: ServerNotification) => void) => { handlers.set(id, handler); },
            onApprovalRequest: vi.fn(), onElicitationRequest: vi.fn(), clearThreadHandlers: vi.fn(),
        } as unknown as CodexAppServerClient;
        const subscriptions = new CodexSubagentSubscriptions(client);
        const subscription = (rootSessionId: string) => ({
            rootSessionId, subagentProtocol: "standard" as const, dispatch: vi.fn(), handleNotification: vi.fn(),
            enqueueInteraction: vi.fn(), approvalHandler: {} as never, elicitationHandler: {} as never,
            waitForRootNotifications: async () => {}, waitForChildSession: async () => null,
        });
        subscriptions.subscribe(subscription("child"));
        subscriptions.subscribe(subscription("parent"));
        const childStarted = itemStarted({type: "subAgentActivity", id: "spawn-child", agentThreadId: "child",
            agentPath: "/root/child", model: null, reasoningEffort: null, kind: "started"});
        handlers.get("parent")!({...childStarted, params: {...childStarted.params, threadId: "parent"}} as ServerNotification);
        handlers.get("parent")!({method: "thread/started", params: {thread: {
            ...createThread(), id: "child", parentThreadId: "parent",
        }}} as ServerNotification);

        const grandchildStarted = itemStarted({type: "subAgentActivity", id: "spawn-grandchild", agentThreadId: "grandchild",
            agentPath: "/root/grandchild", model: null, reasoningEffort: null, kind: "started"});
        handlers.get("child")!({...grandchildStarted, params: {...grandchildStarted.params, threadId: "child"}} as ServerNotification);
        handlers.get("child")!({method: "thread/started", params: {thread: {
            ...createThread(), id: "grandchild", parentThreadId: "child",
        }}} as ServerNotification);

        expect(subscriptions.verifiedChildThreadIds("parent")).toEqual(expect.arrayContaining(["child", "grandchild"]));
        expect(subscriptions.retainedThreadIds("parent", ["grandchild"])).toContain("grandchild");
    });

    it("returns only loaded descendants with a verified chain to the root", async () => {
        const handlers = new Map<string, (event: ServerNotification) => void>();
        const metadata: Record<string, {parent: string; loaded?: boolean; id?: string}> = {
            child: {parent: "root"},
            nested: {parent: "child"},
            foreign: {parent: "another-root"},
            orphan: {parent: "foreign"},
            unloaded: {parent: "root", loaded: false},
            mismatch: {parent: "root", id: "wrong"},
        };
        const client = {
            onServerNotification: (id: string, handler: (event: ServerNotification) => void) => { handlers.set(id, handler); },
            onApprovalRequest: vi.fn(),
            onElicitationRequest: vi.fn(),
            threadRead: vi.fn(async ({threadId}: {threadId: string}) => {
                const entry = metadata[threadId]!;
                return {thread: {...createThread(), id: entry.id ?? threadId, parentThreadId: entry.parent,
                    status: {type: entry.loaded === false ? "notLoaded" : "idle"}}};
            }),
        } as unknown as CodexAppServerClient;
        const subscriptions = new CodexSubagentSubscriptions(client);
        subscriptions.subscribe({
            rootSessionId: "root", subagentProtocol: "hidden", dispatch: vi.fn(), handleNotification: vi.fn(),
            enqueueInteraction: vi.fn(),
            approvalHandler: {} as never, elicitationHandler: {} as never,
            waitForRootNotifications: async () => {}, waitForChildSession: async () => null,
        });
        for (const id of Object.keys(metadata)) {
            const event = itemStarted({type: "subAgentActivity", id: `activity-${id}`, model: null, reasoningEffort: null,
                agentThreadId: id, agentPath: `/root/${id}`, kind: "started"});
            handlers.get("root")!({...event, params: {...event.params, threadId: "root"}} as ServerNotification);
        }
        for (const id of Object.keys(metadata)) await subscriptions.readChildThread(id);
        vi.mocked(client.threadRead).mockClear();
        expect(subscriptions.verifiedChildThreadIds("root")).toEqual(["child", "nested"]);
        expect(subscriptions.verifiedChildThreadIds("unknown")).toEqual([]);
        expect(client.threadRead).not.toHaveBeenCalled();
    });
});
