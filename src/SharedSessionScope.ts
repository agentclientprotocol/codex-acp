import {lstat, readdir, writeFile} from "node:fs/promises";
import {isAbsolute, join} from "node:path";
import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {Thread, ThreadListParams, ThreadListResponse} from "./app-server/v2";

export const SHARED_SESSIONS_ENV = "CODEX_ACP_SHARED_SESSIONS";

const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const MAX_LIST_FILTER = 100;

export type SharedSessionAccess = Pick<SharedSessionScope, "knows" | "require" | "register" | "observeChild" | "list">;

/** Only this adapter's threads enter Air, even when the daemon has a broader history. */
export class SharedSessionScope {
    private readonly live = new Set<string>();

    private constructor(private readonly directory: string) {}

    static async open(directory: string): Promise<SharedSessionScope> {
        if (!isAbsolute(directory) || process.getuid === undefined) {
            throw new Error("Shared Codex requires an absolute private session registry directory.");
        }
        const info = await lstat(directory);
        if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
            throw new Error("The shared session registry must be a private directory owned by this user.");
        }
        const scope = new SharedSessionScope(directory);
        for (const id of await scope.listIds()) scope.live.add(id);
        return scope;
    }

    knows(id: string): boolean {
        return this.live.has(id);
    }

    async require(id: string): Promise<void> {
        if (this.knows(id)) return;
        if (ID.test(id)) {
            const info = await lstat(join(this.directory, id)).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") throw error;
                return null;
            });
            if (info?.isFile()) {
                this.live.add(id);
                return;
            }
        }
        throw RequestError.invalidRequest(undefined, "This thread is outside the shared adapter's session scope.");
    }

    async register(thread: Pick<Thread, "id" | "ephemeral">): Promise<void> {
        const {id} = thread;
        if (!ID.test(id)) throw new Error("The shared daemon returned an invalid session ID.");
        // A per-thread marker avoids lost updates when two Air windows create sessions at once.
        if (!thread.ephemeral) {
            await writeFile(join(this.directory, id), "", {flag: "wx", mode: 0o600}).catch(async (error: NodeJS.ErrnoException) => {
                if (error.code !== "EEXIST") throw error;
                await this.require(id);
            });
        }
        this.live.add(id);
    }

    observeChild(thread: Pick<Thread, "id" | "parentThreadId">): void {
        // Only the daemon may establish that a live child belongs to an admitted thread.
        if (thread.parentThreadId && this.knows(thread.parentThreadId) && ID.test(thread.id)) this.live.add(thread.id);
    }

    private async listIds(): Promise<string[]> {
        const entries = await readdir(this.directory, {withFileTypes: true});
        return entries.filter(entry => entry.isFile() && ID.test(entry.name)).map(entry => entry.name).sort();
    }

    async list(
        params: ThreadListParams,
        request: (params: ThreadListParams) => Promise<ThreadListResponse>,
    ): Promise<ThreadListResponse> {
        const registered = await this.listIds();
        const requested = params.includedThreadIds ? new Set(params.includedThreadIds) : null;
        const ids = requested === null ? registered : registered.filter(id => requested.has(id));
        if (ids.length === 0) return {data: [], nextCursor: null, backwardsCursor: null};

        const admittedPage = async (filters: ThreadListParams): Promise<ThreadListResponse> => {
            const allowed = new Set(filters.includedThreadIds);
            const page = await request(filters);
            // Older daemons can ignore the filter. Fail closed before exposing unrelated metadata or cursors.
            if (page.data.some(thread => !allowed.has(thread.id))) {
                throw new Error("The shared daemon did not honor the session scope.");
            }
            return {data: page.data, nextCursor: page.nextCursor, backwardsCursor: page.backwardsCursor};
        };
        if (ids.length <= MAX_LIST_FILTER && !params.cursor?.startsWith("shared-list:")) {
            return admittedPage({...params, includedThreadIds: ids});
        }

        // The daemon limits include filters to 100. Read only enrolled rows, then page the merged order.
        const rows: Thread[] = [];
        for (let offset = 0; offset < ids.length; offset += MAX_LIST_FILTER) {
            const page = await admittedPage({...params, cursor: null, limit: MAX_LIST_FILTER,
                includedThreadIds: ids.slice(offset, offset + MAX_LIST_FILTER)});
            if (page.nextCursor !== null) throw new Error("The shared daemon did not return a complete scoped batch.");
            rows.push(...page.data);
        }
        return pageMergedRows(rows, params);
    }
}

function pageMergedRows(rows: Thread[], params: ThreadListParams): ThreadListResponse {
    const sortKey = params.sortKey ?? "created_at";
    if (sortKey === "section_position") {
        throw RequestError.invalidParams(undefined, "Section ordering is unavailable for merged shared session lists.");
    }
    const time = (thread: Thread) => sortKey === "updated_at" ? thread.updatedAt
        : sortKey === "recency_at" ? thread.recencyAt ?? thread.updatedAt : thread.createdAt;
    const direction = params.sortDirection === "asc" ? 1 : -1;
    const compare = (a: [number, string], b: [number, string]) => direction * (a[0] - b[0] || a[1].localeCompare(b[1]));
    const key = (thread: Thread): [number, string] => [time(thread), thread.id];
    let remaining = rows.sort((a, b) => compare(key(a), key(b)));
    if (params.cursor) {
        const cursor = /^shared-list:(\d+):([a-f0-9-]+)$/.exec(params.cursor);
        if (!cursor || !ID.test(cursor[2]!)) {
            throw RequestError.invalidRequest(undefined, "invalid cursor: refresh the shared session list");
        }
        const after: [number, string] = [Number(cursor[1]), cursor[2]!];
        remaining = remaining.filter(thread => compare(key(thread), after) > 0);
    }
    const data = remaining.slice(0, Math.min(MAX_LIST_FILTER, Math.max(1, params.limit ?? 25)));
    const last = data.at(-1);
    return {data, backwardsCursor: null,
        nextCursor: last && remaining.length > data.length ? `shared-list:${time(last)}:${last.id}` : null};
}
