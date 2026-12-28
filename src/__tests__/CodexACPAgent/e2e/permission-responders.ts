import * as acp from "@agentclientprotocol/sdk/unstable";
import {ApprovalOptionId} from "../../../permissions/option-ids";

export type PermissionResponder = (
    params: acp.RequestPermissionRequest,
) => acp.RequestPermissionResponse | Promise<acp.RequestPermissionResponse>;

export function createPermissionResponder(
    expectedToolCallKind: acp.ToolKind,
    optionId: ApprovalOptionId,
): PermissionResponder {
    return (request) => createPermissionResponse(
        request.toolCall.kind === expectedToolCallKind ? optionId : null
    );
}

export function createPermissionResponse(optionId: ApprovalOptionId | null): acp.RequestPermissionResponse {
    if (optionId === null) {
        return {outcome: {outcome: "cancelled"}};
    }
    return {outcome: {outcome: "selected", optionId}};
}
