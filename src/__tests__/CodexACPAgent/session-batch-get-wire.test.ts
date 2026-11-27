import {afterEach, describe, expect, it, vi} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {SESSION_BATCH_GET_METHOD} from "../../SessionIndex";
import {connectAirSession} from "./v2-prompt-harness";
import {deferred} from "../acp-test-utils";
import type {Thread, ThreadItem} from "../../app-server/v2";

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach(dispose => dispose()));

function connect(version: 1 | 2, capabilities: string[]) {
    return connectAirSession(version, {
        "thread/read": async params => { throw Object.assign(new Error(`invalid thread id: ${params.threadId}`), {code: -32600}); },
    }, capabilities);
}

async function transcriptConnection(version: 1 | 2, historyMode: Thread["historyMode"] = "paginated") {
    const wire = await connect(version, ["sessionIndex", "sessionTranscriptText"]);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "batch-transcript-wire-"));
    cleanup.push(() => fs.rmSync(directory, {recursive: true, force: true}));
    const file = path.join(directory, "rollout.jsonl");
    fs.writeFileSync(file, "original transcript");
    const thread = {
        id: "stored", path: file, cwd: directory, historyMode, source: "cli", ephemeral: false,
        preview: "Saved question", name: null, forkedFromId: null, recencyAt: null,
        createdAt: 1, updatedAt: 2, status: {type: "notLoaded"},
    } as Thread;
    const answer = {type: "agentMessage", id: "answer", text: "Saved answer"} as ThreadItem;
    const entry = (item: ThreadItem) => ({turnId: "turn", item, startedAtMs: null, completedAtMs: null});
    wire.backend.mockImplementation(async (method: string, params: any) => {
        if (method === "thread/read") return {thread: {...thread, turns: params.includeTurns ? [{items: [answer]}] : []}};
        if (method === "thread/items/list") return {data: [entry(answer)], nextCursor: null, backwardsCursor: null};
        throw new Error(`Unexpected request: ${method}`);
    });
    const read = (options?: {cancellationSignal?: AbortSignal}) => wire.request(SESSION_BATCH_GET_METHOD, {
        sessionIds: [thread.id], _meta: {jetbrains: {air: {include: "transcriptTextSnapshot", cwd: directory}}},
    }, options?.cancellationSignal);
    return {...wire, directory, thread, answer, entry, read};
}

