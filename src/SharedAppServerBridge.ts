import {lstat, realpath, stat} from "node:fs/promises";
import {createConnection} from "node:net";
import {dirname, isAbsolute} from "node:path";
import type {Readable, Writable} from "node:stream";
import WebSocket from "ws";
import {LineSplitter} from "./StdUtils";

export const SHARED_SOCKET_ENV = "CODEX_ACP_SHARED_SOCKET";
export const SHARED_BRIDGE_COMMAND = "shared-app-server-bridge";

const MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

type Message = {id?: unknown; method?: unknown};

function parseMessage(text: string): Message {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("Expected a JSON-RPC object from the Codex connection.");
    }
    return value as Message;
}

/** Limit this connection to a same-user Unix socket in a private directory. This does not identify the peer process. */
async function privateSocketPath(path: string): Promise<string> {
    const uid = process.geteuid?.();
    if (!isAbsolute(path) || uid === undefined) {
        throw new Error("Set CODEX_ACP_SHARED_SOCKET to the absolute path of a local Codex daemon socket.");
    }
    try {
        const [resolved, entry, parent] = await Promise.all([realpath(path), lstat(path), stat(dirname(path))]);
        // Codex can advertise a symlink. Both the rendezvous entry and the resolved socket must be protected.
        if (entry.uid !== uid || !parent.isDirectory() || (parent.uid !== uid && parent.uid !== 0)
            || ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)) {
            throw new Error("The configured Codex daemon socket is not protected from replacement by other users.");
        }
        const [directory, socket] = await Promise.all([lstat(dirname(resolved)), lstat(resolved)]);
        if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0
            || !socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0) {
            throw new Error("The configured path is not a private Unix socket in a private directory owned by this user.");
        }
        return resolved;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new Error("The configured Codex daemon socket does not exist. Start the intended shared server and try again.");
        }
        throw error;
    }
}

/** Convert ACP's child-process JSON lines to the local App Server's WebSocket messages. */
export async function runSharedAppServerBridge(
    path: string,
    input: Readable = process.stdin,
    output: Writable = process.stdout,
): Promise<void> {
    const socketPath = await privateSocketPath(path);
    const websocket = new WebSocket("ws://localhost/rpc", {
        createConnection: () => createConnection(socketPath),
        handshakeTimeout: 5_000,
        maxPayload: MAX_MESSAGE_BYTES,
        perMessageDeflate: false,
    });
    await new Promise<void>((resolve, reject) => {
        let finished = false;
        let outputPaused = false;
        const finish = (error?: unknown) => {
            if (finished) return;
            finished = true;
            input.off("data", onInput);
            input.pause();
            websocket.terminate();
            if (error === undefined) resolve();
            else reject(error);
        };
        const lines = new LineSplitter(line => {
            if (finished || !line.trim()) return;
            // Replacement characters in malformed UTF-8 can occupy more bytes when sent than the input did.
            if (Buffer.byteLength(line) > MAX_MESSAGE_BYTES) throw new Error("Codex message is too large.");
            const message = parseMessage(line);
            if (typeof message.method !== "string") return;
            websocket.send(line, error => {
                if (error) finish(error);
                else if (websocket.readyState === WebSocket.OPEN && websocket.bufferedAmount < 1024 * 1024) input.resume();
            });
            if (websocket.bufferedAmount >= 1024 * 1024) input.pause();
        }, MAX_MESSAGE_BYTES);
        const onInput = (chunk: Buffer) => {
            try { lines.push(chunk); }
            catch (error) { finish(error); }
        };
        const onEnd = () => finish();
        websocket.once("open", () => {
            input.on("data", onInput);
            if (input.readableEnded || input.destroyed) finish();
        });
        // Both pipes belong to the transport child. Closing either pipe leaves the daemon alone.
        input.once("end", onEnd);
        input.once("close", onEnd);
        input.on("error", finish);
        output.on("error", finish);
        output.once("close", onEnd);
        websocket.on("error", finish);
        websocket.once("close", () => finish(new Error("The shared Codex daemon disconnected.")));
        websocket.on("message", (data, isBinary) => {
            if (finished) return;
            try {
                if (isBinary) throw new Error("Expected a text WebSocket message from Codex.");
                const message = parseMessage(data.toString());
                // A shared server can broadcast requests from any client's turn. Leave approvals and answers to Remote.
                if (typeof message.method === "string" && "id" in message) return;
                if (!output.write(JSON.stringify(message) + "\n") && !outputPaused) {
                    outputPaused = true;
                    websocket.pause();
                    output.once("drain", () => {
                        outputPaused = false;
                        if (websocket.readyState === WebSocket.OPEN) websocket.resume();
                    });
                }
            } catch (error) {
                finish(error);
            }
        });
    });
}
