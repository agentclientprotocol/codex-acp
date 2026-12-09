import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createTestModel} from "./acp-test-utils";
import {
    MODEL_LIST_RETRY_DELAY_MS,
    listGatewayModelsOfRevision,
    type ModelListEntry,
    modelListModels,
    readModelList,
    resolveModelList,
} from "../ModelList";
import {type ModelCatalog, type ModelCatalogEntry, modelListCatalog, writeModelCatalog} from "../ModelCatalog";
import {logger} from "../Logger";
import type {Model} from "../app-server/v2";

type XAir = Partial<Pick<ModelListEntry, "key" | "behavesAs">> & {v?: unknown};

/** A listing entry: the fields of the OpenRouter listing in `listed`, and the decisions of AIR in `x_air`. */
function entry(id: string, xAir: XAir, listed: Record<string, unknown> = {}): Record<string, unknown> {
    return {id, object: "model", ...listed, x_air: {v: 1, ...xAir}};
}

const BODY = {v: 1};

/** The model list of a listing with the `x_air` of version 1 in the body. */
function modelList(...entries: Record<string, unknown>[]) {
    return modelListOf(BODY, ...entries);
}

/** The model list of a listing with this `x_air` in the body. */
function modelListOf(body: Record<string, unknown>, ...entries: Record<string, unknown>[]) {
    const result = readModelList({xAir: body, entries});
    if (result === null) throw new Error("the listing has no model list");
    return result;
}

const ONLY_COMPATIBLE = {v: 1, onlyCompatible: true};
const ONLY_COMPATIBLE_IN_ORDER = {v: 1, onlyCompatible: true, keepOrder: true};

function warnings(log: {mock: {calls: readonly (readonly unknown[])[]}}): unknown[][] {
    return log.mock.calls.filter(([message]) => String(message).startsWith("[WARN]")).map(call => [...call]);
}

const highEffort = {reasoningEffort: "high", description: "Thorough"};
const lowEffort = {reasoningEffort: "low", description: "Quick"};

const codexModels = [
    createTestModel({id: "gpt-5.5", displayName: "GPT-5.5", supportedReasoningEfforts: [lowEffort, highEffort], defaultReasoningEffort: "high"}),
    createTestModel({id: "gpt-5.4", displayName: "GPT-5.4", isDefault: false}),
    createTestModel({id: "mini", model: "gpt-5.4-mini", displayName: "Mini", isDefault: false}),
];

/** The model list of an OpenRouter source, as the proxy of AIR renders it for Codex. */
const OPENROUTER_MODEL_LIST = [
    entry("anthropic/claude-opus-5-5", {key: "opus", behavesAs: "gpt-5.5"}, {
        name: "Opus 5.5", context_length: 200_000, reasoning: {supported_efforts: ["high", "max"], default_effort: "max"},
    }),
    entry("google/gemini-3.8-flash", {key: "gemini"}, {
        name: "Gemini 3.8 Flash", context_length: null, top_provider: {context_length: 1_000_000},
        reasoning: {supported_efforts: ["low", "high"]},
    }),
    entry("openai/gpt-5.4", {key: "gpt-5.4", behavesAs: "gpt-5.4"}, {name: "GPT-5.4"}),
    entry("openai/gpt-5.4:free", {key: "gpt-5.4", behavesAs: "gpt-5.4"}),
    entry("mistral/devstral-3", {key: "devstral"}),
    entry("openai/gpt-5.4-mini", {key: "mini", behavesAs: "gpt-5.4-mini"}),
];

