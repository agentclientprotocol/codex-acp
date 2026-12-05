import {describe, expect, it, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {createCodexMockTestFixture, createTestSessionState, stubGatewayModelListing} from "../acp-test-utils";
import {CodexAcpClient, CUSTOM_GATEWAY_PROVIDER_ID, OPENAI_PROVIDER_ID} from "../../CodexAcpClient";

vi.mock("../../ModelCatalog", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../ModelCatalog")>(),
    readBundledModelCatalog: vi.fn(async () => ({
        models: [{slug: "model-id", visibility: "list", priority: 1, base_instructions: "instructions", context_window: 272_000}],
    })),
}));

/** A client for a provider restart that resumes each session with no models. */
function replacementClient(): CodexAcpClient {
    const replacement = createCodexMockTestFixture().getCodexAcpClient();
    vi.spyOn(replacement, "initialize").mockResolvedValue();
    vi.spyOn(replacement, "resumeSession").mockResolvedValue({models: []} as never);
    vi.spyOn(replacement, "fetchAvailableModels").mockResolvedValue([]);
    return replacement;
}

async function expectInvalidParams(fn: () => unknown): Promise<void> {
    const caught = await Promise.resolve().then(fn).catch((err: unknown) => err);
    expect(caught).toBeInstanceOf(acp.RequestError);
    expect((caught as acp.RequestError).code).toBe(-32602);
}

stubGatewayModelListing(["model-id"]);

