import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {Model} from "./app-server/v2";
import {logger} from "./Logger";

/** The code of a refusal because the provider serves no Codex model. */
export const NO_MODEL_PROVIDER_CODE = -32012;

const LIST_TIMEOUT_MS = 10_000;
const MAX_REPORTED_BODY_CHARS = 500;

/** The ids of the models a gateway lists, normalized by {@link normalizeModelId}. */
export type GatewayModelIds = ReadonlySet<string>;

/** The answer of a gateway model listing. */
export interface GatewayListing {
    ids: GatewayModelIds;
    /** The entries of the `data` array, as the gateway sent them. */
    entries: readonly unknown[];
    /** The `x_air` field of the body, as the gateway sent it; see `ModelList.ts`. */
    xAir: unknown;
    /** The `X-Air-Model-List-Revision` header, or `null` when the answer has no valid one; see `ModelList.ts`. */
    modelListRevision: number | null;
}

const MODEL_LIST_REVISION_HEADER = "X-Air-Model-List-Revision";

/**
 * A gateway model listing that failed: a network error, a status other than 2xx or 4xx, a malformed body, or the timeout.
 * The message names the listing path and the reason, never a header value.
 */
export class GatewayListingError extends Error {
    override name = "GatewayListingError";
}

/**
 * Lists the models of an OpenAI-compatible gateway: `GET {baseUrl}/models` with the headers Codex sends to it.
 * Returns `null` when the gateway answers 4xx: it has no listing, and nothing is narrowed.
 * Throws a {@link GatewayListingError} when the listing fails.
 */
export async function listGatewayModels(
    baseUrl: string,
    headers: Record<string, string>,
): Promise<GatewayListing | null> {
    const url = `${baseUrl.replace(/\/+$/, "")}/models`;
    const parsedUrl = URL.canParse(url) ? new URL(url) : null;
    const path = parsedUrl?.pathname ?? url;
    if (parsedUrl?.username || parsedUrl?.password) {
        // Node's fetch refuses such a URL, with a message that holds the credentials.
        logger.log("[WARN] The gateway model listing failed", {path, reason: "the base URL carries credentials"});
        throw new GatewayListingError(`Model listing GET ${path} failed: the base URL carries credentials`);
    }
    const failure = (reason: string, details: Record<string, unknown>): GatewayListingError => {
        logger.log("[WARN] The gateway model listing failed", {url, reason, ...details});
        return new GatewayListingError(`Model listing GET ${path} ${reason}`);
    };
    const requestHeaders = {...headers, "Accept": "application/json"};
    for (const [name, value] of Object.entries(requestHeaders)) {
        // Node's fetch names an invalid header by its value, so check each header first.
        try {
            new Headers([[name, value]]);
        } catch {
            throw failure(`failed: the header "${name}" is invalid`, {});
        }
    }
    let response: Response;
    let body: string;
    try {
        response = await fetch(url, {
            method: "GET",
            headers: requestHeaders,
            signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
        });
        body = await response.text();
    } catch (error) {
        throw failure(`failed: ${error instanceof Error ? error.message : String(error)}`, {});
    }
    if (response.status >= 400 && response.status < 500) {
        logger.log("The gateway has no model listing; models are not narrowed", {path, status: response.status});
        return null;
    }
    if (!response.ok) {
        throw failure(`returned ${response.status}: ${body.slice(0, MAX_REPORTED_BODY_CHARS)}`, {status: response.status});
    }
    let listed: {ids: string[], entries: unknown[], xAir: unknown} | null;
    try {
        listed = readListingBody(JSON.parse(body));
    } catch {
        listed = null;
    }
    if (listed === null) {
        throw failure("returned a malformed body", {});
    }
    const modelListRevision = readRevision(response.headers.get(MODEL_LIST_REVISION_HEADER));
    logger.log("The gateway listed its models", {url, models: listed.ids, ...(modelListRevision !== null ? {modelListRevision} : {})});
    return {ids: new Set(listed.ids.map(normalizeModelId)), entries: listed.entries, xAir: listed.xAir, modelListRevision};
}

function readListingBody(body: unknown): {ids: string[], entries: unknown[], xAir: unknown} | null {
    if (typeof body !== "object" || body === null) return null;
    const {data, x_air: xAir} = body as {data?: unknown, x_air?: unknown};
    if (!Array.isArray(data)) return null;
    const ids = data
        .map(entry => typeof entry === "object" && entry !== null ? (entry as {id?: unknown}).id : undefined)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
    return ids.length === data.length ? {ids, entries: data, xAir} : null;
}

