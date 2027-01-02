import type {ToolKind} from "@agentclientprotocol/sdk/unstable";
import {access} from "node:fs/promises";
import type {
    AdditionalPermissionProfile,
    CommandAction,
    CommandExecutionRequestApprovalParams,
    ThreadItem,
} from "../../app-server/v2";
import {stripShellPrefix} from "../../CommandUtils";
import {commandToolName} from "../../ToolCallName";
import {textContent} from "../AcpToolCallRenderer";
import type {PermissionToolFacts, ToolFacts} from "../ToolFacts";
import {permissionProfileContent, permissionProfilePaths} from "./SandboxPermissionReporter";
import {toTerminalToolStatus, toToolStatus} from "./ToolStatus";

type CommandPermissionParams = CommandExecutionRequestApprovalParams & {
    additionalPermissions?: AdditionalPermissionProfile | null;
};

type CommandItem = ThreadItem & {type: "commandExecution"};

type CommandStream = {
    /** Until the start arrives, only AIR assumes the command has a terminal. */
    hasTerminal?: boolean;
    /** Total string length of Codex output chunks, excluding stdin. */
    streamedLength: number;
};

/** Tracks live command output without retaining the chunks themselves. */
export class CommandReporter {
    private readonly streams = new Map<string, CommandStream>();

    private streamFor(itemId: string): CommandStream {
        let stream = this.streams.get(itemId);
        if (!stream) {
            stream = {streamedLength: 0};
            this.streams.set(itemId, stream);
        }
        return stream;
    }

    /** A resumed session can announce a live terminal without replaying the command start. */
    observeTerminal(itemId: string): void {
        this.streamFor(itemId).hasTerminal = true;
    }

    /** Start a fresh output count for this command. Use `restore` when replaying a live command. */
    started(item: CommandItem): ToolFacts {
        const start = startFacts(item);
        this.streams.set(item.id, {hasTerminal: start.terminal !== undefined, streamedLength: 0});
        return start;
    }

    /** Preserve any output already streamed while replay catches up to the live command. */
    restore(item: CommandItem): void {
        if (item.status === "inProgress") this.streamFor(item.id).hasTerminal ??= commandUsesTerminal(item);
        else this.streams.delete(item.id);
    }

    /** AIR streams terminal commands only. Other clients can receive chunks for any command. */
    outputDelta(itemId: string, delta: string): ToolFacts {
        const stream = this.streamFor(itemId);
        stream.streamedLength += delta.length;
        const standard = {commandOutput: {data: delta, hasTerminal: stream.hasTerminal ?? false}};
        if (stream.hasTerminal === false) return {toolCallId: itemId, report: "update", standard};
        return {toolCallId: itemId, report: "update", terminalOutput: delta, standard};
    }

    /** AIR displays stdin separately. Other clients see it as a line in the output stream. */
    terminalInput(itemId: string, stdin: string): ToolFacts {
        const hasTerminal = this.streams.get(itemId)?.hasTerminal;
        const standard = {commandOutput: {data: `\n${stdin}\n`, hasTerminal: hasTerminal ?? false}};
        if (hasTerminal === false) return {toolCallId: itemId, report: "update", standard};
        return {toolCallId: itemId, report: "update", terminalInput: stdin, standard};
    }

    /** A live completion can be the first report of a command, so include its tool name. */
    completed(item: CommandItem): ToolFacts {
        const stream = this.streams.get(item.id);
        this.streams.delete(item.id);
        return completionFacts(item, stream, commandToolName(item.source));
    }

    /**
     * The tool call of an approval request. It carries the title and the parameters.
     * A started command keeps its kind, status and locations. The request repeats its display title.
     * A network request and additional permissions add their own title, locations and text.
     */
    static permission(params: CommandPermissionParams, started: boolean, name?: string): PermissionToolFacts {
        const network = params.networkApprovalContext;
        const networkUrl = network?.protocol === "http" || network?.protocol === "https"
            ? `${network.protocol}://${network.host}`
            : undefined;
        const input = {
            ...(params.command != null ? {command: params.command} : {}),
            ...(params.cwd != null ? {cwd: params.cwd} : {}),
            ...(networkUrl ? {url: networkUrl} : {}),
            ...(params.additionalPermissions ? {additionalPermissions: params.additionalPermissions} : {}),
        };
        const actions = params.commandActions ?? [];
        const permissionPaths = permissionProfilePaths(params.additionalPermissions);
        const locations = [...new Set([...actionPaths(actions), ...permissionPaths])];
        const permissionContent = params.additionalPermissions
            ? permissionProfileContent(params.additionalPermissions)
            : [];
        const content = [
            ...(network ? [textContent(`${network.protocol} access to ${network.host}`)] : []),
            ...permissionContent,
        ];
        return {
            toolCallId: params.itemId,
            ...(name === undefined ? {} : {name}),
            ...(started ? {} : {kind: "execute" as const, status: "pending" as const}),
            title: network
                ? `${network.protocol} network access to ${network.host}`
                : started ? commandActionFacts(actions, params.command || "Run command").title : permissionTitle(actions),
            ...(Object.keys(input).length > 0 ? {input} : {}),
            locations: started ? permissionPaths : locations,
            ...(content.length > 0 ? {result: content} : {}),
            standard: {
                kind: "execute",
                status: "pending",
                // Zed uses the standalone approval title as the command label.
                ...(!network && !started && params.command ? {title: stripShellPrefix(params.command)} : {}),
                locations,
            },
        };
    }