describe.each([1, 2] as const)("_session/batch_get over ACP v%i", version => {
    it.each([
        {historyMode: "paginated", change: "path"},
        {historyMode: "legacy", change: "path"},
        {historyMode: "paginated", change: "cwd"},
        {historyMode: "paginated", change: "historyMode"},
    ] as const)("rejects a $change change during a $historyMode read", async ({historyMode, change}) => {
        const {backend, thread, answer, read, directory} = await transcriptConnection(version, historyMode);
        const respond = backend.getMockImplementation()!;
        backend.mockImplementation(async (method: string, params: any) => {
            if ((method === "thread/read" && params.includeTurns) || (method === "thread/items/list" && params.sortDirection === "asc")) {
                if (change === "path") {
                    thread.path = path.join(directory, "replacement.jsonl");
                    fs.writeFileSync(thread.path, "replacement transcript");
                } else if (change === "cwd") thread.cwd = path.join(directory, "other-project");
                else thread.historyMode = "legacy";
                if (answer.type === "agentMessage") answer.text = "Replacement answer";
            }
            return respond(method, params);
        });
        await expect(read()).rejects.toMatchObject({code: -32603, message: expect.stringContaining("The transcript changed during the read")});
    });

    it("bounds pages containing only tools and returns a partial snapshot", async () => {
        const {backend, read, thread, answer, entry} = await transcriptConnection(version);
        let forwardPages = 0;
        backend.mockImplementation(async (method: string, params: any) => {
            if (method === "thread/read") return {thread: {...thread, turns: []}};
            if (params.sortDirection === "desc") return {data: [entry({...answer, id: "last"})], nextCursor: null};
            forwardPages++;
            const tool = {type: "commandExecution", id: `tool-${forwardPages}`, command: "hidden", aggregatedOutput: "hidden"} as ThreadItem;
            return {data: [entry(forwardPages === 1 ? answer : tool)], nextCursor: `page-${forwardPages}`};
        });
        const response = await read();
        const snapshot = response.sessions[0]._meta.jetbrains.air.transcriptTextSnapshot;
        await expect(JSON.stringify({snapshot: {...snapshot, revision: "<revision>"}, forwardPages}, null, 2))
            .toMatchFileSnapshot("data/session-transcript-scan-budget.json");
    });

    it.each(["metadata", "boundary", "page", "verification"] as const)("cancels a pending $0 read over the wire", async stage => {
        const {backend, read} = await transcriptConnection(version);
        const respond = backend.getMockImplementation()!;
        const pending = deferred<any>();
        const entered = deferred<void>();
        let metadataReads = 0;
        let calls = 0;
        backend.mockImplementation(async (method: string, params: any) => {
            calls++;
            if (method === "thread/read") metadataReads++;
            const waiting = stage === "metadata" && method === "thread/read"
                || stage === "boundary" && params.sortDirection === "desc"
                || stage === "page" && params.sortDirection === "asc"
                || stage === "verification" && method === "thread/read" && metadataReads === 2;
            if (waiting) { entered.resolve(); return pending.promise; }
            return respond(method, params);
        });
        const controller = new AbortController();
        const cancelled = expect(read({cancellationSignal: controller.signal})).rejects.toMatchObject({code: -32800});
        await entered.promise;
        controller.abort();
        await cancelled;
        const callsAtCancellation = calls;
        pending.reject(new Error("Late backend failure"));
        await new Promise(resolve => setImmediate(resolve));
        expect(calls).toBe(callsAtCancellation);
    });

    it.each([[[]], [["sessionBatchGet"]]])("is neither advertised nor served without sessionIndex: %j", async capabilities => {
        const {request, initialize, backend} = await connect(version, capabilities);
        expect(initialize._meta.jetbrains.air.capabilities).not.toContain("sessionBatchGet");
        await expect(request(SESSION_BATCH_GET_METHOD, {sessionIds: []})).rejects.toMatchObject({code: -32601});
        expect(backend).not.toHaveBeenCalled();
    });

    it("negotiates text separately and validates include on both protocols", async () => {
        const old = await connect(version, ["sessionIndex"]);
        expect(old.initialize._meta.jetbrains.air.capabilities).not.toContain("sessionTranscriptText");
        const meta = {jetbrains: {air: {include: "transcriptRevision", cwd: process.cwd()}}};
        await expect(old.request(SESSION_BATCH_GET_METHOD, {sessionIds: ["one"], _meta: meta})).rejects.toMatchObject({code: -32602});
        const current = await connect(version, ["sessionIndex", "sessionTranscriptText"]);
        expect(current.initialize._meta.jetbrains.air.capabilities).toContain("sessionTranscriptText");
        expect(await current.request(SESSION_BATCH_GET_METHOD, {sessionIds: ["missing"], _meta: meta})).toEqual({sessions: []});
        for (const air of [{include: []}, {include: "bad"}, {include: "transcriptRevision", cwd: "relative"}]) {
            await expect(current.request(SESSION_BATCH_GET_METHOD, {sessionIds: ["one"], _meta: {jetbrains: {air}}})).rejects.toMatchObject({code: -32602});
        }
    });

    it("is advertised with sessionIndex and reads only metadata", async () => {
        const {request, initialize, backend} = await connect(version, ["sessionIndex"]);
        expect(initialize._meta.jetbrains.air.capabilities).toContain("sessionBatchGet");
        const ids = ["second", "first"];
        expect(await request(SESSION_BATCH_GET_METHOD, {sessionIds: ids})).toEqual({sessions: []});
        expect(backend.mock.calls).toEqual(ids.map(threadId => ["thread/read", {threadId, includeTurns: false}]));
    });

    it("rejects malformed, extra, duplicate and blank input without store work", async () => {
        const {request, backend} = await connect(version, ["sessionIndex"]);
        const invalid = [undefined, null, [], "ids", {}, {sessionIds: null}, {sessionIds: "a"},
            {sessionIds: [1]}, {sessionIds: [""]}, {sessionIds: [" \n\t"]}, {sessionIds: ["a", "a"]},
            {sessionIds: [], cwd: null},
        ];
        for (const params of invalid) {
            await expect(request(SESSION_BATCH_GET_METHOD, params)).rejects.toMatchObject({code: -32602});
        }
        expect(await request(SESSION_BATCH_GET_METHOD, {sessionIds: []})).toEqual({sessions: []});
        expect(backend).not.toHaveBeenCalled();
    });

    it("accepts more than 100 distinct exact strings without trimming or normalization", async () => {
        const {request, backend} = await connect(version, ["sessionIndex"]);
        const ids = ["id", "ID", " id ", ...Array.from({length: 247}, (_, index) => `id-${index}`)];
        const result = await request(SESSION_BATCH_GET_METHOD, {sessionIds: ids});
        expect(result).toEqual({sessions: []});
        expect(backend.mock.calls.map(([, params]: [unknown, any]) => params.threadId)).toEqual(ids);
    });
});