describe("readModelList", () => {
    afterEach(() => vi.restoreAllMocks());

    it.each<[string, unknown]>([
        ["no x_air", {id: "gpt-5.4"}],
        ["an x_air that is not an object", {id: "gpt-5.4", x_air: "modelList"}],
        ["version 2", entry("gpt-5.4", {v: 2, key: "k"})],
        ["no key", entry("gpt-5.4", {})],
        ["an empty key", entry("gpt-5.4", {key: ""})],
    ])("leaves an entry with %s out of the model list, with a warning", (_name, listed) => {
        const log = vi.spyOn(logger, "log");

        expect(readModelList({xAir: BODY, entries: [listed]})).toEqual({entries: [], onlyCompatible: false, keepOrder: false});
        expect(readModelList({xAir: BODY, entries: [listed, entry("gpt-5.5", {key: "k"})]})?.entries.map(each => each.id))
            .toEqual(["gpt-5.5"]);
        expect(warnings(log)).toEqual([
            ["[WARN] A model list entry has no valid x_air; it is not offered", {id: "gpt-5.4"}],
            ["[WARN] A model list entry has no valid x_air; it is not offered", {id: "gpt-5.4"}],
        ]);
    });

    it.each<[string, unknown]>([
        ["no x_air", undefined],
        ["an x_air that is not an object", "modelList"],
        ["version 2", {v: 2, ifUnknown: "show"}],
        ["a version that is not a number", {v: "1"}],
    ])("gives no model list for a body with %s, also when the entries have an x_air of version 1", (_name, xAir) => {
        expect(readModelList({xAir, entries: [entry("gpt-5.4", {key: "k", behavesAs: "gpt-5.4"})]})).toBeNull();
    });

    it("keeps the listing order and the first entry of a repeated key, with a warning", () => {
        const log = vi.spyOn(logger, "log");

        const read = readModelList({xAir: BODY, entries: [
            entry("vendor/c", {key: "c"}),
            entry("vendor/a", {key: "a"}),
            entry("vendor/a:free", {key: "a"}),
            entry("vendor/b", {key: "b"}),
        ]});

        expect(read?.entries.map(each => each.id)).toEqual(["vendor/c", "vendor/a", "vendor/b"]);
        expect(warnings(log)).toEqual([
            ["[WARN] A model list key repeats; the first entry keeps it", {key: "a", id: "vendor/a:free"}],
        ]);
    });

    it.each<[string, Record<string, unknown>, Partial<ModelListEntry>]>([
        ["the OpenRouter fields", {
            name: " Opus 5.5 ", context_length: 200_000, top_provider: {context_length: 100_000},
            reasoning: {supported_efforts: ["high", "max", "high"], default_effort: "max"},
        }, {label: "Opus 5.5", contextWindow: 200_000, efforts: ["high", "max"], defaultEffort: "max"}],
        ["top_provider.context_length without context_length", {context_length: 0, top_provider: {context_length: 100_000}},
            {contextWindow: 100_000}],
        ["fields of a wrong type as absent ones", {
            name: 5, context_length: -1, top_provider: "big", reasoning: {supported_efforts: [3, ""], default_effort: 1},
        }, {}],
        ["no details from x_air", {x_air: {v: 1, key: "k", label: "List", contextWindow: 1,
            efforts: ["high"], defaultEffort: "high"}}, {}],
        ["behavesAs", {x_air: {v: 1, key: "k", behavesAs: "gpt-5.5"}}, {behavesAs: "gpt-5.5"}],
        ["a behavesAs of a wrong type as an absent one", {x_air: {v: 1, key: "k", behavesAs: 5}}, {}],
        ["an empty behavesAs as an absent one", {x_air: {v: 1, key: "k", behavesAs: ""}}, {}],
    ])("reads the details of an entry: %s", (_name, listed, details) => {
        expect(readModelList({xAir: BODY, entries: [{...entry("gpt-5.4", {key: "k"}), ...listed}]})).toEqual({
            entries: [{
                id: "gpt-5.4", key: "k", behavesAs: null,
                label: null, contextWindow: null, efforts: null, defaultEffort: null, ...details,
            }],
            onlyCompatible: false,
            keepOrder: false,
        });
    });

    it.each<[string, Record<string, unknown>, boolean, boolean]>([
        ["no field as false", {v: 1}, false, false],
        ["onlyCompatible", {v: 1, onlyCompatible: true}, true, false],
        ["both fields", {v: 1, onlyCompatible: true, keepOrder: true}, true, true],
        ["a field that is not true as false", {v: 1, onlyCompatible: "true", keepOrder: 1}, false, false],
    ])("reads the body fields: %s", (_name, body, onlyCompatible, keepOrder) => {
        expect(readModelList({xAir: body, entries: []})).toEqual({entries: [], onlyCompatible, keepOrder});
    });
});

