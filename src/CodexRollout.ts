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

export async function readRollout<T>(
    {file, compressed}: CodexRollout, consume: (chunks: AsyncIterable<Buffer>) => Promise<T>,
    options?: {start?: number; end?: number; signal?: AbortSignal},
): Promise<T> {
    if (!compressed) return consume(file.createReadStream(options));
    // A named import would prevent Node versions without zstd from starting the adapter.
    if (typeof zlib.createZstdDecompress !== "function") {
        throw RequestError.internalError(undefined, "Reading a zstd-compressed rollout requires Node.js 22.15+ on 22.x or 23.8+.");
    }

    const decoded = zlib.createZstdDecompress();
    const input = file.createReadStream(options);
    input.on("error", error => decoded.destroy(error));
    try {
        // A bounded reader can stop early, which pipeline would report as an abort.
        return await consume(input.pipe(decoded));
    } finally {
        input.destroy();
        decoded.destroy();
    }
}
