import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {describe, expect, it, onTestFinished, vi} from "vitest";
import {startCodexConnection, type CodexConnection} from "../../CodexJsonRpcConnection";
import {CodexAppServerSupervisor, type SupervisedProcessState} from "../../app-server-recovery/CodexAppServerSupervisor";
import {describeExit, likelyOutOfMemory} from "../../app-server-recovery/AppServerExit";
import {deferred} from "../acp-test-utils";
import {fakeAppServer, fakeSpawner} from "./fake-app-server";

const FAST = {closeGraceMs: 20, drainMs: 1, terminateAfterMs: 20, abandonAfterMs: 20, killGraceMs: 10, wedgedAfterMs: 20};

function writeNodeScript(dir: string, source: string): string {
    const script = path.join(dir, "codex");
    fs.writeFileSync(`${script}.js`, source);
    const node = `'${process.execPath.replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(script, `#!/bin/sh\nexec ${node} "$0.js" "$@"\n`);
    fs.chmodSync(script, 0o755);
    return script;
}

function supervisorWith(options: Pick<CodexConnection, "canForceKill" | "drained"> = {}) {
    const initial = fakeAppServer();
    const state = {connection: {...initial.connection, ...options}, codexPath: undefined, stderr: ""};
    const spawner = fakeSpawner();
    const supervisor = new CodexAppServerSupervisor(state, spawner.spawn, FAST);
    return {initial, state, spawner, supervisor};
}

