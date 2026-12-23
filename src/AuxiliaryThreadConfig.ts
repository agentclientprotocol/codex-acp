import type {ThreadStartParams} from "./app-server/v2";
import {recordOrNull} from "./permissions/json";

/** Read-only helper threads should not start project hooks or configured MCP servers. */
export function auxiliaryThreadOverrides(base: ThreadStartParams["config"], configuredServers: unknown) {
    // Codex merges servers by name, so an empty table would leave configured servers enabled.
    const names = new Set([...Object.keys(recordOrNull(configuredServers) ?? {}), ...Object.keys(recordOrNull(base?.["mcp_servers"]) ?? {})]);
    return {
        ...base,
        features: {...recordOrNull(base?.["features"]), hooks: false},
        mcp_servers: Object.fromEntries([...names].map(name => [name, {enabled: false}])),
    };
}
