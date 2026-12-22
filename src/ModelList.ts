import type {Model} from "./app-server/v2";
import {
    type GatewayListing,
    type ListedModelDetails,
    listGatewayModels,
    readListedModelDetails,
} from "./GatewayModelDiscovery";
import {knownModelOf} from "./KnownModels";
import {logger} from "./Logger";

/**
 * An entry of the model list of AIR: a listing entry with a valid `x_air` field. See `docs/model-list.md`.
 * The details `label`, `contextWindow`, `efforts` and `defaultEffort` come from the fields of the OpenRouter listing in
 * the same entry, see {@link readListedModelDetails}, not from `x_air`.
 */
export interface ModelListEntry extends ListedModelDetails {
    /** The upstream id of the entry, the `id` of the listing entry. Requests use it. */
    id: string;
    /** The same for one entry on every route of the source. */
    key: string;
    /** The "Behaves as" value of the user, or `null`. Codex may not know it. */
    behavesAs: string | null;
}

/**
 * The model list of AIR: the `x_air` field of the body and of each entry of a gateway model listing. See
 * `docs/model-list.md`. AIR sends the same model list to every agent. The adapter finds the Codex model of each
 * entry with {@link resolveModelList}. A listing without a model list keeps the narrowing of `narrowToListedModels`.
 */
export interface ModelList {
    /** The entries in the listing order, with the first entry of each key. */
    entries: readonly ModelListEntry[];
    /** Whether the adapter drops each entry without a Codex model. */
    onlyCompatible: boolean;
    /** Whether the adapter keeps the listing order of the compatible entries. It sorts them by `model/list` otherwise. */
    keepOrder: boolean;
}

/** The `x_air` version that the adapter reads. A listing of another version has no model list. */
const X_AIR_VERSION = 1;
/** The wait before the second listing of the retry rule. */
export const MODEL_LIST_RETRY_DELAY_MS = 500;

/** The efforts of Codex from the lowest to the highest. An effort that is not here goes last. */
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * The model list of a listing, or `null` when the body has no `x_air` of version 1. The entries keep the listing
 * order. An entry without a valid `x_air` is left out, and so is an entry whose key repeats. Each logs a warning.
 * A body field `onlyCompatible` or `keepOrder` that is not `true` is false.
 */
export function readModelList(listing: Pick<GatewayListing, "xAir" | "entries">): ModelList | null {
    const body = asRecord(listing.xAir);
    if (body["v"] !== X_AIR_VERSION) return null;
    const keys = new Set<string>();
    const entries = listing.entries.flatMap((entry): ModelListEntry[] => {
        const modelListEntry = readModelListEntry(entry);
        if (modelListEntry === null) {
            logger.log("[WARN] A model list entry has no valid x_air; it is not offered", {id: asRecord(entry)["id"]});
            return [];
        }
        if (keys.has(modelListEntry.key)) {
            logger.log("[WARN] A model list key repeats; the first entry keeps it", {
                key: modelListEntry.key,
                id: modelListEntry.id,
            });
            return [];
        }
        keys.add(modelListEntry.key);
        return [modelListEntry];
    });
    return {entries, onlyCompatible: body["onlyCompatible"] === true, keepOrder: body["keepOrder"] === true};
}

function readModelListEntry(entry: unknown): ModelListEntry | null {
    const {id, x_air: xAir} = asRecord(entry);
    const air = asRecord(xAir);
    const {v, key} = air;
    if (typeof id !== "string" || v !== X_AIR_VERSION || typeof key !== "string" || key.length === 0) {
        return null;
    }
    return {
        ...readListedModelDetails(entry),
        id,
        key,
        behavesAs: nonEmptyString(air["behavesAs"]),
    };
}

/**
 * Lists the models of the gateway for the model list revision of `providers/set`. The proxy can answer with an
 * older model list than the revision: its `X-Air-Model-List-Revision` header is then lower. The adapter then lists once
 * more after {@link MODEL_LIST_RETRY_DELAY_MS}, and uses that result.
 */
export async function listGatewayModelsOfRevision(
    baseUrl: string,
    headers: Record<string, string>,
    revision: number | null,
): Promise<GatewayListing | null> {
    const listing = await listGatewayModels(baseUrl, headers);
    if (revision === null || listing?.modelListRevision == null || listing.modelListRevision >= revision) {
        return listing;
    }
    logger.log("The gateway listed an older model list; listing again", {revision, listedRevision: listing.modelListRevision});
    await new Promise(resolve => setTimeout(resolve, MODEL_LIST_RETRY_DELAY_MS));
    return await listGatewayModels(baseUrl, headers);
}

/** A model list entry and its known model, or `null` for the settings of an unknown model. */
interface ResolvedModelListEntry<T> {
    entry: ModelListEntry;
    known: T | null;
}

/**
 * The one resolver of the model list. It gives each entry its known model. That is the model whose id is exactly
 * `behavesAs`, else the model that {@link knownModelOf} matches to the listed id. `knownModelOf` also answers the
 * `knownCandidates` of `_providers/models`.
 *
 * With `onlyCompatible`, the resolver drops each entry without a known model. Without `keepOrder`, it then sorts the
 * entries by the order of `known`. The sort is stable, so the entries of one known model keep the listing order.
 * Without `onlyCompatible`, it keeps every entry in the listing order.
 *
 * The model picker and the model catalog of the app-server both use it, with the same id: the picker with the
 * `model` of a `model/list` record, the catalog with the slug of a listed bundled entry. So both give an entry the
 * settings of the same model, and both keep the same entries.
 */
