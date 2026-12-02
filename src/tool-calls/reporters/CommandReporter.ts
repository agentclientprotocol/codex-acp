import type {
    AdditionalPermissionProfile,
    CommandAction,
    CommandExecutionRequestApprovalParams,
    CommandExecutionStatus,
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

/**
 * Reports a Codex command execution. The output of a command goes out once. When its chunks missed some of it, the
 * whole output goes at the end as the final snapshot, which repeats what streamed.
 *
 * A shell command shows a terminal, and its end sends the exit code. A read, search or list command has no terminal.
 * AIR gets the output of a shell command as chunks, and the output of a read, search or list command in `rawOutput`
 * at the end. A client that is not AIR gets chunks when it has a chunk channel for the command, and `content` text
 * at the end otherwise, see `AcpToolCallRenderer`. Output that did not stream goes to the chunk channel at the end.
 */
export class CommandReporter {
    /** Read, search and list commands of the live turn. */
    private readonly nonTerminalCommands = new Set<string>();
    /** Started commands that show a terminal. */
    private readonly terminalCommands = new Set<string>();
    /** Terminal commands that already streamed output. */
    private readonly streamedCommands = new Set<string>();
    /** The length of the output chunks of each command. */
    private readonly streamedOutputLengths = new Map<string, number>();

    /** Resume may reannounce a live terminal without replaying its original command start. */
    observeTerminal(itemId: string): void {
        this.nonTerminalCommands.delete(itemId);
        this.terminalCommands.add(itemId);
    }

    started(item: CommandItem): ToolFacts {
        if (commandUsesTerminal(item)) {
            this.nonTerminalCommands.delete(item.id);
            this.terminalCommands.add(item.id);
        } else {
            this.nonTerminalCommands.add(item.id);
            this.terminalCommands.delete(item.id);
        }
        this.streamedCommands.delete(item.id);
        this.streamedOutputLengths.delete(item.id);
        return startFacts(item);
    }

    /** Replay restores classification without forgetting bytes that already streamed live. */
    restore(item: CommandItem): void {
        if (item.status === "inProgress") {
            if (!this.terminalCommands.has(item.id) && !this.nonTerminalCommands.has(item.id)) this.started(item);
        } else {
            this.nonTerminalCommands.delete(item.id);
            this.terminalCommands.delete(item.id);
            this.streamedCommands.delete(item.id);
            this.streamedOutputLengths.delete(item.id);
        }
    }

    /** A chunk of command output. AIR gets the output of a read, search or list command at the end. */
    outputDelta(itemId: string, delta: string): ToolFacts {
        if (delta.length > 0) {
            this.streamedOutputLengths.set(itemId, (this.streamedOutputLengths.get(itemId) ?? 0) + delta.length);
        }
        const standard = {commandOutput: {data: delta, terminal: this.terminalCommands.has(itemId)}};
        if (this.nonTerminalCommands.has(itemId)) return {toolCallId: itemId, report: "update", standard};
        if (delta.length > 0) this.streamedCommands.add(itemId);
        return {toolCallId: itemId, report: "update", terminalOutput: delta, standard};
    }

    /**
     * Text that was written to the stdin of a running command. For AIR, it is not command output.
     * A client that is not AIR gets it as an output chunk on its own line.
     */
    terminalInput(itemId: string, stdin: string): ToolFacts {
        // Stdin is not output: a command that got stdin and no output chunk still sends its output at the end.
        const standard = {commandOutput: {data: `\n${stdin}\n`, terminal: this.terminalCommands.has(itemId)}};
        if (this.nonTerminalCommands.has(itemId)) return {toolCallId: itemId, report: "update", standard};
        return {toolCallId: itemId, report: "update", terminalInput: stdin, standard};
    }

    /**
     * Pass `withName` when the completion can be the first report of the tool call.
     *
     * The chunks can miss output that the completed item has: Codex does not stream what a command writes before
     * Codex starts watching its output. When the chunks are shorter than the whole output, the output did not stream,
     * and the whole output goes with the end as the final snapshot.
     */
    completed(item: CommandItem, withName = false): ToolFacts {
        this.nonTerminalCommands.delete(item.id);
        const output = item.aggregatedOutput ?? "";
        const streamedLength = this.streamedOutputLengths.get(item.id) ?? 0;
        this.streamedOutputLengths.delete(item.id);
        const streamedWhole = streamedLength >= output.length;
        const streamed = this.streamedCommands.delete(item.id) && streamedWhole;
        const facts = completionFacts(item, streamed, withName);
        return {
            ...facts,
            standard: {
                content: null,
                commandEnd: {
                    output,
                    exitCode: item.exitCode,
                    terminal: this.terminalCommands.delete(item.id),
                    streamed: streamedWhole,
                },
            },
        };
    }

    /**
     * The tool call of an approval request. It carries the title and the parameters.
     * A started command keeps its title, kind, status and locations, so the request repeats none of them.
     * A network request and additional permissions add their own title, locations and text.
     */
    static permission(params: CommandPermissionParams, started: boolean, name?: string): PermissionToolFacts {
        const network = params.networkApprovalContext;
        const networkUrl = network?.protocol === "http" || network?.protocol === "https"
            ? `${network.protocol}://${network.host}`
            : undefined;
        const input = {
            ...(params.command ? {command: stripShellPrefix(params.command)} : {}),
            ...(params.cwd ? {cwd: params.cwd} : {}),
            ...(networkUrl ? {url: networkUrl} : {}),
            ...(params.additionalPermissions ? {additionalPermissions: params.additionalPermissions} : {}),
        };
        const actions = params.commandActions ?? [];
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
                : started ? startedCommandTitle(params, actions) : permissionTitle(actions),
            ...(Object.keys(input).length > 0 ? {input} : {}),
            locations: [...new Set([
                ...(started ? [] : actionPaths(actions)),
                ...permissionProfilePaths(params.additionalPermissions),
            ])],
            ...(content.length > 0 ? {result: content} : {}),
            standard: {
                kind: "execute",
                status: "pending",
                // Zed uses the title as the command label, including when merging an approval into a started call.
                title: network
                    ? `${network.protocol} network access to ${network.host}`
                    : started ? startedCommandTitle(params, actions) : input.command ?? permissionTitle(actions),
                locations: [...new Set([
                    ...actionPaths(actions),
                    ...permissionProfilePaths(params.additionalPermissions),
                ])],
            },
        };
    }

    /** The reports of a command from the thread history. */
    static history(item: CommandItem): ToolFacts[] {
        const start = startFacts(item);
        if (item.status === "inProgress") return [start];
        return [start, {
            ...completionFacts(item, false, false),
            standard: {
                content: null,
                commandEnd: {
                    output: item.aggregatedOutput ?? "",
                    exitCode: item.exitCode,
                    terminal: commandUsesTerminal(item),
                    streamed: false,
                },
            },
        }];
    }
}

