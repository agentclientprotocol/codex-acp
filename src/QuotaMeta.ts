import type {TokenCount} from "./TokenCount";

export interface ModelTokenCount {
    model: string;
    token_count: TokenCount;
}

export interface QuotaMeta {
    // Aggregated token count across all models
    token_count: TokenCount | null;

    // Token count for each model
    model_usage: ModelTokenCount[];
}

/** `_meta.quota` that reports `tokenCount` for the current model, or no usage for null. */
export function quotaMeta(currentModelId: string, tokenCount: TokenCount | null): { quota: QuotaMeta } {
    // Remove the "[reasoning-level]" suffix from currentModelId if present
    const model = currentModelId.replace(/\[.*?]$/, '');

    // FIXME: currently all tokens are reported for the current model
    return {
        quota: {
            token_count: tokenCount,
            model_usage: tokenCount === null ? [] : [{ model, token_count: tokenCount }],
        },
    };
}