describe("resolveModelList", () => {
    afterEach(() => vi.restoreAllMocks());

    it("gives each entry the model whose id is exactly behavesAs, in the model list order", () => {
        const resolved = resolveModelList(modelList(...OPENROUTER_MODEL_LIST), codexModels, model => model.model);

        expect(resolved.map(({entry, known}) => [entry.id, known?.id ?? null])).toEqual([
            ["anthropic/claude-opus-5-5", "gpt-5.5"],
            ["google/gemini-3.8-flash", null],
            ["openai/gpt-5.4", "gpt-5.4"],
            ["mistral/devstral-3", null],
            ["openai/gpt-5.4-mini", "mini"],
        ]);
    });

    it("takes the model of the exact id, not a model of the same normal form", () => {
        const models = [createTestModel({id: "gpt-5.4-2026-03-05"}), createTestModel({id: "gpt-5.4"})];

        const resolved = resolveModelList(modelList(entry("vendor/x", {key: "k", behavesAs: "gpt-5.4"})), models, model => model.model);

        expect(resolved[0]?.known?.id).toBe("gpt-5.4");
    });

    it.each(["o9", "GPT-5.4", "openai/gpt-5.4", "gpt-5.4-2026-03-05", "mini"])(
        "matches the listed id for the behavesAs %s that Codex does not know, without a warning", behavesAs => {
            const log = vi.spyOn(logger, "log");

            const resolved = resolveModelList(modelList(
                entry("vendor/x", {key: "x", behavesAs}),
                entry("openai/GPT-5.4-2026-03-05", {key: "gpt-5.4", behavesAs}),
            ), codexModels, model => model.model);

            expect(resolved.map(({known}) => known?.id ?? null)).toEqual([null, "gpt-5.4"]);
            expect(warnings(log)).toEqual([]);
            expect(log).toHaveBeenCalledWith(
                "Codex does not know the behavesAs of a model list entry; the adapter matches the listed id",
                {id: "vendor/x", behavesAs},
            );
        });

    it("matches the listed id of an entry without behavesAs, as knownCandidates does", () => {
        const resolved = resolveModelList(modelList(
            entry("openai/gpt-5.4-mini", {key: "mini"}),
            entry("mistral/devstral-3", {key: "devstral"}),
        ), codexModels, model => model.model);

        expect(resolved.map(({known}) => known?.id ?? null)).toEqual(["mini", null]);
    });

    it("drops each entry without a known model and sorts by model/list with onlyCompatible, stable for one known model", () => {
        const resolved = resolveModelList(modelListOf(ONLY_COMPATIBLE,
            entry("openai/gpt-5.4-mini", {key: "mini"}),
            entry("vendor/b", {key: "b", behavesAs: "gpt-5.5"}),
            entry("mistral/devstral-3", {key: "devstral"}),
            entry("openai/gpt-5.4", {key: "gpt-5.4"}),
            entry("vendor/a", {key: "a", behavesAs: "gpt-5.5"}),
        ), codexModels, model => model.model);

        expect(resolved.map(({entry, known}) => [entry.id, known?.id ?? null])).toEqual([
            ["vendor/b", "gpt-5.5"],
            ["vendor/a", "gpt-5.5"],
            ["openai/gpt-5.4", "gpt-5.4"],
            ["openai/gpt-5.4-mini", "mini"],
        ]);
    });

    it("drops each entry without a known model and keeps the listing order with onlyCompatible and keepOrder", () => {
        const resolved = resolveModelList(modelListOf(ONLY_COMPATIBLE_IN_ORDER,
            entry("openai/gpt-5.4-mini", {key: "mini"}),
            entry("mistral/devstral-3", {key: "devstral"}),
            entry("vendor/b", {key: "b", behavesAs: "gpt-5.5"}),
            entry("openai/gpt-5.4", {key: "gpt-5.4"}),
        ), codexModels, model => model.model);

        expect(resolved.map(({entry}) => entry.id)).toEqual(["openai/gpt-5.4-mini", "vendor/b", "openai/gpt-5.4"]);
    });
});

