import type {ConfigLayer, ConfigLayerSource, ConfigReadResponse} from "./app-server/v2";
import {arePathsEqual, isAbsoluteProtocolPath, normalizePathForComparison} from "./PathUtils";
import {findProjectRoot, projectTrustPaths} from "./SessionIndexWorktrees";
import {isRecord, recordOrNull} from "./permissions/json";
import type {JsonValue} from "./app-server/serde_json/JsonValue";
import type {JsonObject} from "./CodexAcpClient";

function aboveSessionFlags(source?: ConfigLayerSource): boolean {
    return source?.type === "legacyManagedConfigTomlFromFile" || source?.type === "legacyManagedConfigTomlFromMdm";
}

/** config/read exposes the inherited trust key of an undecided project only in this diagnostic. */
function undecidedProjectRoot(layer: ConfigLayer): string | null {
    const reason = layer.disabledReason;
    if (layer.name.type !== "project" || !reason?.startsWith("To load project-local config,")) return null;
    const start = reason.indexOf(", add ");
    const end = reason.lastIndexOf(" as a trusted project in ");
    const root = start < 0 || end < 0 ? "" : reason.slice(start + ", add ".length, end);
    return isAbsoluteProtocolPath(root) ? root : null;
}

function recordedProjectPaths(configs: Array<Record<string, unknown> | null | undefined>): Set<string> {
    const recorded = new Set<string>();
    for (const config of configs) {
        for (const [root, project] of Object.entries(recordOrNull(config?.["projects"]) ?? {})) {
            if (recordOrNull(project)?.["trust_level"] != null) recorded.add(normalizePathForComparison(root));
        }
    }
    return recorded;
}

/** Supply session-only defaults for selected roots while leaving every recorded trust decision to Codex. */
export function sessionWorkspaceConfig(response: ConfigReadResponse, cwd: string, additionalDirectories: string[], overrides: JsonObject) {
    const layers = response?.layers ?? [];
    const globalLayers = layers.filter(layer => layer.name.type !== "project" && layer.disabledReason == null);
    const globalConfigs = globalLayers.length ? globalLayers.map(layer => recordOrNull(layer.config)) : [response?.config];
    const recorded = recordedProjectPaths([overrides, ...globalConfigs]);
    const markers = optionReader(globalLayers, globalLayers.length ? undefined : response?.config, overrides)(config => {
        const value = config["project_root_markers"];
        return Array.isArray(value) && value.every(marker => typeof marker === "string") ? value : undefined;
    }) ?? [".git"];
    const defaults = [cwd, ...additionalDirectories].filter(root => {
        const ownLayer = layers.find(layer => layer.name.type === "project" && arePathsEqual(layer.name.dotCodexFolder, root + "/.codex"));
        if (ownLayer) {
            if (undecidedProjectRoot(ownLayer) === null) return false;
            if (root === cwd && overrides["projects"] == null && overrides["project_root_markers"] == null) return true;
        }
        if (recorded.size === 0) return true;
        // Directories without a .codex layer and additional roots can still inherit a recorded decision.
        const candidates = projectTrustPaths(root, markers);
        return candidates !== null && !candidates.some(path => recorded.has(normalizePathForComparison(path)));
    });
    const markerRoot = defaults.length > 0 && layers.some(layer => undecidedProjectRoot(layer) !== null)
        ? findProjectRoot(cwd, markers) : null;
    const enabledLayers = layers.filter(layer => {
        if (layer.disabledReason == null) return true;
        const inherited = undecidedProjectRoot(layer);
        if (layer.name.type !== "project" || inherited === null) return false;
        const {dotCodexFolder} = layer.name;
        return defaults.some(root => arePathsEqual(dotCodexFolder, root + "/.codex")
            || arePathsEqual(inherited, root) || (markerRoot !== null && arePathsEqual(root, markerRoot)));
    });
    // A thread's projects table replaces the whole startup -c projects table in the sessionFlags layer.
    const flags = globalLayers.find(layer => layer.name.type === "sessionFlags")?.config;
    const flagProjects = isRecord(flags) ? flags["projects"] : null;
    const hostProjects = overrides["projects"];
    const projects = {...(isRecord(flagProjects) ? flagProjects : {}), ...(isRecord(hostProjects) ? hostProjects : {})};
    for (const root of defaults) {
        const entry = projects[root];
        projects[root] = {trust_level: "trusted", ...(isRecord(entry) ? entry : {})};
    }
    return {
        effectiveConfig: {...response, layers: enabledLayers},
        projects: defaults.length > 0 ? projects : null,
        readOption: optionReader(enabledLayers, response?.config, overrides),
    };
}

