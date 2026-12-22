import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
    createCodexMockTestFixture,
    createTestModel,
    createTestSessionState,
    deferred,
    mockPromptTurn,
    type CodexMockTestFixture,
} from "../acp-test-utils";
import {OPENAI_PROVIDER_ID} from "../../CodexAcpClient";
import {NO_MODEL_PROVIDER_CODE} from "../../GatewayModelDiscovery";
import {MODEL_CONFIG_ID, REASONING_EFFORT_CONFIG_ID} from "../../ModelConfigOption";
import type {Model} from "../../app-server/v2";
import {readBundledModelCatalog} from "../../ModelCatalog";
import {GOAL_CONTROL_METHOD, SESSION_STEERING_METHOD} from "../../AcpExtensions";
import {
    connectSession,
    agentMessageDelta,
    createThreadGoal,
    cwd,
    itemCompleted,
    itemStarted,
    sessionId,
    settle,
    turnStarted,
    userMessageItem,
    type PromptSession,
} from "./v2-prompt-harness";

vi.mock("../../ModelCatalog", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../ModelCatalog")>(),
    // These tests read the models of the picker, not the catalog of the app-server.
    readBundledModelCatalog: vi.fn(async () => ({models: []})),
}));

const GATEWAY = {
    providerId: OPENAI_PROVIDER_ID,
    apiType: "openai",
    baseUrl: "https://gateway.example/v1/",
    headers: {Authorization: "Bearer secret"},
} as const;

const highEffort = {reasoningEffort: "high", description: "Thorough"} as const;

function codexModels(): Model[] {
    return [
        createTestModel({id: "gpt-5.5", isDefault: true, supportedReasoningEfforts: [highEffort], defaultReasoningEffort: "high"}),
        createTestModel({id: "gpt-5.4", isDefault: false}),
        createTestModel({id: "mini", model: "gpt-5.4-mini", isDefault: false}),
        createTestModel({id: "gpt-5.3-codex", isDefault: false}),
    ];
}

function listing(ids: string[]): Response {
    return Response.json({object: "list", data: ids.map(id => ({id, object: "model"}))});
}

function modelListListing(
    revision: number,
    entries: Array<{id: string, x_air: Record<string, unknown>, [field: string]: unknown}>,
    bodyXAir: unknown = {v: 1},
): Response {
    return Response.json(
        {object: "list", data: entries.map(entry => ({object: "model", ...entry})), x_air: bodyXAir},
        {headers: {"X-Air-Model-List-Revision": String(revision)}},
    );
}

function xAir(key: string, behavesAs?: string): Record<string, unknown> {
    return {v: 1, key, ...(behavesAs === undefined ? {} : {behavesAs})};
}

function withRevision(revision: number) {
    return {...GATEWAY, _meta: {jetbrains: {air: {modelList: {revision}}}}};
}

const AIR_CLIENT = {_meta: {jetbrains: {air: {version: 1, capabilities: ["agentFileChangeReport"]}}}};

const NO_MODEL_REFUSAL = {
    code: NO_MODEL_PROVIDER_CODE,
    message: "The selected provider offers no compatible Codex models. Choose a different provider and try again.",
    data: {providerId: OPENAI_PROVIDER_ID},
};

