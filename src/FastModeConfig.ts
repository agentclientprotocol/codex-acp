import type {SessionConfigOption} from "@agentclientprotocol/sdk/unstable";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import type {Model, ModelServiceTier} from "./app-server/v2";

export const FAST_MODE_CONFIG_ID = "fast-mode";
export const ULTRAFAST_MODE_CONFIG_ID = "ultrafast-mode";
export const FAST_MODE_CATEGORY = "speed";
export const FAST_MODE_ON = "on";
export const FAST_MODE_OFF = "off";

const FAST_MODE_DESCRIPTION = "1.5x speed, increased usage";
const ULTRAFAST_MODE_DESCRIPTION = "The fastest available responses for latency-sensitive work.";

/** The speed a session selected. Null means the default speed. */
export type SpeedTier = "fast" | "ultrafast";

/** The speeds the current model offers. */
export type ModelSpeedTiers = {
    fast: boolean;
    /** The catalog entry, which describes the tier. */
    ultrafast: ModelServiceTier | null;
};

export function modelSpeedTiers(model: Model | undefined): ModelSpeedTiers {
    // Codex lists Fast as the "priority" tier. Older catalogs list it only in `additionalSpeedTiers`.
    const fast = model?.serviceTiers?.some(tier => tier.id === "priority" || tier.id === "fast")
        || (model?.additionalSpeedTiers?.includes("fast") ?? false);
    return {fast, ultrafast: model?.serviceTiers?.find(tier => tier.id === "ultrafast") ?? null};
}

export function speedTierFromServiceTier(serviceTier: string | null | undefined): SpeedTier | null {
    switch (serviceTier) {
        // Codex returns the canonical "priority" tier even when configured with "fast".
        case "fast":
        case "priority":
            return "fast";
        case "ultrafast":
            return "ultrafast";
        default:
            return null;
    }
}

/** The tier to send with a turn. Null resets the thread to the default speed. */
export function resolveServiceTier(speedTier: SpeedTier | null, supported: ModelSpeedTiers): SpeedTier | null {
    switch (speedTier) {
        case "fast":
            return supported.fast ? "fast" : null;
        case "ultrafast":
            return supported.ultrafast ? "ultrafast" : null;
        case null:
            return null;
    }
}

/** Turning a speed on replaces the other one. Turning it off only clears that speed. */
export function changeSpeedTier(current: SpeedTier | null, tier: SpeedTier, enabled: boolean): SpeedTier | null {
    if (enabled) return tier;
    return current === tier ? null : current;
}

export function clientSupportsBooleanConfigOptions(clientCapabilities?: acp.ClientCapabilities | null): boolean {
    return clientCapabilities?.session?.configOptions?.boolean != null;
}

export function createFastModeConfigOption(fastModeEnabled: boolean, useBooleanConfigOption = false): SessionConfigOption {
    return createSpeedConfigOption(FAST_MODE_CONFIG_ID, "Fast mode", FAST_MODE_DESCRIPTION, fastModeEnabled, useBooleanConfigOption);
}

export function createUltrafastModeConfigOption(
    enabled: boolean,
    tier: ModelServiceTier,
    useBooleanConfigOption = false,
): SessionConfigOption {
    const description = tier.description || ULTRAFAST_MODE_DESCRIPTION;
    return createSpeedConfigOption(ULTRAFAST_MODE_CONFIG_ID, "Ultrafast mode", description, enabled, useBooleanConfigOption);
}

function createSpeedConfigOption(
    id: string,
    name: string,
    description: string,
    enabled: boolean,
    useBooleanConfigOption: boolean,
): SessionConfigOption {
    if (useBooleanConfigOption) {
        return {
            id,
            name,
            description,
            category: FAST_MODE_CATEGORY,
            type: "boolean",
            currentValue: enabled,
        };
    }

    return {
        id,
        name,
        description,
        category: FAST_MODE_CATEGORY,
        type: "select",
        currentValue: enabled ? FAST_MODE_ON : FAST_MODE_OFF,
        options: [
            {
                value: FAST_MODE_OFF,
                name: "Off",
                description: "Default speed, normal usage",
            },
            {
                value: FAST_MODE_ON,
                name: "On",
                description,
            },
        ],
    };
}
