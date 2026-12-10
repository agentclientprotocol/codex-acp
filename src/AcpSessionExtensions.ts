import type {SessionNotification} from "@agentclientprotocol/sdk/unstable";
import type {SessionUpdate as V2SessionUpdate} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import type {AsyncTaskUpdate} from "./async-tasks/AcpAsyncTasks";
import type {StandardSubagentUpdate, SubagentSpawnedUpdate, SubagentStateUpdate} from "./subagents/AcpSubagents";

/** Updates the adapter emits, including its existing AIR subagent contract. */
export type AcpSessionUpdate =
    | Exclude<SessionNotification["update"], {sessionUpdate: "subagent_update" | "usage_update"}>
    | Extract<V2SessionUpdate, {sessionUpdate: "usage_update"}>
    | SubagentSpawnedUpdate
    | SubagentStateUpdate
    | StandardSubagentUpdate
    | AsyncTaskUpdate;

export type AcpSessionNotification = Omit<SessionNotification, "update"> & {
    update: AcpSessionUpdate;
};

/** The v1-typed connection also carries AIR updates and the inputs to the v2 renderer. */
export function asSdkSessionNotification(
    notification: AcpSessionNotification,
): SessionNotification {
    return notification as SessionNotification;
}
