import {describe, expect, it, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {
    createCodexMockTestFixture,
    createTestModel,
    mockPromptTurn,
    setupPromptTestSession,
} from "../acp-test-utils";
import {
    type ModelSpeedTiers,
    SPEED_CONFIG_ID,
    SPEED_FAST,
    SPEED_OFF,
    SPEED_ULTRAFAST,
    type SpeedTier,
} from "../../FastModeConfig";
import {MODEL_CONFIG_ID} from "../../ModelConfigOption";

const ultrafastTier = {id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work."};

describe("Speed session config", () => {
    const speedOption = (options: acp.SessionConfigOption[] | null | undefined) =>
        options?.find(option => option.id === SPEED_CONFIG_ID);
    const speedValue = (options: acp.SessionConfigOption[] | null | undefined) => speedOption(options)?.currentValue;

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

    it("returns the Speed select defaulted to Standard for new sessions", async () => {
        const {response} = await createSession();

        await expect(JSON.stringify(speedOption(response.configOptions), null, 2))
            .toMatchFileSnapshot("data/speed-select-fast-only.json");
    });

    it.each([
        {name: "no capabilities", capabilities: undefined},
        {name: "boolean support", capabilities: {session: {configOptions: {boolean: {}}}}},
        {name: "boolean support explicitly absent", capabilities: {session: {configOptions: {boolean: null}}}},
    ] satisfies {name: string; capabilities: acp.ClientCapabilities | undefined}[])(
        "returns the Speed option as a select with $name", async ({capabilities}) => {
            const {response} = await createSession(null, null, capabilities);

            expect(speedOption(response.configOptions)).toMatchObject({type: "select", currentValue: SPEED_OFF});
            expect(response.configOptions?.some(option => option.id === "ultrafast-mode")).toBe(false);
        });

    it.each([
        {serviceTier: "fast", expected: SPEED_FAST},
        {serviceTier: "priority", expected: SPEED_FAST},
        {serviceTier: "flex", expected: SPEED_OFF},
        {serviceTier: null, expected: SPEED_OFF},
        {serviceTier: "unknown", expected: SPEED_OFF},
    ])("preserves the speed from the app-server tier $serviceTier through the first prompt", async ({serviceTier, expected}) => {
        const {fixture, response, codexAcpAgent} = await createSession(serviceTier);
        const turnStartSpy = mockPromptTurn(fixture, "session-id");

        expect(speedValue(response.configOptions)).toBe(expected);

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "test"}]});

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            serviceTier: expected === SPEED_FAST ? "fast" : null,
        }));
    });

    it("omits Speed config options for JetBrains 2026.1 IntelliJ clients", async () => {
        const {response, fixture, codexAcpAgent} = await createSession(null, {
            name: "JetBrains.WebStorm",
            version: "2026.1.1",
            title: "WebStorm 2026.1.1",
            _meta: {
                platform: "intellij",
            },
        });

        expect(response.configOptions).toBeUndefined();
        await codexAcpAgent.setSessionConfigOption({sessionId: response.sessionId, configId: SPEED_CONFIG_ID, value: SPEED_FAST});
        expect(fixture.getAcpConnectionEvents([]).some(event =>
            event.method === "sessionUpdate" && event.args[0]?.update?.sessionUpdate === "config_option_update")).toBe(false);
    });

    it("omits Speed config options for JetBrains 2026.1 clients by name", async () => {
        const {response} = await createSession(null, {
            name: "JetBrains.IDE",
            version: "2026.1",
            title: "JetBrains IDE",
        });

        expect(response.configOptions).toBeUndefined();
    });

    it("keeps Speed config options for JetBrains clients outside 2026.1", async () => {
        const {response} = await createSession(null, {
            name: "JetBrains.WebStorm",
            version: "2026.2.0",
            title: "WebStorm 2026.2.0",
            _meta: {
                platform: "intellij",
            },
        });

        expect(speedValue(response.configOptions)).toBe(SPEED_OFF);
    });

    it("keeps Speed config options for non-JetBrains 2026.1 clients", async () => {
        const {response} = await createSession(null, {
            name: "VSCode",
            version: "2026.1.1",
            title: "VS Code",
            _meta: {
                platform: "vscode",
            },
        });

        expect(speedValue(response.configOptions)).toBe(SPEED_OFF);
    });

    it("switches between Standard, Fast and Ultrafast", async () => {
        const {codexAcpAgent} = await createSession("fast", null, undefined, "ultrafast-model");
        const select = (value: string) =>
            codexAcpAgent.setSessionConfigOption({sessionId: "session-id", configId: SPEED_CONFIG_ID, value});

        expect(speedValue((await select(SPEED_ULTRAFAST)).configOptions)).toBe(SPEED_ULTRAFAST);
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBe("ultrafast");

        expect(speedValue((await select(SPEED_FAST)).configOptions)).toBe(SPEED_FAST);
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBe("fast");

        expect(speedValue((await select(SPEED_OFF)).configOptions)).toBe(SPEED_OFF);
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBeNull();
    });

    it.each([
        {value: "turbo"},
        {value: "On"},
        {value: 1},
        {value: null},
        // Values of the former Fast mode toggle.
        {value: "on"},
        {type: "boolean", value: true},
        {type: "boolean", value: false},
    ])("rejects the invalid speed value $value", async entry => {
        const {codexAcpAgent} = await createSession("fast");

        await expect(codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: SPEED_CONFIG_ID,
            ...entry,
        } as acp.SetSessionConfigOptionRequest)).rejects.toMatchObject({code: -32602});
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBe("fast");
    });

    it("rejects unknown config ids", async () => {
        const {codexAcpAgent} = await createSession();

        await expect(codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: "unknown-config",
            value: SPEED_FAST,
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
    ] as const)("sends service tier $sent for the selected $speedTier speed", async ({speedTier, tiers, sent}) => {
        const {codexAcpAgent, turnStartSpy} = setupPromptSession(speedTier, tiers);

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "test"}]});

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({serviceTier: sent}));
    });

    it("lists Ultrafast in the Speed select for a model whose catalog offers it", async () => {
        const {response} = await createSession("ultrafast", null, undefined, "ultrafast-model");

        await expect(JSON.stringify(response.configOptions?.filter(option => option.category === "speed"), null, 2))
            .toMatchFileSnapshot("data/speed-select-ultrafast.json");
    });

    it.each([
        {serviceTier: "ultrafast", expected: SPEED_ULTRAFAST, sent: "ultrafast"},
        {serviceTier: "priority", expected: SPEED_FAST, sent: "fast"},
        {serviceTier: null, expected: SPEED_OFF, sent: null},
    ])("restores the $serviceTier tier of an Ultrafast-capable model through the first prompt", async ({serviceTier, expected, sent}) => {
        const {fixture, response, codexAcpAgent} = await createSession(serviceTier, null, undefined, "ultrafast-model");
        const turnStartSpy = mockPromptTurn(fixture, "session-id");

        expect(speedValue(response.configOptions)).toBe(expected);

        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "test"}]});

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({serviceTier: sent}));
    });

    it("removes the Speed option when switching to a model without speeds via session_config", async () => {
        const {codexAcpAgent} = await createSession("fast");

        const fastResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "fast-model",
        });
        expect(speedOption(fastResponse.configOptions)).toBeDefined();

        const slowResponse = await codexAcpAgent.setSessionConfigOption({
            sessionId: "session-id",
            configId: MODEL_CONFIG_ID,
            value: "slow-model",
        });
        expect(speedOption(slowResponse.configOptions)).toBeUndefined();
    });

    it("shows Standard while the model hides the selected speed and restores it on a model that offers it", async () => {
        const {codexAcpAgent} = await createSession("ultrafast", null, undefined, "ultrafast-model");
        const setModel = (value: string) =>
            codexAcpAgent.setSessionConfigOption({sessionId: "session-id", configId: MODEL_CONFIG_ID, value});

        const fastOnly = speedOption((await setModel("fast-model")).configOptions);
        expect(fastOnly).toMatchObject({currentValue: SPEED_OFF});
        expect(fastOnly).toHaveProperty("options", [
            expect.objectContaining({value: SPEED_OFF}),
            expect.objectContaining({value: SPEED_FAST}),
        ]);
        expect(codexAcpAgent.getSessionState("session-id").speedTier).toBe("ultrafast");

        expect(speedValue((await setModel("slow-model")).configOptions)).toBeUndefined();
        expect(speedValue((await setModel("ultrafast-model")).configOptions)).toBe(SPEED_ULTRAFAST);
    });

    it("keeps Fast selected across model switches but stops applying it for non-fast models", async () => {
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
            serviceTier: null,
        }));
    });
});
