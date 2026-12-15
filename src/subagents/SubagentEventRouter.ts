import type {CodexSubagentEventRouter} from "./CodexSubagentEventRouter";

/** AIR and standard sessions expose the same routing surface, not the same lifetime rules. */
export type SubagentEventRouter = Omit<CodexSubagentEventRouter,
    "moveOutstandingToBackground" | "isBackgroundThread" | "backgroundSessionIds"
    | "waitForOutstanding" | "hasForegroundWork"
> & {
    withUserAction?<T>(sessionId: string, itemId: string | undefined, request: () => Promise<T>, turnId?: string | null): Promise<T>;
};
