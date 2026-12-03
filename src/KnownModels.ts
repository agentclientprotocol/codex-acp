import type {Model} from "./app-server/v2";
import {normalizeModelId} from "./GatewayModelDiscovery";
import {formatModelDisplayName} from "./ModelConfigOption";

/** The parameters of `_providers/models`. The adapter ignores the other fields. */
export interface KnownModelsRequest {
    candidateModels?: string[] | null | undefined;
}

/** A model of the `_providers/models` answer. */
export interface KnownModel {
    id: string;
    name: string;
}

/** A candidate of the `_providers/models` answer that Codex knows. */
export interface KnownCandidate extends KnownModel {
    /** The `id` of the entry of `knownModels` whose settings Codex uses for the candidate. */
    knownId: string;
}

/** The answer of `_providers/models`; see `docs/known-models.md`. */
export interface KnownModelsResponse {
    knownModels: KnownModel[];
    knownCandidates: KnownCandidate[];
}

/**
 * Makes the answer of `_providers/models` from the Codex models of `model/list`.
 * `knownModels` gives each Codex model once, in the order of `model/list`.
 * `knownCandidates` gives each candidate once that matches a Codex model, with the id and the name of its entry of
 * `knownModels`.
 */
export function knownModelsResponse(codexModels: readonly Model[], candidates: readonly string[]): KnownModelsResponse {
    // The first record of a `model` gives its entry; a map keeps the order of `model/list`.
    const entries = new Map<string, KnownModel>();
    const records = codexModels.map(model => {
        let known = entries.get(model.model);
        if (known === undefined) {
            known = {id: model.model, name: formatModelDisplayName(model.displayName)};
            entries.set(model.model, known);
        }
        return {names: [model.id, model.model], known};
    });
    return {
        knownModels: [...entries.values()],
        knownCandidates: distinct(candidates.flatMap((candidate): KnownCandidate[] => {
            const known = knownModelOf(candidate, records);
            return known === null ? [] : [{id: candidate, name: known.name, knownId: known.id}];
        })),
    };
}

/**
 * The entry of the Codex model with this exact name, else of the first one with the same name by `normalizeModelId`.
 * The names of a Codex model are its `id` and its `model`.
 */
function knownModelOf(name: string, records: readonly {names: string[], known: KnownModel}[]): KnownModel | null {
    const normalized = normalizeModelId(name);
    const record = records.find(each => each.names.includes(name))
        ?? records.find(each => each.names.some(other => normalizeModelId(other) === normalized));
    return record?.known ?? null;
}

function distinct<T extends {id: string}>(models: T[]): T[] {
    const ids = new Set<string>();
    return models.filter(model => {
        if (ids.has(model.id)) return false;
        ids.add(model.id);
        return true;
    });
}
