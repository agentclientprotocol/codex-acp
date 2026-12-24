import type * as acp from "@agentclientprotocol/sdk/unstable";
import type {ContextCompactionMetadata} from "../ContextCompactionMeta";

/** A tool call or an update to one. Omitted fields leave the client's previous values unchanged. */
export type ToolFacts = {
    toolCallId: string;
    /** `start` renders a `tool_call`, `update` renders a `tool_call_update`. */
    report: "start" | "update";
    /** The programmatic tool name. */
    name?: string;
    kind?: acp.ToolKind;
    title?: string;
    status?: acp.ToolCallStatus;
    /**
     * Paths of the files that the tool reads, searches or edits.
     * In a report, an empty list clears the locations. A permission request omits an empty list.
     */
    locations?: string[];
    /** The tool parameters. */
    input?: Record<string, unknown>;
    /**
     * Input that the user reads, for example a subagent prompt or a question.
     * A client without the AIR `rawInputRendering` capability gets one display copy in `content`.
     */
    readableInput?: string;
    /** The result to show. */
    result?: acp.ToolCallContent[];
    /** A result that has no display form. */
    opaqueResult?: unknown;
    /** Set on start to open a terminal whose ID matches the tool call ID. */
    terminal?: {cwd: string};
    /** Output to append to an AIR terminal. */
    terminalOutput?: string;
    /** Input for AIR to display separately from command output. */
    terminalInput?: string;
    /** The final result of a command with an AIR terminal. */
    commandEnd?: CommandEnd;
    mcp?: boolean;
    subagent?: boolean;
    contextCompaction?: ContextCompactionMetadata;
    /** Overrides for ACP v2 and for ACP v1 clients other than AIR. */
    standard?: StandardToolCallFields;
};

/**
 * Overrides for a standard ACP tool call. A value replaces the corresponding field
 * in this update. Setting a field to `null` omits it from the update.
 */
export type StandardToolCallFields = {
    title?: string;
    kind?: acp.ToolKind;
    status?: acp.ToolCallStatus;
    locations?: string[] | null;
    content?: acp.ToolCallContent[] | null;
    rawInput?: unknown;
    rawOutput?: unknown;
    /** Output to append, including stdin echoed on its own line. */
    commandOutput?: {data: string; hasTerminal: boolean};
    /** The final result, including commands that ran without a terminal. */
    commandEnd?: CommandEnd;
    /** MCP progress text to append in `_meta.mcp_output_delta`. AIR gets no MCP progress. */
    mcpProgress?: string;
};

/** Codex can miss early output when streaming or truncate the final result of a long command. */
type CommandEnd = {
    /** The text Codex returned at completion. */
    output: string;
    exitCode: number | null;
    hasTerminal: boolean;
    /** Total length of the streamed text, excluding stdin and any line ending changes for ACP v2. */
    streamedLength: number;
};

/**
 * The tool call of a permission request. The client merges it into the stored tool call.
 * A reporter sets only `toolCallId`, `title`, `input`, and the facts that the client does not have yet.
 */
export type PermissionToolFacts = Omit<ToolFacts, "report" | "terminal" | "terminalOutput" | "terminalInput"
    | "commandEnd" | "standard"> & {
    standard?: Omit<StandardToolCallFields, "commandOutput" | "commandEnd" | "mcpProgress">;
};
