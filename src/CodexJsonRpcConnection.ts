import * as rpc from "vscode-jsonrpc/node";
import type {Message} from "vscode-jsonrpc/node";
import type {MessageConnection} from "vscode-jsonrpc/node";
import {spawn, type ChildProcessWithoutNullStreams} from "node:child_process";
import {createRequire} from "node:module";
import crossSpawn from "cross-spawn";

import {createJSONRPCReader, createJSONRPCWriter} from "./StdUtils";
import {logger} from "./Logger";
import {SHARED_BRIDGE_COMMAND, SHARED_SOCKET_ENV} from "./SharedAppServerBridge";

const require = createRequire(import.meta.url);

export interface CodexConnection {
    readonly connection: MessageConnection;
    readonly process: ChildProcessWithoutNullStreams;
    /** Set only when the launcher guarantees that `SIGKILL` reaches the native app-server directly. */
    readonly canForceKill?: boolean;
    /**
     * Resolves once the connection has handled every message written to stdout before it closed.
     * The supervisor waits for these messages before disposing the connection.
     */
    readonly drained?: Promise<void>;
}

/** A notification that the adapter feeds into the connection after the last message of the process. */
const DRAINED_MARKER_METHOD = "codex-acp/stdoutDrained";

export interface StartCodexConnectionOptions {
    /**
     * Dispose the connection when the process exits. Defaults to `true`.
     * The supervisor sets this to `false` so it can wait for the child's last messages.
     */
    disposeOnExit?: boolean;
}

/** Starts the app-server over stdio or connects a child bridge to an opted-in shared daemon. */
export function startCodexConnection(
    codexPath?: string,
    env?: NodeJS.ProcessEnv,
    appServerStartupArgs: string[] = ["app-server"],
    options: StartCodexConnectionOptions = {},
): CodexConnection {
    const childEnv = env ?? process.env;
    const sharedSocket = childEnv[SHARED_SOCKET_ENV];
    if (sharedSocket !== undefined && (appServerStartupArgs.length !== 1 || appServerStartupArgs[0] !== "app-server")) {
        throw new Error("An existing Codex server cannot apply app-server startup overrides from an ACP client.");
    }
    // The supervisor owns this bridge child, so stopping ACP only disconnects it from the shared daemon.
    const codex = sharedSocket === undefined
        ? spawnCodexProcess(codexPath, appServerStartupArgs, childEnv)
        : spawnSharedBridge(sharedSocket, childEnv);

    // The bundled launcher replaces itself with Codex via execve. A custom launcher or
    // Node preload can leave a wrapper in its place, and wrappers cannot forward SIGKILL.
    // The shared bridge never owns the daemon process.
    const canForceKill = sharedSocket === undefined && !codexPath && !childEnv["NODE_OPTIONS"] && !process.versions["bun"]
        && (process.platform === "linux" || process.platform === "darwin") && typeof process.execve === "function";

    if (sharedSocket === undefined) {
        attachLogs(codex);
    }
    // A write to a process that is dying fails with EPIPE. Without a listener that error would end the adapter.
    codex.stdin.on("error", (error) => logger.log(`[STDIN ERROR] ${error.message}`));
    codex.stdout.on("error", (error) => logger.log(`[STDOUT ERROR] ${error.message}`));

    const reader = createJSONRPCReader(codex.stdout);
    const writer = createJSONRPCWriter(codex.stdin);

    // After `thread/resume`, Codex sends the unanswered requests of the thread again with the same ids.
    // Skip the copies, because the first request is still being handled.
    const seenRequestIds = new Set<rpc.RequestMessage["id"]>();
    let connection = rpc.createMessageConnection(reader, writer, undefined, {
        messageStrategy: {
            handleMessage: (message, next) => {
                if (rpc.Message.isRequest(message)) {
                    if (seenRequestIds.has(message.id)) return;
                    seenRequestIds.add(message.id);
                }
                return next(message);
            },
        },
    });

    connection.listen();

    // vscode-jsonrpc handles the messages that it read one by one, after the read. The marker comes after the last
    // message of the process, so its handler runs only when every earlier message was handled.
    const drained = new Promise<void>(resolve => {
        connection.onNotification(DRAINED_MARKER_METHOD, () => resolve());
    });
    codex.stdout.on("end", () => reader.deliver?.({jsonrpc: "2.0", method: DRAINED_MARKER_METHOD} as Message));

    if (options.disposeOnExit ?? true) {
        // Terminate all current activities on process termination
        codex.on("exit", _ => {
            connection.dispose();
        });
    }

    return {connection, process: codex, drained, canForceKill};
}

function spawnSharedBridge(socket: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
    const entrypoint = process.argv[1];
    if (!entrypoint) throw new Error("Shared Codex requires an ACP adapter entry point.");
    return spawn(process.execPath, [...process.execArgv, entrypoint, SHARED_BRIDGE_COMMAND, socket], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
    });
}

/** Runs the Codex binary at `codexPath` with `args`, else the bundled `@openai/codex`. */
export function spawnCodexProcess(
    codexPath: string | undefined,
    args: string[],
    env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
    if (codexPath) {
        // cross-spawn runs `.cmd` shims through cmd.exe with correct escaping for the TOML hook override.
        return process.platform === "win32"
            ? crossSpawn(codexPath, args, {env}) as ChildProcessWithoutNullStreams
            : spawn(codexPath, args, {env});
    }
    const bundledCodexPath = require.resolve("@openai/codex/bin/codex.js");
    return spawn(process.execPath, [bundledCodexPath, ...args], {env});
}

/**
 * Logs the traffic of the app-server.
 * The listeners stay attached when logging is off, so that stderr keeps draining,
 * but a chunk is turned into a string only when the logger writes it.
 */
export function attachLogs(proc: ChildProcessWithoutNullStreams) {
    const originalWrite = proc.stdin.write.bind(proc.stdin);
    proc.stdin.write = (chunk: any, encoding?: any, callback?: any): boolean => {
        if (logger.enabled) {
            // The writer sends one complete JSON message. Keep MCP endpoint credentials out of its trace.
            const line = chunk.toString().replace(/("Authorization"\s*:\s*")Bearer [^"]+"/gi, '$1Bearer [REDACTED]"');
            logger.log(`[IN] ${line}`);
        }
        return originalWrite(chunk, encoding, callback);
    };

    proc.stderr.on("data", (data) => {
        if (logger.enabled) logger.log(`[ERR] ${data.toString()}`);
    });
    proc.stdout.on("data", (data: Buffer) => {
        if (logger.enabled) logger.log(`[OUT] ${data.toString()}`);
    });
    proc.on("exit", (code) => {
        logger.log(`[EXIT] code: ${code?.toString()}`);
    });
}
