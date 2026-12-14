import {RequestError} from "@agentclientprotocol/sdk/unstable";

/** The SDK parses entries. Check supported types and unique IDs before opening a session. */
export function validateInitialConfigOptions(entries?: {configId: string; type?: string}[] | null, protocolVersion: 1 | 2 = 1): void {
    const seen = new Set<string>();
    for (const {configId, type} of entries ?? []) {
        if (protocolVersion === 2 && type !== "id" && type !== "boolean") {
            throw RequestError.invalidParams(undefined, "Unsupported config option value");
        }
        if (seen.has(configId)) {
            throw RequestError.invalidParams(undefined, `Duplicate config option: ${configId}`);
        }
        seen.add(configId);
    }
}
