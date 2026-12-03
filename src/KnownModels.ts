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
 * `knownCandidates` gives each candidate once that {@link knownModelOf} matches to a Codex model, with the id and
 * the name of its entry of `knownModels`.
 */
export function knownModelsResponse(codexModels: readonly Model[], candidates: readonly string[]): KnownModelsResponse {
    const knownModels = distinct(codexModels.map(model => ({id: model.model, name: formatModelDisplayName(model.displayName)})));
    return {
        knownModels,
        knownCandidates: distinct(candidates.flatMap((candidate): KnownCandidate[] => {
            const known = knownModelOf(candidate, codexModels, model => [model.id, model.model]);
            // `knownModels` has an entry for the `model` of each Codex model.
            const knownModel = known === null ? undefined : knownModels.find(model => model.id === known.model);
            return knownModel === undefined ? [] : [{id: candidate, name: knownModel.name, knownId: knownModel.id}];
        })),
    };
}

/**
 * The known model of a name: the model with this exact name, else the first one with the same name by
 * `normalizeModelId`.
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
