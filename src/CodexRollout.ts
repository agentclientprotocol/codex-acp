import {open, type FileHandle} from "node:fs/promises";
import {pipeline} from "node:stream/promises";
import * as zlib from "node:zlib";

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

export async function readRollout(
    {file, compressed}: CodexRollout, consume: (chunks: AsyncIterable<Buffer>) => Promise<void>,
    range?: {start: number; end: number},
): Promise<void> {
    const input = file.createReadStream(range);
    if (compressed) await pipeline(input, zlib.createZstdDecompress(), consume);
    else await consume(input);
}
