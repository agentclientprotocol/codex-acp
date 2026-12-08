import {createHash, type Hash} from "node:crypto";
import {z} from "zod";
import type {Thread, ThreadItemEntry, ThreadItemsListResponse} from "./app-server/v2";
import type {CursorAnchor} from "./SessionCursors";
import {invalidSessionReadCursor} from "./SessionRead";

type Frame = {sessionId: string; update: {sessionUpdate: string}};
type Send = (frame: Frame) => Promise<void>;
export type SessionReadCapture = (frame: Frame, send: Send) => Promise<void>;

const PREFIX = "read:v2:";
const fingerprint = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const cursorSchema = z.object({
    scope: fingerprint,
    state: z.array(fingerprint),
    sessions: z.record(fingerprint, z.object({count: z.number().int().nonnegative(), history: fingerprint, metadata: fingerprint})),
});
type Cursor = z.infer<typeof cursorSchema>;
type Stream = {
    key: string;
    saved: Cursor["sessions"][string] | undefined;
    count: number;
    history: Hash;
    metadata: Hash;
    ended: boolean;
    prefixMatches: boolean;
};

/**
 * A checkpoint names each session's rendered prefix. The v2 root title is current session info.
 * The `disconnected` state of a native child is current state too: it is out of the prefix, and a read
 * sends each state frame that the saved cursor does not have.
 */
export class SessionReadSnapshot {
    readonly storage = new SessionReadStorageObservation();
    private readonly previous: Cursor | null;
    private readonly streams = new Map<string, Stream>();
    private readonly historyOrder = createHash("sha256");
    private readonly outgoing: Array<{frame: Frame; send: Send}> = [];
    private readonly state: Array<{frame: Frame; send: Send; key: string}> = [];
    private readingState = false;
    private scope = "";

    constructor(private readonly sessionId: string, cursorId?: string, private readonly collect = true) {
        this.previous = cursorId === undefined ? null : decodeCursor(cursorId);
    }

    bindScope(options: unknown): void {
        this.scope = hash(canonicalJson(options));
        if (this.previous !== null && this.previous.scope !== this.scope) throw invalidSessionReadCursor();
    }

    /** The frames of `operation` are current state. A read sends them after the history when they are new. */
    async currentState(operation: () => Promise<void>): Promise<void> {
        this.readingState = true;
        try {
            await operation();
        } finally {
            this.readingState = false;
        }
    }

    readonly capture: SessionReadCapture = (frame, send) => {
        if (this.readingState) {
            this.state.push({frame, send, key: hash(canonicalJson(frame))});
            return Promise.resolve();
        }
        let stream = this.streams.get(frame.sessionId);
        if (!stream) {
            const key = hash(frame.sessionId);
            const saved = this.previous?.sessions[key];
            stream = {
                key, saved, count: 0, history: createHash("sha256"), metadata: createHash("sha256"),
                ended: false, prefixMatches: saved === undefined || (saved.count === 0 && saved.history === hash("")),
            };
            this.streams.set(frame.sessionId, stream);
        }
        const {saved} = stream;
        if (stream.ended && frame.sessionId === this.sessionId && frame.update.sessionUpdate === "session_info_update") {
            if (this.collect) this.outgoing.push({frame, send});
            return Promise.resolve();
        }
        const boundary = frame.update.sessionUpdate === "replay_complete";
        if (boundary) {
            stream.ended = true;
        } else {
            const json = canonicalJson(frame) + "\n";
            if (stream.ended) stream.metadata.update(json);
            else {
                this.historyOrder.update(json);
                stream.history.update(json);
                stream.count++;
                if (stream.count === saved?.count) stream.prefixMatches = stream.history.copy().digest("base64url") === saved.history;
            }
        }
        // Forward the original stream in order, retaining the root replay boundary on quiet polls.
        const inSuffix = saved === undefined || (!stream.ended && stream.count > saved.count);
        const neededBoundary = boundary && (frame.sessionId === this.sessionId || stream.count > (saved?.count ?? 0));
        if (this.collect && (inSuffix || neededBoundary)) {
            this.outgoing.push({frame, send});
        }
        return Promise.resolve();
    };

    /** The replay sent updates for the root session only. */
    rendersOnlyRoot(): boolean {
        return [...this.streams.keys()].every(id => id === this.sessionId);
    }