describe("modelListModels", () => {
    afterEach(() => vi.restoreAllMocks());

    it("offers the models of the model list under the listed ids, in the listing order, the first one as the default", async () => {
        const models = modelListModels(modelList(...OPENROUTER_MODEL_LIST), codexModels);

        expect(models.map(model => [model.id, model.isDefault])).toEqual([
            ["anthropic/claude-opus-5-5", true],
            ["google/gemini-3.8-flash", false],
            ["openai/gpt-5.4", false],
            ["mistral/devstral-3", false],
            ["openai/gpt-5.4-mini", false],
        ]);
        await expect(`${JSON.stringify(models, null, 2)}\n`).toMatchFileSnapshot("data/model-list/models.json");
    });

    it("keeps the listing order and makes the first model the default, not the Codex default", () => {
        const models = modelListModels(modelList(
            entry("openai/gpt-5.4-mini", {key: "mini", behavesAs: "gpt-5.4-mini"}),
            entry("x-ai/grok-5", {key: "grok"}),
            entry("openai/gpt-5.5", {key: "gpt-5.5", behavesAs: "gpt-5.5"}),
        ), codexModels);

        expect(models.map(model => [model.id, model.isDefault])).toEqual([
            ["openai/gpt-5.4-mini", true],
            ["x-ai/grok-5", false],
            ["openai/gpt-5.5", false],
        ]);
    });

    it.each<[string, Record<string, unknown>, string]>([
        ["the listed name", {name: "Vendor X"}, "Vendor X"],
        ["the listed id without a name", {}, "vendor/x"],
    ])("gives an entry with behavesAs the settings of that model, the listed id, and %s", (_name, listed, displayName) => {
        const [model] = modelListModels(modelList(entry("vendor/x", {key: "k", behavesAs: "gpt-5.5"}, listed)), codexModels);

        expect(model).toEqual({...codexModels[0], id: "vendor/x", model: "vendor/x", displayName, isDefault: true});
    });

    it("gives an entry with a behavesAs that Codex does not know and an unknown id the settings of an unknown model", () => {
        vi.spyOn(logger, "log");

        const stale = modelListModels(modelList(entry("vendor/x", {key: "k", behavesAs: "o9"}, {name: "Vendor X"})), codexModels);

        expect(stale).toEqual(modelListModels(modelList(entry("vendor/x", {key: "k"}, {name: "Vendor X"})), codexModels));
        expect(stale[0]).toMatchObject({id: "vendor/x", displayName: "Vendor X", description: "", supportedReasoningEfforts: []});
    });

    it("offers no model for a model list without entries", () => {
        expect(modelListModels(modelList(), codexModels)).toEqual([]);
    });

    it("makes the first model the default after the sort of onlyCompatible", () => {
        vi.spyOn(logger, "log");

        const models = modelListModels(modelListOf(ONLY_COMPATIBLE,
            entry("x-ai/grok-5", {key: "grok"}),
            entry("openai/gpt-5.4", {key: "gpt-5.4"}),
            entry("vendor/opus", {key: "opus", behavesAs: "claude-opus-5-5"}),
            entry("openai/gpt-5.5", {key: "gpt-5.5"}),
        ), codexModels);

        expect(models.map(model => [model.id, model.isDefault])).toEqual([
            ["openai/gpt-5.5", true],
            ["openai/gpt-5.4", false],
        ]);
    });
});