export function resolveModelList<T>(
    modelList: ModelList,
    known: readonly T[],
    idOf: (model: T) => string,
): ResolvedModelListEntry<T>[] {
    const resolved = modelList.entries.map(entry => ({entry, known: knownModelOfEntry(entry, known, idOf)}));
    if (!modelList.onlyCompatible) return resolved;
    const compatible = resolved.filter((each): each is {entry: ModelListEntry, known: T} => each.known !== null);
    if (modelList.keepOrder) return compatible;
    return compatible.sort((left, right) => known.indexOf(left.known) - known.indexOf(right.known));
}

function knownModelOfEntry<T>(entry: ModelListEntry, known: readonly T[], idOf: (model: T) => string): T | null {
    if (entry.behavesAs !== null) {
        const model = known.find(each => idOf(each) === entry.behavesAs);
        if (model !== undefined) return model;
        logger.log("Codex does not know the behavesAs of a model list entry; the adapter matches the listed id", {
            id: entry.id,
            behavesAs: entry.behavesAs,
        });
    }
    return knownModelOf(entry.id, known, model => [idOf(model)]);
}

/**
 * The models of the model list for the model picker: the entries of {@link resolveModelList}, in its order. The first
 * model is the default. Each model has the listed id, so the requests use it, and the name `label` (the listed
 * `name`), else the id. An entry with a known model has the settings of that model. Another entry has the settings of
 * an unknown model.
 */
export function modelListModels(modelList: ModelList, codexModels: readonly Model[]): Model[] {
    const descriptions = effortDescriptions(codexModels.flatMap(model => model.supportedReasoningEfforts.map(pickerOption)));
    const resolved = resolveModelList(modelList, codexModels, model => model.model);
    const models = resolved.map(({entry, known}) => {
        const model = known === null
            ? unknownModel(entry)
            : {
                ...known,
                id: entry.id,
                model: entry.id,
                displayName: entry.label ?? entry.id,
            };
        const efforts = modelListEfforts(entry, known === null ? null : {
            options: known.supportedReasoningEfforts.map(pickerOption),
            defaultEffort: known.defaultReasoningEffort,
        }, descriptions);
        return efforts === null ? model : {
            ...model,
            supportedReasoningEfforts: efforts.options.map(({effort, description}) => ({reasoningEffort: effort, description})),
            defaultReasoningEffort: efforts.defaultEffort,
        };
    });
    if (models.length === 0) {
        logger.log("[WARN] The model list offers no model");
    }
    return models.map((model, index) => ({...model, isDefault: index === 0}));
}

/** A reasoning effort and its description. */
export interface EffortOption {
    readonly effort: string;
    readonly description: string;
}

/** The reasoning effort options of a model and its default effort. */
export interface EffortOptions {
    readonly options: readonly EffortOption[];
    readonly defaultEffort: string;
}

/**
 * The reasoning effort options of a model list entry, or `null` when the entry lists no `efforts`: the model then keeps its own
 * options. `known` holds the options of the known model, or `null` for an unknown entry.
 *
 * A known model keeps its options that `efforts` also has. When it keeps none, or the entry is unknown, the options
 * are `efforts` from the lowest to the highest, each with the description of `descriptions`, else none. The default
 * is `defaultEffort`, else the default of the known model, else `medium`, else the lowest option, if the options have
 * it. The model picker and the model catalog use it, so both give an entry the same efforts.
 */
export function modelListEfforts(
    entry: ModelListEntry,
    known: EffortOptions | null,
    descriptions: ReadonlyMap<string, string>,
): EffortOptions | null {
    const efforts = entry.efforts;
    if (efforts === null) return null;
    const kept = known?.options.filter(option => efforts.includes(option.effort)) ?? [];
    const options = kept.length > 0
        ? kept
        : [...efforts]
            .sort((a, b) => effortRank(a) - effortRank(b))
            .map(effort => ({effort, description: descriptions.get(effort) ?? ""}));
    const offered = (effort: string | null | undefined): effort is string =>
        typeof effort === "string" && options.some(option => option.effort === effort);
    // The options are never empty: `efforts` is not.
    const defaultEffort = [entry.defaultEffort, known?.defaultEffort, "medium"].find(offered) ?? options[0]!.effort;
    return {options, defaultEffort};
}

/** The first non-empty description of each effort in `options`. */
export function effortDescriptions(options: Iterable<EffortOption>): Map<string, string> {
    const descriptions = new Map<string, string>();
    for (const {effort, description} of options) {
        if (description.length > 0 && !descriptions.has(effort)) descriptions.set(effort, description);
    }
    return descriptions;
}

function effortRank(effort: string): number {
    const rank = EFFORT_ORDER.indexOf(effort);
    return rank === -1 ? EFFORT_ORDER.length : rank;
}

function pickerOption(option: Model["supportedReasoningEfforts"][number]): EffortOption {
    return {effort: option.reasoningEffort, description: option.description};
}

/**
 * The model of an entry that Codex does not know. Without efforts, it has no reasoning effort options and the effort
 * that a session uses for an unknown thread model.
 */
function unknownModel(entry: ModelListEntry): Model {
    return {
        id: entry.id,
        model: entry.id,
        upgrade: null,
        upgradeInfo: null,
        availabilityNux: null,
        displayName: entry.label ?? entry.id,
        description: "",
        modelSpecialty: null,
        hidden: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: "medium",
        inputModalities: ["text", "image"],
        supportsPersonality: false,
        multiAgentVersion: null,
        additionalSpeedTiers: [],
        serviceTiers: [],
        defaultServiceTier: null,
        availableAccessPrograms: null,
        isDefault: false,
    };
}

function nonEmptyString(value: unknown): string | null {
    return typeof value === "string" && value.length > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
}
