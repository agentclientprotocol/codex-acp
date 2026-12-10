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
export interface KnownCandidate {
    id: string;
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
 * `knownCandidates` gives each candidate once that matches a Codex model, with the id of its entry of `knownModels`.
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
            // The names of a Codex model are its `id` and its `model`.
            const record = knownModelOf(candidate, records, each => each.names);
            return record === null ? [] : [{id: candidate, knownId: record.known.id}];
        })),
    };
}

/**
 * The known model of a name: the first model with this exact name, else the first one with the same name by
 * `normalizeModelId`. It answers `knownCandidates` here and matches the model list entries in `resolveModelList`.
 */
export function knownModelOf<T>(name: string, known: readonly T[], namesOf: (model: T) => readonly string[]): T | null {
    const normalized = normalizeModelId(name);
    return known.find(model => namesOf(model).includes(name))
        ?? known.find(model => namesOf(model).some(each => normalizeModelId(each) === normalized))
        ?? null;
}

function distinct<T extends {id: string}>(models: T[]): T[] {
    const ids = new Set<string>();
    return models.filter(model => {
        if (ids.has(model.id)) return false;
        ids.add(model.id);
        return true;
    });
}
