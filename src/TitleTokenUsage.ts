import {addTokenCounts, subtractTokenCounts, type TokenCount, ZERO_TOKEN_COUNT} from "./TokenCount";

/**
 * The token usage of the session titles that the adapter generates. Codex runs a title turn on an ephemeral thread of
 * its own, so the usage of the session's thread does not include it, and a prompt reports it in
 * `_meta.quota.model_usage`. A title that finishes after a prompt answered adds its usage to the next prompt that
 * starts model work.
 */
export class TitleTokenUsage {
    private total: TokenCount = ZERO_TOKEN_COUNT;
    /** The usage that a prompt reported. */
    private reported: TokenCount = ZERO_TOKEN_COUNT;
    /** The usage that the prompts before the current one reported. */
    private reportedBeforePrompt: TokenCount = ZERO_TOKEN_COUNT;

    add(usage: TokenCount): void {
        this.total = addTokenCounts(this.total, usage);
    }

    /** Starts a prompt that does model work: the title usage that no prompt reported yet belongs to it. */
    beginPrompt(): void {
        this.reportedBeforePrompt = this.reported;
    }

    /** The title usage of the current prompt, or null when it has none. The usage counts as reported. */
    report(): TokenCount | null {
        const usage = subtractTokenCounts(this.total, this.reportedBeforePrompt);
        this.reported = this.total;
        return usage.totalTokens === 0 ? null : usage;
    }
}
