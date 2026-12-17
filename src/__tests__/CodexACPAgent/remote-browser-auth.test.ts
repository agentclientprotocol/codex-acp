import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {RequestError, type ClientCapabilities} from "@agentclientprotocol/sdk/unstable";
import open from "open";
import {browserLoginPorts} from "../../CodexAccountLogin";
import {getCodexAuthMethods} from "../../CodexAuthMethod";
import {connectSession, type PromptSession} from "./v2-prompt-harness";

vi.mock("open", () => ({default: vi.fn().mockResolvedValue(undefined)}));

const capabilities = {
    elicitation: {url: {}},
    _meta: {"user-colocated": false, "loopback-ports": true},
};

function authorizationUrl(callback = "http://127.0.0.1:1455/auth/callback"): string {
    const url = new URL("https://auth.example.com/oauth/authorize");
    url.searchParams.set("redirect_uri", callback);
    url.searchParams.set("state", "test-state");
    return url.toString();
}

function complete(h: PromptSession, loginId = "login-1") {
    h.emit({method: "account/login/completed", params: {
        loginId, success: true, error: null, onboardingEntrypoint: null,
    }});
}

function elicitations(h: PromptSession) {
    return h.transcript.flatMap(entry => {
        if (!("elicitationRequest" in entry)) return [];
        const request = entry.elicitationRequest;
        if (request.mode !== "url" || !("requestId" in request)) throw new Error("Expected a request-scoped URL elicitation");
        return [request];
    });
}

beforeEach(() => vi.mocked(open).mockClear());
afterEach(() => vi.unstubAllEnvs());

describe("Remote browser authentication capabilities", () => {
    it.each([
        [capabilities, true],
        [undefined, false],
        [{_meta: null}, false],
        [{...capabilities, elicitation: {form: {}}}, false],
        [{...capabilities, _meta: {"loopback-ports": true}}, false],
        [{...capabilities, _meta: {"user-colocated": true, "loopback-ports": true}}, false],
        [{...capabilities, _meta: {"user-colocated": false}}, false],
        [{...capabilities, _meta: {"user-colocated": false, "loopback-ports": false}}, false],
        [{...capabilities, _meta: {"user-colocated": "false", "loopback-ports": true}}, false],
        [{...capabilities, _meta: {"user-colocated": false, "loopback-ports": "true"}}, false],
    ] satisfies Array<[ClientCapabilities | undefined, boolean]>)
    ("with NO_BROWSER, advertises browser login for %j: %s", (client, offered) => {
        const ids = getCodexAuthMethods(client, {NO_BROWSER: "1"}).map(method => method.id);
        expect(ids.includes("chat-gpt")).toBe(offered);
    });
});

describe("Codex browser callback ports", () => {
    it.each([
        "http://localhost:1455/auth/callback",
        "http://0.0.0.0:1455/auth/callback",
        "http://127.0.0.2:1455/auth/callback",
        "http://127.1:1455/auth/callback",
        "http://2130706433:1455/auth/callback",
        "http://[::]:1455/auth/callback",
        "http://example.com:1455/auth/callback",
        "https://127.0.0.1:1455/auth/callback",
        "http://user@127.0.0.1:1455/auth/callback",
        "http://127.0.0.1:0/auth/callback",
        "http://127.0.0.1:65536/auth/callback",
        "http://127.0.0.1/auth/callback",
    ])("rejects an unsupported callback: %s", callback => {
        expect(() => browserLoginPorts(authorizationUrl(callback))).toThrow("unsupported browser callback URL");
    });

    it.each([
        "not a URL",
        "https://auth.example.com/oauth/authorize",
        `${authorizationUrl()}&redirect_uri=http://127.0.0.1:1457/auth/callback`,
    ])("rejects an invalid or ambiguous authorization URL", url => {
        expect(() => browserLoginPorts(url)).toThrow(RequestError);
    });
});

