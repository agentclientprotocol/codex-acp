import {RequestError, type SessionId} from "@agentclientprotocol/sdk/unstable";
import {z} from "zod";
import {isAbsoluteProtocolPath} from "./PathUtils";

export const SESSION_READ_METHOD = "_session/read";
export const SESSION_READ_META_KEY = "sessionRead";
export const SESSION_ALREADY_OPEN_REASON = "session_already_open";

export type SessionReadCapability = {
    supported: true;
    replayFromCursor?: Record<string, never>;
};

export function sessionReadCapability(supportsCursors: boolean): SessionReadCapability {
    return supportsCursors ? {supported: true, replayFromCursor: {}} : {supported: true};
}

export type SessionReadReplayFrom = {type: "start"} | {type: "cursor"; cursorId: string};

export type SessionReadRequest = {
    sessionId: SessionId;
    cwd?: string | null | undefined;
    _meta?: Record<string, unknown> | null | undefined;
    replayFrom?: SessionReadReplayFrom | null | undefined;
};

export type SessionReadResponse = {cursorId?: string};

export const sessionReadParamsParser = z.object({
    sessionId: z.string().trim().min(1),
    cwd: z.string().nullable().optional(),
    _meta: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough();

export function parseSessionReadParams(params: Record<string, unknown>): SessionReadRequest {
    const parsed = sessionReadParamsParser.safeParse(params);
    if (!parsed.success) {
        throw RequestError.invalidParams(undefined, parsed.error.issues[0]?.message ?? "Invalid session read parameters");
    }
    const {sessionId, cwd, _meta} = parsed.data;
    const replayFrom = parseReplayFrom(parsed.data["replayFrom"]);
    if (cwd != null && !isAbsoluteProtocolPath(cwd)) {
        throw RequestError.invalidParams(undefined, "cwd must be an absolute path");
    }
    return {
        sessionId,
        ...(cwd != null ? {cwd} : {}),
        ...(_meta != null ? {_meta} : {}),
        ...(replayFrom != null ? {replayFrom} : {}),
    };
}

function parseReplayFrom(value: unknown): SessionReadReplayFrom | null {
    if (value == null) return null;
    if (typeof value !== "object" || !("type" in value)) {
        throw RequestError.invalidParams(undefined, "replayFrom must select start or a read cursor");
    }
    if (value.type === "start") return {type: "start"};
    if (value.type !== "cursor") throw RequestError.invalidParams(undefined, "Unknown replayFrom type");
    if (!("cursorId" in value) || typeof value.cursorId !== "string" || value.cursorId.length === 0) {
        throw invalidSessionReadCursor();
    }
    return {type: "cursor", cursorId: value.cursorId};
}

export function invalidSessionReadCursor(): RequestError {
    return RequestError.invalidParams({reason: "invalid_cursor"}, "This cursor cannot be used to read the session. Read from start.");
}

export function sessionAlreadyOpenRequestError(sessionId: string): RequestError {
    return RequestError.invalidRequest(
        {reason: SESSION_ALREADY_OPEN_REASON, sessionId},
        `Session ${sessionId} is already open or being read on this connection.`,
    );
}
