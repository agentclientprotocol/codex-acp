import * as path from "node:path";
import {realpath} from "node:fs/promises";
import type {SkillsListEntry} from "./app-server/v2";

/**
 * Skill roots of a session's additional directories: `<dir>/.agents/skills` for each `<dir>`.
 *
 * They go to Codex with `skills/extraRoots/set`, which sets one list for the whole app-server process.
 * {@link SkillRootsGate} keeps the turns of each session to its own roots.
 * The per-thread `selectedCapabilityRoots` of `thread/start` would isolate them in Codex itself,
 * but Codex cuts an invoked skill from such a root to 8,000 bytes.
 */

const SKILLS_DIRECTORY = path.join(".agents", "skills");

export function skillRootsOf(directories: string[]): string[] {
    return directories.map(directory => path.join(directory, SKILLS_DIRECTORY));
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

type Waiter = {key: string; roots: string[]; admit: (admission: {rootsSet: Promise<void>}) => void};

/**
 * Starts each turn with the skill roots of its session in the app-server's one `extraRoots` list.
 *
 * Codex reads the list when it builds a turn, before it answers the request that starts the turn. So a start sets
 * the list and sends its request while no start with other roots runs. Starts with the same roots run together,
 * and the list is set only when the roots change. Turns that Codex starts by itself get the roots set last.
 */
export class SkillRootsGate {
    // A new app-server has no extra roots. Null after a failed set: the next start sets the roots again.
    private key: string | null = JSON.stringify([]);
    private rootsSet: Promise<void> = Promise.resolve();
    private running = 0;
    private readonly waiting: Waiter[] = [];

    constructor(private readonly setRoots: (roots: string[]) => Promise<void>) {}

    async start<T>(roots: string[], send: () => Promise<T>): Promise<T> {
        const {rootsSet} = await new Promise<{rootsSet: Promise<void>}>(admit => {
            this.waiting.push({key: JSON.stringify(roots), roots, admit});
            this.admit();
        });
        try {
            await rootsSet;
            return await send();
        } finally {
            this.running--;
            this.admit();
        }
    }

    private admit(): void {
        // In order of arrival, so that starts with the current roots cannot hold back other roots for good.
        for (let next = this.waiting[0]; next !== undefined; next = this.waiting[0]) {
            if (next.key !== this.key) {
                if (this.running > 0) return;
                this.key = next.key;
                this.rootsSet = this.setRoots(next.roots).catch(error => {
                    this.key = null;
                    throw error;
                });
            }
            this.waiting.shift();
            this.running++;
            next.admit({rootsSet: this.rootsSet});
        }
    }
}
