import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {expect, it} from "vitest";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {startCodexConnection} from "../../CodexJsonRpcConnection";
import {CodexAppServerSupervisor} from "../../app-server-recovery/CodexAppServerSupervisor";
import {removeDirectoryWithRetry, writeCodexHomeConfig} from "../acp-test-utils";
import {describeIntegration} from "./integration-fixture";

describeIntegration("integration: bundled app-server shutdown", () => {
    const supportsExecve = (process.platform === "linux" || process.platform === "darwin")
        && process.versions["bun"] === undefined && typeof process.execve === "function";
    const launchModes = supportsExecve ? ["default", "preload"] : ["default"];

    it.each(launchModes)("stops the bundled app-server with %s Node options", async mode => {
        const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-shutdown-"));
        writeCodexHomeConfig(home);
        const env: NodeJS.ProcessEnv = {...process.env, CODEX_HOME: home};
        delete env["NODE_OPTIONS"];
        if (mode === "preload") {
            const preload = path.join(home, "disable-execve.cjs");
            fs.writeFileSync(preload, "process.execve = undefined;\n");
            env["NODE_OPTIONS"] = `--require ${JSON.stringify(preload)}`;
        }
        const connection = startCodexConnection(undefined, env, undefined, {disposeOnExit: false});
        const child = connection.process;
        const nativeLaunch = supportsExecve && mode === "default";
        const supervisor = new CodexAppServerSupervisor(
            {connection, codexPath: undefined, stderr: ""}, undefined,
            nativeLaunch ? {terminateAfterMs: 50, abandonAfterMs: 100, killGraceMs: 2_000} : {},
        );
        let paused = false;
        try {
            const client = new CodexAppServerClient(connection.connection);
            await client.initialize({clientInfo: {name: "vitest", title: null, version: "1.0.0"}, capabilities: null});
            expect(connection.canForceKill).toBe(nativeLaunch);
            if (nativeLaunch) {
                // Verify the package launcher kept this PID before pausing the test process.
                const command = process.platform === "linux"
                    ? fs.readlinkSync(`/proc/${child.pid}/exe`)
                    : execFileSync("ps", ["-p", String(child.pid), "-o", "comm="], {encoding: "utf8"});
                expect(path.basename(command.trim())).toBe("codex");
                paused = child.kill("SIGSTOP");
                expect(paused).toBe(true);
                expect(await supervisor.stop()).toMatchObject({signal: "SIGKILL", sigkillSent: true, intentional: true});
            } else {
                expect(await supervisor.stop()).toMatchObject({code: 0, signal: null, intentional: true});
            }
        } finally {
            try {
                if (paused && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
                await supervisor.stop();
            } finally {
                child.unref();
                removeDirectoryWithRetry(home);
            }
        }
    });
});
