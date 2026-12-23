import type {CommandExecutionApprovalKind, CommandExecutionSource} from "./app-server/v2";

const EXEC_COMMAND = "exec_command";
const WRITE_STDIN = "write_stdin";
export const APPLY_PATCH = "apply_patch";

/** Matches Codex's flattened ToolName at boundaries that require a single string. */
export function functionToolName(name: string, namespace?: string | null): string {
    return `${namespace ?? ""}${name}`;
}

/** Stable ACP operation names, including sources without a Codex model-tool name. */
export function commandToolName(source: CommandExecutionSource): string {
    switch (source) {
        case "unifiedExecStartup":
        case "agent":
        case "userShell":
            return EXEC_COMMAND;
        case "unifiedExecInteraction":
            return WRITE_STDIN;
    }
}

/** Name of a command approval without an existing tool call name. */
export function commandApprovalToolName(kind: CommandExecutionApprovalKind): string {
    return kind === "writeStdin" ? WRITE_STDIN : EXEC_COMMAND;
}
