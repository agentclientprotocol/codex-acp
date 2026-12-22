import type * as acp from "@agentclientprotocol/sdk/unstable";
import type {InitializeCapabilities} from "./app-server";

export function clientSupportsFormElicitation(
    clientCapabilities?: acp.ClientCapabilities | null
): boolean {
    return clientCapabilities?.elicitation?.form != null;
}

export function clientSupportsUrlElicitation(
    clientCapabilities?: acp.ClientCapabilities | null
): boolean {
    return clientCapabilities?.elicitation?.url != null;
}

/** Whether the client can open a remote login URL and forward its loopback ports. */
export function clientSupportsRemoteBrowserAuth(clientCapabilities?: acp.ClientCapabilities | null): boolean {
    return clientSupportsUrlElicitation(clientCapabilities)
        && clientCapabilities?._meta?.["user-colocated"] === false
        && clientCapabilities?._meta?.["loopback-ports"] === true;
}
