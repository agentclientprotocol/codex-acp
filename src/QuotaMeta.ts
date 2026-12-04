import type {TokenCount} from "./TokenCount";

export interface ModelTokenCount {
    model: string;
    token_count: TokenCount;
}

export interface QuotaMeta {
    // Token count of the session's thread, the same counts as PromptResponse.usage
    token_count: TokenCount | null;

    // Token count for each model, including the session title
    model_usage: ModelTokenCount[];
}
