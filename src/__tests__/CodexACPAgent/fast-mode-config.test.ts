import {describe, expect, it, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
    createCodexMockTestFixture,
    createTestModel,
    mockPromptTurn,
    setupPromptTestSession,
} from "../acp-test-utils";
import {
    createFastModeConfigOption,
    FAST_MODE_CONFIG_ID,
    FAST_MODE_OFF,
    FAST_MODE_ON,
    type ModelSpeedTiers,
    type SpeedTier,
    ULTRAFAST_MODE_CONFIG_ID,
} from "../../FastModeConfig";
import {MODEL_CONFIG_ID} from "../../ModelConfigOption";

const ultrafastTier = {id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work."};

describe("Fast mode session config", () => {
    const booleanConfigCapabilities: acp.ClientCapabilities = {
        session: {
            configOptions: {
                boolean: {},
            },
        },
    };

    async function createSession(
        currentServiceTier: string | null = null,
        clientInfo: acp.Implementation | null = null,
        clientCapabilities?: acp.ClientCapabilities,
        currentModel = "fast-model",
    ) {
        const fixture = createCodexMockTestFixture();
        const codexAcpAgent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const fastModel = createTestModel({
            id: "fast-model",
            additionalSpeedTiers: ["fast"],
        });
        const slowModel = createTestModel({id: "slow-model"});
        const ultrafastModel = createTestModel({
            id: "ultrafast-model",
            serviceTiers: [{id: "priority", name: "Fast", description: "Faster responses"}, ultrafastTier],
        });

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "session-id",
            currentModelId: `${currentModel}[medium]`,
            models: [fastModel, slowModel, ultrafastModel],
            collaborationMode: "default",
            currentServiceTier,
            additionalDirectories: [],
        });

        await codexAcpAgent.initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
            clientInfo,
            ...(clientCapabilities ? {clientCapabilities} : {}),
        });

        const response = await codexAcpAgent.newSession({cwd: "/test/cwd", mcpServers: []});
        return {fixture, codexAcpAgent, codexAcpClient, response};
    }

    function setupPromptSession(speedTier: SpeedTier | null, currentModelSpeedTiers: ModelSpeedTiers) {
        const {mockFixture, turnStartSpy} = setupPromptTestSession({
            sessionId: "session-id",
            currentModelId: "fast-model[medium]",
            speedTier,
            currentModelSpeedTiers,
        });
        return {codexAcpAgent: mockFixture.getCodexAcpAgent(), turnStartSpy};
    }

    it("returns the Fast mode config option defaulted to Off for new sessions", async () => {
        const {response} = await createSession();

        expect(response.configOptions).toContainEqual(createFastModeConfigOption(false));
    });

    it("returns the Fast mode config option as a boolean when the client supports it", async () => {
        const {response} = await createSession(null, null, booleanConfigCapabilities);

        expect(response.configOptions).toContainEqual(createFastModeConfigOption(false, true));
        const option = response.configOptions?.find(option => option.id === FAST_MODE_CONFIG_ID);
        expect(option).toMatchObject({
            id: FAST_MODE_CONFIG_ID,
            type: "boolean",
            currentValue: false,
        });
        expect(option).not.toHaveProperty("options");
    });

    it("keeps the Fast mode select option when boolean support is explicitly absent", async () => {
        const {response} = await createSession(null, null, {
            session: {
                configOptions: {
                    boolean: null,
                },
            },
        });

        expect(response.configOptions).toContainEqual(createFastModeConfigOption(false));
    });

    it.each([
        {serviceTier: "fast", enabled: true},
        {serviceTier: "priority", enabled: true},
        {serviceTier: "flex", enabled: false},
        {serviceTier: null, enabled: false},
        {serviceTier: "unknown", enabled: false},
    ])("preserves Fast mode from the app-server tier $serviceTier through the first prompt", async ({serviceTier, enabled}) => {
        const {fixture, response, codexAcpAgent} = await createSession(serviceTier);
        const turnStartSpy = mockPromptTurn(fixture, "session-id");

        expect(response.configOptions).toContainEqual(createFastModeConfigOption(enabled));

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "test"}]});

        expect(turnStartSpy).toHaveBeenCalledTimes(1);
        const params = turnStartSpy.mock.calls[0]![0];
        expect(Object.hasOwn(params, "serviceTier")).toBe(enabled);
        expect(params.serviceTier).toBe(enabled ? "fast" : undefined);
    });

    it("omits Fast mode config options for JetBrains 2026.1 IntelliJ clients", async () => {
        const {response, fixture, codexAcpAgent} = await createSession(null, {
            name: "JetBrains.WebStorm",
            version: "2026.1.1",
            title: "WebStorm 2026.1.1",
            _meta: {
                platform: "intellij",
            },
        });

        expect(response.configOptions).toBeUndefined();
        await codexAcpAgent.setSessionConfigOption({sessionId: response.sessionId, configId: FAST_MODE_CONFIG_ID, value: FAST_MODE_ON});
        expect(fixture.getAcpConnectionEvents([]).some(event =>
            event.method === "sessionUpdate" && event.args[0]?.update?.sessionUpdate === "config_option_update")).toBe(false);
    });

    it("omits Fast mode config options for JetBrains 2026.1 clients by name", async () => {
        const {response} = await createSession(null, {
            name: "JetBrains.IDE",
            version: "2026.1",
            title: "JetBrains IDE",
        });

        expect(response.configOptions).toBeUndefined();
    });

    it("keeps Fast mode config options for JetBrains clients outside 2026.1", async () => {
        const {response} = await createSession(null, {
            name: "JetBrains.WebStorm",
            version: "2026.2.0",
            title: "WebStorm 2026.2.0",
            _meta: {
                platform: "intellij",
            },
        });

        expect(response.configOptions).toContainEqual(createFastModeConfigOption(false));
    });

    it("keeps Fast mode config options for non-JetBrains 2026.1 clients", async () => {
        const {response} = await createSession(null, {
            name: "VSCode",
            version: "2026.1.1",
            title: "VS Code",
            _meta: {
                platform: "vscode",
            },
        });

        expect(response.configOptions).toContainEqual(createFastModeConfigOption(false));
    });

    it("toggles Fast mode through session config options", async () => {
        const {codexAcpAgent} = await createSession();

        const onResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: FAST_MODE_CONFIG_ID,
            value: FAST_MODE_ON,
        });
        expect(onResponse.configOptions).toContainEqual(createFastModeConfigOption(true));
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBe("fast");

        const offResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: FAST_MODE_CONFIG_ID,
            value: FAST_MODE_OFF,
        });
        expect(offResponse.configOptions).toContainEqual(createFastModeConfigOption(false));
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBeNull();
    });

    it("toggles Fast mode through boolean session config options", async () => {
        const {codexAcpAgent} = await createSession(null, null, booleanConfigCapabilities);

        const onResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: FAST_MODE_CONFIG_ID,
            type: "boolean",
            value: true,
        });
        expect(onResponse.configOptions).toContainEqual(createFastModeConfigOption(true, true));
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBe("fast");

        const offResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: FAST_MODE_CONFIG_ID,
            type: "boolean",
            value: false,
        });
        expect(offResponse.configOptions).toContainEqual(createFastModeConfigOption(false, true));
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBeNull();
    });

    it("rejects unknown Fast mode config ids and values", async () => {
        const {codexAcpAgent} = await createSession();

        await expect(codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: "unknown-config",
            value: FAST_MODE_ON,
        })).rejects.toThrow();

        await expect(codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: FAST_MODE_CONFIG_ID,
            value: "turbo",
        })).rejects.toThrow();
    });

    const fastOnly: ModelSpeedTiers = {fast: true, ultrafast: null};
    const noSpeeds: ModelSpeedTiers = {fast: false, ultrafast: null};
    const allSpeeds: ModelSpeedTiers = {fast: true, ultrafast: ultrafastTier};
    it.each([
        {speedTier: "fast", tiers: fastOnly, sent: "fast"},
        {speedTier: null, tiers: fastOnly, sent: null},
        {speedTier: "fast", tiers: noSpeeds, sent: null},
        {speedTier: "ultrafast", tiers: allSpeeds, sent: "ultrafast"},
        {speedTier: "ultrafast", tiers: fastOnly, sent: null},
    ] as const)("sends service tier $sent for the selected $speedTier speed, omitting a null tier", async ({speedTier, tiers, sent}) => {
        const {codexAcpAgent, turnStartSpy} = setupPromptSession(speedTier, tiers);

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "test"}]});

        expect(turnStartSpy).toHaveBeenCalledTimes(1);
        const params = turnStartSpy.mock.calls[0]![0];
        expect(Object.hasOwn(params, "serviceTier")).toBe(sent !== null);
        expect(params.serviceTier).toBe(sent ?? undefined);
    });

    it("lists Ultrafast next to Fast for a model whose catalog offers it", async () => {
        const {response} = await createSession("ultrafast", null, undefined, "ultrafast-model");

        await expect(JSON.stringify(response.configOptions?.filter(option => option.category === "speed"), null, 2))
            .toMatchFileSnapshot("data/ultrafast-mode-select.json");
    });

    it.each([
        {serviceTier: "ultrafast", fast: false, ultrafast: true},
        {serviceTier: "priority", fast: true, ultrafast: false},
        {serviceTier: null, fast: false, ultrafast: false},
    ])("restores the $serviceTier tier of an Ultrafast-capable model through the first prompt", async ({serviceTier, fast, ultrafast}) => {
        const {fixture, response, codexAcpAgent} = await createSession(
            serviceTier, null, booleanConfigCapabilities, "ultrafast-model");
        const turnStartSpy = mockPromptTurn(fixture, "session-id");

        expect(response.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({id: FAST_MODE_CONFIG_ID, currentValue: fast}),
            expect.objectContaining({id: ULTRAFAST_MODE_CONFIG_ID, currentValue: ultrafast}),
        ]));

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "test"}]});

        const sent = ultrafast ? "ultrafast" : fast ? "fast" : null;
        expect(turnStartSpy).toHaveBeenCalledTimes(1);
        const params = turnStartSpy.mock.calls[0]![0];
        expect(Object.hasOwn(params, "serviceTier")).toBe(sent !== null);
        expect(params.serviceTier).toBe(sent ?? undefined);
    });

    it("removes the Fast mode config option when switching to a non-fast model via session_config", async () => {
        const {codexAcpAgent} = await createSession("fast");

        const fastResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "fast-model",
        });
        expect(fastResponse.configOptions?.some(o => o.id === FAST_MODE_CONFIG_ID)).toBe(true);

        const slowResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "slow-model",
        });
        expect(slowResponse.configOptions?.some(o => o.id === FAST_MODE_CONFIG_ID)).toBe(false);
    });

    it("keeps Fast mode selected across model switches but stops applying it for non-fast models", async () => {
        const {codexAcpAgent, codexAcpClient, fixture} = await createSession("fast");
        const slowModel = createTestModel({id: "slow-model"});
        vi.spyOn(codexAcpClient, "fetchAvailableModels").mockResolvedValue([slowModel]);
        const turnStartSpy = mockPromptTurn(fixture, "session-id");

        await codexAcpAgent.unstable_setSessionModel({
            sessionId: "session-id",
            modelId: "slow-model[medium]",
        });

        const sessionState = codexAcpAgent.getSessionState("session-id");
        expect(sessionState.speedTier).toBe("fast");
        expect(sessionState.currentModelSpeedTiers.fast).toBe(false);

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "test"}]});

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            model: "slow-model",
        }));
        expect(turnStartSpy.mock.calls[0]![0]).not.toHaveProperty("serviceTier");
    });
});