describe("Configurable LLM providers (providers/*)", () => {
    it("advertises the providers capability in initialize", async () => {
        const fixture = createCodexMockTestFixture();
        const result = await fixture.getCodexAcpAgent().initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
        });
        expect(result.agentCapabilities?.providers).toEqual({});
    });

    it("lists native OpenAI routing before any override", () => {
        const fixture = createCodexMockTestFixture();
        const response = fixture.getCodexAcpAgent().listProviders({});
        expect(response).toEqual({
            providers: [
                {
                    providerId: OPENAI_PROVIDER_ID,
                    supported: ["openai"],
                    required: false,
                    current: {
                        apiType: "openai",
                        baseUrl: "https://api.openai.com/v1",
                    },
                },
            ],
        });
    });

    it("restores the startup-configured proxy after the last override is disabled", async () => {
        const fixture = createCodexMockTestFixture();
        const client = new CodexAcpClient(fixture.getCodexAppServerClient(), {
            model_provider: "company-proxy",
            model_providers: {
                "company-proxy": {base_url: "https://proxy.example/openai/v1"},
            },
        });
        client.setProvider(await client.prepareProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://temporary.example/openai/v1",
        }));

        client.disableProvider({providerId: OPENAI_PROVIDER_ID});

        expect(client.listProviders()[0]!.current).toEqual({
            apiType: "openai",
            baseUrl: "https://proxy.example/openai/v1",
        });
    });

    it("reflects set routing in list without echoing headers", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://llm-gateway.corp.example.com/openai/v1",
            headers: {Authorization: "Bearer super-secret"},
        });

        const provider = agent.listProviders({}).providers[0]!;
        expect(provider.current).toEqual({
            apiType: "openai",
            baseUrl: "https://llm-gateway.corp.example.com/openai/v1",
        });
        // The secret headers must never be echoed back through providers/list.
        expect(JSON.stringify(provider)).not.toContain("super-secret");
    });

    it("rejects an unsupported apiType with invalid_params", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        await expectInvalidParams(() => agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "anthropic",
            baseUrl: "https://example.com",
        }));
    });

    it("rejects an unknown providerId with invalid_params", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        await expectInvalidParams(() => agent.setProvider({
            providerId: "does-not-exist",
            apiType: "openai",
            baseUrl: "https://example.com",
        }));
    });

    it("rejects a malformed baseUrl with invalid_params", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        await expectInvalidParams(() => agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "   ",
        }));
    });

    it("restores native OpenAI routing after disable", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        await agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://example.com",
        });
        expect(agent.listProviders({}).providers[0]!.current).not.toBeNull();

        agent.disableProvider({providerId: OPENAI_PROVIDER_ID});
        expect(agent.listProviders({}).providers[0]!.current).toEqual({
            apiType: "openai",
            baseUrl: "https://api.openai.com/v1",
        });
    });

    it("treats disabling an unknown providerId as idempotent success", () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        expect(() => agent.disableProvider({providerId: "not-a-real-provider"})).not.toThrow();
        // The known provider remains discoverable.
        expect(agent.listProviders({}).providers[0]!.providerId).toBe(OPENAI_PROVIDER_ID);
    });

    it("applies the configured gateway to Codex config on session creation", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const codexAppServerClient = fixture.getCodexAppServerClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart")
            .mockRejectedValue(new Error("stop after capturing config"));

        await agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://llm-gateway.corp.example.com/openai/v1",
            headers: {Authorization: "Bearer super-secret"},
        });

        await expect(agent.newSession({cwd: "/workspace", mcpServers: []})).rejects.toThrow();

        expect(threadStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            modelProvider: CUSTOM_GATEWAY_PROVIDER_ID,
            config: expect.objectContaining({
                features: expect.objectContaining({unbounded_connection_retries: false}),
                model_providers: expect.objectContaining({
                    [CUSTOM_GATEWAY_PROVIDER_ID]: expect.objectContaining({
                        base_url: "https://llm-gateway.corp.example.com/openai/v1",
                        wire_api: "responses",
                        http_headers: expect.objectContaining({
                            "Authorization": "Bearer super-secret",
                            "X-Client-Feature-ID": "codex",
                        }),
                    }),
                }),
            }),
        }));
        expect(codexAcpClient.auxiliaryThreadConfig()).toEqual({features: {unbounded_connection_retries: false}});
    });

    it("keeps native session creation unchanged when the providers API is unused", async () => {
        const restart = vi.fn();
        const fixture = createCodexMockTestFixture(restart);
        const agent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const codexAppServerClient = fixture.getCodexAppServerClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart")
            .mockRejectedValue(new Error("stop after capturing config"));

        await expect(agent.newSession({cwd: "/workspace", mcpServers: []})).rejects.toThrow();

        expect(restart).not.toHaveBeenCalled();
        expect(threadStartSpy).toHaveBeenCalledOnce();
        expect(threadStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            modelProvider: null,
            config: expect.not.objectContaining({
                model_providers: expect.objectContaining({
                    [CUSTOM_GATEWAY_PROVIDER_ID]: expect.anything(),
                }),
            }),
        }));
        expect(threadStartSpy.mock.calls[0]![0].config?.["features"])
            .not.toHaveProperty("unbounded_connection_retries");
        expect(codexAcpClient.auxiliaryThreadConfig()).toBeNull();
    });

    it.each([
        ["a features table", {features: {unbounded_connection_retries: true}}],
        ["a dotted key", {"features.unbounded_connection_retries": true}],
    ])("keeps unbounded connection retries that the session config enables with %s", async (_name, sessionConfig) => {
        const fixture = createCodexMockTestFixture();
        const codexAppServerClient = fixture.getCodexAppServerClient();
        const codexAcpClient = new CodexAcpClient(codexAppServerClient, sessionConfig);
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart")
            .mockRejectedValue(new Error("stop after capturing config"));
        codexAcpClient.setProvider(await codexAcpClient.prepareProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://llm-gateway.corp.example.com/openai/v1",
        }));

        await expect(codexAcpClient.newSession({cwd: "/workspace", mcpServers: []})).rejects.toThrow();

        const config = threadStartSpy.mock.calls[0]![0].config!;
        const features = config["features"] as Record<string, unknown>;
        expect(features["unbounded_connection_retries"] ?? config["features.unbounded_connection_retries"]).toBe(true);
        expect(codexAcpClient.auxiliaryThreadConfig()).toBeNull();
    });

    it("restarts app-server and resumes all loaded sessions through the full provider lifecycle", async () => {
        const firstGatewayReplacement = createCodexMockTestFixture().getCodexAcpClient();
        const secondGatewayReplacement = createCodexMockTestFixture().getCodexAcpClient();
        const nativeReplacement = createCodexMockTestFixture().getCodexAcpClient();
        vi.spyOn(firstGatewayReplacement, "initialize").mockResolvedValue();
        const firstGatewayResume = vi.spyOn(firstGatewayReplacement, "resumeSession").mockResolvedValue({models: []} as never);
        vi.spyOn(secondGatewayReplacement, "initialize").mockResolvedValue();
        const secondGatewayResume = vi.spyOn(secondGatewayReplacement, "resumeSession").mockResolvedValue({models: []} as never);
        vi.spyOn(nativeReplacement, "initialize").mockResolvedValue();
        const nativeResume = vi.spyOn(nativeReplacement, "resumeSession").mockResolvedValue({models: []} as never);
        const restart = vi.fn()
            .mockResolvedValueOnce(firstGatewayReplacement)
            .mockResolvedValueOnce(secondGatewayReplacement)
            .mockResolvedValueOnce(nativeReplacement);
        const fixture = createCodexMockTestFixture(restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        const sessions = (agent as unknown as {sessions: Map<string, ReturnType<typeof createTestSessionState>>}).sessions;
        const firstSession = createTestSessionState({sessionId: "thread-1", cwd: "/one"});
        const secondSession = createTestSessionState({sessionId: "thread-2", cwd: "/two"});
        const firstSessionPrepare = vi.spyOn(firstSession.asyncTasks, "prepareForAppServerReplacement");
        const secondSessionPrepare = vi.spyOn(secondSession.asyncTasks, "prepareForAppServerReplacement");
        const firstSessionSetAppServer = vi.spyOn(firstSession.asyncTasks, "setAppServer");
        const secondSessionSetAppServer = vi.spyOn(secondSession.asyncTasks, "setAppServer");
        sessions.set("thread-1", firstSession);
        sessions.set("thread-2", secondSession);

        await agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://gateway.example/v1",
            headers: {Authorization: "Bearer secret"},
        });

        expect(restart).toHaveBeenCalledTimes(1);
        expect(firstGatewayReplacement.getModelProvider()).toBe(CUSTOM_GATEWAY_PROVIDER_ID);
        expect(firstGatewayResume).toHaveBeenCalledTimes(2);
        expect(firstSessionPrepare).toHaveBeenCalledOnce();
        expect(secondSessionPrepare).toHaveBeenCalledOnce();
        expect(firstSessionSetAppServer).toHaveBeenCalledWith(firstGatewayReplacement.appServerClient);
        expect(secondSessionSetAppServer).toHaveBeenCalledWith(firstGatewayReplacement.appServerClient);
        expect(firstGatewayResume).toHaveBeenCalledWith(expect.objectContaining({sessionId: "thread-1", cwd: "/one"}), undefined, undefined);
        expect(firstGatewayResume).toHaveBeenCalledWith(expect.objectContaining({sessionId: "thread-2", cwd: "/two"}), undefined, undefined);

        await agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://second-gateway.example/v1",
            headers: {Authorization: "Bearer replacement"},
        });

        expect(restart).toHaveBeenCalledTimes(2);
        expect(secondGatewayReplacement.getModelProvider()).toBe(CUSTOM_GATEWAY_PROVIDER_ID);
        expect(secondGatewayResume).toHaveBeenCalledTimes(2);
        expect(agent.listProviders({}).providers[0]!.current).toEqual({
            apiType: "openai",
            baseUrl: "https://second-gateway.example/v1",
        });

        await agent.disableProvider({providerId: OPENAI_PROVIDER_ID});

        expect(restart).toHaveBeenCalledTimes(3);
        expect(nativeReplacement.getModelProvider()).toBeNull();
        expect(nativeResume).toHaveBeenCalledTimes(2);
        expect(agent.listProviders({}).providers[0]!.current).toEqual({
            apiType: "openai",
            baseUrl: "https://api.openai.com/v1",
        });
    });

    it("lists the same routing again for a new model list revision, and restarts the app-server only for a new catalog", async () => {
        const replacement = replacementClient();
        const restart = vi.fn().mockResolvedValue(replacement);
        const fixture = createCodexMockTestFixture(restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {_meta: {jetbrains: {air: {version: 1, capabilities: []}}}},
        });
        const sessions = (agent as unknown as {sessions: Map<string, ReturnType<typeof createTestSessionState>>}).sessions;
        sessions.set("thread-1", createTestSessionState({sessionId: "thread-1"}));
        const fetchMock = vi.fn(async (_url: string) => Response.json({object: "list", data: [
            {id: "vendor/model-id", x_air: {v: 1, key: "model", behavesAs: "model-id"}},
        ], x_air: {v: 1}}, {headers: {"X-Air-Model-List-Revision": String(fetchMock.mock.calls.length)}}));
        vi.stubGlobal("fetch", fetchMock);
        const gateway = (revision?: number) => ({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://proxy.example/v1",
            headers: {Authorization: "Bearer proxy"},
            ...(revision === undefined ? {} : {_meta: {jetbrains: {air: {modelList: {revision}}}}}),
        });
        const catalogOf = (client: CodexAcpClient) => client.providerStartupConfig().args
            .find(arg => arg.startsWith("model_catalog_json="));

        await agent.setProvider(gateway(1));
        await agent.setProvider(gateway(1));

        expect(fetchMock).toHaveBeenCalledOnce();
        expect(restart).toHaveBeenCalledOnce();
        const catalog = catalogOf(replacement);
        expect(catalog).toMatch(/[\\/][0-9a-f]{16}\.json"$/);

        await agent.setProvider(gateway(2));

        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(restart).toHaveBeenCalledOnce();
        expect(catalogOf(replacement)).toBe(catalog);
        expect(agent.listProviders({}).providers[0]!.current).toEqual({apiType: "openai", baseUrl: "https://proxy.example/v1"});

        // A negative revision is ignored, as an absent one: the next providers/set without a revision is unchanged.
        await agent.setProvider(gateway(-1));
        await agent.setProvider(gateway());

        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(restart).toHaveBeenCalledOnce();
    });

    it("restarts the app-server for the same revision again when the sessions failed to take its models in place", async () => {
        const replacement = replacementClient();
        const restart = vi.fn().mockResolvedValue(replacement);
        const fixture = createCodexMockTestFixture(restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        const sessions = (agent as unknown as {sessions: Map<string, ReturnType<typeof createTestSessionState>>}).sessions;
        sessions.set("thread-1", createTestSessionState({sessionId: "thread-1"}));
        vi.stubGlobal("fetch", vi.fn(async () => Response.json({object: "list", data: [
            {id: "vendor/model-id", x_air: {v: 1, key: "model", behavesAs: "model-id"}},
        ], x_air: {v: 1}})));
        const gateway = (revision: number) => ({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://proxy.example/v1",
            headers: {Authorization: "Bearer proxy"},
            _meta: {jetbrains: {air: {modelList: {revision}}}},
        });
        await agent.setProvider(gateway(1));
        expect(restart).toHaveBeenCalledOnce();
        vi.mocked(replacement.fetchAvailableModels).mockRejectedValueOnce(new Error("model/list failed"));

        await expect(agent.setProvider(gateway(2))).rejects.toThrow("model/list failed");
        expect(restart).toHaveBeenCalledOnce();

        await agent.setProvider(gateway(2));

        expect(restart).toHaveBeenCalledTimes(2);
        expect(replacement.resumeSession).toHaveBeenCalledTimes(2);
    });

    it("gives the model list of an x_air listing of version 1 to a client that is not AIR", async () => {
        const replacement = replacementClient();
        const restart = vi.fn().mockResolvedValue(replacement);
        const fixture = createCodexMockTestFixture(restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        const sessions = (agent as unknown as {sessions: Map<string, ReturnType<typeof createTestSessionState>>}).sessions;
        sessions.set("thread-1", createTestSessionState({sessionId: "thread-1"}));
        vi.stubGlobal("fetch", vi.fn(async () => Response.json({object: "list", data: [
            {id: "vendor/model-id", x_air: {v: 1, key: "model", behavesAs: "model-id"}},
        ], x_air: {v: 1}})));

        await agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://proxy.example/v1",
            headers: {Authorization: "Bearer proxy"},
        });

        expect(restart).toHaveBeenCalledOnce();
        expect(replacement.providerStartupConfig().args.find(arg => arg.startsWith("model_catalog_json=")))
            .toMatch(/[\\/][0-9a-f]{16}\.json"$/);
    });

    it("attempts every session resume and allows a later provider update after one fails", async () => {
        const failedReplacement = createCodexMockTestFixture().getCodexAcpClient();
        const recoveredReplacement = createCodexMockTestFixture().getCodexAcpClient();
        vi.spyOn(failedReplacement, "initialize").mockResolvedValue();
        const failedResume = vi.spyOn(failedReplacement, "resumeSession")
            .mockRejectedValueOnce(new Error("thread-1 failed"))
            .mockResolvedValue({models: []} as never);
        vi.spyOn(recoveredReplacement, "initialize").mockResolvedValue();
        const recoveredResume = vi.spyOn(recoveredReplacement, "resumeSession").mockResolvedValue({models: []} as never);
        const restart = vi.fn()
            .mockResolvedValueOnce(failedReplacement)
            .mockResolvedValueOnce(recoveredReplacement);
        const fixture = createCodexMockTestFixture(restart);
        const agent = fixture.getCodexAcpAgent();
        await agent.initialize({protocolVersion: acp.PROTOCOL_VERSION});
        const sessions = (agent as unknown as {sessions: Map<string, ReturnType<typeof createTestSessionState>>}).sessions;
        sessions.set("thread-1", createTestSessionState({sessionId: "thread-1", cwd: "/one"}));
        sessions.set("thread-2", createTestSessionState({sessionId: "thread-2", cwd: "/two"}));

        await expect(agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://broken-gateway.example/v1",
        })).rejects.toThrow("Failed to resume 1 session(s)");

        expect(failedResume).toHaveBeenCalledTimes(2);

        await expect(agent.setProvider({
            providerId: OPENAI_PROVIDER_ID,
            apiType: "openai",
            baseUrl: "https://recovered-gateway.example/v1",
        })).resolves.toEqual({});

        expect(restart).toHaveBeenCalledTimes(2);
        expect(recoveredResume).toHaveBeenCalledTimes(2);
        expect(agent.listProviders({}).providers[0]!.current).toEqual({
            apiType: "openai",
            baseUrl: "https://recovered-gateway.example/v1",
        });
    });

    it("shares state with the legacy gateway auth method", async () => {
        const fixture = createCodexMockTestFixture();
        const codexAcpClient = fixture.getCodexAcpClient();

        await codexAcpClient.authenticate({
            methodId: "gateway",
            _meta: {
                gateway: {
                    baseUrl: "https://gateway.internal/openai",
                    headers: {Authorization: "Bearer via-auth"},
                    providerName: "Corp gateway",
                },
            },
        } as acp.AuthenticateRequest);

        expect(codexAcpClient.listProviders()[0]!.current).toEqual({
            apiType: "openai",
            baseUrl: "https://gateway.internal/openai",
        });
    });
});