function readRevision(header: string | null): number | null {
    if (header === null || !/^\d+$/.test(header.trim())) return null;
    const revision = Number(header.trim());
    return Number.isSafeInteger(revision) ? revision : null;
}

/** The details of a listing entry, from the fields of the OpenRouter model listing; see {@link readListedModelDetails}. */
export interface ListedModelDetails {
    /** The `name` of the entry, such as `Google: Gemini 2.5 Pro`. */
    label: string | null;
    /** The context window in tokens: `context_length`, else `top_provider.context_length`. */
    contextWindow: number | null;
    /** `reasoning.supported_efforts`, without duplicates; `null` when it lists none. */
    efforts: readonly string[] | null;
    /** `reasoning.default_effort`. */
    defaultEffort: string | null;
}

/**
 * Reads the fields `name`, `context_length`, `top_provider.context_length` and `reasoning` of the OpenRouter model
 * listing from a listing entry. A field that is absent or of a wrong type gives `null`, so the listing stays usable.
 * A window of `null` or `0` is unknown.
 */
export function readListedModelDetails(entry: unknown): ListedModelDetails {
    const {name, context_length: contextLength, top_provider: topProvider, reasoning} = asRecord(entry);
    const {supported_efforts: supportedEfforts, default_effort: defaultEffort} = asRecord(reasoning);
    const efforts = Array.isArray(supportedEfforts)
        ? [...new Set(supportedEfforts.filter((effort): effort is string => typeof effort === "string" && effort.length > 0))]
        : [];
    return {
        label: typeof name === "string" && name.trim().length > 0 ? name.trim() : null,
        contextWindow: tokenCount(contextLength) ?? tokenCount(asRecord(topProvider)["context_length"]),
        efforts: efforts.length > 0 ? efforts : null,
        defaultEffort: typeof defaultEffort === "string" && defaultEffort.length > 0 ? defaultEffort : null,
    };
}

function tokenCount(value: unknown): number | null {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : {};
}

/**
 * Lower case, without a vendor prefix or a date suffix: `GPT-5-2025-08-07`, `gpt-5-20250807` and `openai/gpt-5`
 * are all `gpt-5`. Aggregators such as OpenRouter list models as `vendor/model`.
 */
export function normalizeModelId(id: string): string {
    return id
        .toLowerCase()
        .replace(/^.*\//, "") // remove vendor prefix
        .replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");  // remove date suffix
}

/** Whether the gateway lists the Codex model, by its `model` or its `id`. */
export function isListedModel(model: Model, listed: GatewayModelIds): boolean {
    return isListedModelId(model.model, listed) || isListedModelId(model.id, listed);
}

/** Whether the gateway lists a model of this id. */
export function isListedModelId(modelId: string, listed: GatewayModelIds): boolean {
    return listed.has(normalizeModelId(modelId));
}

/**
 * Keeps the Codex models the gateway lists, in Codex order, with exactly one default.
 * A gateway that lists none of them leaves no model: the adapter then refuses the session and its prompts, see
 * {@link noCompatibleModelsError}.
 */
export function narrowToListedModels(models: Model[], listed: GatewayModelIds): Model[] {
    const narrowed = models.filter(model => isListedModel(model, listed));
    if (narrowed.length === 0) {
        logger.log("[WARN] The gateway lists none of the Codex models; no model is available", {
            codexModels: models.map(model => model.id),
        });
        return [];
    }
    return withOneDefault(narrowed);
}

/**
 * The refusal of a session whose `providers/set` provider serves none of the Codex models. Without it, Codex would
 * run a model that the provider does not list: its own default for a new session, else the model of the thread.
 */
export function noCompatibleModelsError(providerId: string): RequestError {
    return new RequestError(
        NO_MODEL_PROVIDER_CODE,
        "The selected provider offers no compatible Codex models. Choose a different provider and try again.",
        {providerId},
    );
}

/** Keeps exactly one default: the first model with `isDefault`, else the first model. */
function withOneDefault(models: Model[]): Model[] {
    const defaultIndex = Math.max(0, models.findIndex(model => model.isDefault));
    return models.map((model, index) => model.isDefault === (index === defaultIndex)
        ? model
        : {...model, isDefault: index === defaultIndex});
}
