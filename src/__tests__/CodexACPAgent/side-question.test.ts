import {describe, expect, it, onTestFinished, vi} from "vitest";
import {connectSession, createTurn, itemCompleted, userMessageItem, type PromptSession, sessionId, turnCompleted, turnStarted} from "./v2-prompt-harness";

const method = "_session/side_question";
const params = {sessionId, question: "What color?"};
const fork = {thread: {id: "side", ephemeral: true}, sandbox: {type: "readOnly"}, approvalPolicy: "never"};

function answerSideQuestion(client: PromptSession) {
    client.setCodexResponse("thread/fork", async () => fork);
    client.setTurnStart(async ({threadId}) => {
        if (threadId === "side") {
            // Both notifications can arrive before the turn/start response.
            client.emit({method: "item/completed", params: {
                threadId, turnId: "side-turn", completedAtMs: 0,
                item: {type: "agentMessage", id: "answer", text: "Purple", phase: "final_answer",
                    moderation: null, delivery: null, memoryCitation: null, questions: null, fileEnvironment: null},
            }});
            client.emit({method: "turn/completed", params: {threadId, turn: createTurn("completed", "side-turn")}});
        }
        return {turn: createTurn("inProgress", threadId === "side" ? "side-turn" : "main-turn")};
    });
}

describe.each([1, 2] as const)("side questions on ACP v%i", version => {
    it("returns the answer while the main turn keeps running", async () => {
        const client = await connectSession(version);
        onTestFinished(() => client.connection.close());
        answerSideQuestion(client);
        expect(client.initialize._meta.sideQuestion).toEqual({supported: true});
        client.setCodexResponse("config/read", async () => ({
            config: {developer_instructions: "Use English.", mcp_servers: {demo: {enabled: true}}},
        }));
        const main = client.sendPrompt([{type: "text", text: "Keep working"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted("main-turn"));
        const id = client.turnStartParams[0]!["clientUserMessageId"] as string | undefined;
        client.emit(itemCompleted(userMessageItem(id ?? null, "Keep working"), "main-turn"));
        await expect(client.request(method, params)).resolves.toEqual({answer: "Purple"});
        expect(client.backend).toHaveBeenCalledWith("thread/fork", expect.objectContaining({
            threadId: sessionId, ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
            developerInstructions: expect.stringContaining("Use English."),
            config: expect.objectContaining({features: {hooks: false}, mcp_servers: {demo: {enabled: false}}}),
        }));
        expect(client.turnStartParams[1]).toMatchObject({threadId: "side", input: [{text: params.question}]});
        expect(client.turnInterruptCalls()).toEqual([]);
        expect(JSON.stringify(client.scopedUpdates)).not.toContain("Purple");
        expect(client.backend).toHaveBeenCalledWith("thread/unsubscribe", {threadId: "side"});
        client.emit(turnCompleted("main-turn"));
        await expect(main).resolves.toBeDefined();
        await client.promptRunFinished();
        await client.request("session/list", {});
    });

    it("displays the /btw answer without starting a turn on the source", async () => {
        const client = await connectSession(version);
        onTestFinished(() => client.connection.close());
        answerSideQuestion(client);
        await client.sendPrompt([{type: "text", text: "/btw What color?"}]);
        await client.promptRunFinished();
        await client.request("session/list", {});
        expect(client.turnStartParams).toMatchObject([{threadId: "side", input: [{text: params.question}]}]);
        expect(JSON.stringify(client.scopedUpdates)).toContain("Purple");
    });
});

it.each([{thread: {id: "side", ephemeral: false}}, {sandbox: {type: "workspaceWrite"}}, {approvalPolicy: "on-request"}])(
    "releases an unsuitable fork without sending the question (%j)", async override => {
        const client = await connectSession();
        onTestFinished(() => client.connection.close());
        client.setCodexResponse("thread/fork", async () => ({...fork, ...override}));
        await expect(client.request(method, params)).rejects.toThrow(/read-only ephemeral/);
        expect(client.turnStartParams).toEqual([]);
        expect(client.backend).toHaveBeenCalledWith("thread/unsubscribe", {threadId: "side"});
    },
);

it("rejects blank questions and unknown sessions before forking", async () => {
    const client = await connectSession();
    onTestFinished(() => client.connection.close());
    await expect(client.request(method, {...params, question: "  "})).rejects.toThrow();
    await expect(client.request(method, {...params, sessionId: "missing"})).rejects.toThrow(/not found/);
    expect(client.backend).not.toHaveBeenCalledWith("thread/fork", expect.anything());
});

it("cancels only the side turn when the request is cancelled during turn/start", async () => {
    const client = await connectSession();
    onTestFinished(() => client.connection.close());
    client.setCodexResponse("thread/fork", async () => fork);
    const controller = new AbortController();
    client.setTurnStart(async () => {
        controller.abort();
        await client.request("session/list", {});
        return {turn: createTurn("inProgress", "child")};
    });
    const pending = client.request(method, params, controller.signal);
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(client.turnInterruptCalls()).toEqual([{threadId: "side", turnId: "child"}]));
    client.emit({method: "turn/completed", params: {threadId: "side", turn: createTurn("interrupted", "child")}});
    await rejected;
    await vi.waitFor(() => expect(client.backend).toHaveBeenCalledWith("thread/unsubscribe", {threadId: "side"}));
});

it("shows usage for a bare /btw without forking", async () => {
    const client = await connectSession(1);
    onTestFinished(() => client.connection.close());
    await client.sendPrompt([{type: "text", text: "/btw"}]);
    expect(JSON.stringify(client.scopedUpdates)).toContain("requires question");
    expect(client.backend).not.toHaveBeenCalledWith("thread/fork", expect.anything());
});

it("unsubscribes after a failed side turn", async () => {
    const client = await connectSession();
    onTestFinished(() => client.connection.close());
    client.setCodexResponse("thread/fork", async () => fork);
    client.setTurnStart(async () => {
        client.emit({method: "turn/completed", params: {threadId: "side", turn: createTurn("failed")}});
        return {turn: createTurn("inProgress")};
    });
    await expect(client.request(method, params)).rejects.toThrow(/without an answer/);
    expect(client.backend).toHaveBeenCalledWith("thread/unsubscribe", {threadId: "side"});
});

it("does not fork an ephemeral source", async () => {
    const client = await connectSession(2, {newSessionMeta: {codex: {ephemeral: true}}});
    onTestFinished(() => client.connection.close());
    await expect(client.request(method, params)).rejects.toThrow(/persistent root/);
    expect(client.backend).not.toHaveBeenCalledWith("thread/fork", expect.anything());
});