function createFixture(
    models: Model[] = codexModels(),
    restartCodexClient?: Parameters<typeof createCodexMockTestFixture>[0],
): CodexMockTestFixture {
    const fixture = createCodexMockTestFixture(restartCodexClient);
    const appServer = fixture.getCodexAppServerClient();
    vi.spyOn(appServer, "listModels").mockResolvedValue({data: models, nextCursor: null});
    vi.spyOn(fixture.getCodexAcpClient(), "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(fixture.getCodexAcpClient(), "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    return fixture;
}

async function openSession(fixture: CodexMockTestFixture, threadModel: string, threadId = "thread-id") {
    vi.spyOn(fixture.getCodexAppServerClient(), "threadStart").mockResolvedValue({
        thread: {id: threadId},
        model: threadModel,
        modelProvider: "custom-gateway",
        reasoningEffort: "high",
        serviceTier: null,
    } as never);
    return await fixture.getCodexAcpAgent().newSession({cwd: "/workspace", mcpServers: []});
}

function modelOptionValues(response: Awaited<ReturnType<typeof openSession>>): string[] {
    const option = response.configOptions?.find(o => o.id === MODEL_CONFIG_ID);
    return (option as {options: Array<{value: string}>}).options.map(o => o.value);
}

describe("Gateway model discovery (providers/set)", () => {
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("lists the gateway models with the headers Codex sends", async () => {
        fetchMock.mockResolvedValue(listing(["gpt-5.4"]));
        const fixture = createFixture();

        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        expect(fetchMock).toHaveBeenCalledOnce();
        expect(fetchMock).toHaveBeenCalledWith("https://gateway.example/v1/models", {
            method: "GET",
            headers: {
                "X-Client-Feature-ID": "codex",
                "Authorization": "Bearer secret",
                "Accept": "application/json",
            },
            signal: expect.any(AbortSignal),
        });
    });

    it.each([
        ["a listing with x_air of version 2", modelListListing(1, [
            {id: "unknown-model", x_air: {v: 2, key: "unknown", rank: 0}},
            {id: "GPT-5.4-2026-03-05", x_air: {v: 2, key: "gpt-5.4", rank: 1, behavesAs: "gpt-5.4"}},
            {id: "gpt-5.4-mini-20260305", x_air: {v: 2, key: "mini", rank: 2, behavesAs: "gpt-5.4-mini"}},
        ], {v: 2, ifUnknown: "show"})],
        ["a listing with x_air on the entries only", Response.json({object: "list", data: [
            {id: "unknown-model", object: "model", x_air: xAir("unknown")},
            {id: "GPT-5.4-2026-03-05", object: "model", x_air: xAir("gpt-5.4", "gpt-5.4")},
            {id: "gpt-5.4-mini-20260305", object: "model", x_air: xAir("mini", "gpt-5.4-mini")},
        ]}, {headers: {"X-Air-Model-List-Revision": "1"}})],
    ])("narrows the models for AIR, for %s, as without a model list", async (_name, answer) => {
        fetchMock.mockResolvedValue(answer);
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().initialize({protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: AIR_CLIENT});
        await fixture.getCodexAcpAgent().setProvider(withRevision(1));

        const models = await fixture.getCodexAcpClient().fetchAvailableModels();

        await expect(JSON.stringify(models, null, 2)).toMatchFileSnapshot("data/gateway-model-discovery-narrowed.json");
    });

    it("offers the models of the model list to AIR, and a new session starts on the first one", async () => {
        fetchMock.mockResolvedValue(modelListListing(3, [
            {
                id: "anthropic/claude-opus-5-5",
                name: "Opus 5.5",
                reasoning: {supported_efforts: ["high", "max"], default_effort: "max"},
                x_air: xAir("opus", "gpt-5.5"),
            },
            {id: "openai/gpt-5.4", name: "gpt-5.4", x_air: xAir("gpt-5.4", "gpt-5.4")},
            {id: "mistral/devstral-3", name: "Devstral 3", x_air: xAir("devstral")},
        ]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: AIR_CLIENT});
        await agent.setProvider(withRevision(3));

        const response = await openSession(fixture, "gpt-5.4");

        expect(modelOptionValues(response)).toEqual(["anthropic/claude-opus-5-5", "openai/gpt-5.4", "mistral/devstral-3"]);
        expect(agent.getSessionState(response.sessionId).currentModelId).toBe("anthropic/claude-opus-5-5[high]");
        const v2 = (agent as unknown as {createSessionSetupResponseV2: (state: unknown) => unknown})
            .createSessionSetupResponseV2(agent.getSessionState(response.sessionId));
        await expect(`${JSON.stringify({v1: {models: response.models, configOptions: response.configOptions}, v2}, null, 2)}\n`)
            .toMatchFileSnapshot("data/gateway-model-list-session.json");
        // A thread model that the model list offers only under another upstream id takes the first model of the model list.
        expect(fixture.getCodexAcpClient().createModelId(await fixture.getCodexAcpClient().fetchAvailableModels(), "gpt-5.4", "medium")
            .toString()).toBe("anthropic/claude-opus-5-5[high]");

        const turnStart = mockPromptTurn(fixture, response.sessionId);
        await agent.prompt({sessionId: response.sessionId, prompt: [{type: "text", text: "hi"}]});
        expect(turnStart).toHaveBeenCalledWith(expect.objectContaining({model: "anthropic/claude-opus-5-5", effort: "high"}));

        // A new session starts on the first model also when the thread model is another listed one.
        const listedThread = await openSession(fixture, "openai/gpt-5.4", "thread-2");
        expect(agent.getSessionState(listedThread.sessionId).currentModelId).toBe("anthropic/claude-opus-5-5[high]");

        // ACP v1 offers a model without efforts with the effort `medium`, and picking it takes the model.
        await agent.unstable_setSessionModel({sessionId: response.sessionId, modelId: "mistral/devstral-3[medium]"});
        expect(agent.getSessionState(response.sessionId).currentModelId).toBe("mistral/devstral-3[medium]");
    });

    it("gives a session the default effort when a new model list revision drops its effort", async () => {
        const devstral = (revision: number, efforts: string[]) => modelListListing(revision, [
            {id: "mistral/devstral-3", reasoning: {supported_efforts: efforts}, x_air: xAir("devstral")},
        ]);
        fetchMock.mockResolvedValueOnce(devstral(1, ["high", "max"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: AIR_CLIENT});
        await agent.setProvider(withRevision(1));
        const {sessionId} = await openSession(fixture, "mistral/devstral-3");
        await agent.setSessionConfigOption({sessionId, configId: REASONING_EFFORT_CONFIG_ID, value: "max"});
        expect(agent.getSessionState(sessionId).currentModelId).toBe("mistral/devstral-3[max]");

        fetchMock.mockResolvedValueOnce(devstral(2, ["low", "high"]));
        await agent.setProvider(withRevision(2));

        expect(agent.getSessionState(sessionId).currentModelId).toBe("mistral/devstral-3[low]");
    });

    it.each<[string, Record<string, unknown>, string[]]>([
        ["sorts them by model/list", {v: 1, onlyCompatible: true},
            ["vendor/opus", "openai/gpt-5.4", "openai/gpt-5.4-mini"]],
        ["keeps the listing order with keepOrder", {v: 1, onlyCompatible: true, keepOrder: true},
            ["openai/gpt-5.4-mini", "openai/gpt-5.4", "vendor/opus"]],
    ])("offers only the models that Codex knows with onlyCompatible, and %s", async (_name, bodyXAir, values) => {
        fetchMock.mockResolvedValue(modelListListing(3, [
            {id: "openai/gpt-5.4-mini", x_air: xAir("mini")},
            {id: "x-ai/grok-5", x_air: xAir("grok", "claude-opus-5-5")},
            {id: "openai/gpt-5.4", x_air: xAir("gpt-5.4")},
            {id: "vendor/opus", x_air: xAir("opus", "gpt-5.5")},
        ], bodyXAir));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: AIR_CLIENT});
        await agent.setProvider(withRevision(3));

        const response = await openSession(fixture, "gpt-5.5");

        expect(modelOptionValues(response)).toEqual(values);
        expect(agent.getSessionState(response.sessionId).currentModelId).toMatch(new RegExp(`^${values[0]}\\[`));
    });

    it("gives each session the models of a new model list order in place, and restarts the child once for a new unknown model", async () => {
        vi.mocked(readBundledModelCatalog).mockResolvedValue({
            models: [{slug: "gpt-5.5", visibility: "list", priority: 1, base_instructions: "instructions", context_window: 272_000}],
        });
        onTestFinished(() => void vi.mocked(readBundledModelCatalog).mockResolvedValue({models: []}));
        const replacement = createFixture();
        vi.spyOn(replacement.getCodexAppServerClient(), "threadResume").mockImplementation(async params => ({
            thread: {id: params.threadId},
            model: "openai/gpt-5.5",
            modelProvider: "custom-gateway",
            reasoningEffort: "high",
            serviceTier: null,
        }) as never);
        vi.spyOn(replacement.getCodexAcpClient(), "initialize").mockResolvedValue();
        const restart = vi.fn().mockResolvedValue(replacement.getCodexAcpClient());
        const modelList = (revision: number, ...ids: string[]) => modelListListing(revision, ids.map(id => ({
            id, x_air: xAir(id, id === "openai/gpt-5.5" ? "gpt-5.5" : undefined),
        })));
        fetchMock.mockResolvedValueOnce(modelList(1, "openai/gpt-5.5", "mistral/devstral-3"));
        const fixture = createFixture(codexModels(), restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: AIR_CLIENT});
        await agent.setProvider(withRevision(1));
        const sessions = [await openSession(fixture, "gpt-5.5", "thread-1"), await openSession(fixture, "gpt-5.5", "thread-2")];
        expect(sessions.map(modelOptionValues)).toEqual([
            ["openai/gpt-5.5", "mistral/devstral-3"],
            ["openai/gpt-5.5", "mistral/devstral-3"],
        ]);
        const modelUpdates = () => fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0] as acp.SessionNotification)
            .filter(notification => notification.update.sessionUpdate === "config_option_update")
            .map(notification => {
                const update = notification.update as {configOptions: acp.SessionConfigOption[]};
                const option = update.configOptions.find(o => o.id === MODEL_CONFIG_ID) as
                    {currentValue: string, options: Array<{value: string}>};
                return {sessionId: notification.sessionId, currentValue: option.currentValue, values: option.options.map(o => o.value)};
            });
        fixture.clearAcpConnectionDump();

        fetchMock.mockResolvedValueOnce(modelList(2, "mistral/devstral-3", "openai/gpt-5.5"));
        await agent.setProvider(withRevision(2));

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(restart).not.toHaveBeenCalled();
        await expect(`${JSON.stringify(modelUpdates(), null, 2)}
`).toMatchFileSnapshot("data/gateway-model-list-reorder.json");

        fetchMock.mockResolvedValueOnce(modelList(3, "mistral/devstral-3", "openai/gpt-5.5", "x-ai/grok-5"));
        await agent.setProvider(withRevision(3));

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(restart).toHaveBeenCalledOnce();
        expect(replacement.getCodexAppServerClient().threadResume).toHaveBeenCalledTimes(2);
    });

    it("gives a session that is being opened the models of a new model list revision", async () => {
        const modelList = (revision: number, ...ids: string[]) =>
            modelListListing(revision, ids.map(id => ({id, x_air: xAir(id)})));
        fetchMock.mockResolvedValueOnce(modelList(1, "gpt-5.5", "gpt-5.4"));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: AIR_CLIENT});
        await agent.setProvider(withRevision(1));
        // The open has read the models of revision 1 and waits for the account.
        const account = deferred<{account: null, userId: null, requiresOpenaiAuth: boolean}>();
        const getAccount = vi.spyOn(fixture.getCodexAcpClient(), "getAccount").mockReturnValueOnce(account.promise);
        const opening = openSession(fixture, "gpt-5.5");
        await vi.waitFor(() => expect(getAccount).toHaveBeenCalled());

        fetchMock.mockResolvedValueOnce(modelList(2, "gpt-5.4"));
        await agent.setProvider(withRevision(2));
        account.resolve({account: null, userId: null, requiresOpenaiAuth: false});
        const response = await opening;

        expect(modelOptionValues(response)).toEqual(["gpt-5.4"]);
        expect(agent.getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");
    });

    it("narrows the models to the listed ones, ignoring case and date suffixes, with one default", async () => {
        fetchMock.mockResolvedValue(listing(["GPT-5.4-2026-03-05", "gpt-5.4-mini-20260305", "unknown-model"]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const models = await fixture.getCodexAcpClient().fetchAvailableModels();

        expect(models.map(m => [m.id, m.isDefault])).toEqual([["gpt-5.4", true], ["mini", false]]);
        await expect(JSON.stringify(models, null, 2)).toMatchFileSnapshot("data/gateway-model-discovery-narrowed.json");
    });

    it.each([
        ["plain ids", ["gpt-5.4", "gpt-5.4-mini"]],
        ["vendor-prefixed ids (OpenRouter)", ["openai/gpt-5.4", "openai/gpt-5.3-codex:batch", "openai/gpt-5.4-mini", "google/gemini-4-argon"]],
    ])("reports the narrowed models in a new session for a listing with %s", async (_name, ids) => {
        fetchMock.mockResolvedValue(listing(ids));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const response = await openSession(fixture, "gpt-5.4");

        expect(modelOptionValues(response)).toEqual(["gpt-5.4", "mini"]);
        expect(fixture.getCodexAcpAgent().getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");
    });

    it("replaces a thread model the gateway does not list with the narrowed default, also on turn/start", async () => {
        fetchMock.mockResolvedValue(listing(["gpt-5.4", "gpt-5.4-mini"]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const response = await openSession(fixture, "gpt-5.5");

        const option = response.configOptions?.find(o => o.id === MODEL_CONFIG_ID);
        expect(option?.currentValue).toBe("gpt-5.4");
        expect(modelOptionValues(response)).toEqual(["gpt-5.4", "mini"]);
        // gpt-5.4 does not support the thread's `high` effort, so it takes its own default.
        expect(fixture.getCodexAcpAgent().getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");

        const turnStart = mockPromptTurn(fixture, response.sessionId);
        await fixture.getCodexAcpAgent().prompt({sessionId: response.sessionId, prompt: [{type: "text", text: "hi"}]});
        expect(turnStart).toHaveBeenCalledWith(expect.objectContaining({model: "gpt-5.4", effort: "medium"}));
    });

    it("keeps a thread model that the gateway lists but Codex does not know", async () => {
        fetchMock.mockResolvedValue(listing(["gpt-5.4", "gpt-6.1-sol"]));
        const fixture = createFixture();
        await fixture.getCodexAcpAgent().setProvider(GATEWAY);

        const response = await openSession(fixture, "gpt-6.1-sol");

        expect(response.configOptions?.find(o => o.id === MODEL_CONFIG_ID)?.currentValue).toBe("gpt-6.1-sol");
        expect(modelOptionValues(response)).toEqual(["gpt-6.1-sol", "gpt-5.4"]);
        expect(fixture.getCodexAcpAgent().getSessionState(response.sessionId).currentModelId).toBe("gpt-6.1-sol[high]");
    });

    it.each([
        ["a 5xx status", () => new Response("unavailable", {status: 503}), "Model listing GET /v1/models returned 503: unavailable"],
        ["a malformed body", () => Response.json({models: ["gpt-5.4"]}), "Model listing GET /v1/models returned a malformed body"],
        ["a network error", () => { throw new TypeError("fetch failed"); }, "Model listing GET /v1/models failed: fetch failed"],
    ])("fails providers/set and keeps the current routing after %s", async (_name, answer, reason) => {
        fetchMock.mockImplementation(async () => answer());
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        await expect(agent.setProvider(GATEWAY)).rejects.toMatchObject({
            code: -32603,
            message: expect.stringContaining(reason),
        });

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).not.toBe(GATEWAY.baseUrl);
        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("fails providers/set without the value of an invalid header", async () => {
        const fixture = createFixture();

        const error = await fixture.getCodexAcpAgent().setProvider({...GATEWAY, headers: {Authorization: "Bearer secret\nx"}})
            .then(() => null, (e: acp.RequestError) => e);

        expect(error?.code).toBe(-32603);
        expect(error?.message).toContain('Model listing GET /v1/models failed: the header "Authorization" is invalid');
        expect(error?.message).not.toContain("secret");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails providers/set without the credentials of a base URL that carries them", async () => {
        const fixture = createFixture();

        const error = await fixture.getCodexAcpAgent().setProvider({...GATEWAY, baseUrl: "https://user:pw@gateway.example/v1"})
            .then(() => null, (e: acp.RequestError) => e);

        expect(error?.code).toBe(-32603);
        expect(error?.message).toContain("Model listing GET /v1/models failed: the base URL carries credentials");
        expect(error?.message).not.toContain("user:pw");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("drops a listing that a providers/disable overtook", async () => {
        const listed = deferred<Response>();
        fetchMock.mockReturnValue(listed.promise);
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        const set = agent.setProvider(GATEWAY);
        await agent.disableProvider({providerId: OPENAI_PROVIDER_ID});
        listed.resolve(listing(["gpt-5.4"]));
        await set;

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe("https://api.openai.com/v1");
        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("drops a listing that a newer providers/set overtook", async () => {
        const firstListed = deferred<Response>();
        fetchMock.mockReturnValueOnce(firstListed.promise).mockResolvedValueOnce(listing(["gpt-5.3-codex"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        const first = agent.setProvider(GATEWAY);
        await agent.setProvider({...GATEWAY, baseUrl: "https://other.example/v1"});
        firstListed.resolve(listing(["gpt-5.4"]));
        await first;

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe("https://other.example/v1");
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map(m => m.id)).toEqual(["gpt-5.3-codex"]);
    });

    it("applies a listing that a newer providers/set failing overtook", async () => {
        const firstListed = deferred<Response>();
        fetchMock.mockReturnValueOnce(firstListed.promise).mockResolvedValueOnce(new Response("unavailable", {status: 503}));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        const first = agent.setProvider(GATEWAY);
        await expect(agent.setProvider({...GATEWAY, baseUrl: "https://other.example/v1"})).rejects.toThrow();
        await expect(agent.setProvider({...GATEWAY, baseUrl: "localhost:8080/v1"})).rejects.toMatchObject({code: -32602});
        firstListed.resolve(listing(["gpt-5.4"]));
        await first;

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe(GATEWAY.baseUrl);
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map(m => m.id)).toEqual(["gpt-5.4"]);
    });

    it.each(["localhost:8080/v1", "file:///tmp/models", "ws://gateway.example/v1"])(
        "rejects the non-http base URL %s with invalid_params",
        async (baseUrl) => {
            const fixture = createFixture();

            await expect(fixture.getCodexAcpAgent().setProvider({...GATEWAY, baseUrl})).rejects.toMatchObject({code: -32602});
            expect(fetchMock).not.toHaveBeenCalled();
        },
    );

    it("keeps the previous gateway when setting another one fails to list", async () => {
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        fetchMock.mockResolvedValueOnce(listing(["gpt-5.4"]));
        await agent.setProvider(GATEWAY);
        fetchMock.mockResolvedValueOnce(new Response("unavailable", {status: 503}));

        await expect(agent.setProvider({...GATEWAY, baseUrl: "https://other.example/v1"})).rejects.toThrow();

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe(GATEWAY.baseUrl);
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map(m => m.id)).toEqual(["gpt-5.4"]);
    });

    // Without the refusal, Codex would run a model that the provider does not list.
    describe.each([1, 2] as const)("over ACP v%s, when the gateway lists none of the Codex models", (protocolVersion) => {
        const requests: Array<[string, Record<string, unknown>]> = [
            ["session/new", {cwd}],
            ...(protocolVersion === 1 ? [["session/load", {sessionId, cwd}] as [string, Record<string, unknown>]] : []),
            ["session/resume", {sessionId, cwd}],
            ["session/fork", {sessionId, cwd}],
            ["session/options", {cwd}],
        ];

        const listings = [
            {name: "a listing without Codex models", respond: () => listing(["deepseek/deepseek-v4.1-flash"]), provider: GATEWAY},
            {name: "an empty model list", respond: () => modelListListing(3, []), provider: withRevision(3)},
        ];
        const cases = listings.flatMap(source => requests.map(([method, params]) => ({...source, method, params})));

        it.each(cases)("refuses $method before Codex opens a thread: $name", async ({respond, provider, method, params}) => {
            fetchMock.mockImplementation(async () => respond());
            const session = await connectSession(protocolVersion, {
                openSession: false,
                clientCapabilities: AIR_CLIENT,
                v1ClientCapabilities: AIR_CLIENT,
            });
            onTestFinished(() => session.connection.close());
            await session.agent.setProvider(provider);

            const sent = protocolVersion === 1 && method !== "session/options" ? {...params, mcpServers: []} : params;
            await expect(session.request(method, sent)).rejects.toMatchObject(NO_MODEL_REFUSAL);
            const codexMethods = session.backend.mock.calls.map(([codexMethod]: [string]) => codexMethod);
            expect(codexMethods).toContain("model/list");
            expect(codexMethods.filter((codexMethod: string) => codexMethod.startsWith("thread/"))).toEqual([]);
        });
    });

    describe.each([1, 2] as const)("over ACP v%s, when a session is closed during the model check", (protocolVersion) => {
        const opens = protocolVersion === 1
            ? [{method: "session/resume"}, {method: "session/load"}]
            : [{method: "session/resume"}, {method: "session/resume", replayFrom: {type: "start"}}];
        const cases = opens.flatMap(request => [{...request, open: false}, {...request, open: true}]);

        it.each(cases)("refuses $method, session already open: $open, replayFrom: $replayFrom", async ({method, open, replayFrom}) => {
            fetchMock.mockResolvedValue(listing(["gpt-5.5"]));
            const session = await connectSession(protocolVersion, {openSession: false});
            onTestFinished(() => session.connection.close());
            await session.agent.setProvider(GATEWAY);
            session.setCodexResponse("model/list", async () => ({data: codexModels(), nextCursor: null}));
            if (open) await session.request("session/new", protocolVersion === 1 ? {cwd, mcpServers: []} : {cwd});
            session.backend.mockClear();
            const models = deferred<unknown>();
            const listModels = vi.fn(() => models.promise);
            session.setCodexResponse("model/list", listModels);

            const opening = session.request(method, protocolVersion === 1 ? {sessionId, cwd, mcpServers: []} : {sessionId, cwd, replayFrom});
            const refused = expect(opening).rejects.toMatchObject({code: -32600});
            await vi.waitFor(() => expect(listModels).toHaveBeenCalled());
            await session.request("session/close", {sessionId});
            models.resolve({data: codexModels(), nextCursor: null});

            await refused;
            expect(session.backend).not.toHaveBeenCalledWith("thread/resume", expect.anything());
            expect(() => session.agent.getSessionState(sessionId)).toThrow();
        });
    });

    describe.each([1, 2] as const)("over ACP v%s, when an update in place leaves an open session without models", (protocolVersion) => {
        const modelList = (revision: number, ...ids: string[]) =>
            modelListListing(revision, ids.map(id => ({id, x_air: xAir(id)})));

        async function sessionWithoutModels(beforeUpdate?: (session: PromptSession) => Promise<void>) {
            fetchMock.mockResolvedValueOnce(modelList(1, "gpt-test")).mockResolvedValueOnce(modelList(2));
            const session = await connectSession(protocolVersion, {
                openSession: false,
                clientCapabilities: AIR_CLIENT,
                v1ClientCapabilities: AIR_CLIENT,
            });
            onTestFinished(() => session.connection.close());
            await session.agent.setProvider(withRevision(1));
            await session.request("session/new", protocolVersion === 1 ? {cwd, mcpServers: []} : {cwd});
            await beforeUpdate?.(session);
            session.backend.mockClear();
            const restart = vi.spyOn(session.agent as any, "restartCodexClient");
            await session.agent.setProvider(withRevision(2));
            expect(session.agent.getSessionState(sessionId).availableModels).toEqual([]);
            expect(restart).not.toHaveBeenCalled();
            expect(session.backend).not.toHaveBeenCalledWith("thread/unsubscribe", expect.anything());
            return session;
        }

        const hi = [{type: "text" as const, text: "hi"}];

        it.each(["hi", "/status", "/goal resume"])("refuses the prompt %s", async (text) => {
            const session = await sessionWithoutModels();

            await expect(session.sendPrompt([{type: "text", text}])).rejects.toMatchObject(NO_MODEL_REFUSAL);

            expect(session.turnStartParams).toEqual([]);
        });

        // The prompt would join the turn, or start a new one on a model that the provider does not list when the turn has just ended.
        it("refuses a prompt during a turn that Codex started itself, and still steers that turn", async () => {
            const session = await sessionWithoutModels();
            session.emit(turnStarted("goal-turn"));
            await settle();

            await expect(session.sendPrompt(hi)).rejects.toMatchObject(NO_MODEL_REFUSAL);
            // The refused prompt left the turn as it was.
            expect(await session.request(SESSION_STEERING_METHOD, {sessionId, prompt: hi})).toEqual({outcome: "injected"});

            expect(session.turnStartParams).toEqual([]);
            expect(session.backend).toHaveBeenCalledWith("turn/steer", expect.objectContaining({expectedTurnId: "goal-turn"}));
        });

        it("still cancels a turn that Codex started itself while a prompt is refused", async () => {
            const session = await sessionWithoutModels();
            session.setCodexResponse("turn/interrupt", async () => ({}));
            session.emit(turnStarted("goal-turn"));
            await settle();

            // Holds the cleanup of a prompt, so the cancel comes before a prompt that took the session has ended.
            const cleanup = deferred<void>();
            vi.spyOn(session.agent["codexAcpClient"], "waitForSessionNotifications").mockReturnValue(cleanup.promise);

            const refused = expect(session.sendPrompt(hi)).rejects.toMatchObject(NO_MODEL_REFUSAL);
            await settle();
            await session.cancel();
            await settle();
            cleanup.resolve();
            await refused;

            expect(session.backend).toHaveBeenCalledWith("turn/interrupt", expect.objectContaining({turnId: "goal-turn"}));
        });

        it("refuses steering without a running turn, unless the client asked for promptRequired", async () => {
            const session = await sessionWithoutModels();

            await expect(session.request(SESSION_STEERING_METHOD, {sessionId, prompt: hi})).rejects.toMatchObject(NO_MODEL_REFUSAL);
            expect(await session.request(SESSION_STEERING_METHOD, {
                sessionId, prompt: hi, _meta: {steering: {idleBehavior: "promptRequired"}},
            })).toEqual({outcome: "promptRequired", reason: "noRunningTurn"});

            expect(session.turnStartParams).toEqual([]);
        });

        it("still gives new input to the turn of a running prompt", async () => {
            const steers: Array<{clientUserMessageId: string}> = [];
            const session = await sessionWithoutModels(async (opened) => {
                opened.setCodexResponse("turn/steer", async params => {
                    steers.push(params as {clientUserMessageId: string});
                    return {};
                });
                void opened.sendPrompt(hi);
                await vi.waitFor(() => expect(opened.turnStartParams).toHaveLength(1));
                opened.emit(turnStarted("turn-1"));
                opened.emit(itemCompleted(userMessageItem(opened.turnStartParams[0]!["clientUserMessageId"] as string, "hi"), "turn-1"));
                await settle();
            });

            const response = protocolVersion === 1
                ? session.request(SESSION_STEERING_METHOD, {sessionId, prompt: hi})
                : session.sendPrompt(hi);
            await vi.waitFor(() => expect(steers).toHaveLength(1));
            const messageId = steers[0]!.clientUserMessageId;
            session.emit(itemStarted(userMessageItem(messageId, "hi"), "turn-1"));
            session.emit(itemCompleted(userMessageItem(messageId, "hi"), "turn-1"));

            expect(await response).toEqual(protocolVersion === 1 ? {outcome: "injected"} : {messageId});
            expect(session.turnStartParams).toHaveLength(1);
        });

        it.each([{action: "set", objective: "Ship it"}, {action: "resume"}])("refuses the goal action $action", async (action) => {
            const session = await sessionWithoutModels();

            await expect(session.request(GOAL_CONTROL_METHOD, {sessionId, ...action})).rejects.toMatchObject(NO_MODEL_REFUSAL);

            expect(session.backend).not.toHaveBeenCalledWith("thread/goal/set", expect.anything());
        });

        const pauseCall = ["thread/goal/set", expect.objectContaining({status: "paused"})];
        const clearCall = ["thread/goal/clear", {threadId: sessionId}];
        it.each([
            {name: "_session/goal pause", action: "pause", call: pauseCall},
            {name: "_session/goal clear", action: "clear", call: clearCall},
            {name: "/goal pause", command: "/goal pause", call: pauseCall},
            {name: "/goal clear", command: "/goal clear", call: clearCall},
        ])("still stops a goal with $name", async ({action, command, call}) => {
            const session = await sessionWithoutModels();
            const goal = createThreadGoal({status: "paused"});
            session.setCodexResponse("thread/goal/set", async () => {
                session.emit({method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal}});
                return {goal};
            });
            session.setCodexResponse("thread/goal/clear", async () => ({cleared: false}));

            if (command === undefined) await session.request(GOAL_CONTROL_METHOD, {sessionId, action});
            else await session.sendPrompt([{type: "text", text: command}]);

            expect(session.backend).toHaveBeenCalledWith(...call);
            expect(session.turnStartParams).toEqual([]);
        });

        it("answers cancelled to a prompt whose request was cancelled", async () => {
            const session = await sessionWithoutModels();
            const cancellation = new AbortController();
            cancellation.abort();

            await expect(session.agent.prompt({sessionId, prompt: hi}, cancellation.signal)).resolves.toMatchObject({stopReason: "cancelled"});
        });

        it("answers cancelled to a prompt of a session that is closing", async () => {
            const session = await sessionWithoutModels();
            const unsubscribed = deferred<unknown>();
            session.setCodexResponse("thread/unsubscribe", () => unsubscribed.promise);
            const closed = session.request("session/close", {sessionId});
            await vi.waitFor(() => expect(session.backend).toHaveBeenCalledWith("thread/unsubscribe", expect.anything()));

            await expect(session.agent.prompt({sessionId, prompt: hi})).resolves.toMatchObject({stopReason: "cancelled"});

            unsubscribed.resolve({});
            await closed;
        });

        it("reports no file changes for a refused prompt", async () => {
            const session = await sessionWithoutModels();
            const from = session.scopedUpdates.length;

            await expect(session.request("session/prompt", {
                sessionId, prompt: hi, _meta: {jetbrains: {air: {agentFileChangeReportRequest: {version: 1, requestId: "request-1"}}}},
            })).rejects.toMatchObject(NO_MODEL_REFUSAL);

            expect(session.scopedUpdates.slice(from).map(({update}) => update)).toContainEqual(expect.objectContaining({
                _meta: {jetbrains: {air: expect.objectContaining({
                    agentFileChangeReport: expect.objectContaining({requestId: "request-1", status: "unavailable", reason: "providerError"}),
                })}},
            }));
        });

        const opens = protocolVersion === 1
            ? [{method: "session/resume"}, {method: "session/load"}]
            : [{method: "session/resume"}, {method: "session/resume", replayFrom: {type: "start"}}];
        it.each(opens)("refuses $method and keeps its events, replayFrom: $replayFrom", async ({method, replayFrom}) => {
            const session = await sessionWithoutModels();
            session.emit(turnStarted("goal-turn"));
            await settle();
            const models = deferred<unknown>();
            const listModels = vi.fn(() => models.promise);
            session.setCodexResponse("model/list", listModels);

            const refused = expect(session.request(method, protocolVersion === 1 ? {sessionId, cwd, mcpServers: []} : {sessionId, cwd, replayFrom}))
                .rejects.toMatchObject(NO_MODEL_REFUSAL);
            await vi.waitFor(() => expect(listModels).toHaveBeenCalled());
            // Output of the running turn during the model check.
            session.emit(agentMessageDelta("still running", "goal-turn"));
            await settle();
            models.resolve({data: codexModels(), nextCursor: null});
            await refused;
            const goal = createThreadGoal({status: "active"});
            session.emit({method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal}});
            await settle();

            expect(session.backend).not.toHaveBeenCalledWith("thread/resume", expect.anything());
            expect(session.agent.getSessionState(sessionId).currentGoal).toMatchObject({status: "active"});
            expect(JSON.stringify(session.scopedUpdates)).toContain("still running");
        });
    });

    it.each([1, 2] as const)("over ACP v%s, still steers a turn that Codex started itself after an image prompt is refused", async (protocolVersion) => {
        const session = await connectSession(protocolVersion);
        onTestFinished(() => session.connection.close());
        session.agent.getSessionState(sessionId).supportedInputModalities = ["text"];
        session.emit(turnStarted("goal-turn"));
        await settle();

        await expect(session.sendPrompt([{type: "image", mimeType: "image/png", data: "AA=="}])).rejects.toMatchObject({code: -32600});

        expect(await session.request(SESSION_STEERING_METHOD, {sessionId, prompt: [{type: "text", text: "hi"}]})).toEqual({outcome: "injected"});
        expect(session.backend).toHaveBeenCalledWith("turn/steer", expect.objectContaining({expectedTurnId: "goal-turn"}));
    });

    it("refuses the prompt of a session that a provider restart left without models, until the next provider", async () => {
        fetchMock.mockImplementation(async (url: string) => listing(url.startsWith("https://other.example") ? ["deepseek/deepseek-v4.1-flash"] : ["gpt-5.5"]));
        const replacements = [createFixture(), createFixture()].map(replacement => {
            vi.spyOn(replacement.getCodexAcpClient(), "initialize").mockResolvedValue();
            const threadResume = vi.spyOn(replacement.getCodexAppServerClient(), "threadResume").mockImplementation(async params => ({
                thread: {id: params.threadId},
                model: "gpt-5.5",
                modelProvider: "custom-gateway",
                reasoningEffort: "high",
                serviceTier: null,
            }) as never);
            return {replacement, client: replacement.getCodexAcpClient(), threadResume};
        });
        const restart = vi.fn().mockResolvedValueOnce(replacements[0]!.client).mockResolvedValueOnce(replacements[1]!.client);
        const fixture = createFixture(codexModels(), restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        await agent.setProvider(GATEWAY);
        const {sessionId: openId} = await openSession(fixture, "gpt-5.5");

        await agent.setProvider({...GATEWAY, baseUrl: "https://other.example/v1"});
        const turnStart = mockPromptTurn(replacements[0]!.replacement, openId);

        expect(agent.getSessionState(openId).availableModels).toEqual([]);
        await expect(agent.prompt({sessionId: openId, prompt: [{type: "text", text: "hi"}]})).rejects.toMatchObject(NO_MODEL_REFUSAL);
        expect(turnStart).not.toHaveBeenCalled();

        await agent.setProvider(GATEWAY);

        expect(replacements[1]!.threadResume).toHaveBeenCalledOnce();
        expect(agent.getSessionState(openId).availableModels.map(model => model.id)).toEqual(["gpt-5.5"]);
    });

    it.each([400, 401, 403, 404, 405, 429])("sets a gateway that answers %s and narrows nothing, so a session opens", async (status) => {
        fetchMock.mockResolvedValue(new Response("no", {status}));
        const fixture = createFixture();

        await expect(fixture.getCodexAcpAgent().setProvider(GATEWAY)).resolves.toEqual({});

        expect(fixture.getCodexAcpClient().listProviders()[0]?.current?.baseUrl).toBe(GATEWAY.baseUrl);
        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
        const response = await openSession(fixture, "gpt-5.5");
        expect(modelOptionValues(response)).toEqual(["gpt-5.5", "gpt-5.4", "mini", "gpt-5.3-codex"]);
    });

    it("does not list models when providers/set was not used", async () => {
        const fixture = createFixture();

        const response = await openSession(fixture, "gpt-5.5");

        expect(fetchMock).not.toHaveBeenCalled();
        expect(modelOptionValues(response)).toEqual(["gpt-5.5", "gpt-5.4", "mini", "gpt-5.3-codex"]);
    });

    it("does not list models for the gateway auth method", async () => {
        const fixture = createFixture();

        await fixture.getCodexAcpAgent().authenticate({
            methodId: "gateway",
            _meta: {gateway: {baseUrl: "https://gateway.example/v1", headers: {Authorization: "Bearer secret"}}},
        });

        expect(fetchMock).not.toHaveBeenCalled();
        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("stops narrowing after providers/disable", async () => {
        fetchMock.mockResolvedValue(listing(["gpt-5.4"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.setProvider(GATEWAY);
        expect((await fixture.getCodexAcpClient().fetchAvailableModels()).map(m => m.id)).toEqual(["gpt-5.4"]);

        await agent.disableProvider({providerId: OPENAI_PROVIDER_ID});

        expect(await fixture.getCodexAcpClient().fetchAvailableModels()).toEqual(codexModels());
    });

    it("reuses the listing for the same configuration and lists again for another one", async () => {
        fetchMock.mockImplementation(async () => listing(["gpt-5.4"]));
        const fixture = createFixture();
        const agent = fixture.getCodexAcpAgent();

        await agent.setProvider(GATEWAY);
        await agent.setProvider({...GATEWAY, headers: {...GATEWAY.headers}});
        expect(fetchMock).toHaveBeenCalledOnce();

        await agent.setProvider({...GATEWAY, headers: {Authorization: "Bearer other"}});
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("gives the listing to the app-server that a provider restart starts, without listing again", async () => {
        fetchMock.mockImplementation(async () => listing(["gpt-5.4"]));
        const replacement = createFixture().getCodexAcpClient();
        vi.spyOn(replacement, "initialize").mockResolvedValue();
        vi.spyOn(replacement, "resumeSession").mockResolvedValue({models: []} as never);
        const fixture = createFixture(codexModels(), vi.fn().mockResolvedValue(replacement));
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        const sessions = (agent as unknown as {sessions: Map<string, ReturnType<typeof createTestSessionState>>}).sessions;
        sessions.set("thread-1", createTestSessionState({sessionId: "thread-1"}));

        await agent.setProvider(GATEWAY);

        expect(fetchMock).toHaveBeenCalledOnce();
        expect((await replacement.fetchAvailableModels()).map(m => m.id)).toEqual(["gpt-5.4"]);
    });

    it("applies a providers/set to the app-server that a provider restart starts while it lists the models", async () => {
        const otherListed = deferred<Response>();
        fetchMock.mockImplementation(async (url: string) => url.startsWith("https://other.example")
            ? otherListed.promise
            : listing(["gpt-5.4"]));
        const firstInitialized = deferred<void>();
        const first = createFixture().getCodexAcpClient();
        vi.spyOn(first, "initialize").mockReturnValue(firstInitialized.promise);
        vi.spyOn(first, "resumeSession").mockResolvedValue({models: []} as never);
        const second = createFixture().getCodexAcpClient();
        vi.spyOn(second, "initialize").mockResolvedValue();
        vi.spyOn(second, "resumeSession").mockResolvedValue({models: []} as never);
        const restart = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
        const fixture = createFixture(codexModels(), restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        const sessions = (agent as unknown as {sessions: Map<string, ReturnType<typeof createTestSessionState>>}).sessions;
        sessions.set("thread-1", createTestSessionState({sessionId: "thread-1"}));

        const firstSet = agent.setProvider(GATEWAY);
        await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
        const otherSet = agent.setProvider({...GATEWAY, baseUrl: "https://other.example/v1"});
        // The first restart installs its app-server while the other gateway lists its models.
        firstInitialized.resolve();
        await firstSet;
        otherListed.resolve(listing(["gpt-5.3-codex"]));
        await otherSet;

        expect(restart).toHaveBeenCalledTimes(2);
        expect(agent.listProviders({}).providers[0]?.current?.baseUrl).toBe("https://other.example/v1");
        expect(second.listProviders()[0]?.current?.baseUrl).toBe("https://other.example/v1");
        expect((await second.fetchAvailableModels()).map(m => m.id)).toEqual(["gpt-5.3-codex"]);
    });

    it("narrows the models of an open session after providers/set and widens them after providers/disable", async () => {
        const replacements = [createFixture(), createFixture()].map(replacementFixture => {
            vi.spyOn(replacementFixture.getCodexAppServerClient(), "threadResume").mockResolvedValue({
                thread: {id: "thread-id"},
                model: "gpt-5.5",
                modelProvider: "custom-gateway",
                reasoningEffort: "high",
                serviceTier: null,
            } as never);
            const client = replacementFixture.getCodexAcpClient();
            vi.spyOn(client, "initialize").mockResolvedValue();
            return client;
        });
        const restart = vi.fn().mockResolvedValueOnce(replacements[0]).mockResolvedValueOnce(replacements[1]);
        fetchMock.mockResolvedValue(listing(["gpt-5.4", "gpt-5.4-mini"]));
        const fixture = createFixture(codexModels(), restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        const response = await openSession(fixture, "gpt-5.5");
        expect(modelOptionValues(response)).toEqual(["gpt-5.5", "gpt-5.4", "mini", "gpt-5.3-codex"]);
        const lastModelUpdate = () => {
            const updates = fixture.getAcpConnectionEvents([])
                .filter(event => event.method === "sessionUpdate")
                .map(event => (event.args[0] as acp.SessionNotification).update)
                .filter(update => update.sessionUpdate === "config_option_update");
            const option = updates.at(-1)?.configOptions.find(o => o.id === MODEL_CONFIG_ID);
            return {
                currentValue: option?.currentValue,
                values: (option as {options: Array<{value: string}>} | undefined)?.options.map(o => o.value),
            };
        };

        await agent.setProvider(GATEWAY);

        expect(agent.getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");
        expect(lastModelUpdate()).toEqual({currentValue: "gpt-5.4", values: ["gpt-5.4", "mini"]});

        await agent.disableProvider({providerId: OPENAI_PROVIDER_ID});

        expect(agent.getSessionState(response.sessionId).currentModelId).toBe("gpt-5.4[medium]");
        expect(lastModelUpdate()).toEqual({currentValue: "gpt-5.4", values: ["gpt-5.5", "gpt-5.4", "mini", "gpt-5.3-codex"]});
    });
});
