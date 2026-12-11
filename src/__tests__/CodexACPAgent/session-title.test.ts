import {afterEach, describe, expect, it, vi} from "vitest";
import {methods as v1} from "@agentclientprotocol/sdk";
import {methods as v2} from "@agentclientprotocol/sdk/experimental/v2";
import {connectSession, createThread, sessionId} from "./v2-prompt-harness";
import {MAX_SESSION_TITLE_LENGTH} from "../../SessionTitle";

describe.each([1, 2] as const)("ACP v%s session/set_title", version => {
    let close: (() => void) | null = null;
    afterEach(() => { close?.(); close = null; });

    it.each([sessionId, "saved-thread"])("persists and returns the normalized title of %s without AIR", async target => {
        const h = await connectSession(version);
        close = () => h.connection.close();
        const writes: unknown[] = [];
        let written!: () => void;
        const write = new Promise<void>(resolve => { written = resolve; });
        h.setCodexResponse("thread/name/set", async params => {
            writes.push(params);
            await write;
            return {};
        });
        const requested = `  New\n title ${"x".repeat(300)}`;
        let replied = false;
        const method = (version === 1 ? v1 : v2).agent.session.setTitle;
        const pending = h.request(method, {sessionId: target, title: requested, _meta: null})
            .then(result => { replied = true; return result; });
        await vi.waitFor(() => expect(writes).toHaveLength(1));
        expect(replied).toBe(false);
        written();
        const response = await pending;
        expect(response.title).toHaveLength(MAX_SESSION_TITLE_LENGTH);
        expect(response.title).toMatch(/^New title x+…$/);
        expect(writes).toEqual([{threadId: target, name: response.title}]);
        h.setCodexResponse("thread/list", async () => ({
            data: [{...createThread(), id: target, name: response.title}], nextCursor: null,
        }));
        expect((await h.request("session/list", {})).sessions[0].title).toBe(response.title);
        if (target === sessionId) {
            await vi.waitFor(() => expect(h.scopedUpdates).toContainEqual({
                sessionId, update: {sessionUpdate: "session_info_update", title: response.title},
            }));
        } else {
            expect(h.scopedUpdates.some(entry => entry.sessionId === target)).toBe(false);
        }
        if (version === 2 && target === sessionId) {
            const reply = h.wireMessages.findIndex(message => "result" in message
                && (message.result as {title?: string} | null)?.title === response.title);
            expect(reply).toBeGreaterThanOrEqual(0);
            expect(h.wireMessages.slice(0, reply)).toContainEqual(expect.objectContaining({
                method: "session/update", params: {sessionId, update: {sessionUpdate: "session_info_update", title: response.title}},
            }));
            for (const threadName of [response.title, "Renamed elsewhere"]) {
                h.emit({method: "thread/name/updated", params: {threadId: target, threadName}});
            }
            await vi.waitFor(() => expect(h.scopedUpdates.filter(({update}) => update.sessionUpdate === "session_info_update")
                .map(({update}) => (update as {title?: string}).title).filter(Boolean))
                .toEqual([response.title, "Renamed elsewhere"]));
        }
    });

    it.each([undefined, null, 123, "", " \n "])("rejects an invalid title (%j) without a write", async title => {
        const h = await connectSession(version);
        close = () => h.connection.close();
        const write = vi.fn(async () => ({}));
        h.setCodexResponse("thread/name/set", write);
        await expect(h.request("session/set_title", {sessionId, title})).rejects.toMatchObject({code: -32602});
        expect(write).not.toHaveBeenCalled();
    });

    it("reports missing sessions and persistence failures rather than succeeding", async () => {
        const h = await connectSession(version);
        close = () => h.connection.close();
        h.setCodexResponse("thread/name/set", async () => { throw new Error("no rollout found for thread id missing"); });
        h.setCodexResponse("thread/read", async () => { throw new Error("thread not found: missing"); });
        await expect(h.request("session/set_title", {sessionId: "missing", title: "New"}))
            .rejects.toMatchObject({code: -32002, data: {sessionId: "missing"}});
        h.setCodexResponse("thread/name/set", async () => { throw new Error("disk write failed"); });
        await expect(h.request("session/set_title", {sessionId, title: "New"}))
            .rejects.toMatchObject({code: -32603, data: {details: "disk write failed"}});
    });
});
