import * as path from "node:path";
import {realpath} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {openRollout, readRollout, type CodexRollout} from "./CodexRollout";
import type {SelectedCapabilityRoot, SkillsListEntry} from "./app-server/v2";
import {recordOrNull} from "./permissions/json";
import {LineSplitter} from "./StdUtils";
import {logger} from "./Logger";

/**
 * Skill roots of a session's additional directories: `<dir>/.agents/skills` for each `<dir>`.
 *
 * They go to Codex as the experimental `selectedCapabilityRoots` of `thread/start`, which binds them to one thread.
 * `skills/extraRoots/set` would share one list among all sessions of the app-server process.
 * Codex keeps the roots of a thread for good: resume restores them, a fork copies them, and neither takes new ones.
 * Codex has no request that returns them, so they are remembered here or read from the thread's rollout.
 */

const SKILLS_DIRECTORY = path.join(".agents", "skills");
// Codex's id of the environment of the app-server's own machine.
export const LOCAL_ENVIRONMENT_ID = "local";

export function skillRootsOf(directories: string[]): string[] {
    return directories.map(directory => path.join(directory, SKILLS_DIRECTORY));
}

export function selectedCapabilityRoots(roots: string[]): SelectedCapabilityRoot[] {
    // Codex shows the id to the model in the `skill://` address of each skill.
    return roots.map((root, index) => ({
        id: `additional-directory-${index}`,
        location: {type: "environment", environmentId: LOCAL_ENVIRONMENT_ID, path: root},
    }));
}

/** The directory whose `skills/list` finds the skills of `root`, or null for a root of another layout. */
export function skillRootDirectory(root: string): string | null {
    const normalized = path.normalize(root);
    return normalized.endsWith(path.sep + SKILLS_DIRECTORY) ? normalized.slice(0, -SKILLS_DIRECTORY.length - 1) : null;
}

/** Keeps only the skills inside `roots`. `skills/list` of a directory also returns skills that a root does not hold. */
export async function onlySkillsInRoots(entries: SkillsListEntry[], roots: string[]): Promise<SkillsListEntry[]> {
    // Codex reports resolved paths, for example `/private/var` for `/var` on macOS.
    const prefixes = [...new Set((await Promise.all(roots.map(async root => [
        path.resolve(root),
        await realpath(root).catch(() => path.resolve(root)),
    ]))).flat())];
    const inRoots = (file: string) => prefixes.some(prefix => {
        const relative = path.relative(prefix, file);
        return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
    });
    return entries.map(entry => ({...entry, skills: entry.skills.filter(skill => inRoots(skill.path))}));
}

export class ThreadSkillRoots {
    // The roots of a thread never change, so a stored value never goes stale.
    private readonly roots = new Map<string, string[]>();

    /** Stores the roots of a thread started here. Its rollout is written only with the first turn. */
    remember(threadId: string, roots: string[]): void {
        this.roots.set(threadId, roots);
    }

    /** The stored roots of the thread, or null when they were not stored or read yet. */
    known(threadId: string): string[] | null {
        return this.roots.get(threadId) ?? null;
    }

    /** Reads the roots that Codex saved in the rollout, and stores them. None when the rollout cannot be read. */
    async readSaved(threadId: string, rolloutPath: string): Promise<string[]> {
        let rollout: CodexRollout | undefined;
        try {
            rollout = await openRollout(rolloutPath);
            const roots = await readSessionMetaRoots(rollout, threadId);
            this.roots.set(threadId, roots);
            return roots;
        } catch (error) {
            // A remote store may have no local rollout. The next read tries again.
            logger.log("Could not read the skill roots of the thread", {threadId, error});
            return [];
        } finally {
            await rollout?.file.close().catch(() => {});
        }
    }
}

async function readSessionMetaRoots(rollout: CodexRollout, threadId: string): Promise<string[]> {
    // The first line of a rollout is the `session_meta` of its thread.
    let firstLine: string | null = null;
    const lines = new LineSplitter(line => firstLine ??= line);
    for await (const chunk of readRollout(rollout)) {
        lines.push(chunk);
        if (firstLine !== null) break;
    }
    lines.end();
    const record = recordOrNull(firstLine === null ? null : JSON.parse(firstLine));
    const meta = recordOrNull(record?.["payload"]);
    if (record?.["type"] !== "session_meta" || meta?.["id"] !== threadId) return [];
    const roots = meta["selected_capability_roots"];
    if (!Array.isArray(roots)) return [];
    return roots.flatMap(root => {
        const location = recordOrNull(recordOrNull(root)?.["location"]);
        const uri = location?.["path"];
        if (location?.["type"] !== "environment" || location["environmentId"] !== LOCAL_ENVIRONMENT_ID
            || typeof uri !== "string") return [];
        // Codex saves the path as a `file://` URI.
        return [uri.startsWith("file:") ? fileURLToPath(uri) : uri];
    });
}
