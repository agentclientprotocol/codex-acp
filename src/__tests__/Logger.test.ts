import {execFileSync} from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {Logger} from "../Logger";

describe("Logger file safety", () => {
    const tempDirs: string[] = [];

    function makeTempDir(): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acp-logger-"));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(() => {
        vi.restoreAllMocks();
        for (const dir of tempDirs.splice(0)) {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    it("creates the log directory (0700) and log file (0600) on POSIX and appends lines", () => {
        const base = makeTempDir();
        const logDir = path.join(base, "logs");

        const instance = new Logger(logDir);
        instance.log("hello", {ok: true});

        const logFile = path.join(logDir, "app-server.log");
        const content = fs.readFileSync(logFile, "utf8");
        expect(content).toContain("Logger initialized");
        expect(content).toContain("[SYS] hello");

        if (process.platform !== "win32") {
            expect(fs.statSync(logDir).mode & 0o777).toBe(0o700);
            expect(fs.statSync(logFile).mode & 0o777).toBe(0o600);
        }
    });

    it("refuses to follow a symlinked app-server.log", () => {
        const base = makeTempDir();
        const logDir = path.join(base, "logs");
        fs.mkdirSync(logDir, {mode: 0o700});
        const outsideTarget = path.join(base, "outside.txt");
        fs.writeFileSync(outsideTarget, "original\n", "utf8");
        fs.symlinkSync(outsideTarget, path.join(logDir, "app-server.log"));

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const instance = new Logger(logDir);
        instance.log("should-not-write");

        expect(fs.readFileSync(outsideTarget, "utf8")).toBe("original\n");
        expect(errorSpy).toHaveBeenCalled();
    });

    it("refuses a symlinked log directory without writing into its target", () => {
        const base = makeTempDir();
        const realTargetDir = path.join(base, "target");
        fs.mkdirSync(realTargetDir, {mode: 0o700});
        const linkedDir = path.join(base, "linked-logs");
        fs.symlinkSync(realTargetDir, linkedDir);

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const instance = new Logger(linkedDir);
        instance.log("should-not-write");

        expect(instance.enabled).toBe(false);
        expect(fs.existsSync(path.join(realTargetDir, "app-server.log"))).toBe(false);
        expect(errorSpy).toHaveBeenCalled();
    });

    it.skipIf(process.platform === "win32")("refuses a POSIX FIFO at app-server.log without blocking", () => {
        const base = makeTempDir();
        const logDir = path.join(base, "logs");
        fs.mkdirSync(logDir, {mode: 0o700});
        const fifoPath = path.join(logDir, "app-server.log");
        execFileSync("mkfifo", [fifoPath]);

        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const instance = new Logger(logDir);
        instance.log("must-not-hang");

        expect(fs.lstatSync(fifoPath).isFIFO()).toBe(true);
        expect(errorSpy).toHaveBeenCalled();
    });
});
