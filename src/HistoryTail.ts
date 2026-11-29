import * as acp from "@agentclientprotocol/sdk/unstable";
import {createHash, randomBytes} from "node:crypto";
import {z} from "zod";
import type {AcpClientConnection} from "./ACPSessionConnection";
import type {AcpSessionNotification} from "./AcpSessionExtensions";
import {logger} from "./Logger";

/**
 * `_session/history_tail`: the updates of the history of a stored session after a cursor.
 * It reads the thread with `thread/read`, `thread/items/list` and `thread/turns/list`. It
 * calls no `thread/resume`, so it takes no writer lock and opens no session. See
 * `docs/air-extensions.md#history-tail`.
 */
export const HISTORY_TAIL_METHOD = "_session/history_tail";

/** The version of {@link HistoryCursor}. A cursor of another version answers `rewritten`. */
const CURSOR_VERSION = 1;

/**
 * The `limit` of a request that sets none. One message with the updates of a big session
 * blocks the client while it parses.
 */
export const DEFAULT_HISTORY_TAIL_LIMIT = 2000;

/** How many recorded replays {@link HistoryTails} keeps at one time. */
const KEPT_REPLAYS = 4;

/** How many replays of {@link HistoryTails} run at one time. */
const MAX_RUNNING_REPLAYS = 2;

/** How long {@link HistoryTails} keeps a recorded replay that no read uses. */
const KEPT_REPLAY_IDLE_MS = 5 * 60 * 1000;

/**
 * Where a client is in the history of one stored thread. The client keeps it as it is and
 * sends it back.
 *
 * `s` holds, for each session of the replay (the root session and each child session of a
 * subagent), the count of its updates up to the last one that the client has, and the name
 * of the last thread item of that session that the client has. `#0` names the updates
 * before the first item, such as the title. A legacy thread names an item by its id and a
 * rolling hash of the items of the session up to it. "" names a child session whose spawn
 * the client has but none of its updates.
 *
 * `end` is the {@link itemIdentity} of the newest item of the root thread, and `turn` is the
 * id and the end time of its newest turn, at the read of the whole history. `c` holds, for
 * each subagent thread that had not ended then or that waits for the turn of a queued
 * interaction, the {@link itemIdentity} of its last replayed item. `turnOpen` is the
 * {@link HistoryTailResponse} `turnOpen` of that read. A load replay end has no `end` and no
 * `turn`, so the first tail after a load reads the whole history.
 *
 * `p` names the recorded replay of an answer with `more`, so the next page comes from the
 * same replay. `q` holds where that page ended in the replay and the positions of the first
 * page of the read: the next page goes on there, and gives what an answer with no `limit`
 * gives after it. A page whose replay is no longer kept answers `rewritten`.
 */
export type HistoryCursor = {
    v: typeof CURSOR_VERSION;
    s: Record<string, [count: number, item: string]>;
    end?: string;
    turn?: string;
    c?: Record<string, string>;
    turnOpen?: boolean;
    p?: string;
    q?: {at: number; from: Record<string, [count: number, item: string]>};
};

export type HistoryTailRequest = {
    sessionId: string;
    /** The working directory that the tool calls of the history render against. */
    cwd: string;
    /** No cursor reads the whole history. */
    cursor?: unknown;
    /** The most updates of one answer, rounded up to the end of an item. */
    limit?: number | undefined;
    _meta?: Record<string, unknown> | null | undefined;
};

export type HistoryTailResponse =
    | {status: "unchanged"; cursor: HistoryCursor; turnOpen: boolean; updates: []}
    | {status: "rewritten"; updates: []}
    | {
        status: "ok";
        cursor: HistoryCursor;
        updates: AcpSessionNotification[];
        /** More updates follow: ask again with `cursor`. */
        more?: true;
        /** The newest turn of the root thread has no end time. Only in the last answer of a read. */
        turnOpen?: boolean;
    };

