import {mkdtemp, writeFile, rm, stat, utimes, truncate} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {zstdCompressSync} from "node:zlib";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {Thread, ThreadItem} from "../../app-server/v2";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {readTranscriptText} from "../../SessionTranscriptText";
import {deferred} from "../acp-test-utils";
import {createMockConnections} from "./test-utils";

const directories: string[] = [];
afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(directories.splice(0).map(dir => rm(dir, {recursive: true, force: true})));
});

async function stored() {
    const directory = await mkdtemp(path.join(os.tmpdir(), "codex-transcript-"));
    directories.push(directory);
    const file = path.join(directory, "rollout.jsonl");
    await writeFile(file, "stored transcript");
    const {mockCodexConnection} = createMockConnections();
    const client = new CodexAppServerClient(mockCodexConnection);
    const thread = {id: "stored", path: file, cwd: "/repo", historyMode: "paginated"} as Thread;
    const backend = mockCodexConnection.sendRequest;
    backend.mockResolvedValue({thread});
    return {client, thread, file, backend};
}

describe("stored transcript text", () => {
    it("returns a cheap revision and sees equal-size edits even when mtime is restored", async () => {
        const {client, thread, file} = await stored();
        const pages = vi.spyOn(client, "threadItemPages");
        const first = await readTranscriptText(client, thread, "transcriptRevision");
        const old = await stat(file);
        await writeFile(file, "edited transcript");
        await utimes(file, old.atime, old.mtime);
        const second = await readTranscriptText(client, thread, "transcriptRevision");
        expect(second?.revision).not.toBe(first?.revision);
        expect(second).not.toHaveProperty("messages");
        expect(pages).not.toHaveBeenCalled();
    });

    it("projects paginated user text and assistant text as the chat shows it, excluding tools and reasoning", async () => {
        const {client, thread} = await stored();
        vi.spyOn(client, "threadItemPages").mockImplementation(async function* () {
            yield [
                {type: "userMessage", id: "u", content: [{type: "text", text: "user text", text_elements: []}, {type: "image", url: "hidden"}]},
                {type: "reasoning", id: "r", summary: ["private reasoning"], content: []},
                {type: "commandExecution", id: "t", command: "private command", aggregatedOutput: "private output"},
            ] as ThreadItem[];
            yield [
                {type: "agentMessage", id: "a", text: "assistant text in :codex-file-citation{path=\"a.txt\"}\n<heartbeat><automation_id>m</automation_id><decision>NOTIFY</decision><message>hidden</message></heartbeat>"},
                {type: "agentMessage", id: "h", text: "<heartbeat><automation_id>m</automation_id><decision>DONT_NOTIFY</decision></heartbeat>"},
                {type: "contextCompaction", id: "c"},
            ] as ThreadItem[];
        });
        const snapshot = await readTranscriptText(client, thread, "transcriptTextSnapshot");
        expect(snapshot?.messages).toEqual([{role: "user", text: "user text"}, {role: "assistant", text: "assistant text in [a.txt](/repo/a.txt)\n"}]);
        expect(snapshot?.truncated).toBe(true);
    });

    it("retains complete messages before an oversized answer", async () => {
        const {client, thread} = await stored();
        vi.spyOn(client, "threadItemPages").mockImplementation(async function* () {
            yield [{type: "agentMessage", id: "one", text: "searchable answer"}, {type: "agentMessage", id: "two", text: "x".repeat(5 * 1024 * 1024)}] as ThreadItem[];
            throw new Error("An over-budget read must not request the next page");
        });
        const snapshot = await readTranscriptText(client, thread, "transcriptTextSnapshot");
        expect(snapshot?.messages).toEqual([{role: "assistant", text: "searchable answer"}]);
        expect(snapshot?.truncated).toBe(true);
    });

    it("rejects an edit during the read and propagates cancellation", async () => {
        const {client, thread, file} = await stored();
        vi.spyOn(client, "threadItemPages").mockImplementation(async function* () {
            await writeFile(file, "rewritten transcript");
            yield [];
        });
        await expect(readTranscriptText(client, thread, "transcriptTextSnapshot")).rejects.toThrow("changed during the read");
        const controller = new AbortController();
        controller.abort();
        await expect(readTranscriptText(client, thread, "transcriptTextSnapshot", controller.signal)).rejects.toMatchObject({code: -32800});
    });

    it.each(["paginated", "legacy"] as const)("cancels a pending %s history read without waiting for its response", async historyMode => {
        const {client, thread, backend} = await stored();
        thread.historyMode = historyMode;
        const pending = deferred<any>();
        const entered = deferred<void>();
        const controller = new AbortController();
        const wait = () => { entered.resolve(); return pending.promise; };
        backend.mockImplementation((method: string, params: any) =>
            method === "thread/items/list" || params.includeTurns ? wait() : Promise.resolve({thread}));
        const snapshot = readTranscriptText(client, thread, "transcriptTextSnapshot", controller.signal);
        const cancelled = expect(snapshot).rejects.toMatchObject({code: -32800});
        await entered.promise;
        controller.abort();
        await cancelled;
        pending.reject(new Error("Late history failure"));
    });

    it.each(["paginated", "legacy"] as const)("rejects a pending %s read at the deadline without returning a cacheable snapshot", async historyMode => {
        const {client, thread, backend} = await stored();
        thread.historyMode = historyMode;
        vi.useFakeTimers();
        const pending = deferred<any>();
        const entered = deferred<void>();
        backend.mockImplementation(async (method: string, params: any) => {
            if (method === "thread/read" && !params.includeTurns) return {thread};
            if (method === "thread/items/list" && params.sortDirection === "desc") {
                return {data: [{item: {id: "last"}}], nextCursor: null};
            }
            entered.resolve();
            return pending.promise;
        });
        const timedOut = expect(readTranscriptText(client, thread, "transcriptTextSnapshot"))
            .rejects.toMatchObject({code: -32603, data: {reason: "transcriptReadTimeout"}});
        await entered.promise;
        await vi.advanceTimersByTimeAsync(60_000);
        await timedOut;
        pending.reject(new Error("Late history failure"));
    });

    it.each([false, true])("does not hydrate legacy history beyond the uncompressed size budget (compressed: %s)", async compressed => {
        const {client, thread, file, backend} = await stored();
        thread.historyMode = "legacy";
        const size = 64 * 1024 * 1024 + 1;
        if (compressed) {
            await writeFile(file + ".zst", zstdCompressSync(Buffer.alloc(size)));
            await rm(file);
        } else {
            await truncate(file, size);
        }
        expect(await readTranscriptText(client, thread, "transcriptTextSnapshot"))
            .toMatchObject({messages: [], truncated: true});
        expect(backend.mock.calls).toEqual([["thread/read", {threadId: thread.id, includeTurns: false}]]);
    });

    it("bounds legacy projections by raw items, including omitted tools", async () => {
        const {client, thread, backend} = await stored();
        thread.historyMode = "legacy";
        const items = [
            {type: "agentMessage", id: "first", text: "Retained text"},
            ...Array.from({length: 9_999}, (_, index) => ({type: "commandExecution", id: `tool-${index}`})),
            {type: "agentMessage", id: "last", text: "Beyond the item budget"},
        ];
        backend.mockImplementation(async (_method: string, params: any) => ({
            thread: {...thread, turns: params.includeTurns ? [{items}] : []},
        }));
        expect(await readTranscriptText(client, thread, "transcriptTextSnapshot"))
            .toMatchObject({messages: [{role: "assistant", text: "Retained text"}], truncated: true});
    });

    it("fails rather than returning text when final metadata verification times out", async () => {
        const {client, thread, backend} = await stored();
        vi.useFakeTimers();
        const pending = deferred<any>();
        const entered = deferred<void>();
        backend.mockImplementation(() => { entered.resolve(); return pending.promise; });
        const rejected = expect(readTranscriptText(client, thread, "transcriptRevision"))
            .rejects.toMatchObject({code: -32603, data: {reason: "transcriptReadTimeout"}});
        await entered.promise;
        await vi.advanceTimersByTimeAsync(60_000);
        await rejected;
        pending.reject(new Error("Late metadata failure"));
    });
});
