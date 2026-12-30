import fs from "node:fs";
import path from "node:path";

interface LogContext {
    [key: string]: unknown;
}

export class Logger {
    private readonly logFilePath: string | null;

    constructor(logDir: string | undefined = process.env["APP_SERVER_LOGS"]) {
        if (!logDir) {
            this.logFilePath = null;
            return;
        }

        try {
            const existingDir = lstatIfExists(logDir);
            if (existingDir) {
                if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
                    throw new Error(`Refusing to use non-directory or symlink log directory: ${logDir}`);
                }
            } else {
                fs.mkdirSync(logDir, {recursive: true, mode: 0o700});
            }
            const verifiedDir = fs.lstatSync(logDir);
            if (verifiedDir.isSymbolicLink() || !verifiedDir.isDirectory()) {
                throw new Error(`Refusing to use non-directory or symlink log directory: ${logDir}`);
            }
            this.logFilePath = path.join(logDir, "app-server.log");
            this.log("Logger initialized", {logFilePath: this.logFilePath});
        } catch (ex) {
            console.error("Failed to initialize logger directory", ex);
            this.logFilePath = null;
        }
    }

    /** Whether `log` writes anything. A caller checks it before it formats a large message. */
    get enabled(): boolean {
        return this.logFilePath !== null;
    }

    error(message: string, err: unknown) {
        const formattedError = this.formatError(err);
        if (!this.logFilePath) {
            console.error(`[SYSTEM_ERROR] ${message}: ${formattedError}`);
            return;
        }
        this.log(`[SYSTEM_ERROR] ${message}`, {exception: formattedError});
    }

    log(message: string, context?: LogContext) {
        if (!this.logFilePath) return;
        try {
            const timestamp = this.formatTimestamp(new Date());
            const serializedContext = ` ${JSON.stringify({pid: process.pid, ...context})}`;

            if (!message.startsWith('[')) message = `[SYS] ${message}`;
            const line = `${timestamp} ${message}${serializedContext}`;
            appendLogLineSafely(this.logFilePath, `${line}\n`);
        } catch (ex) {
            console.error("Logger write failed", ex);
        }
    }

    private formatTimestamp(date: Date): string {
        const yyyy = date.getFullYear();
        const mm = String(date.getMonth() + 1).padStart(2, "0");
        const dd = String(date.getDate()).padStart(2, "0");
        const hh = String(date.getHours()).padStart(2, "0");
        const min = String(date.getMinutes()).padStart(2, "0");
        const ss = String(date.getSeconds()).padStart(2, "0");
        const ms = String(date.getMilliseconds()).padStart(3, "0");
        return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss},${ms}`;
    }

    private formatError(err: unknown): string {
        if (err instanceof Error) {
            const parts = [`${err.name}: ${err.message}`];
            if (err.stack) {
                parts.push(err.stack);
            }
            if ("cause" in err && err.cause) {
                parts.push(`Caused by: ${this.formatError(err.cause as unknown)}`);
            }
            return parts.join("\n");
        }

        if (typeof err === "string") {
            return err;
        }

        return String(err);
    }
}

export const logger = new Logger();

function lstatIfExists(targetPath: string): fs.Stats | null {
    try {
        return fs.lstatSync(targetPath);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
            return null;
        }
        throw err;
    }
}

function appendLogLineSafely(logFilePath: string, data: string): void {
    if (process.platform === "win32") {
        const existing = lstatIfExists(logFilePath);
        if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
            throw new Error(`Refusing to write logs to non-regular file or symlink: ${logFilePath}`);
        }
        fs.appendFileSync(logFilePath, data, {mode: 0o600});
        return;
    }

    const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_APPEND |
        fs.constants.O_CREAT |
        (fs.constants.O_NOFOLLOW ?? 0) |
        (fs.constants.O_NONBLOCK ?? 0);
    const fd = fs.openSync(logFilePath, flags, 0o600);
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) {
            throw new Error(`Refusing to write logs to non-regular file: ${logFilePath}`);
        }
        if ((stat.mode & 0o077) !== 0) {
            try {
                fs.fchmodSync(fd, 0o600);
            } catch {
                // Ignore permission errors if the file is not owned by this user.
            }
        }
        fs.writeSync(fd, data, undefined, "utf8");
    } finally {
        fs.closeSync(fd);
    }
}