    /** Replayed commands have no live chunks. Their output arrives with the completion. */
    static async history(item: CommandItem): Promise<ToolFacts[]> {
        const start = startFacts(item);
        if (item.status === "inProgress") return [start];
        const action = singleAction(item.commandActions);
        if (action?.type === "read" && await isMissingLocalFile(action.path)) delete start.locations;
        return [start, completionFacts(item, {hasTerminal: start.terminal !== undefined, streamedLength: 0})];
    }
}

/** A saved path may be relative, refer to a network share or come from another platform. */
async function isMissingLocalFile(file: string): Promise<boolean> {
    const local = process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(file) : /^\/(?!\/)/.test(file);
    if (!local) return false;
    try {
        await access(file);
        return false;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR";
    }
}

/** A shell command shows a terminal. A single read, search or list command does not. */
export function commandUsesTerminal(item: CommandItem): boolean {
    const action = singleAction(item.commandActions);
    return action === undefined || action.type === "unknown";
}

function startFacts({id, source, status, command, commandActions, cwd}: CommandItem): ToolFacts {
    const name = commandToolName(source);
    const action = commandActionFacts(commandActions, command);
    return {
        toolCallId: id,
        report: "start",
        status: toToolStatus(status),
        ...(name === undefined ? {} : {name}),
        ...action,
        ...(action.kind === "execute" ? {input: {command, cwd}, terminal: {cwd}} : {}),
    };
}

/** Parsed actions describe the command for display. The input always comes from Codex. */
function commandActionFacts(actions: CommandAction[], command: string): {kind: ToolKind; title: string; locations?: string[]} {
    const action = singleAction(actions) ?? {type: "unknown", command};
    switch (action.type) {
        case "read":
            return {kind: "read", title: `Read file '${action.path}'`, locations: [action.path]};
        case "search":
            return {kind: "search", title: searchTitle(action.query, action.path)};
        case "listFiles":
            return {kind: "read", title: action.path ? `List files in '${action.path}'` : "List files"};
        case "unknown":
            return {kind: "execute", title: stripShellPrefix(action.command)};
    }
}

/**
 * AIR uses the final action to decide whether to show a terminal, search results, a directory
 * listing, or just a file path. Other clients use the terminal announced at the start, if any.
 */
function completionFacts(item: CommandItem, stream: CommandStream | undefined, name?: string): ToolFacts {
    const {hasTerminal, streamedLength = 0} = stream ?? {};
    const output = item.aggregatedOutput ?? "";
    const end = {output, exitCode: item.exitCode};
    const facts: ToolFacts = {
        toolCallId: item.id,
        report: "update",
        ...(name === undefined ? {} : {name}),
        status: toTerminalToolStatus(item.status),
        standard: {
            commandEnd: {...end, hasTerminal: hasTerminal ?? false, streamedLength},
            rawOutput: hasTerminal ? null : {exit_code: item.exitCode},
        },
    };
    if (!commandUsesTerminal(item)) {
        const viewedFile = singleAction(item.commandActions)?.type === "read";
        return output.length === 0 || viewedFile ? facts : {...facts, opaqueResult: output};
    }
    // AIR saw no chunks if Codex initially classified the command as a read, search or list.
    return {...facts, commandEnd: {...end, hasTerminal: true, streamedLength: hasTerminal === false ? 0 : streamedLength}};
}

function singleAction(actions: CommandAction[]): CommandAction | undefined {
    return actions.length === 1 ? actions[0] : undefined;
}

export function searchTitle(query: string | null, path: string | null): string {
    if (query && path) return `Search for '${query}' in ${path}`;
    if (query) return `Search for '${query}'`;
    if (path) return `Search in '${path}'`;
    return "Search";
}

function permissionTitle(actions: CommandAction[]): string {
    const first = actions[0];
    if (!first) return "Run command";
    switch (first.type) {
        case "read":
            return actions.length === 1 ? "Read file" : "Run command with file reads";
        case "listFiles":
            return "List files";
        case "search":
            return "Search files";
        case "unknown":
            return "Run command";
    }
}

function actionPaths(actions: CommandAction[]): string[] {
    return actions.flatMap(action => {
        switch (action.type) {
            case "read":
                return [action.path];
            case "listFiles":
            case "search":
                return action.path ? [action.path] : [];
            case "unknown":
                return [];
        }
    });
}