describe.each([1, 2] as const)("ACP v%s remote browser authentication", version => {
    const method = version === 1 ? "authenticate" : "auth/login";

    async function setup(options: {
        callback?: string;
        clientCapabilities?: Pick<ClientCapabilities, "elicitation" | "_meta">;
        onElicitation?: NonNullable<Parameters<typeof connectSession>[1]>["onElicitation"];
    } = {}) {
        const clientCapabilities = options.clientCapabilities ?? capabilities;
        const ui = vi.fn(options.onElicitation ?? (async () => ({action: "accept" as const})));
        const h = await connectSession(version, {
            clientCapabilities, v1ClientCapabilities: clientCapabilities, openSession: false, onElicitation: ui,
        });
        let starts = 0;
        const start = vi.fn(async () => ({
            type: "chatgpt", loginId: `login-${++starts}`, authUrl: authorizationUrl(options.callback),
        }));
        const cancel = vi.fn(async () => ({status: "canceled"}));
        h.setCodexResponse("account/login/start", start);
        h.setCodexResponse("account/login/cancel", cancel);
        return {h, ui, start, cancel};
    }

    it.each([
        ["http://127.0.0.1:1455/auth/callback", 1455],
        ["http://127.0.0.1:1457/another-callback", 1457],
        ["http://[::1]:53682/auth/callback", 53682],
    ] as const)("delegates %s and waits for authentication after acceptance", async (callback, port) => {
        vi.stubEnv("NO_BROWSER", "1");
        const {h, ui, start, cancel} = await setup({callback});
        let finished = false;
        const login = h.request(method, {methodId: "chat-gpt"}).then(result => { finished = true; return result; });
        await vi.waitFor(() => expect(ui).toHaveBeenCalledOnce());
        const request = elicitations(h)[0]!;
        expect(request).toMatchObject({
            mode: "url", url: authorizationUrl(callback),
            _meta: {"loopback-ports": [port]},
            message: "Sign in to ChatGPT in your browser.",
        });
        expect(request.requestId).toBeDefined();
        expect(request.elicitationId).toBeTypeOf("string");
        expect(start).toHaveBeenCalledWith({type: "chatgpt"});
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(finished).toBe(false);
        expect(open).not.toHaveBeenCalled();
        complete(h);
        await expect(login).resolves.toEqual({});
        expect(cancel).not.toHaveBeenCalled();
        const completion = h.wireMessages.findIndex(frame => "method" in frame && frame.method === "elicitation/complete");
        const response = h.wireMessages.findIndex(frame => "result" in frame && frame.id === request.requestId);
        expect(completion).toBeGreaterThanOrEqual(0);
        expect(response).toBeGreaterThan(completion);
        expect(h.transcript).toContainEqual({elicitationComplete: {elicitationId: request.elicitationId}});
    });

    it.each(["decline", "cancel", "forwarding-error"] as const)("ends the native login after %s", async action => {
        const {h, cancel} = await setup({onElicitation: async () => {
            if (action === "forwarding-error") throw RequestError.internalError(undefined, "Cannot forward local port 1455: port already in use.");
            return action === "decline" ? {action: "decline"} : {action: "cancel"};
        }});
        await expect(h.request(method, {methodId: "chat-gpt"})).rejects.toMatchObject({
            code: action === "forwarding-error" ? -32603 : -32000,
            ...(action === "forwarding-error" && {message: expect.stringContaining("Cannot forward local port 1455: port already in use.")}),
        });
        expect(cancel).toHaveBeenCalledWith({loginId: "login-1"});
        expect(open).not.toHaveBeenCalled();
    });

    it("cancels the native login when its callback cannot satisfy the contract", async () => {
        const {h, cancel, ui} = await setup({callback: "http://localhost:1455/auth/callback"});
        await expect(h.request(method, {methodId: "chat-gpt"})).rejects.toMatchObject({code: -32603});
        expect(cancel).toHaveBeenCalledWith({loginId: "login-1"});
        expect(ui).not.toHaveBeenCalled();
        expect(open).not.toHaveBeenCalled();
    });

    it.each(["pending", "accepted"] as const)("cancels a %s browser interaction and permits a fresh retry", async state => {
        const signals: AbortSignal[] = [];
        const {h, ui, cancel} = await setup({onElicitation: async (_request, signal) => {
            signals.push(signal);
            if (state === "accepted" || signals.length > 1) return {action: "accept"};
            return new Promise(resolve => signal.addEventListener("abort", () => resolve({action: "cancel"}), {once: true}));
        }});
        const controller = new AbortController();
        const login = h.request(method, {methodId: "chat-gpt"}, controller.signal);
        void login.catch(() => {});
        await vi.waitFor(() => expect(ui).toHaveBeenCalledOnce());
        await new Promise<void>(resolve => setImmediate(resolve));
        controller.abort();
        await expect(login).rejects.toMatchObject({code: -32800});
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith({loginId: "login-1"}));
        if (state === "pending") await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true));
        let finished = false;
        const retry = h.request(method, {methodId: "chat-gpt"}).then(result => { finished = true; return result; });
        await vi.waitFor(() => expect(ui).toHaveBeenCalledTimes(2));
        const [first, second] = elicitations(h);
        expect(second!.requestId).not.toEqual(first!.requestId);
        expect(second!.elicitationId).not.toEqual(first!.elicitationId);
        complete(h, "login-1");
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(finished).toBe(false);
        complete(h, "login-2");
        await expect(retry).resolves.toEqual({});
    });

    it("retains local browser opening without the remote capabilities", async () => {
        const {h, ui} = await setup({clientCapabilities: {elicitation: {url: {}}}});
        const login = h.request(method, {methodId: "chat-gpt"});
        await vi.waitFor(() => expect(open).toHaveBeenCalledWith(authorizationUrl()));
        expect(ui).not.toHaveBeenCalled();
        complete(h);
        await expect(login).resolves.toEqual({});
    });
});