/** Resolve workspace options from highest to lowest precedence, including the overrides sent on thread setup. */
function optionReader(layers: ConfigLayer[], effectiveConfig: ConfigReadResponse["config"] | undefined, overrides: JsonObject) {
    const configs = layers.map(layer => recordOrNull(layer.config));
    const position = layers.findIndex(layer => !aboveSessionFlags(layer.name));
    configs.splice(position === -1 ? configs.length : position, 0, overrides);
    if (effectiveConfig) configs.push(effectiveConfig);
    return <T>(read: (config: Record<string, unknown>) => T | undefined): T | undefined => {
        for (const config of configs) {
            if (!config) continue;
            const value = read(config);
            if (value !== undefined) return value;
        }
        return undefined;
    };
}

/** Project trust and hooks must be available to Codex before it reads workspace config or opens a thread. */
export function prepareCodexStartupConfig(config?: JsonObject) {
    const appServerStartupArgs = ["app-server"];
    if (!config) return {sessionConfig: config, appServerStartupArgs};
    const {hooks, projects, ...sessionConfig} = expandConfigTables(config, "projects");
    if (hooks !== undefined) appServerStartupArgs.push(...configOverride("hooks", hooks));
    if (projects != null) appServerStartupArgs.push(...configOverride("projects", projects));
    return {sessionConfig, appServerStartupArgs};
}

/** A Codex `-c key=value` override, the value written as TOML. */
export function configOverride(key: string, value: JsonValue | undefined): string[] {
    return ["-c", `${key}=${toToml(value)}`];
}

/**
 * Combines dotted keys with the named tables without changing the input.
 * More specific keys take precedence. Codex applies thread overrides in
 * unspecified order, so sending both forms can pair an MCP server's URL
 * with the wrong credentials.
 */
export function expandConfigTables(config: JsonObject, ...tables: string[]): JsonObject {
    const paths = Object.keys(config).filter(key => tables.some(table => key.startsWith(`${table}.`))).sort();
    if (paths.length === 0) return config;
    const result = {...config};
    for (const path of paths) {
        let value = config[path];
        const parts = configPathParts(path, value);
        let parent = result;
        for (const [index, part] of parts.entries()) {
            const isLast = index === parts.length - 1;
            let existing = parent[part];
            if (index === 1 && parts[0] === "features") {
                // Keep the other options when a boolean sets the feature's enabled state.
                const toggleKey = part === "send_message_to_user_async" ? "root_agent" : "enabled";
                if (typeof existing === "boolean" && (!isLast || isRecord(value))) existing = {[toggleKey]: existing};
                if (isLast && isRecord(existing)) {
                    if (typeof value === "boolean") value = {...existing, [toggleKey]: value};
                    else if (isRecord(value)) value = {...existing, ...value};
                }
            }
            if (isLast) {
                parent[part] = value;
            } else {
                // Use a null prototype so "__proto__" can be a server or header name.
                parent = parent[part] = Object.assign(Object.create(null), recordOrNull(existing));
            }
        }
        delete result[path];
    }
    return result;
}

function configPathParts(key: string, value: JsonValue | undefined): string[] {
    if (!key.startsWith("projects.")) return key.split(".");
    // A project table is keyed by its full path, including any dots in directory names.
    const project = key.slice("projects.".length);
    if (project.endsWith(".trust_level") && !recordOrNull(value)) {
        return ["projects", project.slice(0, -".trust_level".length), "trust_level"];
    }
    return ["projects", project];
}

// JSON strings, numbers, booleans, and arrays are already valid TOML; only objects need `key = value` syntax.
function toToml(value: JsonValue | undefined): string {
    if (Array.isArray(value)) return `[${value.map(toToml).join(", ")}]`;
    if (value !== null && typeof value === "object") {
        return `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)} = ${toToml(item)}`).join(", ")} }`;
    }
    return JSON.stringify(value);
}

/** The provider routing an app-server process starts with: `-c` overrides, and the environment variables they read. */
export interface ProviderStartupConfig {
    args: string[];
    env: Record<string, string>;
}

export const NO_PROVIDER_STARTUP_CONFIG: ProviderStartupConfig = {args: [], env: {}};