export const historyTailParamsParser = z.object({
    sessionId: z.string().trim().min(1),
    cwd: z.string().min(1),
    cursor: z.unknown().optional(),
    limit: z.number().int().positive().optional(),
    _meta: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough();

/** The checked params of a request, or `invalid_params`. */
export function parseHistoryTailParams(params: unknown): HistoryTailRequest {
    const parsed = historyTailParamsParser.safeParse(params);
    if (!parsed.success) {
        throw acp.RequestError.invalidParams(undefined, parsed.error.issues[0]?.message ?? "Invalid history tail parameters");
    }
    return parsed.data as HistoryTailRequest;
}

/**
 * Receives one history replay of `streamThreadHistory`. The replay tells the item that each
 * update comes from, the subagent threads whose change the signature watches, the subagent
 * threads that it failed to read, and the end of the body: what comes after it is the
 * trailer, the states of the open subagents.
 */
export interface ReplaySink {
    /**
     * Starts a replay of a thread. A legacy thread names its items `item-<n>` and counts them
     * again after a rollback, so the recorder then names an item by its id and a hash of its
     * content.
     */
    beginThread(legacy: boolean): void;
    beginItem(sessionId: string, item: {id: string}): void;
    /**
     * Watches the subagent thread `threadId`, whose last session is `sessionId`: a subagent
     * that has not ended, or an ended subagent with an interaction that started no turn yet.
     */
    watchChild(threadId: string, sessionId: string): void;
    /** The replay failed to read the subagent thread `threadId`, so the replay lacks items. */
    childFailed(threadId: string): void;
    bodyEnded(): void;
    /** The connection that the replay sends its updates to. It counts each update, then gives it to `inner`. */
    connection(inner: AcpClientConnection): AcpClientConnection;
}

type RecordedUpdate = {
    session: string;
    /** The cursor name of the item of the update. */
    item: string;
    /** The count of the updates of the session up to this one. */
    count: number;
    /** The index of the record in the records of its session. */
    index: number;
    /** The index in the body of the last record of the same item of the same session. */
    itemEnd: number;
    /** What the client gets of the update: null when the delivery drops it. */
    notification: AcpSessionNotification | null;
    /** The start of an item. It is no update: it gives an item with no update a place in its session. */
    marker?: true;
    /** The child session of a `subagent_spawned` update. */
    spawns?: string;
    /** The child session of a `subagent_state_update` update. */
    stateOf?: string;
};

/** What one replay sent, as {@link HistoryRecorder} recorded it. */
export type RecordedHistory = {
    /** The body records of all sessions, in replay order. */
    body: RecordedUpdate[];
    /** The body records of each session. */
    sessions: Map<string, RecordedUpdate[]>;
    /** The `subagent_spawned` record of each child session. */
    spawns: Map<string, RecordedUpdate>;
    trailer: RecordedUpdate[];
    end: string;
    turn: string;
    children: Record<string, string>;
    turnOpen: boolean;
};

/** The newest item and turn of a thread, see `CodexAcpClient.readSessionHead`. */
export type ThreadHead = {item: string; turn: string; turnOpen: boolean};

/**
 * The head of a subagent thread whose read failed. It equals no head of a signature, also not
 * the "" of a thread with no rollout, so the read replays and reports the failure.
 */
const NO_HEAD: ThreadHead = {item: "\u0000unreadable", turn: "\u0000unreadable", turnOpen: false};

/** The cursor name of a child session whose spawn the client has, but none of its updates. */
const SPAWNED_ONLY = "";

/**
 * The name of a thread item in the signature of a cursor, see {@link HistoryCursor}. A legacy
 * thread names an item by its id and a hash of its content, because it counts the ids again
 * after a rollback and appends to a reasoning item in place.
 */
export function itemIdentity(item: {id: string}, legacy: boolean): string {
    return legacy ? `${item.id}:${contentHash(JSON.stringify(item))}` : item.id;
}

/**
 * The name of the items of one turn of a subagent in the signature of a cursor: the id of the
 * last item. A legacy thread adds a rolling hash of all the items, because a rollback and a
 * new run can end with the same last item after other items.
 */
export function turnItemsIdentity(items: readonly {id: string}[], legacy: boolean): string {
    const last = items.at(-1);
    if (!last) return "";
    if (!legacy) return last.id;
    let chain = "";
    for (const item of items) chain = nextChain(chain, item);
    return `${last.id}:${chain}`;
}

/** The rolling hash of the items of a session after `item`. */
function nextChain(chain: string, item: {id: string}): string {
    return contentHash(`${chain}\n${JSON.stringify(item)}`);
}

/**
 * A {@link ReplaySink} that counts the updates of each session by item. A load uses it to
 * make the cursor of its load replay end. With `keep`, it also keeps each update and what
 * the delivery made of it, for a tail.
 */
export class HistoryRecorder implements ReplaySink {
    private legacy = false;
    private inBody = true;
    private pending: RecordedUpdate | null = null;
    private readonly positions = new Map<string, [number, string]>();
    /**
     * The cursor name of the current item of each session. An update belongs to the current
     * item of its own session. A legacy thread adds a hash of the item and of every item
     * before it in the session, so a change before the item gives another name.
     */
    private readonly currentItems = new Map<string, string>();
    /** The rolling hash of the items of each session of a legacy thread. */
    private readonly chains = new Map<string, string>();
    /** The {@link itemIdentity} of the last replayed item of each session, for the signature. */
    private readonly lastItems = new Map<string, string>();
    private readonly watchedChildren = new Map<string, string>();
    /** The subagent threads that the replay failed to read. */
    readonly failedChildren = new Set<string>();
    private readonly body: RecordedUpdate[] = [];
    private readonly sessions = new Map<string, RecordedUpdate[]>();
    private readonly spawns = new Map<string, RecordedUpdate>();
    /** The child sessions of the `subagent_spawned` updates, in replay order. */
    private readonly spawnedSessions = new Set<string>();
    private readonly trailer: RecordedUpdate[] = [];

    constructor(private readonly rootSessionId: string, private readonly keep = false) {}

    beginThread(legacy: boolean): void {
        this.legacy = legacy;
    }

    beginItem(sessionId: string, item: {id: string}): void {
        let name = item.id;
        if (this.legacy) {
            const chain = nextChain(this.chains.get(sessionId) ?? "", item);
            this.chains.set(sessionId, chain);
            name = `${item.id}:${chain}`;
        }
        this.currentItems.set(sessionId, name);
        this.lastItems.set(sessionId, itemIdentity(item, this.legacy));
        if (this.keep && this.inBody) {
            this.record({session: sessionId, item: name, count: this.positions.get(sessionId)?.[0] ?? 0, marker: true});
        }
    }

    watchChild(threadId: string, sessionId: string): void {
        this.watchedChildren.set(threadId, sessionId);
    }

    childFailed(threadId: string): void {
        this.failedChildren.add(threadId);
    }

    bodyEnded(): void {
        this.inBody = false;
    }

    connection(inner: AcpClientConnection): AcpClientConnection {
        return {
            notify: async (method: string, params?: unknown) => {
                if (method !== acp.methods.client.session.update) return await inner.notify(method as never, params as never);
                this.pending = this.count(params as AcpSessionNotification);
                try {
                    await inner.notify(method, params as never);
                } finally {
                    this.pending = null;
                }
            },
            request: (method: string, params?: unknown, options?: acp.SendRequestOptions) =>
                inner.request(method as never, params as never, options),
        } as AcpClientConnection;
    }

    /** The client behind the delivery of a tail: it keeps what the delivery sends for the update that the replay sends now. */
    captureClient(): AcpClientConnection {
        return {
            notify: async (method: string, params?: unknown) => {
                if (method === acp.methods.client.session.update && this.pending) {
                    this.pending.notification = params as AcpSessionNotification;
                }
            },
            request: async (method: string) => {
                throw acp.RequestError.internalError(undefined, `A history replay sends no '${method}' request`);
            },
        } as AcpClientConnection;
    }

    private record(fields: Pick<RecordedUpdate, "session" | "item" | "count" | "marker" | "spawns" | "stateOf">): RecordedUpdate {
        let records = this.sessions.get(fields.session);
        if (!records) this.sessions.set(fields.session, (records = []));
        const recorded: RecordedUpdate = {...fields, index: records.length, itemEnd: this.body.length, notification: null};
        if (recorded.marker === undefined) delete recorded.marker;
        if (recorded.spawns === undefined) delete recorded.spawns;
        if (recorded.stateOf === undefined) delete recorded.stateOf;
        records.push(recorded);
        this.body.push(recorded);
        return recorded;
    }

    private count(notification: AcpSessionNotification): RecordedUpdate {
        const session = notification.sessionId;
        const item = this.currentItems.get(session) ?? "#0";
        const update = notification.update as {sessionUpdate: string; subagentSessionId?: string};
        const stateOf = update.sessionUpdate === "subagent_state_update" ? update.subagentSessionId : undefined;
        if (!this.inBody) {
            const recorded: RecordedUpdate = {
                session, item, count: 0, index: -1, itemEnd: -1, notification: null, ...(stateOf !== undefined ? {stateOf} : {}),
            };
            if (this.keep) this.trailer.push(recorded);
            return recorded;
        }
        const count = (this.positions.get(session)?.[0] ?? 0) + 1;
        this.positions.set(session, [count, item]);
        const spawns = update.sessionUpdate === "subagent_spawned" ? update.subagentSessionId : undefined;
        if (spawns !== undefined) this.spawnedSessions.add(spawns);
        if (!this.keep) return {session, item, count, index: -1, itemEnd: -1, notification: null};
        const recorded = this.record({
            session, item, count, ...(spawns !== undefined ? {spawns} : {}), ...(stateOf !== undefined ? {stateOf} : {}),
        });
        if (spawns !== undefined && !this.spawns.has(spawns)) this.spawns.set(spawns, recorded);
        return recorded;
    }

    /**
     * The cursor of the whole replay, for the load replay end. A child session with a spawn
     * and no update has the name {@link SPAWNED_ONLY}, so a tail does not give its spawn again.
     */
    cursor(): HistoryCursor {
        const positions: HistoryCursor["s"] = Object.fromEntries(this.positions);
        for (const session of this.spawnedSessions) positions[session] ??= [0, SPAWNED_ONLY];
        return {v: CURSOR_VERSION, s: positions};
    }

    /** The kept replay. `head` is the newest turn of the root thread, read before the replay. */
    recorded(head: ThreadHead): RecordedHistory {
        const ends = new Map<string, number>();
        for (let index = this.body.length - 1; index >= 0; index--) {
            const record = this.body[index]!;
            const key = `${record.session}\n${record.item}`;
            if (!ends.has(key)) ends.set(key, index);
            record.itemEnd = ends.get(key)!;
        }
        const children: Record<string, string> = {};
        // The session of a subagent is one turn of its thread, see turnItemsIdentity.
        for (const [threadId, sessionId] of this.watchedChildren) {
            children[threadId] = (this.legacy ? this.currentItems.get(sessionId) : this.lastItems.get(sessionId)) ?? "";
        }
        return {
            body: this.body,
            sessions: this.sessions,
            spawns: this.spawns,
            trailer: this.trailer,
            end: this.lastItems.get(this.rootSessionId) ?? "",
            turn: head.turn,
            children,
            turnOpen: head.turnOpen,
        };
    }
}

/** A short hash of `text`. */
function contentHash(text: string): string {
    return createHash("sha256").update(text).digest("base64url").slice(0, 12);
}

/**
 * One answer of `_session/history_tail` from the recorded replay of the whole history.
 *
 * The cursor names one item for each session. The answer has the updates of each session
 * after the last record of that item, in replay order, as a load sends them. A cursor whose
 * item the new history lacks in its session answers `rewritten`, as after `thread/revert`. So
 * does a cursor of another version. The client then reads again with no cursor.
 *
 * Each session that the cursor did not name starts with its `subagent_spawned` update, also
 * when the spawn comes before the cursor of its parent. A queued interaction with an ended
 * subagent starts its next session in this way. The spawn also comes before a state of such a
 * session, and the answer gives each state of it that comes before the cursor of its parent,
 * as the `disconnected` state that a subagent gives its own subagent. The new cursor names
 * each session whose spawn the answer gave.
 *
 * With `limit`, an answer ends where every session ended an item. The trailer, the signature
 * and `turnOpen` come only with the last answer.
 */
export function historyTailAnswer(
    history: RecordedHistory,
    cursor: unknown,
    limit: number | undefined,
    samePage = false,
): HistoryTailResponse {
    // The next page of a read goes on in the same replay with the positions of the first page.
    // A page goes on only in the replay of its read: another replay gives other indexes.
    const page = cursorPage(cursor);
    if (page && !samePage) return {status: "rewritten", updates: []};
    const requested = page ? page.from : cursor === undefined || cursor === null ? {} : cursorPositions(cursor);
    if (!requested) return {status: "rewritten", updates: []};
    const pageStart = page?.at ?? 0;
    // The index of the first record of each session that the client lacks.
    const starts = new Map<string, number>();
    for (const [session, position] of Object.entries(requested)) {
        if (position[1] === SPAWNED_ONLY) {
            starts.set(session, 0);
            continue;
        }
        const recorded = history.sessions.get(session) ?? [];
        let last = recorded.length - 1;
        while (last >= 0 && recorded[last]!.item !== position[1]) last--;
        if (last < 0) return {status: "rewritten", updates: []};
        starts.set(session, last + 1);
    }
    const positions: HistoryCursor["s"] = {...requested};
    // The sessions that the client has the spawn of.
    const known = new Set(Object.keys(requested));
    const spawned: string[] = [];
    const markSpawned = () => {
        for (const session of spawned) positions[session] ??= [0, SPAWNED_ONLY];
    };
    const updates: AcpSessionNotification[] = [];
    // Gives the spawn of `session` first when the client does not have it. An earlier page gave the spawns before `pageStart`.
    const announce = (session: string, emit: boolean) => {
        if (known.has(session)) return;
        known.add(session);
        spawned.push(session);
        const spawn = history.spawns.get(session)?.notification;
        if (spawn && emit) updates.push(spawn);
    };
    let count = 0;
    // The end of the items that this answer started: a page can end only after it.
    let itemsEnd = -1;
    for (let index = 0; index < history.body.length; index++) {
        const record = history.body[index]!;
        const after = record.index >= (starts.get(record.session) ?? 0);
        // A state of a session that the cursor does not name comes also from before the cursor of its parent.
        if (!after && (record.stateOf === undefined || record.stateOf in requested)) continue;
        const emit = index >= pageStart;
        if (emit && limit !== undefined && count >= limit && itemsEnd < index) {
            markSpawned();
            return {status: "ok", cursor: {v: CURSOR_VERSION, s: positions, q: {at: index, from: requested}}, updates, more: true};
        }
        itemsEnd = Math.max(itemsEnd, record.itemEnd);
        announce(record.session, emit);
        if (record.stateOf !== undefined) announce(record.stateOf, emit);
        if (after) positions[record.session] = [record.count, record.item];
        if (record.marker) continue;
        if (emit && record.notification) updates.push(record.notification);
        if (record.spawns !== undefined && !known.has(record.spawns)) {
            known.add(record.spawns);
            spawned.push(record.spawns);
        }
        if (emit) count++;
    }
    for (const record of history.trailer) {
        if (record.stateOf !== undefined) announce(record.stateOf, true);
        if (record.notification) updates.push(record.notification);
    }
    markSpawned();
    return {
        status: "ok",
        cursor: {
            v: CURSOR_VERSION,
            s: positions,
            end: history.end,
            turn: history.turn,
            ...(Object.keys(history.children).length > 0 ? {c: history.children} : {}),
            turnOpen: history.turnOpen,
        },
        updates,
        turnOpen: history.turnOpen,
    };
}

/**
 * The error of a tail whose replay failed to read a subagent thread or the models: `-32603`
 * with `data.retryable` `true`. The client keeps its cursor and asks again later. `cause`
 * holds the code, the message and the data of an exit of the Codex process.
 */
export function historyReadFailedError(
    sessionId: string,
    failed: {threadIds?: string[]; models?: true; cause?: {code: number; message: string; data?: unknown}},
): acp.RequestError {
    return acp.RequestError.internalError(
        {
            reason: "history_read_failed", retryable: true, sessionId, threadIds: failed.threadIds ?? [],
            ...(failed.models ? {models: true} : {}), ...(failed.cause ? {cause: failed.cause} : {}),
        },
        "The history tail failed to read the history. Ask again later.",
    );
}

/** The positions of a cursor that a client sent back, or undefined when it is not a cursor of this version. */
function cursorPositions(cursor: unknown): HistoryCursor["s"] | undefined {
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return undefined;
    const {v, s} = cursor as Partial<HistoryCursor>;
    if (v !== CURSOR_VERSION || !s || typeof s !== "object" || Array.isArray(s)) return undefined;
    for (const position of Object.values(s)) {
        if (!Array.isArray(position) || position.length !== 2
            || typeof position[0] !== "number" || typeof position[1] !== "string") {
            return undefined;
        }
    }
    return s;
}

/** Where the page of a cursor ended, see {@link HistoryCursor} `q`, or undefined for a malformed one. */
function cursorPage(cursor: unknown): {at: number; from: HistoryCursor["s"]} | undefined {
    const {q} = (cursor ?? {}) as Partial<HistoryCursor>;
    if (!q || typeof q !== "object" || !Number.isInteger(q.at) || q.at < 0) return undefined;
    const from = cursorPositions({v: CURSOR_VERSION, s: q.from});
    return from ? {at: q.at, from} : undefined;
}

/** The signature of a cursor: what the root thread and its open subagent threads held at the read. */
function cursorSignature(cursor: unknown): Pick<RecordedHistory, "end" | "turn" | "children"> | undefined {
    if (!cursorPositions(cursor)) return undefined;
    const {end, turn, c} = cursor as Partial<HistoryCursor>;
    if (typeof end !== "string" || typeof turn !== "string") return undefined;
    if (c !== undefined && (!c || typeof c !== "object" || Array.isArray(c)
        || Object.values(c).some(item => typeof item !== "string"))) {
        return undefined;
    }
    return {end, turn, children: c ?? {}};
}

/** The thread that one `_session/history_tail` request reads. */
export type HistorySource = {
    /** Reads the metadata of the thread: whether it has a legacy history. Fails for an unknown thread. */
    legacy(): Promise<boolean>;
    /** The newest item and turn of `threadId`. */
    head(threadId: string, legacy: boolean, child: boolean): Promise<ThreadHead>;
    /** Runs the replay of a `session/load` of the thread into `recorder`, with no session. */
    replay(recorder: HistoryRecorder): Promise<void>;
};

/**
 * The `_session/history_tail` reads of one connection.
 *
 * A cursor whose signature still holds answers `unchanged` with one small read of the
 * newest item and turn of the root thread, and of the newest item of each subagent in `c`.
 * A subagent whose read fails has the head of no thread. Otherwise the read replays the whole
 * history into a recorder and cuts it after the cursor. A replay that fails to read a subagent
 * fails the read with {@link historyReadFailedError}, and it is not kept.
 *
 * Each read keeps its recorded replay. The cursor of a page with `more` names it (`p`), so
 * the next pages do not replay the whole history again, also when the thread changed since.
 * A read after a cursor with no `p` uses the kept replay when its signature still holds. Only
 * a replay after the start of the read answers `rewritten`, so a kept replay that lacks the
 * item of the cursor gives way to a new replay. A read with no cursor always replays. It keeps one
 * replay for each session and working directory, {@link KEPT_REPLAYS} at most, and drops one
 * that no read uses for {@link KEPT_REPLAY_IDLE_MS}. It drops a replay in the middle of a paged
 * read only after the others. A replay that ends after its reads were
 * cancelled is kept too, but none after {@link dispose}.
 */
export class HistoryTails {
    /** The kept replays, oldest first. `paging` tells that the last answer from the replay had `more`. */
    private readonly kept = new Map<string, KeptReplay & {timer: ReturnType<typeof setTimeout>; paging: boolean}>();
    private readonly running = new Map<string, RunningReplay>();
    private readonly waitingForSlot: Array<() => void> = [];
    private runningReplays = 0;
    private disposed = false;
    /** A counter that orders the start of each read and the head read of each replay. */
    private ticks = 0;

    /** @param signal the cancellation of the request: the read then stops to wait for a replay. */
    async read(params: HistoryTailRequest, source: HistorySource, signal?: AbortSignal): Promise<HistoryTailResponse> {
        const startedAt = ++this.ticks;
        const legacy = await source.legacy();
        const heads = new Map<string, Promise<ThreadHead>>();
        const head = (threadId: string): Promise<ThreadHead> => {
            let read = heads.get(threadId);
            if (!read) {
                read = source.head(threadId, legacy, threadId !== params.sessionId);
                // A failed read of a subagent gives the head of no thread: a changed head replays, and the replay reports the failure.
                if (threadId !== params.sessionId) {
                    read = read.catch(error => {
                        logger.error(`Failed to read the newest item of subagent ${threadId}`, error);
                        return NO_HEAD;
                    });
                }
                heads.set(threadId, read);
            }
            return read;
        };
        const holds = async (signature: Pick<RecordedHistory, "end" | "turn" | "children">): Promise<boolean> => {
            const root = await head(params.sessionId);
            if (root.item !== signature.end || root.turn !== signature.turn) return false;
            for (const [threadId, item] of Object.entries(signature.children)) {
                if ((await head(threadId)).item !== item) return false;
            }
            return true;
        };
        // A null cursor reads the whole history, as no cursor does.
        const cursor = (params.cursor ?? undefined) as Partial<HistoryCursor> | undefined;
        const signature = cursorSignature(cursor);
        if (signature && await holds(signature)) {
            // The turn can end with no end time and no new item, so `turnOpen` comes from the head of now.
            const {turnOpen} = await head(params.sessionId);
            return {status: "unchanged", cursor: {...cursor as HistoryCursor, turnOpen}, turnOpen, updates: []};
        }
        const key = JSON.stringify([params.sessionId, params.cwd]);
        const fresh = () => this.sharedReplay(key, params.sessionId, () => source.head(params.sessionId, legacy, false), source, signal, startedAt);
        const limit = params.limit ?? DEFAULT_HISTORY_TAIL_LIMIT;
        const kept = this.kept.get(key);
        // A page goes on in the replay of its read. A read after a cursor uses the kept replay while its signature holds.
        // A read with no cursor replays.
        let replay: KeptReplay | undefined;
        const samePage = kept !== undefined && typeof cursor?.p === "string" && cursor.p === kept.id;
        // A page whose replay is gone cannot go on in another replay.
        if (!samePage && cursorPage(cursor)) return {status: "rewritten", updates: []};
        if (kept && (samePage || (cursor !== undefined && await holds(kept.history)))) replay = kept;
        let answer: HistoryTailResponse;
        if (replay) {
            answer = historyTailAnswer(replay.history, cursor, limit, samePage);
            // The kept replay can be older than the cursor. Only a replay after the start of the read answers `rewritten`.
            if (answer.status === "rewritten" && cursorPositions(cursor)) {
                replay = await fresh();
                answer = historyTailAnswer(replay.history, cursor, limit);
            } else if (answer.status === "ok" && !answer.more) {
                // The kept replay read the head earlier. The turn can end since with no end time and no new item.
                const {turnOpen} = await head(params.sessionId);
                answer = {...answer, turnOpen, cursor: {...answer.cursor, turnOpen}};
            }
        } else {
            replay = await fresh();
            answer = historyTailAnswer(replay.history, cursor, limit);
        }
        this.keep(key, replay.id, replay.history);
        if (answer.status !== "ok" || !answer.more) return answer;
        const paged = this.kept.get(key);
        if (paged?.id === replay.id) paged.paging = true;
        return {...answer, cursor: {...answer.cursor, p: replay.id}};
    }

    /**
     * The replay of the session and working directory of `key`. Reads that overlap share one
     * replay. At most {@link MAX_RUNNING_REPLAYS} replays run at one time, and the others wait.
     * A cancelled read stops to wait. A waiting replay that no read waits for any more does not
     * start. A replay that ends is kept, also when no read waits for it any more.
     *
     * A read joins only a replay that reads the head after the start of the read, so the replay
     * is not older than the cursor of the read.
     *
     * @param rootHead reads the head of the root thread again, so a replay that waited does not use an old head.
     * @param startedAt the {@link ticks} at the start of the read.
     */
    private async sharedReplay(
        key: string,
        rootSessionId: string,
        rootHead: () => Promise<ThreadHead>,
        source: HistorySource,
        signal: AbortSignal | undefined,
        startedAt: number,
    ): Promise<KeptReplay> {
        if (signal?.aborted) throw acp.RequestError.requestCancelled(undefined, "The history tail was cancelled");
        let running = this.running.get(key);
        if (running?.headAt !== undefined && running.headAt < startedAt) running = undefined;
        if (!running) {
            const job: RunningReplay = {waiting: 0, result: Promise.resolve(null as unknown as KeptReplay)};
            job.result = (async () => {
                await this.acquireSlot();
                try {
                    if (job.waiting === 0 || this.disposed) throw acp.RequestError.requestCancelled(undefined, "The history tail was cancelled");
                    // The head comes before the replay: a turn that ends during the replay then gives another signature.
                    job.headAt = ++this.ticks;
                    const head = await rootHead();
                    const recorder = new HistoryRecorder(rootSessionId, true);
                    await source.replay(recorder);
                    // A replay that lacks a subagent is not kept, so the next read replays again.
                    if (recorder.failedChildren.size > 0) throw historyReadFailedError(rootSessionId, {threadIds: [...recorder.failedChildren]});
                    const replay: KeptReplay = {id: randomBytes(6).toString("base64url"), history: recorder.recorded(head)};
                    this.keep(key, replay.id, replay.history);
                    return replay;
                } finally {
                    this.releaseSlot();
                    if (this.running.get(key) === job) this.running.delete(key);
                }
            })();
            // A read that stopped to wait does not see the failure of the shared replay.
            job.result.catch(() => {});
            this.running.set(key, (running = job));
        }
        const job = running;
        job.waiting++;
        try {
            return await untilAborted(job.result, signal);
        } finally {
            job.waiting--;
        }
    }

    private async acquireSlot(): Promise<void> {
        if (this.runningReplays < MAX_RUNNING_REPLAYS) {
            this.runningReplays++;
            return;
        }
        // The release gives its slot to the first waiting replay, so no new replay takes it in between.
        await new Promise<void>(resolve => this.waitingForSlot.push(resolve));
    }

    private releaseSlot(): void {
        const next = this.waitingForSlot.shift();
        if (next) next();
        else this.runningReplays--;
    }

    /** Keeps the replay of `key` for {@link KEPT_REPLAY_IDLE_MS} from now. It keeps nothing after {@link dispose}. */
    private keep(key: string, id: string, history: RecordedHistory): void {
        if (this.disposed) return;
        const previous = this.kept.get(key);
        if (previous) {
            clearTimeout(previous.timer);
            this.kept.delete(key);
        }
        // A replay in the middle of a paged read goes last, because its next page needs it.
        for (const paging of [false, true]) {
            for (const [oldKey, old] of this.kept) {
                if (this.kept.size < KEPT_REPLAYS) break;
                if (old.paging !== paging) continue;
                clearTimeout(old.timer);
                this.kept.delete(oldKey);
            }
        }
        const timer = setTimeout(() => {
            if (this.kept.get(key)?.id === id) this.kept.delete(key);
        }, KEPT_REPLAY_IDLE_MS);
        timer.unref?.();
        this.kept.set(key, {id, history, timer, paging: false});
    }

    /** Drops every kept replay. A waiting replay does not start any more. */
    dispose(): void {
        this.disposed = true;
        for (const {timer} of this.kept.values()) clearTimeout(timer);
        this.kept.clear();
    }
}

type KeptReplay = {id: string; history: RecordedHistory};

/** A replay that runs or waits for a slot, and the count of the reads that wait for it. */
type RunningReplay = {
    waiting: number;
    result: Promise<KeptReplay>;
    /** The {@link HistoryTails} ticks when the replay read the head of the root thread. */
    headAt?: number;
};

/** `promise`, or a cancellation when `signal` aborts first. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (!signal) return promise;
    const cancelled = () => acp.RequestError.requestCancelled(undefined, "The history tail was cancelled");
    if (signal.aborted) return Promise.reject(cancelled());
    return new Promise<T>((resolve, reject) => {
        const abort = () => reject(cancelled());
        signal.addEventListener("abort", abort, {once: true});
        promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
}
