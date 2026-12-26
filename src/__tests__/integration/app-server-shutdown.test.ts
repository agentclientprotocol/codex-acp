import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {expect, it, onTestFinished} from "vitest";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {startCodexConnection} from "../../CodexJsonRpcConnection";
import {CodexAppServerSupervisor} from "../../app-server-recovery/CodexAppServerSupervisor";
import {createTestCodexHome, removeDirectoryWithRetry} from "../acp-test-utils";
import {describeIntegration} from "./integration-fixture";

describeIntegration("integration: app-server shutdown", () => {
    const codexPath = process.env["CODEX_PATH"];
    const usesNativeLauncher = !codexPath && (process.platform === "linux" || process.platform === "darwin")
        && typeof process.execve === "function" && !process.versions["bun"];

    it.each(usesNativeLauncher ? ["native", "preload"] : ["configured"])("stops the app-server (%s)", async mode => {
        const home = createTestCodexHome();
        onTestFinished(() => removeDirectoryWithRetry(home));
        const env = {...process.env, CODEX_HOME: home, NODE_OPTIONS: ""};
        if (mode === "preload") {
            const preload = path.join(home, "disable-execve.cjs");
            fs.writeFileSync(preload, "process.execve = undefined;\n");
            env.NODE_OPTIONS = `--require ${JSON.stringify(preload)}`;
        }
        const connection = startCodexConnection(codexPath, env, undefined, {disposeOnExit: false});
        const supervisor = new CodexAppServerSupervisor(
            {connection, codexPath, stderr: ""}, undefined,
            mode === "native" ? {terminateAfterMs: 100, abandonAfterMs: 100} : {},
        );
        const child = connection.process;
        let paused = false;
        onTestFinished(async () => {
            if (paused && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            await supervisor.stop();
        });

        const client = new CodexAppServerClient(connection.connection);
        await client.initialize({clientInfo: {name: "vitest", title: null, version: "1.0.0"}, capabilities: null});
        if (mode !== "native") {
            expect(connection.canForceKill).toBe(false);
            expect((await supervisor.stop()).code).toBe(0);
            return;
        }

        // Pause only the native binary. A stopped wrapper would leave its own child running.
        const executable = process.platform === "linux"
            ? fs.readlinkSync(`/proc/${child.pid}/exe`)
            : execFileSync("ps", ["-p", String(child.pid), "-o", "comm="], {encoding: "utf8"});
        expect(path.basename(executable.trim())).toBe("codex");
        paused = child.kill("SIGSTOP");
        expect(paused).toBe(true);
        expect(await supervisor.stop()).toMatchObject({signal: "SIGKILL", killedByAdapter: true, intentional: true});
        expect(child.signalCode).toBe("SIGKILL");
    });
});
