import type {SessionConfigOption, SessionConfigSelectOption} from "@agentclientprotocol/sdk/unstable";
import type {Model, ModelServiceTier} from "./app-server/v2";

/** Keeps the id of the former Fast mode toggle. */
export const SPEED_CONFIG_ID = "fast-mode";
export const SPEED_CATEGORY = "speed";
export const SPEED_OFF = "off";
export const SPEED_FAST = "fast";
export const SPEED_ULTRAFAST = "ultrafast";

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

/** Parses a value for the speed option. Returns undefined for a value that names no speed. */
export function parseSpeedValue(value: unknown): SpeedTier | null | undefined {
    switch (value) {
        case SPEED_OFF:
            return null;
        case SPEED_FAST:
            return "fast";
        case SPEED_ULTRAFAST:
            return "ultrafast";
        default:
            return undefined;
    }
}

/** The speed option, or null when the model offers no speed beyond the default. */
export function createSpeedConfigOption(speedTier: SpeedTier | null, supported: ModelSpeedTiers): SessionConfigOption | null {
    if (!supported.fast && !supported.ultrafast) return null;
    const options: SessionConfigSelectOption[] = [
        {value: SPEED_OFF, name: "Standard", description: "Default speed, normal usage"},
    ];
    if (supported.fast) {
        options.push({value: SPEED_FAST, name: "Fast", description: FAST_MODE_DESCRIPTION});
    }
    if (supported.ultrafast) {
        options.push({
            value: SPEED_ULTRAFAST,
            name: "Ultrafast",
            description: supported.ultrafast.description || ULTRAFAST_MODE_DESCRIPTION,
        });
    }
    // A selected speed that the model does not offer stays selected but is not sent, so it shows as the default.
    const effective = speedTier !== null && supported[speedTier] ? speedTier : null;
    return {
        id: SPEED_CONFIG_ID,
        name: "Speed",
        description: "Response speed and usage",
        category: SPEED_CATEGORY,
        type: "select",
        currentValue: effective ?? SPEED_OFF,
        options,
    };
}
