import type {ChildProcess, SpawnOptions} from "node:child_process";
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import crossSpawn from "cross-spawn";

export function runCodexCli(codexPath: string | undefined, args: Array<string>): Promise<number> {
    const child = spawnCodex(codexPath, args, {env: process.env, stdio: "inherit"});

    return new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("exit", (code, signal) => {
            if (signal) {
                process.kill(process.pid, signal);
                return;
            }
            resolve(code ?? 1);
        });
    });
}

/** Starts Codex: a custom `codexPath`, or the bundled Codex without one. */
export function spawnCodex(codexPath: string | undefined, args: Array<string>, options: SpawnOptions): ChildProcess {
    if (!codexPath) {
        const bundledCodexPath = createRequire(import.meta.url).resolve("@openai/codex/bin/codex.js");
        return spawn(process.execPath, [bundledCodexPath, ...args], options);
    }
    // On Windows, cross-spawn quotes the path and arguments and runs `.cmd` shims through cmd.exe.
    return process.platform === "win32" ? crossSpawn(codexPath, args, options) : spawn(codexPath, args, options);
}
