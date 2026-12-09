/**
 * A Codex App automation ends its answer with a block that tells the app whether to notify the user:
 *
 * ```
 * <heartbeat>
 * <automation_id>daily-work-monitor</automation_id>
 * <decision>NOTIFY</decision>
 * <message>Nothing needs your attention.</message>
 * </heartbeat>
 * ```
 *
 * The Codex App hides the block, but Codex sends it as part of the answer text, so the adapter drops it.
 * Only a complete block at the very end of a message is dropped; anything else stays as written.
 */

const OPEN = "<heartbeat>";
// A longer block is not treated as a heartbeat, which bounds both the scan and the held-back text.
const MAX_BLOCK_LENGTH = 4096;
const DECISIONS = ["NOTIFY", "DONT_NOTIFY"];

// Results of a parse step besides the index after it.
const MISMATCH = -1;
const PARTIAL = -2;

/** Drops a trailing heartbeat block from streamed agent message text, holding back text that may become one. */
export class HeartbeatBlockStream {
    private pending = "";

    /** Returns the text of `delta` that is safe to send now. */
    push(delta: string): string {
        const text = this.pending + delta;
        const start = heldStart(text);
        this.pending = text.slice(start);
        return text.slice(0, start);
    }

    /** Returns the held-back text once the message is complete: nothing if it is a heartbeat block. */
    flush(): string {
        const rest = this.pending;
        this.pending = "";
        return isTrailingBlock(rest, 0) ? "" : rest;
    }
}

/** Drops a trailing heartbeat block from a complete agent message. */
export function stripHeartbeatBlock(text: string): string {
    if (!text.includes(OPEN)) return text;
    const stream = new HeartbeatBlockStream();
    return stream.push(text) + stream.flush();
}

/**
 * Returns where the text that may still be a trailing heartbeat block starts: an unfinished block,
 * a complete block followed only by whitespace, or a `<heartbeat>` tag cut off at the end.
 */
function heldStart(text: string): number {
    let from = 0;
    while (true) {
        const start = text.indexOf(OPEN, from);
        if (start === -1) return cutOffOpenTag(text, from);
        const end = parseBlock(text, start);
        if (end === PARTIAL || (end !== MISMATCH && text.slice(end).trim() === "")) return start;
        from = start + 1;
    }
}

function isTrailingBlock(text: string, start: number): boolean {
    const end = parseBlock(text, start);
    return end >= 0 && text.slice(end).trim() === "";
}

/** Returns the start of a `<heartbeat>` prefix at the end of the text, or the text length if there is none. */
function cutOffOpenTag(text: string, from: number): number {
    for (let start = Math.max(from, text.length - OPEN.length + 1); start < text.length; start++) {
        if (OPEN.startsWith(text.slice(start))) return start;
    }
    return text.length;
}

/**
 * Parses a heartbeat block that starts at `start` and returns the index after it, `PARTIAL` if the text
 * ends before the block does, or `MISMATCH`. Whitespace may separate the tags; the message is optional.
 */
function parseBlock(text: string, start: number): number {
    const limit = Math.min(text.length, start + MAX_BLOCK_LENGTH);
    const end = parseBlockUntil(text, start, limit);
    // Reaching the length limit, not the end of the text, means the block is too long.
    return end === PARTIAL && limit < text.length ? MISMATCH : end;
}

/**
 * Reads the block's tags in order. Each step either advances `index` or returns early:
 * `MISMATCH` if the text cannot be a block, `PARTIAL` if it ran out at `limit` while it still could be one.
 */
function parseBlockUntil(text: string, start: number, limit: number): number {
    // The opening tag.
    let index = literal(text, start, limit, OPEN);
    if (index < 0) return index;

    // `<automation_id>`: a non-empty id of letters, digits, `_` and `-`.
    index = literal(text, skipSpaces(text, index, limit), limit, "<automation_id>");
    if (index < 0) return index;
    const idStart = index;
    while (index < limit && isIdChar(text[index]!)) index++;
    // The id may continue in the next delta.
    if (index === limit) return PARTIAL;
    if (index === idStart) return MISMATCH;
    index = literal(text, index, limit, "</automation_id>");
    if (index < 0) return index;

    // `<decision>`: exactly `NOTIFY` or `DONT_NOTIFY`.
    index = literal(text, skipSpaces(text, index, limit), limit, "<decision>");
    if (index < 0) return index;
    const decisionStart = index;
    while (index < limit && text[index] !== "<") index++;
    const decision = text.slice(decisionStart, index);
    // A cut-off decision is still possible if it is the start of a known one, such as `NOT`.
    if (index === limit) return DECISIONS.some(value => value.startsWith(decision)) ? PARTIAL : MISMATCH;
    if (!DECISIONS.includes(decision)) return MISMATCH;
    index = literal(text, index, limit, "</decision>");
    if (index < 0) return index;

    // An optional `<message>` with any text, then the closing tag.
    index = skipSpaces(text, index, limit);
    if (index === limit) return PARTIAL;
    // `</` starts the closing tag; any other tag must be the message.
    if (text[index + 1] !== "/") {
        index = literal(text, index, limit, "<message>");
        if (index < 0) return index;
        // No closing `</message>` yet: the message may continue in the next delta.
        const close = text.indexOf("</message>", index);
        if (close === -1 || close + "</message>".length > limit) return PARTIAL;
        index = skipSpaces(text, close + "</message>".length, limit);
    }
    return literal(text, index, limit, "</heartbeat>");
}

/** Matches `value` at `index`: the index after it, `PARTIAL` if the text ends inside it, or `MISMATCH`. */
function literal(text: string, index: number, limit: number, value: string): number {
    for (const char of value) {
        if (index === limit) return PARTIAL;
        if (text[index] !== char) return MISMATCH;
        index++;
    }
    return index;
}

function skipSpaces(text: string, index: number, limit: number): number {
    while (index < limit && " \t\r\n".includes(text[index]!)) index++;
    return index;
}

function isIdChar(char: string): boolean {
    return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || (char >= "0" && char <= "9")
        || char === "_" || char === "-";
}
