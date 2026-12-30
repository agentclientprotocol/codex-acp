import type * as acp from "@agentclientprotocol/sdk/unstable";
import {describe, expect, it} from "vitest";
import {buildPromptItems, isAssistantVisibleBlock} from "../CodexAcpClient";

describe("ACP prompt annotations.audience filtering", () => {
    it.each([
        ["missing annotations", {type: "text", text: "a"} as acp.ContentBlock, true],
        ["empty audience", {type: "text", text: "a", annotations: {audience: []}} as acp.ContentBlock, true],
        ["assistant audience", {type: "text", text: "a", annotations: {audience: ["assistant"]}} as acp.ContentBlock, true],
        ["user and assistant audience", {type: "text", text: "a", annotations: {audience: ["user", "assistant"]}} as acp.ContentBlock, true],
        ["user-only text", {type: "text", text: "a", annotations: {audience: ["user"]}} as acp.ContentBlock, false],
        ["user-only image", {type: "image", data: "AAAA", mimeType: "image/png", annotations: {audience: ["user"]}} as acp.ContentBlock, false],
        ["user-only resource_link", {type: "resource_link", name: "secret", uri: "file:///secret.txt", annotations: {audience: ["user"]}} as acp.ContentBlock, false],
        ["user-only resource", {type: "resource", resource: {uri: "file:///secret.env", text: "SECRET=1"}, annotations: {audience: ["user"]}} as acp.ContentBlock, false],
    ])("isAssistantVisibleBlock handles %s", (_label, block, expected) => {
        expect(isAssistantVisibleBlock(block)).toBe(expected);
    });

    it("excludes user-only blocks across all block types in buildPromptItems", () => {
        const userOnly = {audience: ["user" as const]};
        const items = buildPromptItems([
            {type: "text", text: "Visible default"},
            {type: "text", text: "Private UI note", annotations: userOnly},
            {type: "image", data: "AAAA", mimeType: "image/png", annotations: userOnly},
            {type: "resource_link", name: "secret.txt", uri: "file:///private/secret.txt", annotations: userOnly},
            {type: "resource", resource: {uri: "file:///private/secret.env", text: "SECRET=1"}, annotations: userOnly},
            {type: "text", text: "Assistant context", annotations: {audience: ["assistant"]}},
            {type: "text", text: "Shared context", annotations: {audience: ["user", "assistant"]}},
        ]);

        expect(items).toEqual([
            {type: "text", text: "Visible default", text_elements: []},
            {type: "text", text: "Assistant context", text_elements: []},
            {type: "text", text: "Shared context", text_elements: []},
        ]);
    });
});
