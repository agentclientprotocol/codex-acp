import {EventEmitter} from "node:events";
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest";

const {spawn, crossSpawn} = vi.hoisted(() => ({spawn: vi.fn(), crossSpawn: vi.fn()}));

vi.mock("node:child_process", async (importOriginal) => ({
    ...await importOriginal<typeof import("node:child_process")>(),
    spawn,
}));
vi.mock("cross-spawn", () => ({default: crossSpawn}));

import {runCodexCli} from "../CodexCli";

/** A child process that exits with code 0 once the caller listens for it. */
function exitingChild() {
    const child = new EventEmitter();
    setImmediate(() => child.emit("exit", 0, null));
    return child;
}

function onPlatform(platform: NodeJS.Platform): void {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", {...original, value: platform});
    onTestFinished(() => {
        Object.defineProperty(process, "platform", original);
    });
}

describe("runCodexCli", () => {
    beforeEach(() => {
        spawn.mockImplementation(exitingChild);
        crossSpawn.mockImplementation(exitingChild);
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it.each([
        {platform: "win32" as const, via: "cross-spawn", used: crossSpawn, unused: spawn},
        {platform: "linux" as const, via: "spawn", used: spawn, unused: crossSpawn},
    ])("starts a custom CODEX_PATH through $via on $platform", async ({platform, used, unused}) => {
        onPlatform(platform);
        const codexPath = "C:\\Users\\Jane Doe\\codex.exe";

        await expect(runCodexCli(codexPath, ["login", "status"])).resolves.toBe(0);

        expect(used).toHaveBeenCalledWith(codexPath, ["login", "status"], expect.objectContaining({env: process.env, stdio: "inherit"}));
        expect(used.mock.calls[0]![2].shell).toBeFalsy();
        expect(unused).not.toHaveBeenCalled();
    });
});
