import {createHash} from "node:crypto";
import {existsSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnCodexProcess} from "./CodexJsonRpcConnection";
import {
    effortDescriptions,
    type EffortOption,
    type EffortOptions,
    type ModelList,
    type ModelListEntry,
    modelListEfforts,
    resolveModelList,
} from "./ModelList";

const READ_TIMEOUT_MS = 10_000;
/** The context window of the Codex fallback model metadata. */
const FALLBACK_CONTEXT_WINDOW = 272_000;

/** A model of a Codex model catalog, the `ModelInfo` of Codex. */
export interface ModelCatalogEntry {
    slug: string;
    display_name?: unknown;
    base_instructions?: unknown;
    context_window?: unknown;
    max_context_window?: unknown;
    [field: string]: unknown;
}

/** A Codex model catalog, the format of `codex debug models` and of the `model_catalog_json` config file. */
export interface ModelCatalog {
    models: ModelCatalogEntry[];
    [field: string]: unknown;
}

/**
 * The bundled catalog with the models of the model list. Codex uses the catalog `model_catalog_json` instead of its
 * bundled catalog. Returns `null` when the model list changes no entry.
 *
 * {@link resolveModelList} gives each entry a listed bundled entry, or none, and drops entries as the model list
 * tells. The listed bundled entries are the models of `model/list`. So the model picker gets the same entries and
 * the same known models.
 *
 * - An entry with a known model under another id, such as `openai/gpt-5.5`, gets a copy of the bundled entry with
 *   the upstream id as its slug. The copy keeps the name of the bundled entry. So Codex runs it with the instructions
 *   and the reasoning levels of the bundled model.
 * - An entry with a known model under its slug changes that bundled entry.
 * - Another entry gets the Codex fallback metadata, with the base instructions of the bundled default model, and the
 *   id as its name.
 * - When the id of an added entry is a bundled slug, the entry replaces that bundled entry, with the name, the
 *   visibility and the priority of it. So the catalog has each slug once.
 *
 * The entries of bundled slugs go first, and each later entry takes its known model as the catalog then has it.
 * `model/list` reports a bundled slug as the catalog has it, so a copy gets the settings that the model picker shows
 * for it. Two bundled slugs that behave as each other still differ.
 *
 * A smaller `contextWindow` lowers both windows of the bundled model, because the gateway may serve less. An unknown
 * entry has `contextWindow`, else the 272000 tokens of the fallback. `efforts` give the reasoning levels of
 * {@link modelListEfforts}. Visibility `none` keeps an added entry out of `model/list`. The added entries follow the
 * bundled ones in slug order, so the catalog does not depend on the order of the model list. The catalog does not use
 * `label`: the model picker shows it, and a new label gives the same catalog and no restart. `contextWindow` and
 * `efforts` come from the fields of the OpenRouter listing, see `readListedModelDetails`.
 */
export function modelListCatalog(bundled: ModelCatalog, modelList: ModelList): ModelCatalog | null {
    const descriptions = effortDescriptions(bundled.models.flatMap(entry => catalogEfforts(entry)?.options ?? []));
    const template = defaultEntry(bundled);
    const listed = bundled.models.filter(isListed);
    const models = [...bundled.models];
    const added: ModelCatalogEntry[] = [];
    let changed = false;
    const bundledSlugs = new Set(bundled.models.map(model => model.slug));
    // A bundled slug that changes itself, then one that takes another model, then the added entries.
    const stage = (id: string, known: ModelCatalogEntry | null) => known?.slug === id ? 0 : bundledSlugs.has(id) ? 1 : 2;
    const resolved = resolveModelList(modelList, listed, model => model.slug)
        .sort((left, right) => stage(left.entry.id, left.known) - stage(right.entry.id, right.known));
    for (const {entry, known: listedKnown} of resolved) {
        const known = listedKnown === null ? null : models.find(model => model.slug === listedKnown.slug) ?? listedKnown;
        const efforts = modelListEfforts(entry, known === null ? null : catalogEfforts(known), descriptions);
        if (known === null) {
            if (template === null) continue;
            putEntry(models, added, withEfforts(unknownEntry(entry, template), efforts, true));
            changed = true;
            continue;
        }
        const window = {
            context_window: cappedWindow(known.context_window, entry.contextWindow),
            max_context_window: cappedWindow(known.max_context_window, entry.contextWindow),
        };
        if (known.slug !== entry.id) {
            putEntry(models, added, withEfforts({
                ...known,
                slug: entry.id,
                visibility: "none",
                ...window,
            }, efforts, false));
            changed = true;
        } else if (efforts !== null || window.context_window !== known.context_window
            || window.max_context_window !== known.max_context_window) {
            models[models.indexOf(known)] = withEfforts({...known, ...window}, efforts, false);
            changed = true;
        }
    }
    // The added entries go in slug order, so a new order of the model list gives the same catalog and no restart.
    added.sort((left, right) => left.slug < right.slug ? -1 : left.slug > right.slug ? 1 : 0);
    return changed ? {...bundled, models: [...models, ...added]} : null;
}

