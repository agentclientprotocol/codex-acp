import {open, type FileHandle} from "node:fs/promises";
import {pipeline} from "node:stream/promises";
import * as zlib from "node:zlib";

export type CodexRollout = {file: FileHandle; compressed: boolean};

/**
 * zstd streams are only exposed by Node 22.15+/23.8+. Resolve the factory at call time so the adapter can start on
 * older Node for uncompressed rollouts, and fail with an actionable message only when a compressed one is read.
 */
export function createZstdDecompress(): zlib.ZstdDecompress {
    if (typeof zlib.createZstdDecompress !== "function") {
        throw new Error("This rollout is zstd-compressed; reading it requires Node.js 22.15.0+ (or 23.8.0+)");
    }
    return zlib.createZstdDecompress();
}

export async function openRollout(path: string): Promise<CodexRollout> {
    const plain = path.replace(/\.zst$/, "");
    try {
        return {file: await open(plain, "r"), compressed: false};
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return {file: await open(plain + ".zst", "r"), compressed: true};
    }
}

export async function readRollout(
    {file, compressed}: CodexRollout, consume: (chunks: AsyncIterable<Buffer>) => Promise<void>,
    range?: {start: number; end: number},
): Promise<void> {
    const input = file.createReadStream(range);
    if (compressed) await pipeline(input, createZstdDecompress(), consume);
    else await consume(input);
}
