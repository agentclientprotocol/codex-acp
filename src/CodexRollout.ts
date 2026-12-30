import {open, type FileHandle} from "node:fs/promises";
import * as zlib from "node:zlib";
import {RequestError} from "@agentclientprotocol/sdk/unstable";

export type CodexRollout = {file: FileHandle; compressed: boolean};

export async function openRollout(path: string): Promise<CodexRollout> {
    const plain = path.replace(/\.zst$/, "");
    try {
        return {file: await open(plain, "r"), compressed: false};
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return {file: await open(plain + ".zst", "r"), compressed: true};
    }
}

export function readRollout(
    {file, compressed}: CodexRollout,
    options?: {start?: number; end?: number; signal?: AbortSignal},
): AsyncIterable<Buffer> {
    if (!compressed) return file.createReadStream(options);
    // A named import would prevent Node versions without zstd from starting the adapter.
    if (!zlib.createZstdDecompress) {
        throw RequestError.internalError(undefined, "Reading a zstd-compressed rollout requires Node.js 22.15+ on 22.x or 23.8+.");
    }

    const decoded = zlib.createZstdDecompress();
    const input = file.createReadStream(options);
    input.on("error", error => decoded.destroy(error));
    // The transcript reader stops early at its byte limit.
    decoded.on("close", () => input.destroy());
    return input.pipe(decoded);
}

/**
 * The rows after `start`, each with the position after it. A row can have many megabytes, so a row longer than
 * `limit` bytes is cut to its head.
 */
export async function* readRolloutRows(
    rollout: CodexRollout, start: number, limit = 64 * 1024,
): AsyncGenerator<{row: string, end: number}> {
    let head: Buffer[] = [];
    let size = 0;
    let position = start;
    for await (const chunk of readRollout(rollout, {start})) {
        let from = 0;
        for (let end = chunk.indexOf(0x0a); ; end = chunk.indexOf(0x0a, from)) {
            const part = chunk.subarray(from, end < 0 ? chunk.length : end);
            if (size < limit && part.length > 0) {
                head.push(part.subarray(0, limit - size));
                size += Math.min(part.length, limit - size);
            }
            if (end < 0) break;
            yield {row: Buffer.concat(head).toString("utf8"), end: position + end + 1};
            head = [];
            size = 0;
            from = end + 1;
        }
        position += chunk.length;
    }
}