/**
 * Adds `entry`, or replaces the bundled entry of its slug. The replacement keeps the name, the visibility and the
 * priority of the bundled entry, so `model/list` keeps the bundled model of this slug.
 */
function putEntry(models: ModelCatalogEntry[], added: ModelCatalogEntry[], entry: ModelCatalogEntry): void {
    const index = models.findIndex(model => model.slug === entry.slug);
    if (index === -1) {
        added.push(entry);
        return;
    }
    const replaced = models[index]!;
    models[index] = {
        ...entry,
        display_name: replaced.display_name,
        visibility: replaced["visibility"],
        priority: replaced["priority"],
    };
}

function withEfforts(entry: ModelCatalogEntry, efforts: EffortOptions | null, unknown: boolean): ModelCatalogEntry {
    return efforts === null ? entry : {
        ...entry,
        supported_reasoning_levels: efforts.options.map(({effort, description}) => ({effort, description})),
        default_reasoning_level: efforts.defaultEffort,
        ...(unknown ? {supports_reasoning_effort_updates: true} : {}),
    };
}

/** The reasoning levels of a catalog entry, or `null` when it has none or no default. */
function catalogEfforts(entry: ModelCatalogEntry): EffortOptions | null {
    const levels = entry["supported_reasoning_levels"];
    const defaultEffort = entry["default_reasoning_level"];
    if (!Array.isArray(levels) || typeof defaultEffort !== "string") return null;
    const options = levels.flatMap((level): EffortOption[] => {
        const {effort, description} = (typeof level === "object" && level !== null ? level : {}) as
            {effort?: unknown; description?: unknown};
        return typeof effort === "string" ? [{effort, description: typeof description === "string" ? description : ""}] : [];
    });
    return {options, defaultEffort};
}

/** The bundled window, lowered to the model list window when that is smaller. A window that is not a number stays. */
function cappedWindow(bundledWindow: unknown, modelListWindow: number | null): unknown {
    return typeof bundledWindow === "number" && modelListWindow !== null && modelListWindow < bundledWindow
        ? modelListWindow
        : bundledWindow;
}

/** Whether `model/list` offers the bundled entry. */
function isListed(entry: ModelCatalogEntry): boolean {
    return entry["visibility"] === "list";
}

/** The listed bundled entry with the lowest priority, which Codex offers first, if it has base instructions. */
function defaultEntry(bundled: ModelCatalog): ModelCatalogEntry | null {
    const listed = bundled.models.filter(entry => isListed(entry) && typeof entry.base_instructions === "string");
    const priority = (entry: ModelCatalogEntry) => typeof entry["priority"] === "number" ? entry["priority"] : Infinity;
    return listed.reduce<ModelCatalogEntry | null>(
        (best, entry) => best === null || priority(entry) < priority(best) ? entry : best, null);
}

/**
 * The Codex fallback metadata of `model_info_from_slug` in Codex 0.171, with a name and a context window. Codex
 * refuses a catalog entry without base instructions and does not expose the ones of its fallback, so the entry takes
 * them from the bundled default model. Visibility `none` keeps the entry out of `model/list`, as Codex keeps an
 * unknown model out of it.
 */
