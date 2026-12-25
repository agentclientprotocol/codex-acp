import type * as acp from "@agentclientprotocol/sdk/unstable";
import {
    AIR_DIFF_PATCH_KEY,
    AIR_PLAN_CONTENT_DELTA_KEY,
    AIR_RAW_INPUT_RENDERING_KEY,
    clientSupportsAirCapability,
    isAirClient,
} from "../AirExtension";

/** The ACP v1 metadata key for a command output chunk. */
type TerminalOutputKey = "terminal_output" | "terminal_output_delta";

/**
 * How a file change diff carries a Git patch: not at all, in the AIR `diffPatch` extension,
 * or as the patch of an ACP v2 diff.
 */
export type DiffPatchFormat = "none" | "air" | "acpV2";

/** The AIR capabilities that change the tool call and plan reports. */
export type AirCapabilities = {
    /** AIR renders `rawInput` itself, so the adapter sends no display copy of the input in `content`. */
    readonly rawInputRendering: boolean;
    /** AIR appends `plan_update._meta.jetbrains.air.contentDelta` to the plan content. */
    readonly planContentDelta: boolean;
    /** AIR reads a file change as a Git patch, see `docs/air-extensions.md#diff-patch`. */
    readonly diffPatch: boolean;
};

/** Client preferences for session updates, resolved once during `initialize`. */
export class ClientCapabilities {
    static readonly DEFAULT = ClientCapabilities.from(null);

    /** The client declares `_meta.jetbrains.air`. */
    readonly airClient: boolean;
    /** Only AIR on ACP v1 uses the AIR tool call contract. */
    readonly airToolCallContract: boolean;
    /** The ACP v1 chunk key, `"acpV2"` for native terminal updates, or `null` to omit terminal output. */
    readonly terminalOutputFormat: TerminalOutputKey | "acpV2" | null;
    /** The client shows `plan_update`. Other clients get the plan as agent message text. */
    readonly planUpdates: boolean;
    readonly tokenUsage: boolean;
    readonly air: AirCapabilities;
    readonly diffPatchFormat: DiffPatchFormat;
    /** A permission request has its own `title` and `description` (ACP v2). */
    readonly permissionPromptFields: boolean;

    private constructor(values: Omit<ClientCapabilities, "terminalOutputKey">) {
        this.airClient = values.airClient;
        this.airToolCallContract = values.airToolCallContract;
        this.terminalOutputFormat = values.terminalOutputFormat;
        this.planUpdates = values.planUpdates;
        this.tokenUsage = values.tokenUsage;
        this.air = values.air;
        this.diffPatchFormat = values.diffPatchFormat;
        this.permissionPromptFields = values.permissionPromptFields;
    }

    /**
     * Resolves ACP v1 preferences. `terminal_output_delta` takes precedence over `terminal_output`.
     * With neither flag, AIR receives no terminal output and other clients get `terminal_output_delta`.
     */
    static from(capabilities: acp.ClientCapabilities | null | undefined): ClientCapabilities {
        const airClient = isAirClient(capabilities);
        const diffPatch = clientSupportsAirCapability(capabilities, AIR_DIFF_PATCH_KEY);
        const meta = capabilities?._meta;
        let terminalOutputFormat: TerminalOutputKey | null = airClient ? null : "terminal_output_delta";
        if (meta?.["terminal_output_delta"] === true) terminalOutputFormat = "terminal_output_delta";
        else if (meta?.["terminal_output"] === true) terminalOutputFormat = "terminal_output";
        return new ClientCapabilities({
            airClient,
            airToolCallContract: airClient,
            terminalOutputFormat,
            planUpdates: capabilities?.plan != null,
            tokenUsage: capabilities?.session?.tokenUsage != null,
            air: {
                rawInputRendering: clientSupportsAirCapability(capabilities, AIR_RAW_INPUT_RENDERING_KEY),
                planContentDelta: clientSupportsAirCapability(capabilities, AIR_PLAN_CONTENT_DELTA_KEY),
                diffPatch,
            },
            diffPatchFormat: diffPatch ? "air" : "none",
            permissionPromptFields: false,
        });
    }

    /**
     * All ACP v2 clients, including AIR, use native terminal and diff updates.
     * Reads, searches and directory listings have no terminal, so their results go in `content`.
     */
    static fromV2(capabilities: acp.ClientCapabilities | null | undefined): ClientCapabilities {
        return new ClientCapabilities({
            airClient: isAirClient(capabilities),
            airToolCallContract: false,
            terminalOutputFormat: "acpV2",
            planUpdates: true,
            tokenUsage: true,
            air: {rawInputRendering: false, planContentDelta: false, diffPatch: false},
            diffPatchFormat: "acpV2",
            permissionPromptFields: true,
        });
    }

    /**
     * Returns the metadata key for this command, or `null` if its output cannot stream.
     * Only `terminal_output_delta` supports commands without a terminal. The v2 adapter
     * converts `terminal_output` into native terminal updates before sending them.
     */
    terminalOutputKey(hasTerminal: boolean): TerminalOutputKey | null {
        if (this.terminalOutputFormat === "terminal_output_delta") return "terminal_output_delta";
        return hasTerminal && this.terminalOutputFormat !== null ? "terminal_output" : null;
    }
}

