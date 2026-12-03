import {describe, expect, it} from "vitest";
import {ResponseError} from "vscode-jsonrpc/node";
import {PROVIDERS_MODELS_METHOD} from "../../AcpExtensions";
import {connectAirClient} from "./test-utils";
import {createTestModel} from "../acp-test-utils";

const FIRST_PAGE = [
    createTestModel({id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol"}),
    createTestModel({id: "gpt-5.5", displayName: "GPT-5.5"}),
];
const SECOND_PAGE = [
    createTestModel({id: "gpt-5.5-copy", model: "gpt-5.5", displayName: "GPT-5.5 copy"}),
    createTestModel({id: "codex-mini", displayName: "Codex Mini"}),
];

function connect(version: 1 | 2) {
    return connectAirClient(version, async (method, params) => {
        if (method !== "model/list") return {};
        return params.cursor === "page-2"
            ? {data: SECOND_PAGE, nextCursor: null}
            : {data: FIRST_PAGE, nextCursor: "page-2"};
    });
}

const KNOWN_MODELS = [
    {id: "gpt-6.2-sol", name: "GPT-6.2-Sol"},
    {id: "gpt-5.5", name: "GPT-5.5"},
    {id: "codex-mini", name: "Codex Mini"},
];

describe.each([1, 2] as const)("_providers/models over ACP v%i", version => {
    it("advertises knownModels to an AIR client that does not declare it", async () => {
        const {initialize} = await connect(version);
        expect(initialize._meta.jetbrains.air.capabilities).toContain("knownModels");
    });

    it.each([undefined, null, {}, {candidateModels: null}, {apiType: "openai", baseUrl: "http://127.0.0.1:1/v1", headers: {}}])(
        "gives every Codex model once and no candidates without a providers/set for params %j",
        async params => {
            const {request, backend} = await connect(version);
            expect(await request(PROVIDERS_MODELS_METHOD, params)).toEqual({
                knownModels: KNOWN_MODELS,
                knownCandidates: [],
            });
            expect(backend.mock.calls).toEqual([
                ["model/list", {cursor: null, limit: null}],
                ["model/list", {cursor: "page-2", limit: null}],
            ]);
        });

    it("gives each candidate once that matches a Codex model, with the id and the name of its known model", async () => {
        const {request, backend} = await connect(version);
        const candidates = ["openai/gpt-5.5", "gpt-6.2-sol", "unknown-model", "gpt-6.2-sol", "CODEX-MINI-20260101", "gpt-5.5-copy"];
        const response = await request(PROVIDERS_MODELS_METHOD, {candidateModels: candidates});
        expect(response).toEqual({
            knownModels: KNOWN_MODELS,
            knownCandidates: [
                {id: "openai/gpt-5.5", name: "GPT-5.5", knownId: "gpt-5.5"},
                {id: "gpt-6.2-sol", name: "GPT-6.2-Sol", knownId: "gpt-6.2-sol"},
                {id: "CODEX-MINI-20260101", name: "Codex Mini", knownId: "codex-mini"},
                // The Codex record `gpt-5.5-copy` runs the model `gpt-5.5`.
                {id: "gpt-5.5-copy", name: "GPT-5.5", knownId: "gpt-5.5"},
            ],
        });
        const knownIds = response.knownModels.map((model: {id: string}) => model.id);
        for (const candidate of response.knownCandidates) expect(knownIds).toContain(candidate.knownId);
        expect(backend.mock.calls.map(([method]: [string]) => method)).toEqual(["model/list", "model/list"]);
    });

    it("rejects malformed params as invalid params without app-server work", async () => {
        const {request, backend} = await connect(version);
        const invalid = [[], "models", 1, {candidateModels: "gpt-5.5"}, {candidateModels: [1]}];
        for (const params of invalid) {
            await expect(request(PROVIDERS_MODELS_METHOD, params)).rejects.toMatchObject({code: -32602});
        }
        expect(backend).not.toHaveBeenCalled();
    });

    it("fails as an internal error with the error of the app-server when model/list fails", async () => {
        const {request, backend} = await connect(version);
        backend.mockRejectedValue(new ResponseError(-32600, "model catalog unavailable"));
        await expect(request(PROVIDERS_MODELS_METHOD, {})).rejects.toMatchObject({
            code: -32603,
            data: {details: "model catalog unavailable"},
        });
    });
});