describe("CodexAppServerSupervisor", () => {
    it("reports a SIGKILL as a crash, before the connection is disposed", async () => {
        const {initial, supervisor, state} = supervisorWith();
        state.stderr = "memory allocation failed";
        initial.rpc.answer = () => undefined;
        const pending = initial.rpc.connection.sendRequest("thread/resume", {threadId: "t"});
        const seen: Array<{signal: string | null, intentional: boolean, disposedAtCall: boolean, stderr: string}> = [];
        supervisor.onExit((exit) => seen.push({
            signal: exit.signal, intentional: exit.intentional, disposedAtCall: initial.rpc.disposed, stderr: exit.stderrTail,
        }));

        initial.child.die(null, "SIGKILL");

        await expect(pending).rejects.toThrow("Pending response rejected");
        expect(seen).toEqual([{signal: "SIGKILL", intentional: false, disposedAtCall: false, stderr: "memory allocation failed"}]);
        expect(supervisor.isAlive()).toBe(false);
        expect(supervisor.exitOf(1)?.signal).toBe("SIGKILL");
        expect(describeExit(supervisor.lastExit!)).toBe("was killed by SIGKILL, which usually means it ran out of memory");
    });

    it.skipIf(process.platform === "win32")("delivers a notification written right before the exit, then disposes", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-dying-"));
        const script = writeNodeScript(dir, `
process.stdout.write(JSON.stringify({method: "turn/completed", params: {threadId: "t", turn: {id: "u"}}}) + "\\n", () => process.exit(1));
`);
        const state = {connection: startCodexConnection(script, undefined, undefined, {disposeOnExit: false}), codexPath: script, stderr: ""};
        const received: string[] = [];
        state.connection.connection.onUnhandledNotification((notification) => {
            received.push(notification.method);
        });
        let disposedAfter = -1;
        state.connection.connection.onDispose(() => {
            disposedAfter = received.length;
        });
        const supervisor = new CodexAppServerSupervisor(state);

        const exit = await supervisor.current.exited;

        expect(exit.code).toBe(1);
        expect(received).toEqual(["turn/completed"]);
        expect(disposedAfter).toBe(1);
        fs.rmSync(dir, {recursive: true, force: true});
    }, 15_000);

    it.skipIf(process.platform === "win32")("delivers a burst of output written before the exit, up to its last message", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-burst-"));
        const script = writeNodeScript(dir, `
let out = "";
for (let i = 0; i < 10000; i++) out += JSON.stringify({method: "item/agentMessage/delta", params: {threadId: "t", delta: "x"}}) + "\\n";
out += JSON.stringify({method: "turn/completed", params: {threadId: "t", turn: {id: "u"}}}) + "\\n";
process.stdout.write(out, () => process.exit(1));
`);
        const state = {connection: startCodexConnection(script, undefined, undefined, {disposeOnExit: false}), codexPath: script, stderr: ""};
        let deltas = 0;
        let completedBeforeDispose = false;
        let disposed = false;
        state.connection.connection.onUnhandledNotification((notification) => {
            if (notification.method === "item/agentMessage/delta") deltas++;
            if (notification.method === "turn/completed") completedBeforeDispose = !disposed;
        });
        state.connection.connection.onDispose(() => {
            disposed = true;
        });
        const supervisor = new CodexAppServerSupervisor(state);

        await supervisor.current.exited;

        expect(deltas).toBe(10000);
        expect(completedBeforeDispose).toBe(true);
        fs.rmSync(dir, {recursive: true, force: true});
    }, 30_000);

    it.skipIf(process.platform === "win32")("waits for a backlog that takes longer to handle than the close grace time", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-backlog-"));
        const script = writeNodeScript(dir, `
let out = "";
for (let i = 0; i < 2000; i++) out += JSON.stringify({method: "item/agentMessage/delta", params: {threadId: "t", delta: "x"}}) + "\\n";
out += JSON.stringify({method: "turn/completed", params: {threadId: "t", turn: {id: "u"}}}) + "\\n";
process.stdout.write(out, () => process.exit(1));
`);
        const state = {connection: startCodexConnection(script, undefined, undefined, {disposeOnExit: false}), codexPath: script, stderr: ""};
        let completed = false;
        state.connection.connection.onUnhandledNotification((notification) => {
            // About 1 ms of work per message: the backlog takes about 2 s, more than the close grace time.
            const until = performance.now() + 1;
            while (performance.now() < until) { /* busy */ }
            if (notification.method === "turn/completed") completed = true;
        });
        const supervisor = new CodexAppServerSupervisor(state, undefined, {closeGraceMs: 200});

        await supervisor.current.exited;

        expect(completed).toBe(true);
        fs.rmSync(dir, {recursive: true, force: true});
    }, 30_000);

    it("disposes after the close grace time when a grandchild keeps the pipes open", async () => {
        const {initial, supervisor} = supervisorWith();
        initial.child.emit("exit", null, "SIGKILL");
        await vi.waitFor(() => expect(initial.rpc.disposed).toBe(true));
        expect(supervisor.isAlive()).toBe(false);
        expect(initial.child.stdin.destroyed).toBe(true);
    });

    it("treats a spawn error without a pid as an exit", async () => {
        const {initial, supervisor} = supervisorWith();
        initial.child.pid = undefined;
        initial.child.emit("error", new Error("spawn codex ENOENT"));
        await vi.waitFor(() => expect(initial.rpc.disposed).toBe(true));
        expect(describeExit(supervisor.lastExit!)).toBe("could not be started (spawn codex ENOENT)");
    });

    it("sends only SIGTERM when a possible wrapper closes stdout but keeps running", async () => {
        const {initial, supervisor} = supervisorWith();
        initial.child.ignoreSigterm = true;
        initial.child.stdout.end();
        initial.child.stdout.resume();
        await vi.waitFor(() => expect(supervisor.isAlive()).toBe(false), {timeout: 2000});
        expect(initial.child.signals).toEqual(["SIGTERM"]);
        expect(initial.child.stdin.destroyed).toBe(true);
        expect(supervisor.lastExit?.error).toBe("it did not stop after SIGTERM");
    });

    it("drains the last messages after a forced stop and preserves the original failure", async () => {
        vi.useFakeTimers();
        onTestFinished(() => void vi.useRealTimers());
        const drained = deferred<void>();
        const {initial, supervisor} = supervisorWith({canForceKill: true, drained: drained.promise});
        initial.child.ignoreSigterm = true;
        supervisor.current.terminate("failure");
        const stopping = supervisor.stop();

        vi.advanceTimersByTime(FAST.terminateAfterMs);
        expect(initial.child.signals).toEqual(["SIGTERM"]);
        vi.advanceTimersByTime(FAST.abandonAfterMs);
        expect(initial.child.signals).toEqual(["SIGTERM", "SIGKILL"]);

        vi.advanceTimersByTime(FAST.killGraceMs);
        expect(() => supervisor.spawn()).toThrow("still running or draining");
        drained.resolve();
        const exit = await stopping;
        expect(initial.rpc.disposed).toBe(true);
        expect(exit.intentional).toBe(false);
        expect(likelyOutOfMemory(exit)).toBe(false);
        expect(describeExit(exit)).toContain("stopped by the adapter with SIGKILL");
    });

    it("allows a restart after the SIGKILL timeout and ignores the old child's late exit", async () => {
        vi.useFakeTimers();
        onTestFinished(() => void vi.useRealTimers());
        const {initial, supervisor} = supervisorWith({canForceKill: true});
        vi.spyOn(initial.child, "kill").mockReturnValue(true);

        const stopping = supervisor.stop();
        vi.advanceTimersByTime(FAST.terminateAfterMs + FAST.abandonAfterMs);
        expect(supervisor.lastExit).toBeUndefined();
        vi.advanceTimersByTime(FAST.killGraceMs);
        const exit = await stopping;
        expect(exit).toMatchObject({code: null, signal: null, error: "no exit observed after attempting SIGKILL"});

        const replacement = supervisor.spawn();
        initial.child.die(null, "SIGKILL");
        expect(supervisor.lastExit).toBe(exit);
        expect(supervisor.isAlive(replacement.generation)).toBe(true);
    });

    it("marks an exit caused by stop() as intentional and spawns a new generation", async () => {
        const {initial, supervisor, spawner, state} = supervisorWith({canForceKill: true});
        initial.child.stdin.on("finish", () => initial.child.die(0));
        const exit = await supervisor.stop();
        expect(exit.intentional).toBe(true);
        expect(initial.child.signals).toEqual([]);
        const child = supervisor.spawn();
        expect(child.generation).toBe(2);
        expect(state.connection).toBe(spawner.spawned[0]!.connection);
        expect(supervisor.isAlive()).toBe(true);
        expect(supervisor.isAlive(1)).toBe(false);
    });

    it("starts a new child with the startup arguments of the first one and the provider startup config of the state", async () => {
        const initial = fakeAppServer();
        const startupArgs = ["app-server", "-c", "hooks={}"];
        const state: SupervisedProcessState = {connection: initial.connection, codexPath: "/bin/codex", appServerStartupArgs: startupArgs, stderr: ""};
        const spawner = fakeSpawner();
        const supervisor = new CodexAppServerSupervisor(state, spawner.spawn, FAST);
        expect(supervisor.current.providerStartupConfig).toEqual({args: [], env: {}});
        initial.child.die(null, "SIGKILL");
        await supervisor.current.exited;
        const providerStartupConfig = {args: ["-c", "model_provider=\"custom-gateway\""], env: {CODEX_ACP_PROVIDER_HEADER_0: "k"}};
        state.providerStartupConfig = providerStartupConfig;

        const child = supervisor.spawn();

        expect(spawner.spawn).toHaveBeenCalledWith("/bin/codex", [...startupArgs, ...providerStartupConfig.args], providerStartupConfig.env);
        expect(child.providerStartupConfig).toEqual(providerStartupConfig);
    });

    it("does not spawn after shutdown, and does not spawn over a running child", async () => {
        const {initial, supervisor} = supervisorWith();
        expect(() => supervisor.spawn()).toThrow("still running");
        initial.child.stdin.on("finish", () => initial.child.die(0));
        supervisor.shutdown();
        expect(supervisor.isAlive()).toBe(false);
        await supervisor.current.exited;
        expect(supervisor.lastExit?.intentional).toBe(true);
        expect(() => supervisor.spawn()).toThrow("shutting down");
    });
});