    checkpoint(): {cursorId: string; historyOrder: string} {
        const sessions: Cursor["sessions"] = {};
        for (const stream of this.streams.values()) {
            const history = stream.history.digest("base64url");
            const metadata = stream.metadata.digest("base64url");
            if (!stream.prefixMatches || (stream.saved && stream.saved.metadata !== metadata)) throw invalidSessionReadCursor();
            sessions[stream.key] = {count: stream.count, history, metadata};
        }
        if (this.previous && Object.keys(this.previous.sessions).some(key => !Object.hasOwn(sessions, key))) {
            throw invalidSessionReadCursor();
        }
        const state = [...new Set(this.state.map(({key}) => key))].sort();
        const cursorId = encodeCursor({scope: this.scope, state, sessions});
        return {cursorId, historyOrder: this.historyOrder.digest("base64url")};
    }

    async publish(next: {cursorId: string; anchor: CursorAnchor} | null, assertOpen: () => void): Promise<void> {
        const update = next ? {sessionUpdate: "cursor_update", ...next, capabilities: {read: {}}} : null;
        let announced = false;
        for (const {frame, send} of this.outgoing) {
            assertOpen();
            if (update && frame.sessionId === this.sessionId && frame.update.sessionUpdate === "replay_complete") {
                await send({sessionId: this.sessionId, update});
                announced = true;
                assertOpen();
            }
            await send(frame);
        }
        const saved = new Set(this.previous?.state);
        const state = this.collect ? this.state.filter(({key}) => !saved.has(key)) : [];
        const first = this.outgoing[0] ?? state[0];
        if (update && !announced && first) {
            assertOpen();
            await first.send({sessionId: this.sessionId, update});
        }
        for (const {frame, send} of state) {
            assertOpen();
            await send(frame);
        }
        assertOpen();
    }
}

/** Additional evidence for reusing a rendered checkpoint while the stored root is unchanged. */
class SessionReadStorageObservation {
    private newestPage: ThreadItemsListResponse | null = null;
    private lastEntry: ThreadItemEntry | undefined;
    private stable = true;

    readonly observeNewestPage = (page: ThreadItemsListResponse): void => { this.newestPage = page; };

    async *observe(entries: AsyncIterable<ThreadItemEntry[]>): AsyncGenerator<ThreadItemEntry[]> {
        for await (const page of entries) {
            this.lastEntry = page.at(-1) ?? this.lastEntry;
            // A child can start producing history without changing the root, even if it had no
            // rendered stream in this snapshot. Pending items can also change behind the tip.
            this.stable &&= !page.some(({item}) => item.type === "subAgentActivity" || item.type === "collabAgentToolCall"
                || ("status" in item && item.status === "inProgress"));
            yield page;
        }
    }

    scannedNewestPage(): ThreadItemsListResponse | null {
        const newest = this.newestPage?.data[0];
        return this.stable && newest && this.lastEntry && canonicalJson(newest) === canonicalJson(this.lastEntry)
            ? this.newestPage : null;
    }
}

export function sessionReadStorageMetadata(thread: Thread): string | null {
    return thread.historyMode === "paginated" && thread.parentThreadId === null && !thread.ephemeral
        ? hash(canonicalJson(thread)) : null;
}

export function sessionReadStorageTip(items: ThreadItemsListResponse): string | null {
    return items.data.length === 1 && items.backwardsCursor != null
        ? hash(canonicalJson(items)) : null;
}

function decodeCursor(cursorId: string): Cursor {
    if (cursorId.startsWith(PREFIX)) {
        try {
            const [, encoded] = cursorId.slice(PREFIX.length).split(".");
            if (encoded) {
                const cursor = cursorSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
                if (encodeCursor(cursor) === cursorId) return cursor;
            }
        } catch {
            // Malformed and stale cursors use the same recovery.
        }
    }
    throw invalidSessionReadCursor();
}

function encodeCursor(cursor: Cursor): string {
    const json = canonicalJson(cursor);
    return PREFIX + hash(json) + "." + Buffer.from(json).toString("base64url");
}

function hash(value: string): string {
    return createHash("sha256").update(value).digest("base64url");
}

function canonicalJson(value: unknown): string {
    return JSON.stringify(value, (_key, member: unknown) => {
        if (member === null || typeof member !== "object" || Array.isArray(member)) return member;
        return Object.fromEntries(Object.entries(member).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    });
}