describe("modelListCatalog", () => {
    afterEach(() => vi.restoreAllMocks());

    const level = (effort: string) => ({effort, description: `${effort} effort`});
    const bundled: ModelCatalog = {
        models: [
            {slug: "gpt-5.5", display_name: "GPT-5.5", visibility: "list", priority: 2, base_instructions: "gpt-5.5 instructions",
                context_window: 272_000, max_context_window: 872_000, supported_reasoning_levels: [level("low"), level("high")],
                default_reasoning_level: "high"},
            {slug: "gpt-5.4", display_name: "GPT-5.4", visibility: "list", priority: 1, base_instructions: "gpt-5.4 instructions",
                context_window: 272_000, max_context_window: 272_000, supported_reasoning_levels: [level("medium")],
                default_reasoning_level: "medium"},
            {slug: "gpt-5.4-mini", display_name: "Mini", visibility: "list", priority: 3, base_instructions: "mini instructions",
                context_window: 128_000, max_context_window: 128_000, supported_reasoning_levels: [level("medium")],
                default_reasoning_level: "medium"},
        ],
    };

    it("adds an entry for each model of the model list that is not a bundled slug, with the listed details", async () => {
        const catalog = modelListCatalog(bundled, modelList(...OPENROUTER_MODEL_LIST));

        await expect(`${JSON.stringify(catalog, null, 2)}\n`).toMatchFileSnapshot("data/model-list/catalog.json");
    });

    it("changes a bundled entry that the model list has under its slug", () => {
        const catalog = modelListCatalog(bundled, modelList(entry("gpt-5.5", {key: "k", behavesAs: "gpt-5.5"}, {
            context_length: 100_000, reasoning: {supported_efforts: ["high"]},
        })));

        expect(catalog?.models[0]).toEqual({
            ...bundled.models[0],
            context_window: 100_000,
            max_context_window: 100_000,
            supported_reasoning_levels: [level("high")],
            default_reasoning_level: "high",
        });
        expect(catalog?.models.slice(1)).toEqual(bundled.models.slice(1));
    });

    it("gives a hidden bundled slug the settings of an unknown model, and keeps its name, visibility and priority", () => {
        const hidden = {slug: "gpt-5.6-hidden", display_name: "Hidden", visibility: "hide", priority: 4,
            base_instructions: "hidden instructions", context_window: 400_000, max_context_window: 400_000};
        const withHidden: ModelCatalog = {models: [...bundled.models, hidden]};

        const catalog = modelListCatalog(withHidden, modelList(entry("gpt-5.6-hidden", {key: "k"}, {name: "Listed name"})));

        expect(catalog?.models.map(model => model.slug)).toEqual(["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "gpt-5.6-hidden"]);
        expect(catalog?.models[3]).toMatchObject({
            display_name: "Hidden",
            visibility: "hide",
            priority: 4,
            base_instructions: "gpt-5.4 instructions",
            supported_reasoning_levels: [],
            context_window: 272_000,
            max_context_window: 272_000,
        });
        expect(catalog?.models.slice(0, 3)).toEqual(bundled.models);
    });

    it("replaces a bundled slug that behaves as another bundled model, and keeps its name, visibility and priority", () => {
        const catalog = modelListCatalog(bundled, modelList(entry("gpt-5.5", {key: "k", behavesAs: "gpt-5.4"})));

        expect(catalog?.models.map(model => model.slug)).toEqual(["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"]);
        expect(catalog?.models[0]).toEqual({
            ...bundled.models[1],
            slug: "gpt-5.5",
            display_name: "GPT-5.5",
            visibility: "list",
            priority: 2,
        });
    });

    it("gives a bundled slug without behavesAs the settings of that bundled model", () => {
        expect(modelListCatalog(bundled, modelList(entry("gpt-5.5", {key: "k"}, {name: "Listed name"})))).toBeNull();
    });

    it.each<[string, Record<string, unknown>, Record<string, unknown>, string[]]>([
        ["has other efforts", {key: "k"}, {reasoning: {supported_efforts: ["low"]}}, ["low"]],
        ["behaves as another bundled model", {key: "k", behavesAs: "gpt-5.4"}, {}, ["medium"]],
    ])("copies a bundled model as the catalog has it, when its slug %s", (_name, xAir, details, efforts) => {
        // The copy goes first in the model list, so the result does not depend on the order.
        const catalog = modelListCatalog(bundled, modelList(
            entry("openai/gpt-5.5", {key: "copy", behavesAs: "gpt-5.5"}),
            entry("gpt-5.5", xAir, details),
        ));

        const levels = (slug: string) => catalog?.models.find(model => model.slug === slug)?.["supported_reasoning_levels"];
        expect(levels("gpt-5.5")).toEqual(efforts.map(level));
        expect(levels("openai/gpt-5.5")).toEqual(levels("gpt-5.5"));
    });

    it("adds no entry for a model list entry that onlyCompatible drops", () => {
        const catalog = modelListCatalog(bundled, modelListOf(ONLY_COMPATIBLE,
            entry("openai/gpt-5.5", {key: "gpt-5.5"}),
            entry("mistral/devstral-3", {key: "devstral"}),
        ));

        expect(catalog?.models.map(model => model.slug)).toEqual(["gpt-5.5", "gpt-5.4", "gpt-5.4-mini", "openai/gpt-5.5"]);
    });

    it("gives the same catalog for a new order of the model list", () => {
        // Without the repeated key, so that each order keeps the same entries.
        const entries = OPENROUTER_MODEL_LIST.filter(listed => listed["id"] !== "openai/gpt-5.4:free");

        expect(modelListCatalog(bundled, modelList(...[...entries].reverse()))).toEqual(modelListCatalog(bundled, modelList(...entries)));
    });

    it("gives the same catalog hash for a new label, and another hash for a new behavesAs", () => {
        vi.spyOn(logger, "log");
        const list = (name: string, behavesAs: string) => modelList(
            entry("vendor/a", {key: "a", behavesAs}, {name}),
            entry("vendor/b", {key: "b"}, {name: `${name} B`}),
        );
        const catalogFile = (name: string, behavesAs: string) => {
            const catalog = modelListCatalog(bundled, list(name, behavesAs));
            if (catalog === null) throw new Error("the model list gives no catalog");
            return writeModelCatalog(catalog);
        };

        expect(catalogFile("New label", "gpt-5.5")).toBe(catalogFile("Old label", "gpt-5.5"));
        expect(catalogFile("Old label", "gpt-5.4")).not.toBe(catalogFile("Old label", "gpt-5.5"));
        // The picker rows still show the listed labels.
        expect(modelListModels(list("New label", "gpt-5.5"), codexModels).map(model => model.displayName))
            .toEqual(["New label", "New label B"]);
    });

    it("gives no catalog when the model list changes no entry", () => {
        expect(modelListCatalog(bundled, modelList(entry("gpt-5.4", {key: "k", behavesAs: "gpt-5.4"}, {context_length: 400_000}))))
            .toBeNull();
    });

    it.each<[string, Record<string, unknown>, (string | null)[]]>([
        ["without onlyCompatible", BODY, ["gpt-5.5", "gpt-5.4-mini", null, null, null, "gpt-5.4"]],
        ["with onlyCompatible", ONLY_COMPATIBLE, ["gpt-5.5", "gpt-5.4", "gpt-5.4-mini"]],
        ["with onlyCompatible and keepOrder", ONLY_COMPATIBLE_IN_ORDER, ["gpt-5.5", "gpt-5.4-mini", "gpt-5.4"]],
    ])("resolves the picker row and the catalog entry of each entry from the same model, %s", (_name, body, expected) => {
        vi.spyOn(logger, "log");
        // `model/list` gives the listed bundled entries; it does not give a hidden one.
        const withHidden: ModelCatalog = {models: [...bundled.models, {
            slug: "gpt-5.6-hidden", display_name: "Hidden", visibility: "hide", priority: 4, base_instructions: "hidden instructions",
            context_window: 272_000, max_context_window: 272_000,
        }]};
        const picker = [
            createTestModel({id: "gpt-5.5", description: "gpt-5.5 settings"}),
            createTestModel({id: "gpt-5.4", description: "gpt-5.4 settings", isDefault: false}),
            createTestModel({id: "mini", model: "gpt-5.4-mini", description: "gpt-5.4-mini settings", isDefault: false}),
        ];
        const list = modelListOf(body,
            entry("vendor/a", {key: "a", behavesAs: "gpt-5.5"}),
            entry("vendor/b", {key: "b", behavesAs: "gpt-5.4-mini"}),
            entry("vendor/c", {key: "c", behavesAs: "gpt-5.6-hidden"}),
            entry("vendor/d", {key: "d", behavesAs: "openai/gpt-5.4"}),
            entry("vendor/e", {key: "e"}),
            entry("openai/gpt-5.4", {key: "f", behavesAs: "claude-opus-5-5"}),
        );
        const rowSource = (row: Model) => picker.find(model => model.description === row.description)?.model ?? null;
        const entrySource = (added: ModelCatalogEntry) => added["priority"] === 99
            ? null
            : withHidden.models.find(model => model.base_instructions === added.base_instructions)?.slug ?? null;

        const rows = modelListModels(list, picker);
        const catalog = modelListCatalog(withHidden, list);

        expect(rows.map(rowSource)).toEqual(expected);
        expect(rows.map(row => row.id)
            .map(id => catalog?.models.find(model => model.slug === id))
            .map(added => added === undefined ? "no entry" : entrySource(added))).toEqual(expected);
    });
});

describe("listGatewayModelsOfRevision", () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const listing = (revision: string | null) => Response.json(
        {object: "list", data: [{id: `model-${revision}`}]},
        {headers: revision === null ? {} : {"X-Air-Model-List-Revision": revision}},
    );

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("lists once more after 500 ms when the header is lower than the revision, and uses that result", async () => {
        fetchMock.mockResolvedValueOnce(listing("6")).mockResolvedValueOnce(listing("6"));

        const listed = listGatewayModelsOfRevision("https://proxy.example/v1", {}, 7);
        await vi.advanceTimersByTimeAsync(MODEL_LIST_RETRY_DELAY_MS - 1);
        expect(fetchMock).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(await listed).toMatchObject({ids: new Set(["model-6"]), modelListRevision: 6});
    });

    it.each<[string, string | null, number | null]>([
        ["the header is the revision", "7", 7],
        ["the header is higher", "8", 7],
        ["the answer has no header", null, 7],
        ["providers/set has no revision", "6", null],
    ])("lists once when %s", async (_name, header, revision) => {
        fetchMock.mockResolvedValue(listing(header));

        await listGatewayModelsOfRevision("https://proxy.example/v1", {}, revision);

        expect(fetchMock).toHaveBeenCalledOnce();
    });
});
