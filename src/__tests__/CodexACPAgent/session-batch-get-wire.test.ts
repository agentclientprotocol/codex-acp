import {describe, expect, it} from "vitest";
import {SESSION_BATCH_GET_METHOD} from "../../SessionIndex";
import {connectAirClient} from "./test-utils";

function connect(version: 1 | 2, capabilities: string[]) {
    return connectAirClient(version, async (method, params) => {
        if (method === "thread/read") throw Object.assign(new Error(`invalid thread id: ${params.threadId}`), {code: -32600});
        return {};
    }, capabilities);
}

describe.each([1, 2] as const)("_session/batch_get over ACP v%i", version => {
    it.each([[[]], [["sessionBatchGet"]]])("is neither advertised nor served without sessionIndex: %j", async capabilities => {
        const {request, initialize, backend} = await connect(version, capabilities);
        expect(initialize._meta.jetbrains.air.capabilities).not.toContain("sessionBatchGet");
        await expect(request(SESSION_BATCH_GET_METHOD, {sessionIds: []})).rejects.toMatchObject({code: -32601});
        expect(backend).not.toHaveBeenCalled();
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