/** A shell command shows a terminal. A single read, search or list command does not. */
export function commandUsesTerminal(item: CommandItem): boolean {
    const action = singleAction(item.commandActions);
    return action === undefined || action.type === "unknown";
}


function startFacts(item: CommandItem): ToolFacts {
    const name = commandToolName(item.source);
    const action = singleAction(item.commandActions);
    return {
        ...commandActionFacts(item.id, item.status, item.cwd, action ?? {type: "unknown", command: item.command}),
        ...(name === undefined ? {} : {name}),
    };
}

/** The start report of a command with one parsed action. */
function commandActionFacts(
    id: string,
    status: CommandExecutionStatus,
    cwd: string,
    action: CommandAction,
): ToolFacts {
    const common = {toolCallId: id, report: "start" as const, status: toToolStatus(status)};
    switch (action.type) {
        case "read":
            return {...common, kind: "read", title: `Read file '${action.path}'`, locations: [action.path]};
        case "search":
            return {...common, kind: "search", title: searchTitle(action.query, action.path)};
        case "listFiles":
            return {...common, kind: "read", title: action.path ? `List files in '${action.path}'` : "List files"};
        case "unknown":
            return {
                ...common,
                kind: "execute",
                title: stripShellPrefix(action.command),
                input: {command: action.command, cwd},
                terminal: {cwd},
            };
    }
}

/**
 * The end of a command for AIR. A shell command sends the output that did not stream to the chunk channel once.
 * A search or list command sends its whole output in `rawOutput`. A read of a file sends no output: AIR shows it as
 * the viewed file, and that view does not show the text.
 */
function completionFacts(
    item: CommandItem,
    streamed: boolean,
    withName: boolean,
): ToolFacts {
    const name = withName ? commandToolName(item.source) : undefined;
    const output = item.aggregatedOutput ?? "";
    const facts: ToolFacts = {
        toolCallId: item.id,
        report: "update",
        ...(name === undefined ? {} : {name}),
        status: toTerminalToolStatus(item.status),
    };
    if (!commandUsesTerminal(item)) {
        const viewedFile = singleAction(item.commandActions)?.type === "read";
        return output.length === 0 || viewedFile ? facts : {...facts, opaqueResult: output};
    }
    return {
        ...facts,
        ...(!streamed && output.length > 0 ? {terminalOutput: output} : {}),
        terminalExit: {exitCode: item.exitCode},
    };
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

/** The title that the started tool call already shows. */
function startedCommandTitle(params: CommandPermissionParams, actions: CommandAction[]): string {
    const action = singleAction(actions) ?? (params.command ? {type: "unknown" as const, command: params.command} : undefined);
    return action === undefined
        ? "Run command"
        : commandActionFacts(params.itemId, "inProgress", params.cwd ?? "", action).title ?? "Run command";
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
