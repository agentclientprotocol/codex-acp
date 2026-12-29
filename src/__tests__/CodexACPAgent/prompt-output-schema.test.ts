import {expect, it, onTestFinished, vi} from "vitest";
import {
    connectSession, itemCompleted, sessionId, turnCompleted, turnStarted, userMessageItem,
} from "./v2-prompt-harness";

it.each([1, 2] as const)("forwards a JSON output schema only for the requesting turn on ACP v%s", async version => {
    const client = await connectSession(version);
    onTestFinished(() => client.connection.close());
    const schema = {
        type: "object", properties: {count: {type: "integer"}}, required: ["count"], additionalProperties: false,
    };
    for (const [index, outputSchema] of [schema, undefined, null, "string", []].entries()) {
        const text = `Count ${index}`;
        const response = client.request("session/prompt", {
            sessionId, prompt: [{type: "text", text}],
            ...(outputSchema === undefined ? {} : {_meta: {codex: {outputSchema}}}),
        });
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(index + 1));
        const start = client.turnStartParams[index]!;
        const turnId = `turn-${index + 1}`;
        client.emit(turnStarted(turnId));
        const clientId = start["clientUserMessageId"] as string | undefined;
        client.emit(itemCompleted(userMessageItem(clientId ?? null, text), turnId));
        client.emit(turnCompleted(turnId));
        await response;
        await client.promptRunFinished(index);
        if (index === 0) expect(start["outputSchema"]).toEqual(schema);
        else expect(start).not.toHaveProperty("outputSchema");
    }
});
