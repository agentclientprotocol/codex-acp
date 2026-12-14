import {describe, expect, it, vi} from "vitest";
import {TitleGenerator} from "../TitleGenerator";
import type {CodexAppServerClient} from "../CodexAppServerClient";
import type {ThreadStartParams} from "../app-server/v2";
import {deferred} from "./acp-test-utils";

function setup(config: ThreadStartParams["config"] = null) {
    const client = {
        threadStart: vi.fn().mockResolvedValue({thread: {id: "ephemeral"}}),
        runTurn: vi.fn().mockResolvedValue({turn: {status: "completed", items: [{type: "agentMessage", text: '{"title":"A short title"}'}]}}),
        threadUnsubscribe: vi.fn().mockResolvedValue({status: "unsubscribed"}),
        threadSetName: vi.fn(),
    };
    const fallback = vi.fn().mockResolvedValue(undefined);
    const generator = new TitleGenerator(
        client as unknown as CodexAppServerClient, "thread-id", "/test/cwd", () => "unset", fallback, undefined, () => config,
    );
    client.threadSetName.mockImplementation(async () => generator.observeRename());
    return {generator, client, fallback};
}

describe("TitleGenerator.waitForIdle", () => {
    it("returns immediately when nothing is generating", async () => {
        const {generator} = setup();
        await expect(generator.waitForIdle(50)).resolves.toBeUndefined();
    });

    it.each(["before", "after"])("settles when the rename echo arrives %s the write acknowledgement", async when => {
        const {generator, client} = setup();
        const ack = deferred<void>();
        client.threadSetName.mockImplementation(() => {
            if (when === "before") generator.observeRename();
            return ack.promise;
        });

        generator.onUserMessage("hello");
        const settled = vi.fn();
        const idle = generator.waitForIdle(1_000).then(settled);
        await vi.waitFor(() => expect(client.threadSetName).toHaveBeenCalled());
        expect(settled).not.toHaveBeenCalled();
        ack.resolve();
        if (when === "after") {
            await ack.promise;
            expect(settled).not.toHaveBeenCalled();
            generator.observeRename();
        }
        await idle;
        expect(generator.isGenerating).toBe(false);
    });

    it("gives up after the timeout rather than holding the caller open", async () => {
        const {generator, client} = setup();
        client.runTurn.mockReturnValue(new Promise(() => {}));
        generator.onUserMessage("hello");
        await expect(generator.waitForIdle(20)).resolves.toBeUndefined();
    });
});

describe("TitleGenerator fallback", () => {
    it("publishes the fallback once when the title thread cannot start", async () => {
        const {generator, client, fallback} = setup();
        client.threadStart.mockRejectedValue(new Error("no ephemeral threads"));
        generator.onUserMessage("hello");
        await generator.waitForIdle(1_000);
        generator.onUserMessage("second prompt");
        expect(fallback).toHaveBeenCalledExactlyOnceWith("hello");
        expect(client.threadUnsubscribe).not.toHaveBeenCalled();
    });

    it.each([
        {status: "failed", output: '{"title":"Partial title"}'},
        {status: "interrupted", output: '{"title":"Partial title"}'},
        {status: "completed", output: "invalid JSON"},
        {status: "completed", output: '{"title":null}'},
        {status: "completed", output: '{"title":"  "}'},
    ])("uses the prompt when a $status title turn returns $output", async ({status, output}) => {
        const {generator, client, fallback} = setup();
        client.runTurn.mockResolvedValue({turn: {status, items: [{type: "agentMessage", text: output}]}});
        generator.onUserMessage("first prompt");
        await generator.waitForIdle(1_000);
        expect(client.threadSetName).not.toHaveBeenCalled();
        expect(fallback).toHaveBeenCalledExactlyOnceWith("first prompt");
    });
});

describe("TitleGenerator prompt", () => {
    it("sends only the start of a long first message to the title model", async () => {
        const {generator, client} = setup();

        // The cut falls between the two halves of the emoji.
        generator.onUserMessage("  ");
        generator.onUserMessage(`${"a".repeat(3_999)}\u{1F600}${"b".repeat(200_000)}`);
        await generator.waitForIdle(1_000);

        const text: string = client.runTurn.mock.calls[0]![0].input[0].text;
        expect(text.endsWith(`User's first message:\n${"a".repeat(3_999)}`)).toBe(true);
    });
});

describe("TitleGenerator ephemeral thread", () => {
    it("releases the thread before renaming and still writes the title if release fails", async () => {
        const {generator, client} = setup();
        client.threadUnsubscribe.mockRejectedValue(new Error("not loaded"));
        generator.onUserMessage("hello");
        await generator.waitForIdle(1_000);

        expect(client.threadUnsubscribe).toHaveBeenCalledExactlyOnceWith({threadId: "ephemeral"});
        expect(client.threadUnsubscribe).toHaveBeenCalledBefore(client.threadSetName);
        expect(client.threadSetName).toHaveBeenCalledWith({threadId: "thread-id", name: "A short title"});
    });

    it("unsubscribes on the original connection when the title turn fails during a restart", async () => {
        const {generator, client} = setup();
        const replacement = vi.fn();
        client.runTurn.mockImplementation(async () => {
            generator.rebindAppServer({threadUnsubscribe: replacement} as unknown as CodexAppServerClient);
            throw new Error("app-server exited");
        });
        generator.onUserMessage("hello");
        await generator.waitForIdle(1_000);

        expect(client.threadUnsubscribe).toHaveBeenCalledWith({threadId: "ephemeral"});
        expect(replacement).not.toHaveBeenCalled();
    });
});

describe("TitleGenerator thread config", () => {
    it.each([
        ["the config it is given", {features: {unbounded_connection_retries: false}}, {config: {features: {unbounded_connection_retries: false}}}],
        ["no config without one", null, {}],
    ])("starts the title thread with %s", async (_name, config, expected) => {
        const {generator, client} = setup(config);
        generator.onUserMessage("hello");
        await generator.waitForIdle(1_000);

        expect(client.threadStart).toHaveBeenCalledWith({cwd: "/test/cwd", ephemeral: true, ...expected});
    });
});
