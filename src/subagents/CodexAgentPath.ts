import type {Thread} from "../app-server/v2";

/** A loaded thread whose source and thread metadata agree on the spawning parent. */
export function threadSpawnSource(thread: Thread) {
    const source = thread.source;
    const agent = typeof source === "object" && source !== null && "subAgent" in source ? source.subAgent : null;
    if (typeof agent !== "object" || agent === null || !("thread_spawn" in agent)) return null;
    const spawn = agent.thread_spawn;
    return spawn.parent_thread_id === thread.parentThreadId && thread.id !== thread.parentThreadId
        && thread.status.type !== "notLoaded" ? spawn : null;
}

export function normalizeAgentPath(path: string): string {
    const normalized = path.trim().replace(/\/+$/, "");
    return normalized || "/root";
}

export function isRootAgentPath(path: string): boolean {
    const normalized = normalizeAgentPath(path);
    return normalized === "/root" || normalized === "root";
}

export function nameFromAgentPath(path: string, fallback: string): string {
    const normalized = normalizeAgentPath(path);
    const name = normalized.slice(normalized.lastIndexOf("/") + 1).trim();
    if (!name) return fallback;
    const words = name.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : fallback;
}