function unknownEntry(entry: ModelListEntry, template: ModelCatalogEntry): ModelCatalogEntry {
    const contextWindow = entry.contextWindow ?? FALLBACK_CONTEXT_WINDOW;
    return {
        slug: entry.id,
        display_name: entry.id,
        description: null,
        default_reasoning_level: null,
        supported_reasoning_levels: [],
        shell_type: "unified_exec",
        visibility: "none",
        supported_in_api: true,
        priority: 99,
        additional_speed_tiers: [],
        service_tiers: [],
        availability_nux: null,
        upgrade: null,
        base_instructions: template.base_instructions,
        model_messages: null,
        include_skills_usage_instructions: false,
        include_plugin_usage_instructions: false,
        include_apps_usage_instructions: false,
        default_reasoning_summary: "auto",
        support_verbosity: false,
        default_verbosity: null,
        apply_patch_tool_type: null,
        web_search_tool_type: "text",
        truncation_policy: {mode: "bytes", limit: 10_000},
        supports_image_detail_original: false,
        context_window: contextWindow,
        max_context_window: contextWindow,
        comp_hash: null,
        effective_context_window_percent: 95,
        experimental_supported_tools: [],
        input_modalities: ["text", "image"],
        supports_search_tool: false,
        supports_experimental_context: false,
        use_responses_lite: false,
        supports_reasoning_effort_updates: false,
        node_repl_auto_review_required: false,
        node_repl_disabled: false,
    };
}

const bundledCatalogs = new Map<string, Promise<ModelCatalog>>();

/**
 * The bundled catalog of the Codex binary, from `codex debug models --bundled`, once for each binary. The command
 * reads no network. A failed read is not kept, so the next call reads again.
 */
export function readBundledModelCatalog(codexPath: string | undefined): Promise<ModelCatalog> {
    const key = codexPath ?? "";
    let catalog = bundledCatalogs.get(key);
    if (catalog === undefined) {
        catalog = runDebugModels(codexPath);
        bundledCatalogs.set(key, catalog);
        catalog.catch(() => bundledCatalogs.delete(key));
    }
    return catalog;
}

function runDebugModels(codexPath: string | undefined): Promise<ModelCatalog> {
    const args = ["debug", "models", "--bundled"];
    const child = spawnCodexProcess(codexPath, args, process.env);
    return new Promise((resolve, reject) => {
        let stdout = "";
        const timer = setTimeout(() => {
            child.kill();
            reject(new Error("codex debug models timed out"));
        }, READ_TIMEOUT_MS);
        child.stdin.end();
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
        child.stderr.resume();
        child.on("error", error => {
            clearTimeout(timer);
            reject(error);
        });
        child.on("close", code => {
            clearTimeout(timer);
            const catalog = code === 0 ? parseModelCatalog(stdout) : null;
            if (catalog === null) {
                reject(new Error(code === 0 ? "codex debug models printed no model catalog" : `codex debug models exited with ${code}`));
            } else {
                resolve(catalog);
            }
        });
    });
}

/** The catalog of `text`, or `null` when it has no `models` list of entries with a slug. */
function parseModelCatalog(text: string): ModelCatalog | null {
    let catalog: unknown;
    try {
        catalog = JSON.parse(text.replace(/^﻿/, ""));
    } catch {
        return null;
    }
    const models = typeof catalog === "object" && catalog !== null ? (catalog as {models?: unknown}).models : undefined;
    const valid = Array.isArray(models) && models.every(entry =>
        typeof entry === "object" && entry !== null && typeof (entry as {slug?: unknown}).slug === "string");
    return valid ? catalog as ModelCatalog : null;
}

let catalogDirectory: string | null = null;

/**
 * Writes the catalog to a file of this process and returns its path. The name holds only a hash of the content. So
 * another catalog gives a new path: the app-server gets another startup config and restarts with the catalog. The
 * same catalog gives the same path, also for a new model list revision, so the app-server does not restart. The
 * process deletes its files when it exits.
 */
export function writeModelCatalog(catalog: ModelCatalog): string {
    if (catalogDirectory === null) {
        const directory = mkdtempSync(path.join(tmpdir(), "codex-acp-models-"));
        process.once("exit", () => rmSync(directory, {recursive: true, force: true}));
        catalogDirectory = directory;
    }
    const content = JSON.stringify(catalog);
    const hash = createHash("sha256").update(content).digest("hex").slice(0, 16);
    const file = path.join(catalogDirectory, `${hash}.json`);
    if (!existsSync(file)) writeFileSync(file, content);
    return file;
}
