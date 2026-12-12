// noinspection ES6RedundantAwait

import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {CODEX_API_KEY_ENV_VAR, OPENAI_API_KEY_ENV_VAR, type CodexAuthRequest} from "../../CodexAuthMethod";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import {
    awaitFirstAuthStatusPush,
    createCodexMockTestFixture,
    createTestFixture,
    createTestModel,
    createTestSessionState,
    type TestFixture,
    deferred,
} from "../acp-test-utils";
import type {ServerNotification} from "../../app-server";
import type {SessionState} from "../../CodexAcpServer";
import {AgentMode} from "../../AgentMode";
import type {Model, ReviewStartResponse, ThreadGoal, TurnCompletedNotification, TurnStartParams} from "../../app-server/v2";
import type {RateLimitsMap} from "../../RateLimitsMap";
import {ModelId} from "../../ModelId";
import {GOAL_CONTROL_METHOD, SESSION_STEERING_METHOD} from "../../AcpExtensions";
import {ClientCapabilities} from "../../tool-calls/ClientCapabilities";
import type {McpStartupResult} from "../../mcp/McpStartupTracker";

describe('ACP server test', { timeout: 40_000 }, () => {

    let fixture: TestFixture;
    beforeEach(() => {
        fixture = createTestFixture();
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const ignoredFields = ["thread", "cwd", "id", "createdAt", "path", "threadId", "userAgent", "sandbox",  "conversationId", "origins", "supportedReasoningEfforts", "reasoningEffort", "model", "readOnlyAccess", "approvalsReviewer"];

    it('should throw error without authentication', async () => {
        const authFixture = createTestFixture();
        const codexAcpAgent = authFixture.getCodexAcpAgent();

        await codexAcpAgent.initialize({protocolVersion: 1});
        await authFixture.getCodexAcpClient().logout();
        // `initialize` reads the auth identity without waiting for it, and pushes
        // it. Let that read land before the dump is cleared, so it cannot appear
        // in the snapshot of the failing `newSession`.
        await awaitFirstAuthStatusPush(authFixture);
        authFixture.clearCodexConnectionDump();

        await expect(
            codexAcpAgent.newSession({cwd: "", mcpServers: []})
        ).rejects.toThrow("Authentication required");

        const transportDump = authFixture.getCodexConnectionDump(ignoredFields, {
            placeholderResponseMethods: ["account/read"],
        });
        await expect(transportDump).toMatchFileSnapshot("data/auth-failed.json");
    });

    it('should authenticate with key', async () => {
        const keyFixture = createTestFixture();
        const codexAcpAgent = keyFixture.getCodexAcpAgent();

        await codexAcpAgent.initialize({protocolVersion: 1});
        await keyFixture.getCodexAcpClient().logout();


        const unauthenticatedResponse = await keyFixture.getCodexAcpAgent().extMethod("authentication/status", {});
        expect(unauthenticatedResponse).toEqual({type: "unauthenticated"});

        await awaitFirstAuthStatusPush(keyFixture);
        keyFixture.clearCodexConnectionDump();

        const authRequest: CodexAuthRequest = { methodId: "api-key", _meta: { "api-key": { apiKey: "TOKEN" }}};
        await codexAcpAgent.authenticate(authRequest);
        const newSessionResponse = await codexAcpAgent.newSession({cwd: "", mcpServers: []});
        expect(newSessionResponse.sessionId).toBeDefined();

        const transportEvents = keyFixture.getCodexConnectionEvents([...ignoredFields, "upgrade"]);
        const transportMethods = transportEvents.flatMap(event => "method" in event ? [event.method] : []);
        const loginRequest = transportEvents.find(event =>
            event.eventType === "request" &&
            "method" in event &&
            event.method === "account/login/start"
        );
        const loginResponse = transportEvents.find(event =>
            event.eventType === "response" &&
            "type" in event &&
            event.type === "apiKey"
        );
        const threadStartResponse = transportEvents.find(event =>
            event.eventType === "response" &&
            "modelProvider" in event &&
            "approvalPolicy" in event
        );
        expect(transportMethods).toEqual([
            "account/login/start",
            // The auth state refresh of authenticate. No session is open, so it only pushes the auth status.
            "account/read",
            "account/updated",
            // The auth check of session/new. The session open reuses this read, so it reads the account once.
            "account/read",
            "permissionProfile/list",
            "configRequirements/read",
            "config/read",
            "thread/start",
            "model/list",
            "thread/started",
            "skills/list",
        ]);
        expect(loginRequest).toEqual({
            eventType: "request",
            method: "account/login/start",
            params: {
                type: "apiKey",
                apiKey: "TOKEN",
            }
        });
        expect(loginResponse).toEqual({
            eventType: "response",
            type: "apiKey",
        });
        expect(threadStartResponse).toMatchObject({
            eventType: "response",
            modelProvider: "openai",
            approvalPolicy: "on-request",
            approvalsReviewer: "approvalsReviewer",
        });
        const authenticatedResponse = await keyFixture.getCodexAcpAgent().extMethod("authentication/status", {});
        expect(authenticatedResponse).toEqual({type: "api-key"});

        await keyFixture.getCodexAcpAgent().logout({});
        const logoutResponse = await keyFixture.getCodexAcpAgent().extMethod("authentication/status", {});
        expect(logoutResponse).toEqual({type: "unauthenticated"});
    });

    it('should authenticate with CODEX_API_KEY from the environment', async () => {
        const envFixture = createTestFixture();
        const codexAcpAgent = envFixture.getCodexAcpAgent();
        vi.stubEnv(CODEX_API_KEY_ENV_VAR, "CODEX_ENV_TOKEN");
        vi.stubEnv(OPENAI_API_KEY_ENV_VAR, "OPENAI_ENV_TOKEN");

        await codexAcpAgent.initialize({protocolVersion: 1});
        await envFixture.getCodexAcpClient().logout();
        envFixture.clearCodexConnectionDump();

        await codexAcpAgent.authenticate({methodId: "api-key"});

        const transportEvents = envFixture.getCodexConnectionEvents([]);
        const loginRequest = transportEvents.find(event =>
            event.eventType === "request" &&
            "method" in event &&
            event.method === "account/login/start"
        );
        expect(loginRequest).toEqual({
            eventType: "request",
            method: "account/login/start",
            params: {
                type: "apiKey",
                apiKey: "CODEX_ENV_TOKEN",
            }
        });
        await expect(codexAcpAgent.extMethod("authentication/status", {})).resolves.toEqual({type: "api-key"});
    });

    it('should fall back to OPENAI_API_KEY from the environment', async () => {
        const envFixture = createTestFixture();
        const codexAcpAgent = envFixture.getCodexAcpAgent();
        vi.stubEnv(CODEX_API_KEY_ENV_VAR, "");
        vi.stubEnv(OPENAI_API_KEY_ENV_VAR, "OPENAI_ENV_TOKEN");

        await codexAcpAgent.initialize({protocolVersion: 1});
        await envFixture.getCodexAcpClient().logout();
        envFixture.clearCodexConnectionDump();

        await codexAcpAgent.authenticate({methodId: "api-key"});

        const transportEvents = envFixture.getCodexConnectionEvents([]);
        const loginRequest = transportEvents.find(event =>
            event.eventType === "request" &&
            "method" in event &&
            event.method === "account/login/start"
        );
        expect(loginRequest).toEqual({
            eventType: "request",
            method: "account/login/start",
            params: {
                type: "apiKey",
                apiKey: "OPENAI_ENV_TOKEN",
            }
        });
        await expect(codexAcpAgent.extMethod("authentication/status", {})).resolves.toEqual({type: "api-key"});
    });

    it('should report a clear error when the selected API key env var is missing', async () => {
        const envFixture = createTestFixture();
        const codexAcpAgent = envFixture.getCodexAcpAgent();
        vi.stubEnv(CODEX_API_KEY_ENV_VAR, "");
        vi.stubEnv(OPENAI_API_KEY_ENV_VAR, "");

        await expect(codexAcpAgent.authenticate({methodId: "api-key"}))
            .rejects.toThrow(`${CODEX_API_KEY_ENV_VAR} or ${OPENAI_API_KEY_ENV_VAR} is not set`);
    });

    it('should not start ChatGPT login when already authenticated', async () => {
        const chatGptFixture = createCodexMockTestFixture();
        const codexAppServerClient = chatGptFixture.getCodexAppServerClient();
        const accountReadSpy = vi.spyOn(codexAppServerClient, "accountRead").mockResolvedValue({
            account: { type: "chatgpt", email: "test@example.com", planType: "pro", workspaceName: null },
            userId: null,
            requiresOpenaiAuth: false,
        });
        const accountLoginSpy = vi.spyOn(codexAppServerClient, "accountLogin");

        await expect(chatGptFixture.getCodexAcpAgent().authenticate({methodId: "chat-gpt"}))
            .resolves.toEqual({});

        expect(accountReadSpy).toHaveBeenCalledWith({refreshToken: true});
        expect(accountLoginSpy).not.toHaveBeenCalled();
    });

    function createDeviceCodeFixture() {
        const deviceFixture = createCodexMockTestFixture();
        const codexAppServerClient = deviceFixture.getCodexAppServerClient();
        vi.spyOn(codexAppServerClient, "accountRead").mockResolvedValue({
            account: null,
            userId: null,
            requiresOpenaiAuth: true,
        });
        vi.spyOn(codexAppServerClient, "accountLogin").mockResolvedValue({
            type: "chatgptDeviceCode",
            loginId: "login-1",
            verificationUrl: "https://example.com/device",
            userCode: "ABCD-1234",
        });
        let loginCompleted: ((event: unknown) => void) | undefined;
        vi.spyOn(codexAppServerClient.connection, "onNotification").mockImplementation(((method: unknown, handler: (event: unknown) => void) => {
            if (method === "account/login/completed") {
                loginCompleted = handler;
            }
            return { dispose: () => {} };
        }) as never);
        return {
            deviceFixture,
            codexAppServerClient,
            completeLogin: (success: boolean) => loginCompleted?.({ loginId: "login-1", success, error: null }),
            loginCompletedSubscribed: () => loginCompleted !== undefined,
        };
    }

    it('should authenticate with ChatGPT device code via URL elicitation', async () => {
        const { deviceFixture, completeLogin, loginCompletedSubscribed } = createDeviceCodeFixture();
        const codexAcpAgent = deviceFixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({
            protocolVersion: 1,
            clientCapabilities: { elicitation: { url: {} } },
        });
        deviceFixture.setElicitationResponse({ action: "accept" });

        const authPromise = codexAcpAgent.authenticate({ methodId: "chat-gpt-device-code" }, 42);
        await vi.waitFor(() => expect(loginCompletedSubscribed()).toBe(true));
        completeLogin(true);
        await expect(authPromise).resolves.toEqual({});

        const elicitationRequest = deviceFixture.getAcpConnectionEvents([])
            .find(event => event.method === "createElicitation");
        expect(elicitationRequest?.args[0]).toEqual({
            mode: "url",
            requestId: 42,
            elicitationId: "login-1",
            url: "https://example.com/device",
            message: expect.stringContaining("ABCD-1234"),
        });
        const elicitationComplete = deviceFixture.getAcpConnectionEvents([])
            .find(event => event.method === "completeElicitation");
        expect(elicitationComplete?.args[0]).toEqual({
            elicitationId: "login-1",
        });
    });

    it.each(["decline", "cancel"] as const)('should cancel ChatGPT device code login when URL elicitation is answered with %s', async (action) => {
        const { deviceFixture, codexAppServerClient } = createDeviceCodeFixture();
        const codexAcpAgent = deviceFixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({
            protocolVersion: 1,
            clientCapabilities: { elicitation: { url: {} } },
        });
        const cancelSpy = vi.spyOn(codexAppServerClient, "accountLoginCancel")
            .mockResolvedValue({ status: "canceled" });
        deviceFixture.setElicitationResponse({ action });

        await expect(codexAcpAgent.authenticate({ methodId: "chat-gpt-device-code" }, 42))
            .rejects.toMatchObject({
                code: -32000,
                message: "Authentication required: Sign-in did not complete",
                data: { methodId: "chat-gpt-device-code" },
            });
        expect(cancelSpy).toHaveBeenCalledWith({ loginId: "login-1" });
        expect(deviceFixture.getAcpConnectionEvents([])
            .some(event => event.method === "completeElicitation"))
            .toBe(false);
    });

    it('should report an incomplete sign-in when ChatGPT device code login fails', async () => {
        const { deviceFixture, completeLogin, loginCompletedSubscribed } = createDeviceCodeFixture();
        const codexAcpAgent = deviceFixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({
            protocolVersion: 1,
            clientCapabilities: { elicitation: { url: {} } },
        });
        deviceFixture.setElicitationResponse({ action: "accept" });

        const authPromise = codexAcpAgent.authenticate({ methodId: "chat-gpt-device-code" }, 42);
        await vi.waitFor(() => expect(loginCompletedSubscribed()).toBe(true));
        completeLogin(false);
        await expect(authPromise).rejects.toMatchObject({
            code: -32000,
            message: "Authentication required: Sign-in did not complete",
            data: { methodId: "chat-gpt-device-code" },
        });
    });

    it('should complete URL elicitation when login finishes before the elicitation response', async () => {
        const { deviceFixture, completeLogin, loginCompletedSubscribed } = createDeviceCodeFixture();
        const codexAcpAgent = deviceFixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({
            protocolVersion: 1,
            clientCapabilities: { elicitation: { url: {} } },
        });
        deviceFixture.setElicitationResponse(new Promise(() => {}));

        const authPromise = codexAcpAgent.authenticate({ methodId: "chat-gpt-device-code" }, 42);
        await vi.waitFor(() => expect(loginCompletedSubscribed()).toBe(true));
        completeLogin(true);
        await expect(authPromise).resolves.toEqual({});

        const elicitationComplete = deviceFixture.getAcpConnectionEvents([])
            .find(event => event.method === "completeElicitation");
        expect(elicitationComplete?.args[0]).toEqual({
            elicitationId: "login-1",
        });
    });

    it('should reject ChatGPT device code auth when the client lacks URL elicitation', async () => {
        const { deviceFixture } = createDeviceCodeFixture();
        const codexAcpAgent = deviceFixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({ protocolVersion: 1 });

        await expect(codexAcpAgent.authenticate({ methodId: "chat-gpt-device-code" }, 42))
            .rejects.toThrow("Device code authentication requires URL elicitation support");
    });

    it('should authenticate with a gateway', async () => {
        const gatewayFixture = createTestFixture();
        const codexAcpAgent = gatewayFixture.getCodexAcpAgent();

        await codexAcpAgent.initialize({
            protocolVersion: 1,
            clientCapabilities: {
                auth: {
                    _meta: {
                        gateway: true,
                    }
                }
            }
        });
        await gatewayFixture.getCodexAcpClient().logout();

        const authRequest: CodexAuthRequest = {
            methodId: "gateway",
            _meta: {
                "gateway": {
                    baseUrl: "https://www.example.com",
                    headers: {
                        "Custom-Auth-Header": "TOKEN"
                    }
                }
            }
        };

        await codexAcpAgent.authenticate(authRequest);
        expect(await gatewayFixture.getCodexAcpClient().readAuthRequirement()).toEqual({required: false, account: null});

        const authenticatedResponse = await gatewayFixture.getCodexAcpAgent().extMethod("authentication/status", {});
        expect(authenticatedResponse).toEqual({type: "gateway", name: "custom-gateway"});

        const newSessionResponse = await codexAcpAgent.newSession({cwd: "", mcpServers: []});
        expect(newSessionResponse.sessionId).toBeDefined();
    });

    it('should show account in /status for api key auth and hide it for gateway auth', async () => {
        const authFixture = createTestFixture();
        const codexAcpAgent = authFixture.getCodexAcpAgent();

        await codexAcpAgent.initialize({
            protocolVersion: 1,
            clientCapabilities: {
                auth: {
                    _meta: {
                        gateway: true,
                    }
                }
            }
        });
        await authFixture.getCodexAcpClient().logout();

        await codexAcpAgent.authenticate({
            methodId: "api-key",
            _meta: { "api-key": { apiKey: "TOKEN" } }
        });
        const apiKeySession = await codexAcpAgent.newSession({cwd: "", mcpServers: []});
        authFixture.clearAcpConnectionDump();

        await codexAcpAgent.prompt({
            sessionId: apiKeySession.sessionId,
            prompt: [{ type: "text", text: "/status" }]
        });

        const apiKeyStatusDump = authFixture.getAcpConnectionDump([]);
        expect(apiKeyStatusDump).toContain("**Account:** API key configured");

        await codexAcpAgent.authenticate({
            methodId: "gateway",
            _meta: {
                "gateway": {
                    baseUrl: "https://www.example.com",
                    headers: {
                        "Custom-Auth-Header": "TOKEN"
                    }
                }
            }
        });
        const gatewaySession = await codexAcpAgent.newSession({cwd: "", mcpServers: []});
        authFixture.clearAcpConnectionDump();

        await codexAcpAgent.prompt({
            sessionId: gatewaySession.sessionId,
            prompt: [{ type: "text", text: "/status" }]
        });

        const gatewayStatusDump = authFixture.getAcpConnectionDump([]);
        expect(gatewayStatusDump).toContain("**Account:** not logged in");
    });

    it('supports legacy authentication/logout ext method', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        const logoutSpy = vi.spyOn(codexAcpAgent, "logout").mockResolvedValue();

        await expect(codexAcpAgent.extMethod("authentication/logout", {})).resolves.toEqual({});
        expect(logoutSpy).toHaveBeenCalledWith({});
    });

    it('sets the session additional skill roots before thread start, without a skill reload', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        const extraRootsSetSpy = vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        const listSkillsSpy = vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({ data: [] });
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart").mockResolvedValue({
            thread: { id: "thread-id" } as any,
            model: "gpt-5",
            modelProvider: "openai",
            cwd: "/workspace",
            approvalPolicy: "on-request",
            sandbox: "workspace-write",
            reasoningEffort: "medium",
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [{
                id: "gpt-5",
                model: "gpt-5",
                upgrade: null,
                upgradeInfo: null,
                availabilityNux: null,
                modelSpecialty: null,
                multiAgentVersion: null,
                availableAccessPrograms: null,
                displayName: "gpt-5",
                description: "test model",
                hidden: false,
                supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "balanced" }],
                defaultReasoningEffort: "medium",
                inputModalities: ["text"],
                supportsPersonality: false,
                additionalSpeedTiers: [],
                serviceTiers: [],
                defaultServiceTier: null,
                isDefault: true
            }],
            nextCursor: null
        });

        await codexAcpClient.newSession({
            cwd: "/workspace",
            mcpServers: [],
            _meta: {
                additionalRoots: ["/skills/one", " /skills/two ", 7]
            }
        });

        expect(extraRootsSetSpy).toHaveBeenCalledWith({
            extraRoots: ["/skills/one/.agents/skills", "/skills/two/.agents/skills"],
        });
        expect(extraRootsSetSpy.mock.invocationCallOrder[0]!).toBeLessThan(threadStartSpy.mock.invocationCallOrder[0]!);
        expect(listSkillsSpy).not.toHaveBeenCalled();
    });

    it('passes AIR custom instructions to thread start', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart").mockResolvedValue({
            thread: {id: "thread-id"} as any,
            model: "gpt-5",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        await codexAcpClient.newSession({
            cwd: "/workspace",
            mcpServers: [],
            _meta: {
                jetbrains: {
                    air: {
                        customInstructions: "Follow the project rules.",
                    },
                },
            },
        });

        expect(threadStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            developerInstructions: "Follow the project rules.",
        }));
    });

    it('ignores malformed AIR custom instructions', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart").mockResolvedValue({
            thread: {id: "thread-id"} as any,
            model: "gpt-5",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        await codexAcpClient.newSession({
            cwd: "/workspace",
            mcpServers: [],
            _meta: {jetbrains: {air: {customInstructions: 42}}},
        });

        expect(threadStartSpy.mock.calls[0]![0].developerInstructions).toBeUndefined();
    });

    it('prefers ACP additional directories over legacy meta roots for new session skill discovery', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        const extraRootsSetSpy = vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        const listSkillsSpy = vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart").mockResolvedValue({
            thread: {id: "thread-id"} as any,
            model: "gpt-5",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        const session = await codexAcpClient.newSession({
            cwd: "/workspace",
            additionalDirectories: ["/workspace/extra", "/workspace", "/workspace/extra"],
            mcpServers: [],
            _meta: {
                additionalRoots: ["/skills/one", "/workspace/extra", "/workspace"],
            },
        });

        expect(session.additionalDirectories).toEqual(["/workspace/extra"]);
        expect(extraRootsSetSpy).toHaveBeenCalledWith({
            extraRoots: ["/workspace/extra/.agents/skills"],
        });
        expect(extraRootsSetSpy.mock.invocationCallOrder[0]!).toBeLessThan(threadStartSpy.mock.invocationCallOrder[0]!);
        expect(listSkillsSpy).not.toHaveBeenCalled();

        const threadStartRequest = threadStartSpy.mock.calls[0]![0];
        expect(threadStartRequest.config?.["projects"]).toEqual({
            "/workspace": {trust_level: "trusted"},
            "/workspace/extra": {trust_level: "trusted"},
        });
        expect(threadStartRequest.config?.["sandbox_workspace_write"]).toEqual({
            writable_roots: ["/workspace/extra"],
        });
        expect(threadStartRequest.config?.["features"]).toMatchObject({
            cwd_relative_turn_diffs: false,
        });
    });

    function createPermissionProfileFixture(
        config: Record<string, unknown>,
        readRequirements: () => Promise<unknown> = async () => ({requirements: null}),
    ) {
        vi.stubEnv("INITIAL_AGENT_MODE", undefined);
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const configReadSpy = vi.spyOn(codexAppServerClient, "configRead").mockResolvedValue({config} as any);
        vi.spyOn(codexAppServerClient, "configRequirementsRead").mockImplementation(readRequirements as any);
        const listPermissionProfilesSpy = vi.spyOn(codexAppServerClient, "listPermissionProfiles")
            .mockResolvedValueOnce({
                data: [{id: ":workspace", description: null, allowed: true}],
                nextCursor: "next-page",
            })
            .mockResolvedValueOnce({
                data: [{id: "team-default", description: "Team default permissions", allowed: true}],
                nextCursor: null,
            });
        const threadResponse = {
            thread: {id: "thread-id", turns: [], status: {type: "idle"}},
            model: "gpt-5",
            modelProvider: "openai",
            reasoningEffort: "medium",
            serviceTier: null,
            activePermissionProfile: {id: "team-default", extends: ":workspace"},
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
        };
        const threadStart = vi.spyOn(codexAppServerClient, "threadStart").mockResolvedValue(threadResponse as any);
        vi.spyOn(codexAppServerClient, "threadResume").mockResolvedValue(threadResponse as any);
        vi.spyOn(codexAppServerClient, "threadFork").mockResolvedValue(threadResponse as any);
        vi.spyOn(codexAppServerClient, "threadReadWithHistory").mockResolvedValue({thread: threadResponse.thread} as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });
        return {codexAcpAgent, listPermissionProfilesSpy, configReadSpy, threadStart};
    }

    it("preserves inherited trust for additional directories outside the working directory's config layers", async () => {
        const dir = await realpath(await mkdtemp(join(tmpdir(), "codex-acp-roots-")));
        onTestFinished(() => rm(dir, {recursive: true, force: true}));
        const cwd = join(dir, "workspace");
        const project = join(dir, "project");
        const child = join(project, "child");
        const alias = join(dir, "alias");
        await mkdir(cwd);
        await mkdir(child, {recursive: true});
        await writeFile(join(project, "project.marker"), "");
        await symlink(child, alias, "junction");
        const {codexAcpAgent, threadStart} = createPermissionProfileFixture({
            project_root_markers: ["project.marker"], projects: {[project]: {trust_level: "untrusted"}},
        });

        await codexAcpAgent.newSession({cwd, additionalDirectories: [child, alias], mcpServers: []});

        expect(threadStart.mock.calls[0]![0].config).toMatchObject({
            sandbox_workspace_write: {writable_roots: [child, alias]},
        });
        expect(threadStart.mock.calls[0]![0].config?.["projects"]).toEqual({[cwd]: {trust_level: "trusted"}});
    });

    it.each([
        "newSession", "loadSession", "resumeSession", "forkSession",
    ] as const)('restores a custom profile via %s with configured approvals', async method => {
        const {codexAcpAgent, listPermissionProfilesSpy, configReadSpy} = createPermissionProfileFixture({
            approval_policy: "never",
            approvals_reviewer: "auto_review",
        });

        const session = await codexAcpAgent[method]({cwd: "/workspace", mcpServers: [], sessionId: "thread-id"});

        expect(listPermissionProfilesSpy).toHaveBeenNthCalledWith(1, {cwd: "/workspace", cursor: null});
        expect(listPermissionProfilesSpy).toHaveBeenNthCalledWith(2, {cwd: "/workspace", cursor: "next-page"});
        expect(configReadSpy).toHaveBeenCalledWith({includeLayers: true, cwd: "/workspace"});
        expect(session.modes?.currentModeId).toBe("permission-profile:team-default");
        expect(session.configOptions?.find(option => option.id === "mode")?.currentValue)
            .toBe("permission-profile:team-default");
        expect(codexAcpAgent.getSessionState("thread-id").agentMode).toMatchObject({
            permissionProfileId: "team-default",
            approvalPolicy: "never",
            approvalsReviewer: "auto_review",
        });
    });

    it.each([
        "newSession", "loadSession", "resumeSession", "forkSession",
    ] as const)('offers only the modes that managed requirements allow via %s', async method => {
        const {codexAcpAgent} = createPermissionProfileFixture({}, async () => ({
            requirements: {allowedApprovalsReviewers: ["user"], allowedApprovalPolicies: null, allowedSandboxModes: null},
        }));

        const session = await codexAcpAgent[method]({cwd: "/workspace", mcpServers: [], sessionId: "thread-id"});

        expect(session.modes?.availableModes.map(mode => mode.id))
            .toEqual(["read-only", "workspace-write", "agent-full-access", "permission-profile:team-default"]);
    });

    it('offers every mode when Codex cannot read the requirements', async () => {
        const {codexAcpAgent} = createPermissionProfileFixture({}, async () => {
            throw new Error("method not found");
        });

        const session = await codexAcpAgent.newSession({cwd: "/workspace", mcpServers: []});

        expect(session.modes?.availableModes.map(mode => mode.id))
            .toEqual([...AgentMode.all().map(mode => mode.id), "permission-profile:team-default"]);
    });

    it.each([
        {
            configCase: "absent approval defaults", config: {},
            expected: {approvalPolicy: "on-request", approvalsReviewer: "user"},
        },
        {
            configCase: "configured automatic approvals",
            config: {approval_policy: "never", approvals_reviewer: "auto_review"},
            expected: {approvalPolicy: "never", approvalsReviewer: "auto_review"},
        },
    ])('uses $configCase for custom profile modes', async ({config, expected}) => {
        const {codexAcpAgent} = createPermissionProfileFixture(config);

        await codexAcpAgent.newSession({cwd: "/workspace", mcpServers: []});

        expect(codexAcpAgent.getSessionState("thread-id").agentMode).toMatchObject(expected);
    });

    it('applies ACP additional directories to resumed and loaded sessions explicitly', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const threadResumeSpy = vi.spyOn(codexAppServerClient, "threadResume").mockResolvedValue({
            thread: {id: "thread-id"} as any,
            model: "gpt-5",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        const threadReadSpy = vi.spyOn(codexAppServerClient, "threadReadWithHistory").mockResolvedValue({
            thread: {id: "thread-id", turns: []} as any,
        });
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        const resumed = await codexAcpClient.resumeSession({
            sessionId: "resume-id",
            cwd: "/workspace",
            additionalDirectories: ["/workspace/resume-extra"],
        });
        const loaded = await codexAcpClient.loadSession({
            sessionId: "load-id",
            cwd: "/workspace",
            additionalDirectories: ["/workspace/load-extra"],
            mcpServers: [],
        });

        expect(threadResumeSpy.mock.calls.every(([params]) => params.excludeTurns === true)).toBe(true);
        expect(resumed.additionalDirectories).toEqual(["/workspace/resume-extra"]);
        expect(loaded.additionalDirectories).toEqual(["/workspace/load-extra"]);
        expect(threadResumeSpy.mock.calls[0]![0].config?.["projects"]).toEqual({
            "/workspace": {trust_level: "trusted"},
            "/workspace/resume-extra": {trust_level: "trusted"},
        });
        expect(threadResumeSpy.mock.calls[1]![0].config?.["projects"]).toEqual({
            "/workspace": {trust_level: "trusted"},
            "/workspace/load-extra": {trust_level: "trusted"},
        });
        expect(threadReadSpy).toHaveBeenCalledWith("thread-id");
    });

    it('forks an ACP session through thread/fork with the requested workspace', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const threadForkSpy = vi.spyOn(codexAppServerClient, "threadFork").mockResolvedValue({
            thread: {id: "fork-id"} as any,
            model: "gpt-5",
            modelProvider: "openai",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        const threadUnsubscribeSpy = vi.spyOn(codexAppServerClient, "threadUnsubscribe").mockResolvedValue({
            status: "unsubscribed",
        });
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        const forked = await codexAcpClient.forkSession({
            sessionId: "source-id",
            cwd: "/workspace",
            additionalDirectories: ["/workspace/extra"],
            mcpServers: [],
        });

        expect(forked.sessionId).toBe("fork-id");
        expect(forked.additionalDirectories).toEqual(["/workspace/extra"]);
        expect(threadForkSpy).toHaveBeenCalledWith(expect.objectContaining({
            excludeTurns: true,
            threadId: "source-id",
            cwd: "/workspace",
            config: expect.objectContaining({
                projects: {
                    "/workspace": {trust_level: "trusted"},
                    "/workspace/extra": {trust_level: "trusted"},
                },
            }),
        }));
        expect(threadUnsubscribeSpy).not.toHaveBeenCalled();
    });

    it('maps an AIR fork message id to the containing Codex turn', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAppServerClient, "threadReadWithHistory").mockResolvedValue({
            thread: {
                id: "source-id",
                turns: [
                    {id: "turn-1", items: [{id: "item-1"}]},
                    {id: "turn-2", items: [{id: "agent-message-2"}]},
                ],
            },
        } as any);
        const threadForkSpy = vi.spyOn(codexAppServerClient, "threadFork").mockResolvedValue({
            thread: {id: "fork-id"},
            model: "gpt-5",
            modelProvider: "openai",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        await codexAcpClient.forkSession({
            sessionId: "source-id",
            cwd: "/workspace",
            _meta: {
                jetbrains: {air: {fork: {version: 1, messageId: "agent-message-2:segment:0"}}},
            },
        });

        expect(threadForkSpy).toHaveBeenCalledWith(expect.objectContaining({
            excludeTurns: true,
            threadId: "source-id",
            lastTurnId: "turn-2",
        }));
    });

    it('maps a persisted AIR message fingerprint when Codex item ids changed', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAppServerClient, "threadRead").mockResolvedValue({
            thread: {id: "source-id", turns: []},
        } as any);
        vi.spyOn(codexAppServerClient, "threadTurnsList")
            .mockResolvedValueOnce({data: [{id: "turn-2", items: []}], nextCursor: null, backwardsCursor: null} as any)
            .mockResolvedValueOnce({
                data: [
                    {id: "turn-1", items: [{type: "agentMessage", id: "new-item-1", text: "Same answer"}]},
                    {id: "turn-2", items: [{type: "agentMessage", id: "new-item-2", text: "Same answer"}]},
                ],
                nextCursor: null, backwardsCursor: null,
            } as any);
        const threadForkSpy = vi.spyOn(codexAppServerClient, "threadFork").mockResolvedValue({
            thread: {id: "fork-id"},
            model: "gpt-5",
            modelProvider: "openai",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        await codexAcpClient.forkSession({
            sessionId: "source-id",
            cwd: "/workspace",
            _meta: {
                jetbrains: {air: {fork: {
                    version: 1,
                    messageId: "old-item-2",
                    messageFingerprint: "sha256:41153d2b46c2869f4021958d44dac18888247fd999507c28970be299a8de4a0f",
                    messageOccurrence: 2,
                }}},
            },
        });

        expect(threadForkSpy).toHaveBeenCalledWith(expect.objectContaining({
            excludeTurns: true,
            threadId: "source-id",
            lastTurnId: "turn-2",
        }));
    });

    it('restores collaboration mode for resumed and loaded sessions', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        // Codex sends no thread/settings/updated on a resume. Only the response holds the mode.
        vi.spyOn(codexAppServerClient, "threadResume").mockImplementation(async ({threadId}) => ({
            thread: {id: threadId},
            model: "gpt-5",
            modelProvider: "openai",
            reasoningEffort: "medium",
            serviceTier: null,
            collaborationMode: {mode: "plan", settings: {}},
        } as any));
        vi.spyOn(codexAppServerClient, "threadReadWithHistory").mockImplementation(async (threadId) => ({
            thread: {id: threadId, turns: []},
        } as any));
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        const resumed = await codexAcpAgent.resumeSession({
            sessionId: "resume-id",
            cwd: "/workspace",
        });
        const loaded = await codexAcpAgent.loadSession({
            sessionId: "load-id",
            cwd: "/workspace",
            mcpServers: [],
        });

        expect(codexAcpAgent.getSessionState("resume-id").collaborationMode).toBe("plan");
        expect(codexAcpAgent.getSessionState("load-id").collaborationMode).toBe("plan");
        expect(resumed.configOptions?.find(option => option.id === "collaboration_mode")).toMatchObject({currentValue: "plan"});
        expect(loaded.configOptions?.find(option => option.id === "collaboration_mode")).toMatchObject({currentValue: "plan"});
    });

    it('forgets the settings of a thread when its session closes', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        vi.spyOn(codexAppServerClient, "threadUnsubscribe").mockResolvedValue({} as any);
        mockFixture.sendServerNotification({
            method: "thread/settings/updated",
            params: {threadId: "thread-id", threadSettings: {collaborationMode: {mode: "plan", settings: {}}}},
        } as any);
        expect(codexAppServerClient.getThreadSettings("thread-id")?.collaborationMode.mode).toBe("plan");

        await codexAcpClient.closeSession("thread-id");

        expect(codexAppServerClient.getThreadSettings("thread-id")).toBeUndefined();
    });

    it('uses configured model provider when resuming sessions without an explicit provider', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAppServerClient, "configRead").mockResolvedValue({
            config: {
                model_provider: "azure",
            },
        } as any);
        const threadResumeSpy = vi.spyOn(codexAppServerClient, "threadResume").mockResolvedValue({
            thread: {id: "thread-id"} as any,
            model: "gpt-5",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "threadReadWithHistory").mockResolvedValue({
            thread: {id: "thread-id", turns: []} as any,
        });
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        await codexAcpClient.resumeSession({
            sessionId: "resume-id",
            cwd: "/workspace",
        });
        await codexAcpClient.loadSession({
            sessionId: "load-id",
            cwd: "/workspace",
            mcpServers: [],
        });

        expect(threadResumeSpy.mock.calls[0]![0].modelProvider).toBe("azure");
        expect(threadResumeSpy.mock.calls[1]![0].modelProvider).toBe("azure");
    });

    it('tracks configured model provider auth state for resumed and loaded sessions', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        const getAccountSpy = vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({
            account: null,
            userId: null,
            requiresOpenaiAuth: true,
        });
        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAppServerClient, "configRead").mockResolvedValue({
            config: {
                model_provider: "azure",
            },
        } as any);
        const threadResumeSpy = vi.spyOn(codexAppServerClient, "threadResume").mockResolvedValue({
            thread: {id: "thread-id"} as any,
            model: "gpt-5",
            modelProvider: "azure",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "threadReadWithHistory").mockResolvedValue({
            thread: {id: "thread-id", turns: []} as any,
        });
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        await codexAcpAgent.resumeSession({
            sessionId: "resume-id",
            cwd: "/workspace",
        });
        await codexAcpAgent.loadSession({
            sessionId: "load-id",
            cwd: "/workspace",
            mcpServers: [],
        });

        expect(threadResumeSpy.mock.calls[0]![0].modelProvider).toBe("azure");
        expect(threadResumeSpy.mock.calls[1]![0].modelProvider).toBe("azure");
        expect(getAccountSpy).not.toHaveBeenCalled();
        expect(codexAcpAgent.getSessionState("resume-id")).toMatchObject({
            account: null,
            authConfigured: true,
            authProvider: "azure",
        });
        expect(codexAcpAgent.getSessionState("load-id")).toMatchObject({
            account: null,
            authConfigured: true,
            authProvider: "azure",
        });
    });

    it('rejects malformed ACP additional directories', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();

        await expect(codexAcpClient.newSession({
            cwd: "/workspace",
            additionalDirectories: ["relative"],
            mcpServers: [],
        })).rejects.toThrow("additionalDirectories entries must be absolute paths");
        await expect(codexAcpClient.newSession({
            cwd: "/workspace",
            additionalDirectories: [""],
            mcpServers: [],
        })).rejects.toThrow("additionalDirectories entries must not be empty");
        await expect(codexAcpClient.newSession({
            cwd: "/workspace",
            additionalDirectories: [null],
            mcpServers: [],
        } as unknown as acp.NewSessionRequest)).rejects.toThrow("additionalDirectories entries must be strings");
    });

    it('sanitizes whitespace in ACP MCP server names before adding them to Codex config', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAppServerClient, "configRead").mockResolvedValue({
            config: {
                mcp_servers: {
                    shared_mcp: {
                        url: "https://example.com/mcp",
                    },
                },
            },
        } as any);
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart").mockResolvedValue({
            thread: {id: "thread-id"} as any,
            model: "gpt-5",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [createTestModel({id: "gpt-5"})],
            nextCursor: null,
        });

        await codexAcpClient.newSession({
            cwd: "/workspace",
            mcpServers: [{
                name: "shared mcp",
                command: "npx",
                args: ["shared"],
                env: [],
            }, {
                name: "stdio server\tone",
                command: "npx",
                args: ["stdio"],
                env: [{name: "EXAMPLE", value: "1"}],
            }, {
                type: "http",
                name: "http\nserver\u00a0two",
                url: "https://example.com/http",
                headers: [{name: "Authorization", value: "Bearer token"}],
            }],
        });

        const threadStartRequest = threadStartSpy.mock.calls[0]![0];
        expect(threadStartRequest.config?.["mcp_servers"]).toEqual({
            stdio_server_one: {
                command: "npx",
                args: ["stdio"],
                env: {EXAMPLE: "1"},
            },
            http_server_two: {
                url: "https://example.com/http",
                http_headers: {Authorization: "Bearer token"},
            },
        });
    });

    it('waits for typed mcp startup status updates and returns terminal states', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        const startupPromise = codexAcpClient.awaitMcpServerStartup(
            ["alpha", "beta"],
            codexAppServerClient.mcpStartup.version(),
            {threadId: "thread-id"},
        );

        mockFixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "thread-id", name: "alpha", status: "starting", error: null }
        });
        mockFixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "thread-id", name: "beta", status: "starting", error: null }
        });
        mockFixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "thread-id", name: "alpha", status: "ready", error: null }
        });
        mockFixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "thread-id", name: "beta", status: "ready", error: null }
        });

        const startup = await startupPromise;

        expect(startup).toEqual({
            ready: ["alpha", "beta"],
            failed: [],
            cancelled: [],
        });
    });

    it('waits for all MCP servers before completing new session and forwards failures', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAcpAgent, "checkAuthorization").mockResolvedValue(null);
        const threadStartSpy = vi.spyOn(codexAppServerClient, "threadStart").mockResolvedValue({
            thread: { id: "thread-id" } as any,
            model: "gpt-5",
            reasoningEffort: "medium",
        } as any);
        vi.spyOn(codexAppServerClient, "listModels").mockResolvedValue({
            data: [{
                id: "gpt-5",
                name: "GPT-5",
                inputModalities: ["text"],
                supportedReasoningEfforts: [],
            }],
            hasMore: false,
        } as any);
        vi.spyOn(codexAppServerClient, "accountRead").mockResolvedValue({
            requiresOpenaiAuth: false,
            account: null,
        } as any);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({ data: [] });
        const readyMcpServer = {
            name: "ready-mcp",
            command: "npx",
            args: ["ready"],
            env: [],
        } as unknown as acp.McpServerStdio;
        const brokenMcpServer = {
            name: "broken-mcp",
            command: "npx",
            args: ["broken"],
            env: [],
        } as unknown as acp.McpServerStdio;

        const sessionPromise = codexAcpAgent.newSession({
            cwd: "/workspace",
            mcpServers: [readyMcpServer, brokenMcpServer],
            _meta: {mcpStartupAwaitTimeoutMs: 30_000},
        });
        let sessionSettled = false;
        void sessionPromise.then(
            () => { sessionSettled = true; },
            () => { sessionSettled = true; },
        );

        await vi.waitFor(() => expect(threadStartSpy).toHaveBeenCalled());

        mockFixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "thread-id", name: "ready-mcp", status: "ready", error: null }
        });
        mockFixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "thread-id", name: "broken-mcp", status: "starting", error: null }
        });

        await flushAsyncWork();
        expect(sessionSettled).toBe(false);

        mockFixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "thread-id", name: "broken-mcp", status: "failed", error: "boom" }
        });

        const session = await sessionPromise;

        await vi.waitFor(() => {
            const dump = mockFixture.getAcpConnectionDump([]);
            expect(dump).toContain('"sessionId": "thread-id"');
            expect(dump).toContain('"sessionUpdate": "tool_call"');
            expect(dump).toMatch(/"toolCallId": "mcp_startup\.broken-mcp\.[0-9a-f-]{36}"/);
            expect(dump).toContain('MCP server `broken-mcp` failed to start: boom');
        });

        expect(session.sessionId).toBe("thread-id");
    });

    it('waits for MCP startup before completing session resume', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const mcpStartup = deferred<McpStartupResult>();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAcpClient, "resumeSession").mockResolvedValue({
            sessionId: "resume-id",
            currentModelId: "gpt-5[medium]",
            models: [createTestModel({id: "gpt-5"})],
            collaborationMode: "default",
            currentServiceTier: null,
            additionalDirectories: [],
        });
        const awaitMcpStartupSpy = vi.spyOn(codexAcpClient, "awaitMcpServerStartup")
            .mockReturnValue(mcpStartup.promise);

        const resumePromise = codexAcpAgent.resumeSession({
            sessionId: "resume-id",
            cwd: "/workspace",
            mcpServers: [{name: "resume-mcp", command: "npx", args: ["resume"], env: []}],
            _meta: {mcpStartupAwaitTimeoutMs: 30_000},
        });
        let resumeSettled = false;
        void resumePromise.then(
            () => { resumeSettled = true; },
            () => { resumeSettled = true; },
        );

        await vi.waitFor(() => {
            expect(awaitMcpStartupSpy).toHaveBeenCalledWith(["resume-mcp"], expect.any(Number), {threadId: "resume-id", signal: expect.any(AbortSignal)});
        });
        expect(resumeSettled).toBe(false);

        mcpStartup.resolve({ready: ["resume-mcp"], failed: [], cancelled: []});
        await expect(resumePromise).resolves.toMatchObject({
            models: {currentModelId: "gpt-5[medium]"},
        });
    });

    it('does not wait for the startup of MCP servers that the Codex config already defines', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "new-id",
            currentModelId: "gpt-5[medium]",
            models: [createTestModel({id: "gpt-5"})],
            collaborationMode: "default",
            currentServiceTier: null,
            additionalDirectories: [],
            skippedMcpServers: ["codex-mcp"],
        });
        const awaitMcpStartupSpy = vi.spyOn(codexAcpClient, "awaitMcpServerStartup")
            .mockResolvedValue({ready: ["new-mcp"], failed: [], cancelled: []});

        await codexAcpAgent.newSession({
            cwd: "/workspace",
            mcpServers: [
                {name: "codex-mcp", command: "npx", args: ["codex"], env: []},
                {name: "new-mcp", command: "npx", args: ["new"], env: []},
            ],
            _meta: {mcpStartupAwaitTimeoutMs: 30_000},
        });

        expect(awaitMcpStartupSpy).toHaveBeenCalledWith(["new-mcp"], expect.any(Number), {threadId: "new-id", signal: expect.any(AbortSignal)});
    });

    it('reports the MCP servers that the Codex config already defines', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "new-id",
            currentModelId: "gpt-5[medium]",
            models: [createTestModel({id: "gpt-5"})],
            collaborationMode: "default",
            currentServiceTier: null,
            additionalDirectories: [],
            skippedMcpServers: ["codex-mcp"],
        });
        vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockResolvedValue({ready: [], failed: [], cancelled: []});

        await codexAcpAgent.newSession({
            cwd: "/workspace",
            mcpServers: [{name: "codex-mcp", command: "npx", args: ["codex"], env: []}],
        });

        await vi.waitFor(() => {
            const dump = mockFixture.getAcpConnectionDump([]);
            expect(dump).toMatch(/"toolCallId": "mcp_startup\.codex-mcp\.[0-9a-f-]{36}"/);
            expect(dump).toContain('"title": "mcp__codex-mcp__startup"');
            expect(dump).toContain("MCP server `codex-mcp` was not started, because the Codex config already defines an MCP server with this name.");
        });
    });

    it('skips waiting for MCP startup when _meta.mcpStartupAwaitTimeoutMs is <= 0', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const mcpStartup = deferred<McpStartupResult>();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "new-id",
            currentModelId: "gpt-5[medium]",
            models: [createTestModel({id: "gpt-5"})],
            collaborationMode: "default",
            currentServiceTier: null,
            additionalDirectories: [],
        });
        vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockReturnValue(mcpStartup.promise);

        const session = await codexAcpAgent.newSession({
            cwd: "/workspace",
            mcpServers: [{name: "new-mcp", command: "npx", args: ["new"], env: []}],
            _meta: {mcpStartupAwaitTimeoutMs: 0},
        });

        expect(session.sessionId).toBe("new-id");
    });

    it('does not wait for MCP startup when _meta.mcpStartupAwaitTimeoutMs is omitted', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const mcpStartup = deferred<McpStartupResult>();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "new-id",
            currentModelId: "gpt-5[medium]",
            models: [createTestModel({id: "gpt-5"})],
            collaborationMode: "default",
            currentServiceTier: null,
            additionalDirectories: [],
        });
        vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockReturnValue(mcpStartup.promise);

        const session = await codexAcpAgent.newSession({
            cwd: "/workspace",
            mcpServers: [{name: "new-mcp", command: "npx", args: ["new"], env: []}],
        });

        expect(session.sessionId).toBe("new-id");
    });

    it('closes the session when the MCP startup wait fails', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
        vi.spyOn(codexAcpClient, "listSkills").mockResolvedValue({data: []});
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "new-id",
            currentModelId: "gpt-5[medium]",
            models: [createTestModel({id: "gpt-5"})],
            collaborationMode: "default",
            currentServiceTier: null,
            additionalDirectories: [],
        });
        vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockRejectedValue(new Error("app-server exited"));
        const closeSpy = vi.spyOn(codexAcpClient, "closeSession").mockResolvedValue(undefined as never);

        await expect(codexAcpAgent.newSession({
            cwd: "/workspace",
            mcpServers: [{name: "new-mcp", command: "npx", args: ["new"], env: []}],
            _meta: {mcpStartupAwaitTimeoutMs: 5_000},
        })).rejects.toThrow("app-server exited");

        expect(closeSpy).toHaveBeenCalledWith("new-id");
        expect(() => codexAcpAgent.getSessionState("new-id")).toThrow();
    });

    it('stops waiting for MCP startup once _meta.mcpStartupAwaitTimeoutMs elapses', async () => {
        vi.useFakeTimers();
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAcpAgent = mockFixture.getCodexAcpAgent();
            const codexAcpClient = mockFixture.getCodexAcpClient();
            const mcpStartup = deferred<McpStartupResult>();

            vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
            vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
            vi.spyOn(codexAcpClient, "listSkills").mockResolvedValue({data: []});
            vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
                sessionId: "new-id",
                currentModelId: "gpt-5[medium]",
                models: [createTestModel({id: "gpt-5"})],
                collaborationMode: "default",
                currentServiceTier: null,
                additionalDirectories: [],
            });
            vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockReturnValue(mcpStartup.promise);

            const sessionPromise = codexAcpAgent.newSession({
                cwd: "/workspace",
                mcpServers: [{name: "new-mcp", command: "npx", args: ["new"], env: []}],
                _meta: {mcpStartupAwaitTimeoutMs: 5_000},
            });
            let sessionSettled = false;
            void sessionPromise.then(() => { sessionSettled = true; });

            await vi.advanceTimersByTimeAsync(0);
            expect(sessionSettled).toBe(false);

            await vi.advanceTimersByTimeAsync(5_000);
            const session = await sessionPromise;
            expect(session.sessionId).toBe("new-id");
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not reload the skills before a turn', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        const listSkillsSpy = vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({ data: [] });
        const turnStartSpy = vi.spyOn(codexAppServerClient, "turnStart").mockResolvedValue({
            turn: { id: "turn-id", items: [], status: "inProgress", error: null }
        } as any);
        vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
            threadId: "session-id",
            turn: { id: "turn-id", items: [], status: "completed", error: null }
        } as any);

        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(createTestSessionState({
            sessionId: "session-id",
            cwd: "/workspace"
        }));

        const promptRequest: acp.PromptRequest = {
            sessionId: "session-id",
            prompt: [{ type: "text", text: "Hello" }],
        };
        await codexAcpAgent.prompt(promptRequest);
        await flushAsyncWork();

        // Codex reads the skill files again for each turn by itself.
        expect(listSkillsSpy).not.toHaveBeenCalledWith(expect.objectContaining({forceReload: true}));
        expect(listSkillsSpy.mock.invocationCallOrder.every(order => order > turnStartSpy.mock.invocationCallOrder[0]!))
            .toBe(true);
    });

    it.each([
        {fastModeEnabled: false, expectedServiceTier: undefined},
        {fastModeEnabled: true, expectedServiceTier: "fast"},
    ])('only includes serviceTier on the first turn when Fast mode is enabled ($fastModeEnabled)', async ({fastModeEnabled, expectedServiceTier}) => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const turnStartSpy = vi.spyOn(codexAppServerClient, "turnStart").mockResolvedValue({
            turn: createTurn("turn-id", "inProgress"),
        });
        vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
            threadId: "session-id",
            turn: createTurn("turn-id", "completed"),
        });
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(createTestSessionState({
            sessionId: "session-id",
            cwd: "/workspace",
            speedTier: fastModeEnabled ? "fast" : null,
            currentModelSpeedTiers: {fast: true, ultrafast: null},
        }));

        await codexAcpAgent.prompt({
            sessionId: "session-id",
            prompt: [{type: "text", text: "Hello"}],
        });

        expect(turnStartSpy).toHaveBeenCalledTimes(1);
        const params = turnStartSpy.mock.calls[0]![0];
        expect(Object.hasOwn(params, "serviceTier")).toBe(fastModeEnabled);
        expect(params.serviceTier).toBe(expectedServiceTier);
    });

    describe('service tier history', () => {
        function setupServiceTierFixture(fastModeEnabled: boolean) {
            const {mockFixture, sessionState, turnStartSpy} = setupPromptFixture({
                sessionId: "session-id",
                currentModelId: "fast-model[medium]",
                speedTier: fastModeEnabled ? "fast" : null,
                currentModelSpeedTiers: {fast: true, ultrafast: null},
            });
            const appServer = mockFixture.getCodexAppServerClient();
            turnStartSpy.mockRestore();
            vi.spyOn(appServer, "listSkills").mockResolvedValue({data: []});
            const sendRequest = appServer.connection.sendRequest.bind(appServer.connection);
            vi.spyOn(appServer.connection, "sendRequest").mockImplementation((method, ...args) => method === "turn/start"
                ? Promise.resolve({turn: createTurn("turn-id", "inProgress")})
                : sendRequest(method, ...args));
            return {mockFixture, sessionState, turnStartSpy: vi.spyOn(appServer, "turnStart")};
        }

        it.each([
            {change: "Fast is turned off", fastModeEnabled: false, currentModelSupportsFast: true, model: "fast-model[medium]"},
            {change: "the model loses Fast support", fastModeEnabled: true, currentModelSupportsFast: false, model: "slow-model[medium]"},
        ])('clears serviceTier after $change', async ({fastModeEnabled, currentModelSupportsFast, model}) => {
            const {mockFixture, sessionState, turnStartSpy} = setupServiceTierFixture(true);
            const agent = mockFixture.getCodexAcpAgent();
            const request: acp.PromptRequest = {
                sessionId: "session-id",
                prompt: [{type: "text", text: "Hello"}],
            };

            expect(await agent.prompt(request)).toMatchObject({stopReason: "end_turn"});
            sessionState.speedTier = fastModeEnabled ? "fast" : null;
            sessionState.currentModelSpeedTiers = {fast: currentModelSupportsFast, ultrafast: null};
            sessionState.currentModelId = model;
            expect(await agent.prompt(request)).toMatchObject({stopReason: "end_turn"});

            expect(turnStartSpy).toHaveBeenCalledTimes(2);
            expect(turnStartSpy.mock.calls[0]![0]).toHaveProperty("serviceTier", "fast");
            expect(turnStartSpy.mock.calls[1]![0]).toHaveProperty("serviceTier", null);
            expect(Object.hasOwn(turnStartSpy.mock.calls[1]![0], "serviceTier")).toBe(true);
        });

        it('omits serviceTier across turns when Fast was never on', async () => {
            const {mockFixture, turnStartSpy} = setupServiceTierFixture(false);
            const agent = mockFixture.getCodexAcpAgent();
            const request: acp.PromptRequest = {
                sessionId: "session-id",
                prompt: [{type: "text", text: "Hello"}],
            };

            expect(await agent.prompt(request)).toMatchObject({stopReason: "end_turn"});
            expect(await agent.prompt(request)).toMatchObject({stopReason: "end_turn"});

            expect(turnStartSpy).toHaveBeenCalledTimes(2);
            expect(Object.hasOwn(turnStartSpy.mock.calls[0]![0], "serviceTier")).toBe(false);
            expect(Object.hasOwn(turnStartSpy.mock.calls[1]![0], "serviceTier")).toBe(false);
        });

        it.each(["another thread", "session close", "thread closed notification"])(
            'does not carry serviceTier history over to %s', async (lifecycle) => {
                const {mockFixture, sessionState, turnStartSpy} = setupServiceTierFixture(true);
                const agent = mockFixture.getCodexAcpAgent();
                const request: acp.PromptRequest = {
                    sessionId: "session-id",
                    prompt: [{type: "text", text: "Hello"}],
                };
                expect(await agent.prompt(request)).toMatchObject({stopReason: "end_turn"});
                expect(turnStartSpy.mock.calls[0]![0]).toHaveProperty("serviceTier", "fast");

                if (lifecycle === "session close") {
                    await mockFixture.getCodexAcpClient().closeSession(request.sessionId);
                } else if (lifecycle === "thread closed notification") {
                    mockFixture.sendServerNotification({method: "thread/closed", params: {threadId: request.sessionId}});
                } else {
                    request.sessionId = sessionState.sessionId = "other-session-id";
                }
                sessionState.speedTier = null;
                expect(await agent.prompt(request)).toMatchObject({stopReason: "end_turn"});

                expect(turnStartSpy).toHaveBeenCalledTimes(2);
                expect(Object.hasOwn(turnStartSpy.mock.calls[1]![0], "serviceTier")).toBe(false);
            },
        );
    });

    it('applies ACP additional directories to turn skill discovery and sandbox policy', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        const extraRootsSetSpy = vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        const listSkillsSpy = vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const turnStartSpy = vi.spyOn(codexAppServerClient, "turnStart").mockResolvedValue({
            turn: { id: "turn-id", items: [], status: "inProgress", error: null }
        } as any);
        vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
            threadId: "session-id",
            turn: { id: "turn-id", items: [], status: "completed", error: null }
        } as any);

        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(createTestSessionState({
            sessionId: "session-id",
            cwd: "/workspace",
            additionalDirectories: ["/workspace/extra"],
            agentMode: AgentMode.Agent,
        }));

        await codexAcpAgent.prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "Hello" }],
        });

        expect(extraRootsSetSpy).toHaveBeenCalledWith({
            extraRoots: ["/workspace/extra/.agents/skills"],
        });
        expect(listSkillsSpy).not.toHaveBeenCalledWith(expect.objectContaining({forceReload: true}));
        expect(turnStartSpy.mock.calls[0]![0].sandboxPolicy).toMatchObject({
            type: "workspaceWrite",
            writableRoots: ["/workspace/extra"],
        });
        expect(turnStartSpy.mock.calls[0]![0].approvalsReviewer).toBe("auto_review");
    });

    it('uses a custom permission profile without a legacy sandbox policy', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const availableAgentModes = AgentMode.all([{
            id: "team-default",
            description: "Team default permissions",
            allowed: true,
        }]);
        const permissionProfileMode = availableAgentModes.find(mode => mode.permissionProfileId === "team-default")!;

        vi.spyOn(codexAppServerClient, "skillsExtraRootsSet").mockResolvedValue(undefined);
        vi.spyOn(codexAppServerClient, "listSkills").mockResolvedValue({data: []});
        const turnStartSpy = vi.spyOn(codexAppServerClient, "turnStart").mockResolvedValue({
            turn: {id: "turn-id", items: [], status: "inProgress", error: null}
        } as any);
        vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
            threadId: "session-id",
            turn: {id: "turn-id", items: [], status: "completed", error: null}
        } as any);
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(createTestSessionState({
            sessionId: "session-id",
            cwd: "/workspace",
            additionalDirectories: ["/workspace/extra"],
            agentMode: permissionProfileMode,
            availableAgentModes,
        }));

        await codexAcpAgent.prompt({
            sessionId: "session-id",
            prompt: [{type: "text", text: "Hello"}],
        });

        expect(turnStartSpy.mock.calls[0]![0]).toMatchObject({
            approvalPolicy: "on-request",
            approvalsReviewer: "user",
            permissions: "team-default",
            runtimeWorkspaceRoots: ["/workspace", "/workspace/extra"],
        });
        expect(turnStartSpy.mock.calls[0]![0]).not.toHaveProperty("sandboxPolicy");
    });

    function loadNotifications(){
        //TODO collect logs form dev run and then load them from file to speedup
        const serverNotifications: ServerNotification[] = [
            { method: "item/agentMessage/delta", params: { threadId: "string", turnId: "string", itemId: "string", delta: "He", }},
            { method: "item/agentMessage/delta", params: { threadId: "string", turnId: "string", itemId: "string", delta: "ll", }},
            { method: "item/agentMessage/delta", params: { threadId: "string", turnId: "string", itemId: "string", delta: "o!", }},
        ];
        function onServerNotification(_sessionId: string, callback: (event: ServerNotification) => void){
            for (const notification of serverNotifications) {
                callback(notification);
            }
        }
        return onServerNotification;
    }

    function createTurn(id: string, status: "inProgress" | "completed" | "interrupted") {
        return {
            id,
            items: [],
            clientTurnId: null,
            rootTurnId: null,
            itemsView: "notLoaded" as const,
            status,
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
        };
    }

    function createTurnCompletedNotification(threadId: string, turnId: string): ServerNotification {
        return {
            method: "turn/completed",
            params: {
                threadId,
                turn: createTurn(turnId, "completed"),
            },
        };
    }

    async function flushAsyncWork(): Promise<void> {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }

    it('should map events from dump', async () => {
        fixture.getCodexAppServerClient().onServerNotification = loadNotifications();

        const codexAcpAgent = fixture.getCodexAcpAgent();

        fixture.getCodexAppServerClient().listSkills = vi.fn().mockResolvedValue({ data: [] });
        fixture.getCodexAppServerClient().turnStart = vi.fn().mockResolvedValue({
            turn: { id: "turn-id", items: [], status: "inProgress", error: null }
        });
        fixture.getCodexAppServerClient().awaitTurnCompleted = vi.fn().mockResolvedValue({
            threadId: "id",
            turn: { id: "turn-id", items: [], status: "completed", error: null }
        });
        const sessionState: SessionState = createTestSessionState({
            sessionId: "id",
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE
        });
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

        await codexAcpAgent.prompt({ sessionId: "id", prompt: [{type: "text", text: ""}] });

        await expect(fixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/output-acp-events.json");

    });

    it('should not duplicate messages on follow-up prompts', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        mockFixture.getCodexAppServerClient().turnStart = vi.fn().mockResolvedValue({
            turn: { id: "turn-id", items: [], status: "inProgress", error: null }
        });
        mockFixture.getCodexAppServerClient().awaitTurnCompleted = vi.fn().mockResolvedValue({
            threadId: "id",
            turn: { id: "turn-id", items: [], status: "completed", error: null }
        });

        const sessionState: SessionState = createTestSessionState({
            sessionId: "id",
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE
        });
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

        // First prompt - registers first notification handler
        await codexAcpAgent.prompt({ sessionId: "id", prompt: [{type: "text", text: "First message"}] });

        // Follow-up prompt - should NOT accumulate handlers
        await codexAcpAgent.prompt({ sessionId: "id", prompt: [{type: "text", text: "Follow-up message"}] });

        mockFixture.clearAcpConnectionDump();

        // Trigger notifications after both prompts - should produce only 3 events, not 6
        const serverNotifications: ServerNotification[] = [
            { method: "item/agentMessage/delta", params: { threadId: "id", turnId: "string", itemId: "string", delta: "He", }},
            { method: "item/agentMessage/delta", params: { threadId: "id", turnId: "string", itemId: "string", delta: "ll", }},
            { method: "item/agentMessage/delta", params: { threadId: "id", turnId: "string", itemId: "string", delta: "o!", }},
        ];
        for (const notification of serverNotifications) {
            mockFixture.sendServerNotification(notification);
        }

        // Wait for async handlers to complete
        await vi.waitFor(() => {
            const dump = mockFixture.getAcpConnectionDump([]);
            expect(dump.length).toBeGreaterThan(0);
        });

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/follow-up-no-duplicates.json");
    });

    it('should handle multiple sessions independently', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        mockFixture.getCodexAppServerClient().turnStart = vi.fn().mockResolvedValue({
            turn: { id: "turn-id", items: [], status: "inProgress", error: null }
        });

        const sessionState1: SessionState = createTestSessionState({
            sessionId: "session-1",
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE
        });
        const sessionState2: SessionState = createTestSessionState({
            sessionId: "session-2",
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE
        });

        vi.spyOn(codexAcpAgent, "getSessionState").mockImplementation((sessionId: string) => {
            return sessionId === "session-1" ? sessionState1 : sessionState2;
        });

        // awaitTurnCompleted is per-turn; resolve the matching thread and turn.
        mockFixture.getCodexAppServerClient().awaitTurnCompleted = vi.fn().mockImplementation((threadId: string, turnId: string) => Promise.resolve({
            threadId,
            turn: createTurn(turnId, "completed")
        }));

        // Start prompts for two different sessions
        await codexAcpAgent.prompt({ sessionId: "session-1", prompt: [{type: "text", text: "Message to session 1"}] });
        await codexAcpAgent.prompt({ sessionId: "session-2", prompt: [{type: "text", text: "Message to session 2"}] });

        mockFixture.clearAcpConnectionDump();

        // Each notification carries the threadId of the session it belongs to,
        // and must only be dispatched to that session.
        const serverNotifications: ServerNotification[] = [
            { method: "item/agentMessage/delta", params: { threadId: "session-1", turnId: "string", itemId: "string", delta: "Hello-1", }},
            { method: "item/agentMessage/delta", params: { threadId: "session-2", turnId: "string", itemId: "string", delta: "Hello-2", }},
        ];
        for (const notification of serverNotifications) {
            mockFixture.sendServerNotification(notification);
        }

        // Wait for async handlers to complete
        await vi.waitFor(() => {
            const dump = mockFixture.getAcpConnectionDump([]);
            expect(dump.length).toBeGreaterThanOrEqual(2);
        });

        // Should have exactly 2 events - the session-1 delta only on session-1, and
        // the session-2 delta only on session-2 (no cross-session pollution).
        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/multiple-sessions.json");
    });

    it('should complete concurrent prompts by matching thread and turn id', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        const turnIds = new Map([
            ["session-1", "turn-1"],
            ["session-2", "turn-2"],
        ]);
        const turnStart = vi.fn().mockImplementation((params: TurnStartParams) => Promise.resolve({
            turn: createTurn(turnIds.get(params.threadId) ?? "unknown-turn", "inProgress"),
        }));
        mockFixture.getCodexAppServerClient().turnStart = turnStart;

        const sessionState1: SessionState = createTestSessionState({
            sessionId: "session-1",
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE
        });
        const sessionState2: SessionState = createTestSessionState({
            sessionId: "session-2",
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE
        });
        vi.spyOn(codexAcpAgent, "getSessionState").mockImplementation((sessionId: string) => {
            return sessionId === "session-1" ? sessionState1 : sessionState2;
        });

        const prompt1 = codexAcpAgent.prompt({ sessionId: "session-1", prompt: [{type: "text", text: "Message to session 1"}] });
        const prompt2 = codexAcpAgent.prompt({ sessionId: "session-2", prompt: [{type: "text", text: "Message to session 2"}] });

        await vi.waitFor(() => {
            expect(turnStart).toHaveBeenCalledTimes(2);
        });

        let prompt1Settled = false;
        void prompt1.then(() => {
            prompt1Settled = true;
        }, () => {
            prompt1Settled = true;
        });

        mockFixture.sendServerNotification(createTurnCompletedNotification("session-1", "old-turn"));
        await flushAsyncWork();
        expect(prompt1Settled).toBe(false);

        mockFixture.sendServerNotification(createTurnCompletedNotification("session-2", "turn-2"));
        await expect(prompt2).resolves.toMatchObject({stopReason: "end_turn"});
        expect(prompt1Settled).toBe(false);

        mockFixture.sendServerNotification(createTurnCompletedNotification("session-1", "turn-1"));
        await expect(prompt1).resolves.toMatchObject({stopReason: "end_turn"});
    });

    it('should handle a turn completion that arrives before awaitTurnCompleted is called', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        mockFixture.getCodexAppServerClient().turnStart = vi.fn().mockImplementation((params: TurnStartParams) => {
            mockFixture.sendServerNotification(createTurnCompletedNotification(params.threadId, "fast-turn"));
            return Promise.resolve({
                turn: createTurn("fast-turn", "inProgress"),
            });
        });

        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(createTestSessionState({
            sessionId: "fast-session",
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE
        }));

        await expect(codexAcpAgent.prompt({
            sessionId: "fast-session",
            prompt: [{type: "text", text: "Fast completion"}],
        })).resolves.toMatchObject({stopReason: "end_turn"});
    });

    it('cancels an active prompt when the ACP prompt request is cancelled', async () => {
        const { mockFixture, sessionState } = setupPromptFixture();
        const turnCompleted = deferred<TurnCompletedNotification>();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReturnValue(turnCompleted.promise);
        const turnInterruptSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "turnInterrupt")
            .mockImplementation(async ({threadId, turnId}) => {
                turnCompleted.resolve({
                    threadId,
                    turn: createTurn(turnId, "interrupted"),
                });
            });
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "long running prompt" }],
        }, controller.signal);

        await vi.waitFor(() => {
            expect(sessionState.currentTurnId).toBe("turn-id");
        });

        controller.abort();

        await vi.waitFor(() => {
            expect(turnInterruptSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                turnId: "turn-id",
            });
        });
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});
    });

    it('returns cancelled when completion races with an already cancelled ACP prompt request', async () => {
        const { mockFixture, sessionState } = setupPromptFixture();
        const turnCompleted = deferred<TurnCompletedNotification>();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReturnValue(turnCompleted.promise);
        const turnInterrupt = deferred<void>();
        const turnInterruptSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "turnInterrupt")
            .mockReturnValue(turnInterrupt.promise);
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "long running prompt" }],
        }, controller.signal);

        await vi.waitFor(() => {
            expect(sessionState.currentTurnId).toBe("turn-id");
        });

        controller.abort();
        await vi.waitFor(() => {
            expect(turnInterruptSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                turnId: "turn-id",
            });
        });

        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "turn-id",
                itemId: "tail-item",
                delta: "tail output",
            },
        });
        turnCompleted.resolve({
            threadId: "session-id",
            turn: createTurn("turn-id", "completed"),
        });
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});
        expect(mockFixture.getAcpConnectionDump([])).toContain("tail output");
        turnInterrupt.resolve(undefined);
    });

    it('interrupts a late-started turn after the ACP prompt request is cancelled', async () => {
        const { mockFixture } = setupPromptFixture();
        const turnStart = deferred<{turn: ReturnType<typeof createTurn>}>();
        const turnStartCalled = deferred<void>();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "turnStart")
            .mockImplementation(async () => {
                turnStartCalled.resolve();
                return await turnStart.promise;
            });
        const turnCompleted = deferred<TurnCompletedNotification>();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReturnValue(turnCompleted.promise);
        const turnInterruptSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "turnInterrupt")
            .mockImplementation(async ({threadId, turnId}) => {
                turnCompleted.resolve({
                    threadId,
                    turn: createTurn(turnId, "interrupted"),
                });
            });
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "long running prompt" }],
        }, controller.signal);

        await turnStartCalled.promise;
        controller.abort();

        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});
        expect(turnInterruptSpy).not.toHaveBeenCalled();

        turnStart.resolve({turn: createTurn("late-turn-id", "inProgress")});
        await vi.waitFor(() => {
            expect(turnInterruptSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                turnId: "late-turn-id",
            });
        });
    });

    it('returns cancelled when the ACP prompt request is cancelled during startup work', async () => {
        // New skill roots make the prompt set them before the turn starts.
        const { mockFixture, turnStartSpy } = setupPromptFixture({additionalDirectories: ["/workspace/extra"]});
        const skillsRefresh = deferred<void>();
        const listSkillsSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "skillsExtraRootsSet")
            .mockReturnValue(skillsRefresh.promise);
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "long running prompt" }],
        }, controller.signal);

        await vi.waitFor(() => {
            expect(listSkillsSpy).toHaveBeenCalled();
        });

        controller.abort();
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});

        skillsRefresh.resolve();
        await flushAsyncWork();
        expect(turnStartSpy).not.toHaveBeenCalled();
    });

    it('should send attachments as prompt items', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();

        const realTurnStart = codexAppServerClient.turnStart.bind(codexAppServerClient);
        vi.spyOn(codexAppServerClient, "turnStart").mockImplementation(async (params) => {
            await realTurnStart(params);
            return {turn: createTurn("turn-id", "inProgress")};
        });
        vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
            threadId: "session-id",
            turn: {
                id: "turn-id",
                items: [],
                clientTurnId: null,
                rootTurnId: null,
                itemsView: "notLoaded",
                status: "completed",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            }
        });

        const sessionState: SessionState = createTestSessionState();
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

        const prompt: acp.ContentBlock[] = [
            { type: "text", text: "Hello" },
            { type: "image", mimeType: "image/png", data: "abc123", uri: "https://example.com/image.png" },
            { type: "resource_link", name: "report.txt", uri: "file:///tmp/report.txt" },
            { type: "resource", resource: { uri: "file:///tmp/notes.txt", text: "Notes body" } as acp.EmbeddedResourceResource },
            { type: "resource", resource: { uri: "file:///tmp/pixel.png", mimeType: "image/png", blob: "iVBORw0KGgo=" } as acp.EmbeddedResourceResource },
            { type: "resource", resource: { uri: "file:///tmp/archive.bin", mimeType: "application/octet-stream", blob: "AAEC" } as acp.EmbeddedResourceResource },
        ];

        await codexAcpAgent.prompt({ sessionId: "session-id", prompt });

        await expect(mockFixture.getCodexConnectionDump(ignoredFields)).toMatchFileSnapshot("data/send-attachments-turn-start.json");
    });

    it('should fail on wrong sessionId', async () => {
        const sessionId = "not-existing-session";

        await fixture.getCodexAcpAgent().initialize({protocolVersion: 1});
        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        fixture.clearCodexConnectionDump();

        await expect(
            fixture.getCodexAcpAgent().resumeSession({cwd: "", sessionId: sessionId})
        ).rejects.toThrow("invalid session id");
    });

    it('should return available builtin commands', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        vi.spyOn(mockFixture.getCodexAcpClient(), "listSkills").mockResolvedValue({ data: [] });

        // @ts-expect-error - exercising private helper
        await codexAcpAgent.availableCommands.publish(createTestSessionState({
            sessionId: "session-id",
            cwd: "/workspace",
        }));

        expect(mockFixture.getCodexAcpClient().listSkills).toHaveBeenCalledWith({
            cwds: ["/workspace"],
        });

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/available-commands-build-in.json");
    });

    it('should return available commands from skills list', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        vi.spyOn(mockFixture.getCodexAcpClient(), "listSkills").mockResolvedValue({
            data: [{
                cwd: "/workspace",
                skills: [{
                    name: "build",
                    description: "Build the project",
                    shortDescription: "Build",
                    path: "/workspace/.agents/skills/build/SKILL.md",
                    scope: "user",
                    enabled: true,
                    pluginId: null
                }],
                errors: []
            }]
        });

        // @ts-expect-error - exercising private helper
        await codexAcpAgent.availableCommands.publish(createTestSessionState({
            sessionId: "session-id",
            cwd: "/workspace",
            additionalDirectories: ["/workspace/extra"],
        }));

        expect(mockFixture.getCodexAcpClient().listSkills).toHaveBeenCalledWith({
            cwds: ["/workspace", "/workspace/extra"],
        });

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/available-commands-skills.json");
    });

    it('sends the skill path to AIR and not to other clients', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        vi.spyOn(mockFixture.getCodexAcpClient(), "listSkills").mockResolvedValue({
            data: [{
                cwd: "/workspace",
                skills: [{
                    name: "build",
                    description: "Build the project",
                    path: "/workspace/.agents/skills/build/SKILL.md",
                    scope: "repo",
                    enabled: true,
                    pluginId: null
                }],
                errors: []
            }]
        });

        // @ts-expect-error - exercising private helper
        await codexAcpAgent.availableCommands.publish(createTestSessionState({
            sessionId: "session-id",
            cwd: "/workspace",
            clientCapabilities: ClientCapabilities.from({}),
        }));

        const update = mockFixture.getAcpConnectionEvents([])
            .find(event => event.method === "sessionUpdate" && event.args[0].update.sessionUpdate === "available_commands_update");
        const skill = update?.args[0].update.availableCommands.find((command: acp.AvailableCommand) => command.name === "$build");
        expect(skill).toEqual({name: "$build", description: "Build the project", input: null});

        // @ts-expect-error - exercising private helper
        await codexAcpAgent.availableCommands.publish(createTestSessionState({sessionId: "air-session-id", cwd: "/workspace"}));

        const airUpdate = mockFixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate" && event.args[0].update.sessionUpdate === "available_commands_update")
            .at(-1);
        const airSkill = airUpdate?.args[0].update.availableCommands.find((command: acp.AvailableCommand) => command.name === "$build");
        expect(airSkill?._meta).toEqual({jetbrains: {air: {version: 1, skillPath: "/workspace/.agents/skills/build/SKILL.md"}}});
    });

    it('does not offer the Visualize skill, whose output ACP clients cannot render', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const skill = (name: string, pluginId: string | null) => ({
            name,
            description: name,
            path: `/workspace/.agents/skills/${name}/SKILL.md`,
            scope: "user" as const,
            enabled: true,
            pluginId,
        });
        vi.spyOn(mockFixture.getCodexAppServerClient(), "listSkills").mockResolvedValue({
            data: [{
                cwd: "/workspace",
                skills: [skill("visualize:visualize", "visualize@openai-bundled"), skill("build", null)],
                errors: [],
            }],
        });
        const sessionState = createTestSessionState({sessionId: "session-id", cwd: "/workspace"});
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

        // @ts-expect-error - exercising private helper
        await codexAcpAgent.availableCommands.publish(sessionState);
        await codexAcpAgent.prompt({sessionId: "session-id", prompt: [{type: "text", text: "/skills"}]});

        const events = mockFixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0].update);
        const commands = events.find(update => update.sessionUpdate === "available_commands_update")
            ?.availableCommands.map((command: acp.AvailableCommand) => command.name);
        expect(commands).toContain("$build");
        expect(commands).not.toContain("$visualize:visualize");
        const skillsList = events.find(update => update.sessionUpdate === "agent_message_chunk")?.content.text;
        expect(skillsList).toBe("Available skills:\n- build: build");
    });

    it('publishes the commands again after a turn only when the skills changed', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const skill = (name: string) => ({
            name, description: name, shortDescription: name, path: "/workspace", scope: "user" as const, enabled: true, pluginId: null,
        });
        const listSkills = vi.spyOn(mockFixture.getCodexAcpClient(), "listSkills");
        const sessionState = createTestSessionState({sessionId: "session-id", cwd: "/workspace"});
        const published = () => mockFixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate" && event.args[0].update.sessionUpdate === "available_commands_update")
            .length;
        // @ts-expect-error - exercising private helper
        const publish = () => codexAcpAgent.availableCommands.publish(sessionState, () => true, true);

        listSkills.mockResolvedValue({data: [{cwd: "/workspace", skills: [skill("build")], errors: []}]});
        await publish();
        await publish();
        listSkills.mockResolvedValue({data: [{cwd: "/workspace", skills: [skill("build"), skill("deploy")], errors: []}]});
        await publish();

        expect(published()).toBe(2);
    });

    // The event-driven side of `skills/changed` lives in `skills-changed.test.ts`; this covers only the cap
    // that keeps a burst from holding the publish back forever.
    it('publishes a never-ending burst of skill file changes anyway', async () => {
        vi.useFakeTimers();
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAcpAgent = mockFixture.getCodexAcpAgent();
            const listSkills = vi.spyOn(mockFixture.getCodexAcpClient(), "listSkills")
                .mockResolvedValue({data: [{cwd: "/workspace", skills: [{
                    name: "build", description: "build", shortDescription: "build",
                    path: "/workspace", scope: "user" as const, enabled: true, pluginId: null,
                }], errors: []}]});
            const sessionState = createTestSessionState({sessionId: "session-id", cwd: "/workspace"});
            // @ts-expect-error - exercising private state
            codexAcpAgent.sessions.set(sessionState.sessionId, sessionState);
            // @ts-expect-error - exercising private helper
            const skillsChanged = () => codexAcpAgent.handleSkillsChanged(sessionState, {method: "skills/changed", params: {}});

            // A writer that never pauses for 300 ms: a trailing debounce alone would never fire.
            for (let elapsed = 0; elapsed < 2_500; elapsed += 200) {
                skillsChanged();
                await vi.advanceTimersByTimeAsync(200);
            }

            expect(listSkills).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('handles builtin slash command locally', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();

        const sessionState: SessionState = createTestSessionState();
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

        await codexAcpAgent.prompt({ sessionId: "session-id", prompt: [{ type: "text", text: "/status" }] });
        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/command-status.json");
    });

    it('preserves the latest context usage while handling /status locally', async () => {
        const {mockFixture, sessionState} = setupPromptFixture({
            lastTokenUsage: {
                totalTokens: 41_500,
                inputTokens: 40_000,
                cachedInputTokens: 1_000,
                cacheWriteInputTokens: 0,
                outputTokens: 500,
                reasoningOutputTokens: 100,
            },
            modelContextWindow: 258_400,
        });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "/status"}],
        });

        expect(sessionState.lastTokenUsage?.totalTokens).toBe(41_500);
        expect(mockFixture.getAcpConnectionDump([])).toContain(
            "**Context window:** 16% used (41.5K used / 258.4K)",
        );
    });

    it('shows cache write tokens in /status token usage', async () => {
        const {mockFixture, sessionState} = setupPromptFixture({
            totalTokenUsage: {
                totalTokens: 24_210,
                inputTokens: 3,
                cachedInputTokens: 23_801,
                cacheWriteInputTokens: 294,
                outputTokens: 112,
                reasoningOutputTokens: 40,
            },
        });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "/status"}],
        });

        expect(mockFixture.getAcpConnectionDump([])).toContain(
            "**Token usage:** 24.2K total  (3 input + 23.8K cached input + 294 cache write, 112 output)",
        );
    });

    it('resets the previous context usage before a model turn', async () => {
        const {mockFixture, sessionState} = setupPromptFixture({
            lastTokenUsage: {
                totalTokens: 41_500,
                inputTokens: 40_000,
                cachedInputTokens: 1_000,
                cacheWriteInputTokens: 0,
                outputTokens: 500,
                reasoningOutputTokens: 100,
            },
        });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "start a model turn"}],
        });

        expect(sessionState.lastTokenUsage).toBeNull();
    });

    it('passes skill slash commands through to Codex', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture();

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/$imagegen create a hero image" }],
        });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            input: [{
                type: "text",
                text: "/$imagegen create a hero image",
                text_elements: []
            }]
        }));
        expect(mockFixture.getAcpConnectionDump([])).toBe("");
    });

    it('handles review slash commands through Codex app server', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture();
        const reviewStartSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "reviewStart")
            .mockResolvedValue(createReviewStartResponse());

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review" }],
        });
        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review focus on API compatibility" }],
        });
        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review-branch main" }],
        });
        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review-commit abc123" }],
        });

        expect(reviewStartSpy).toHaveBeenNthCalledWith(1, {
            threadId: "session-id",
            target: { type: "uncommittedChanges" },
            delivery: "inline",
        });
        expect(reviewStartSpy).toHaveBeenNthCalledWith(2, {
            threadId: "session-id",
            target: { type: "custom", instructions: "focus on API compatibility" },
            delivery: "inline",
        });
        expect(reviewStartSpy).toHaveBeenNthCalledWith(3, {
            threadId: "session-id",
            target: { type: "baseBranch", branch: "main" },
            delivery: "inline",
        });
        expect(reviewStartSpy).toHaveBeenNthCalledWith(4, {
            threadId: "session-id",
            target: { type: "commit", sha: "abc123", title: null },
            delivery: "inline",
        });
        expect(turnStartSpy).not.toHaveBeenCalled();
    });

    it('waits for review slash command completion', async () => {
        const { mockFixture } = setupPromptFixture();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "reviewStart")
            .mockResolvedValue(createReviewStartResponse());
        let completeReview: (value: TurnCompletedNotification) => void = () => {};
        const reviewCompletedPromise = new Promise<TurnCompletedNotification>((resolve) => {
            completeReview = resolve;
        });
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReturnValue(reviewCompletedPromise);

        let promptResolved = false;
        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review" }],
        }).then((response) => {
            promptResolved = true;
            return response;
        });

        await vi.waitFor(() => {
            expect(mockFixture.getCodexAppServerClient().awaitTurnCompleted).toHaveBeenCalledWith(
                "session-id",
                "review-turn-id",
            );
        });
        await Promise.resolve();
        expect(promptResolved).toBe(false);

        completeReview(createReviewCompletedNotification());
        await expect(promptPromise).resolves.toEqual(expect.objectContaining({
            stopReason: "end_turn",
        }));
        expect(promptResolved).toBe(true);
    });

    it('interrupts a late-started review slash command after the ACP prompt request is cancelled', async () => {
        const { mockFixture } = setupPromptFixture();
        const reviewStart = deferred<ReviewStartResponse>();
        const reviewStartSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "reviewStart")
            .mockReturnValue(reviewStart.promise);
        const reviewCompleted = deferred<TurnCompletedNotification>();
        const awaitTurnCompletedSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReturnValue(reviewCompleted.promise);
        const turnInterruptSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "turnInterrupt")
            .mockImplementation(async ({threadId, turnId}) => {
                reviewCompleted.resolve({
                    threadId,
                    turn: createTurn(turnId, "interrupted"),
                });
            });
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review" }],
        }, controller.signal);

        await vi.waitFor(() => {
            expect(reviewStartSpy).toHaveBeenCalled();
        });

        controller.abort();
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});

        reviewStart.resolve(createReviewStartResponse("review-thread-id", "review-turn-id"));

        await vi.waitFor(() => {
            expect(turnInterruptSpy).toHaveBeenCalledWith({
                threadId: "review-thread-id",
                turnId: "review-turn-id",
            });
        });
        expect(awaitTurnCompletedSpy).toHaveBeenCalledWith("review-thread-id", "review-turn-id");
    });

    it('returns cancelled when review slash command is interrupted', async () => {
        const { mockFixture } = setupPromptFixture();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "reviewStart")
            .mockResolvedValue(createReviewStartResponse());
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockResolvedValue(createReviewCompletedNotification("interrupted"));

        const response = await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review" }],
        });

        expect(response.stopReason).toBe("cancelled");
    });

    it('waits for compact slash command completion', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture();
        const compactStartSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "threadCompactStart")
            .mockResolvedValue({});

        let promptResolved = false;
        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/compact" }],
        }).then((response) => {
            promptResolved = true;
            return response;
        });

        await vi.waitFor(() => {
            expect(compactStartSpy).toHaveBeenCalledWith({ threadId: "session-id" });
        });
        await Promise.resolve();
        expect(promptResolved).toBe(false);

        mockFixture.sendServerNotification({
            method: "turn/started",
            params: {threadId: "session-id", turn: createTurn("compact-turn-id", "inProgress")},
        });
        mockFixture.sendServerNotification({
            method: "thread/compacted",
            params: { threadId: "session-id", turnId: "compact-turn-id" },
        });
        await flushAsyncWork();
        expect(promptResolved).toBe(false);
        mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "compact-turn-id"));

        await expect(promptPromise).resolves.toEqual(expect.objectContaining({
            stopReason: "end_turn",
        }));
        expect(promptResolved).toBe(true);
        expect(turnStartSpy).not.toHaveBeenCalled();
        expect(mockFixture.getAcpConnectionDump([])).toContain("Context compacted");
    });

    it('handles goal slash commands through Codex app server', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture();
        const goalRunSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "runGoalSet")
            .mockImplementation(async (_params, _onTurnStarted, _runtimeEffectsGraceMs, onGoalSet) => {
                onGoalSet?.(createThreadGoal());
                return {
                    threadId: "session-id",
                    turn: createTurn("goal-turn-id", "completed"),
                };
            });
        const goalClearSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "runGoalClear")
            .mockResolvedValue(undefined);

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        });
        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal pause" }],
        });
        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal resume" }],
        });
        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal clear" }],
        });

        expect(goalRunSpy).toHaveBeenNthCalledWith(1, {
            threadId: "session-id",
            objective: "Ship the migration and keep tests green",
            status: "active",
        }, expect.any(Function));
        expect(goalRunSpy).toHaveBeenNthCalledWith(2, {
            threadId: "session-id",
            status: "paused",
        }, undefined, undefined, expect.any(Function));
        expect(goalRunSpy).toHaveBeenNthCalledWith(3, {
            threadId: "session-id",
            status: "active",
        }, expect.any(Function));
        expect(goalClearSpy).toHaveBeenCalledWith({ threadId: "session-id" });
        expect(turnStartSpy).not.toHaveBeenCalled();
    });

    it('waits for goal slash command turn routing', async () => {
        const { mockFixture } = setupPromptFixture();
        const goal = createThreadGoal();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "threadGoalSet")
            .mockResolvedValue({ goal });
        const awaitTurnCompletedSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted");

        let promptResolved = false;
        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        }).then((response) => {
            promptResolved = true;
            return response;
        });

        await vi.waitFor(() => {
            expect(mockFixture.getCodexAppServerClient().threadGoalSet).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            });
        });
        await Promise.resolve();
        expect(promptResolved).toBe(false);
        expect(mockFixture.getCodexAppServerClient().awaitTurnCompleted).not.toHaveBeenCalled();

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });
        mockFixture.sendServerNotification({
            method: "thread/status/changed",
            params: {
                threadId: "session-id",
                status: {
                    type: "active",
                    activeFlags: [],
                },
            },
        });
        await Promise.resolve();
        expect(promptResolved).toBe(false);
        expect(mockFixture.getCodexAppServerClient().awaitTurnCompleted).not.toHaveBeenCalled();

        mockFixture.sendServerNotification({
            method: "turn/started",
            params: {
                threadId: "session-id",
                turn: createTurn("goal-turn-id", "inProgress"),
            },
        });
        await Promise.resolve();
        expect(promptResolved).toBe(false);
        expect(mockFixture.getCodexAppServerClient().awaitTurnCompleted).not.toHaveBeenCalled();

        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                itemId: "goal-message-id",
                delta: "I",
            },
        });
        await Promise.resolve();
        expect(promptResolved).toBe(false);

        mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));

        await vi.waitFor(() => {
            expect(promptResolved).toBe(true);
        });
        await expect(promptPromise).resolves.toEqual(expect.objectContaining({
            stopReason: "end_turn",
        }));
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
    });

    it('does not complete no-turn goal slash command before the goal update and runtime grace are handled', async () => {
        const { mockFixture } = setupPromptFixture();
        const goal = createThreadGoal({updatedAt: 1710000100});
        const threadGoalSetSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "threadGoalSet")
            .mockResolvedValue({ goal });
        let promptResolved = false;

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        }).then((response) => {
            promptResolved = true;
            return response;
        });

        await vi.waitFor(() => {
            expect(threadGoalSetSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            });
        });
        await flushAsyncWork();
        expect(promptResolved).toBe(false);

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });

        await flushAsyncWork();
        expect(promptResolved).toBe(false);

        await expect(promptPromise).resolves.toEqual(expect.objectContaining({
            stopReason: "end_turn",
        }));
        expect(mockFixture.getAcpConnectionEvents([])).toContainEqual(expect.objectContaining({
            args: [expect.objectContaining({
                update: {
                    sessionUpdate: "session_info_update",
                    _meta: {jetbrains: {air: {version: 1,
                        goal: {
                            objective: "Ship the migration and keep tests green",
                            status: "active",
                            tokenBudget: null,
                            tokensUsed: 0,
                            timeUsedSeconds: 0,
                            createdAt: 1710000000000,
                            updatedAt: 1710000100000,
                            controlMethod: "_session/goal",
                        },
                    }}},
                },
            })],
        }));
    });

    it('completes goal slash command when a turn routes after the goal update', async () => {
        const { mockFixture } = setupPromptFixture();
        const goal = createThreadGoal({updatedAt: 1710000150});
        const threadGoalSetSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "threadGoalSet")
            .mockResolvedValue({ goal });
        const awaitTurnCompletedSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockResolvedValue({
                threadId: "session-id",
                turn: createTurn("goal-turn-id", "completed"),
            });
        let promptResolved = false;

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        }).then((response) => {
            promptResolved = true;
            return response;
        });

        await vi.waitFor(() => {
            expect(threadGoalSetSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            });
        });

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });

        await flushAsyncWork();
        expect(promptResolved).toBe(false);
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();

        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                itemId: "goal-message-id",
                delta: "late goal output",
            },
        });
        await flushAsyncWork();
        expect(promptResolved).toBe(false);

        mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));

        await expect(promptPromise).resolves.toEqual(expect.objectContaining({
            stopReason: "end_turn",
        }));
        expect(promptResolved).toBe(true);
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
    });

    it('waits for goal turn completion after the goal completes before streamed output finishes', async () => {
        const { mockFixture } = setupPromptFixture();
        const goal = createThreadGoal({updatedAt: 1710000160});
        const completedGoal = createThreadGoal({
            status: "complete",
            updatedAt: 1710000170,
            tokensUsed: 42,
            timeUsedSeconds: 8,
        });
        vi.spyOn(mockFixture.getCodexAppServerClient(), "threadGoalSet")
            .mockResolvedValue({ goal });
        let promptResolved = false;

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal tell me a joke" }],
        }).then((response) => {
            promptResolved = true;
            return response;
        });

        await vi.waitFor(() => {
            expect(mockFixture.getCodexAppServerClient().threadGoalSet).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "tell me a joke",
                status: "active",
            });
        });

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });
        mockFixture.sendServerNotification({
            method: "thread/status/changed",
            params: {
                threadId: "session-id",
                status: {
                    type: "active",
                    activeFlags: [],
                },
            },
        });
        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                goal: completedGoal,
            },
        });
        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                itemId: "goal-message-id",
                delta: "Why",
            },
        });
        await flushAsyncWork();
        expect(promptResolved).toBe(false);

        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                itemId: "goal-message-id",
                delta: " did the test wait?",
            },
        });
        mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));

        await expect(promptPromise).resolves.toEqual(expect.objectContaining({
            stopReason: "end_turn",
        }));
        expect(promptResolved).toBe(true);
    });

    it('does not start the no-turn grace period before the goal update is handled', async () => {
        vi.useFakeTimers();
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAppServerClient = mockFixture.getCodexAppServerClient();
            const goal = createThreadGoal({updatedAt: 1710000200});
            const threadGoalSet = deferred<{goal: ThreadGoal}>();
            const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
                .mockReturnValue(threadGoalSet.promise);
            const awaitTurnCompletedSpy = vi.spyOn(codexAppServerClient, "awaitTurnCompleted")
                .mockResolvedValue({
                    threadId: "session-id",
                    turn: createTurn("goal-turn-id", "completed"),
                });
            let resultSettled = false;

            const resultPromise = codexAppServerClient.runGoalSet({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            }, undefined, undefined).finally(() => {
                resultSettled = true;
            });

            await vi.waitFor(() => {
                expect(threadGoalSetSpy).toHaveBeenCalledWith({
                    threadId: "session-id",
                    objective: "Ship the migration and keep tests green",
                    status: "active",
                });
            });

            threadGoalSet.resolve({goal});
            await vi.advanceTimersByTimeAsync(10_000);
            await Promise.resolve();
            expect(resultSettled).toBe(false);
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();

            mockFixture.sendServerNotification({
                method: "thread/goal/updated",
                params: {
                    threadId: "session-id",
                    turnId: null,
                    goal,
                },
            });
            await Promise.resolve();
            expect(resultSettled).toBe(false);
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();

            mockFixture.sendServerNotification({
                method: "item/agentMessage/delta",
                params: {
                    threadId: "session-id",
                    turnId: "goal-turn-id",
                    itemId: "goal-message-id",
                    delta: "late goal output",
                },
            });

            await vi.advanceTimersByTimeAsync(0);
            await Promise.resolve();
            expect(resultSettled).toBe(false);

            mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));
            await vi.advanceTimersByTimeAsync(0);
            await expect(resultPromise).resolves.toMatchObject({
                threadId: "session-id",
                turn: {
                    id: "goal-turn-id",
                    status: "completed",
                },
            });
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('completes goal set when a turn routes after the goal update', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const goal = createThreadGoal({updatedAt: 1710000200});
        const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
            .mockResolvedValue({goal});
        const awaitTurnCompletedSpy = vi.spyOn(codexAppServerClient, "awaitTurnCompleted")
            .mockResolvedValue({
                threadId: "session-id",
                turn: createTurn("goal-turn-id", "completed"),
            });
        let resultSettled = false;

        const resultPromise = codexAppServerClient.runGoalSet({
            threadId: "session-id",
            objective: "Ship the migration and keep tests green",
            status: "active",
        }, undefined, undefined).finally(() => {
            resultSettled = true;
        });

        await vi.waitFor(() => {
            expect(threadGoalSetSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            });
        });

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });
        await flushAsyncWork();
        expect(resultSettled).toBe(false);
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();

        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                itemId: "goal-message-id",
                delta: "late goal output",
            },
        });

        await flushAsyncWork();
        expect(resultSettled).toBe(false);

        mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));
        await expect(resultPromise).resolves.toMatchObject({
            threadId: "session-id",
            turn: {
                id: "goal-turn-id",
                status: "completed",
            },
        });
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
    });

    it('keeps goal set pending while the thread is active before a turn routes', async () => {
        vi.useFakeTimers();
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAppServerClient = mockFixture.getCodexAppServerClient();
            const goal = createThreadGoal({updatedAt: 1710000225});
            const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
                .mockResolvedValue({goal});
            const awaitTurnCompletedSpy = vi.spyOn(codexAppServerClient, "awaitTurnCompleted")
                .mockResolvedValue({
                    threadId: "session-id",
                    turn: createTurn("goal-turn-id", "completed"),
                });
            let resultSettled = false;

            const resultPromise = codexAppServerClient.runGoalSet({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            }, undefined, undefined).finally(() => {
                resultSettled = true;
            });

            await vi.waitFor(() => {
                expect(threadGoalSetSpy).toHaveBeenCalledWith({
                    threadId: "session-id",
                    objective: "Ship the migration and keep tests green",
                    status: "active",
                });
            });

            mockFixture.sendServerNotification({
                method: "thread/goal/updated",
                params: {
                    threadId: "session-id",
                    turnId: null,
                    goal,
                },
            });
            mockFixture.sendServerNotification({
                method: "thread/status/changed",
                params: {
                    threadId: "session-id",
                    status: {
                        type: "active",
                        activeFlags: [],
                    },
                },
            });

            await vi.advanceTimersByTimeAsync(10_000);
            await Promise.resolve();
            expect(resultSettled).toBe(false);
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();

            mockFixture.sendServerNotification({
                method: "item/agentMessage/delta",
                params: {
                    threadId: "session-id",
                    turnId: "goal-turn-id",
                    itemId: "goal-message-id",
                    delta: "late goal output",
                },
            });

            await vi.advanceTimersByTimeAsync(0);
            await Promise.resolve();
            expect(resultSettled).toBe(false);

            mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));
            await vi.advanceTimersByTimeAsync(0);
            await expect(resultPromise).resolves.toMatchObject({
                threadId: "session-id",
                turn: {
                    id: "goal-turn-id",
                    status: "completed",
                },
            });
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps goal set pending after turn start until turn completion routes', async () => {
        vi.useFakeTimers();
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAppServerClient = mockFixture.getCodexAppServerClient();
            const goal = createThreadGoal({updatedAt: 1710000235});
            const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
                .mockResolvedValue({goal});
            const awaitTurnCompletedSpy = vi.spyOn(codexAppServerClient, "awaitTurnCompleted")
                .mockResolvedValue({
                    threadId: "session-id",
                    turn: createTurn("goal-turn-id", "completed"),
                });
            const onTurnStarted = vi.fn();
            let resultSettled = false;

            const resultPromise = codexAppServerClient.runGoalSet({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            }, onTurnStarted).finally(() => {
                resultSettled = true;
            });

            await vi.waitFor(() => {
                expect(threadGoalSetSpy).toHaveBeenCalledWith({
                    threadId: "session-id",
                    objective: "Ship the migration and keep tests green",
                    status: "active",
                });
            });

            mockFixture.sendServerNotification({
                method: "thread/goal/updated",
                params: {
                    threadId: "session-id",
                    turnId: null,
                    goal,
                },
            });
            mockFixture.sendServerNotification({
                method: "turn/started",
                params: {
                    threadId: "session-id",
                    turn: createTurn("goal-turn-id", "inProgress"),
                },
            });

            await vi.advanceTimersByTimeAsync(10_000);
            await Promise.resolve();
            expect(onTurnStarted).toHaveBeenCalledWith("goal-turn-id");
            expect(resultSettled).toBe(false);
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();

            mockFixture.sendServerNotification({
                method: "item/agentMessage/delta",
                params: {
                    threadId: "session-id",
                    turnId: "goal-turn-id",
                    itemId: "goal-message-id",
                    delta: "late goal output",
                },
            });

            await vi.advanceTimersByTimeAsync(0);
            await Promise.resolve();
            expect(resultSettled).toBe(false);

            mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));
            await vi.advanceTimersByTimeAsync(0);
            await expect(resultPromise).resolves.toMatchObject({
                threadId: "session-id",
                turn: {
                    id: "goal-turn-id",
                    status: "completed",
                },
            });
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('completes goal set when active thread returns idle without routing a turn', async () => {
        vi.useFakeTimers();
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAppServerClient = mockFixture.getCodexAppServerClient();
            const goal = createThreadGoal({updatedAt: 1710000250});
            const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
                .mockResolvedValue({goal});
            let resultSettled = false;

            const resultPromise = codexAppServerClient.runGoalSet({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            }, undefined, undefined).finally(() => {
                resultSettled = true;
            });

            await vi.waitFor(() => {
                expect(threadGoalSetSpy).toHaveBeenCalledWith({
                    threadId: "session-id",
                    objective: "Ship the migration and keep tests green",
                    status: "active",
                });
            });

            mockFixture.sendServerNotification({
                method: "thread/goal/updated",
                params: {
                    threadId: "session-id",
                    turnId: null,
                    goal,
                },
            });
            mockFixture.sendServerNotification({
                method: "thread/status/changed",
                params: {
                    threadId: "session-id",
                    status: {
                        type: "active",
                        activeFlags: [],
                    },
                },
            });

            await vi.advanceTimersByTimeAsync(10_000);
            await Promise.resolve();
            expect(resultSettled).toBe(false);

            mockFixture.sendServerNotification({
                method: "thread/status/changed",
                params: {
                    threadId: "session-id",
                    status: { type: "idle" },
                },
            });

            await expect(resultPromise).resolves.toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('waits for paused goal update before completing goal status set', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const goal = createThreadGoal({status: "paused", updatedAt: 1710000260});
        const threadGoalSet = deferred<{goal: ThreadGoal}>();
        const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
            .mockReturnValue(threadGoalSet.promise);
        const awaitTurnCompletedSpy = vi.spyOn(codexAppServerClient, "awaitTurnCompleted");
        let resultSettled = false;

        const resultPromise = codexAppServerClient.runGoalSet({
            threadId: "session-id",
            status: "paused",
        }).finally(() => {
            resultSettled = true;
        });

        await vi.waitFor(() => {
            expect(threadGoalSetSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                status: "paused",
            });
        });

        threadGoalSet.resolve({goal});
        await flushAsyncWork();
        expect(resultSettled).toBe(false);
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });

        await expect(resultPromise).resolves.toBeNull();
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
    });

    it('waits for goal cleared notification before completing goal clear', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const threadGoalClear = deferred<{cleared: boolean}>();
        const threadGoalClearSpy = vi.spyOn(codexAppServerClient, "threadGoalClear")
            .mockReturnValue(threadGoalClear.promise);
        let resultSettled = false;

        const resultPromise = codexAppServerClient.runGoalClear({
            threadId: "session-id",
        }).finally(() => {
            resultSettled = true;
        });

        await vi.waitFor(() => {
            expect(threadGoalClearSpy).toHaveBeenCalledWith({
                threadId: "session-id",
            });
        });

        threadGoalClear.resolve({cleared: true});
        await flushAsyncWork();
        expect(resultSettled).toBe(false);

        mockFixture.sendServerNotification({
            method: "thread/goal/cleared",
            params: {
                threadId: "session-id",
            },
        });

        await expect(resultPromise).resolves.toBeUndefined();
    });

    it('interrupts a late-started goal slash command after the ACP prompt request is cancelled', async () => {
        const { mockFixture } = setupPromptFixture();
        const goalCompleted = deferred<TurnCompletedNotification | null>();
        let startGoalTurn: () => void = () => {};
        const goalRunSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "runGoalSet")
            .mockImplementation((_params, onTurnStarted) => {
                startGoalTurn = () => onTurnStarted?.("goal-turn-id");
                return goalCompleted.promise;
            });
        const turnInterruptSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "turnInterrupt")
            .mockImplementation(async ({threadId, turnId}) => {
                goalCompleted.resolve({
                    threadId,
                    turn: createTurn(turnId, "interrupted"),
                });
            });
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        }, controller.signal);

        await vi.waitFor(() => {
            expect(goalRunSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            }, expect.any(Function));
        });

        controller.abort();
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});
        expect(turnInterruptSpy).not.toHaveBeenCalled();

        startGoalTurn();

        await vi.waitFor(() => {
            expect(turnInterruptSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                turnId: "goal-turn-id",
            });
        });
    });

    it('interrupts a goal slash command when ACP cancel arrives before the first routed turn', async () => {
        const { mockFixture, sessionState } = setupPromptFixture();
        // @ts-expect-error - registering local session state for the ACP cancel path
        mockFixture.getCodexAcpAgent().sessions.set("session-id", sessionState);
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const goal = createThreadGoal();
        const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
            .mockResolvedValue({ goal });
        const turnInterruptSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "turnInterrupt")
            .mockImplementation(async ({threadId, turnId}) => {
                mockFixture.sendServerNotification({
                    method: "turn/completed",
                    params: {
                        threadId,
                        turn: createTurn(turnId, "interrupted"),
                    },
                });
            });
        let cancelResolved = false;

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        });

        await vi.waitFor(() => {
            expect(threadGoalSetSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            });
        });

        const cancelPromise = mockFixture.getCodexAcpAgent().cancel({sessionId: "session-id"})
            .then(() => {
                cancelResolved = true;
            });
        await flushAsyncWork();
        expect(cancelResolved).toBe(false);

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });

        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                itemId: "goal-message-id",
                delta: "goal output",
            },
        });

        await vi.waitFor(() => {
            expect(turnInterruptSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                turnId: "goal-turn-id",
            });
        });
        await expect(cancelPromise).resolves.toBeUndefined();
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});
    });

    it('controls an active goal through the out-of-band session extension', async () => {
        const { mockFixture, sessionState, turnStartSpy } = setupPromptFixture();
        // @ts-expect-error - registering local session state for the extension request path
        mockFixture.getCodexAcpAgent().sessions.set("session-id", sessionState);
        const pausedGoal = createThreadGoal({status: "paused", timeUsedSeconds: 12});
        const activeGoal = createThreadGoal({status: "active", timeUsedSeconds: 12});
        const setGoalSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "setGoal")
            .mockImplementation(async (_sessionId, _objective, _onTurnStarted, onGoalSet) => {
                onGoalSet?.(activeGoal);
                return null;
            });
        const setStatusSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "setGoalStatus")
            .mockResolvedValue(pausedGoal);
        const resumeGoalSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "resumeGoal")
            .mockImplementation(async (_sessionId, _onTurnStarted, onGoalSet) => {
                onGoalSet?.(activeGoal);
                return null;
            });
        const clearGoalSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "clearGoal").mockResolvedValue(undefined);
        const getGoalSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "getGoal").mockResolvedValue(activeGoal);
        mockFixture.clearAcpConnectionDump();

        await expect(mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "set",
            objective: "Replace the objective",
        })).resolves.toEqual({});
        await expect(mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "pause",
        })).resolves.toEqual({});
        await expect(mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "resume",
        })).resolves.toEqual({});
        await expect(mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "clear",
        })).resolves.toEqual({});

        expect(setGoalSpy).toHaveBeenCalledWith("session-id", "Replace the objective");
        expect(setStatusSpy).toHaveBeenNthCalledWith(1, "session-id", "paused");
        expect(resumeGoalSpy).toHaveBeenCalledWith("session-id", undefined, expect.any(Function));
        expect(clearGoalSpy).toHaveBeenCalledWith("session-id");
        expect(getGoalSpy).not.toHaveBeenCalled();
        expect(turnStartSpy).not.toHaveBeenCalled();
        const goalUpdates = mockFixture.getAcpConnectionEvents([]).filter(event =>
            event.method === "sessionUpdate"
            && "args" in event
            && event.args[0]?.update?.sessionUpdate === "session_info_update"
        );
        expect(goalUpdates).toEqual(expect.arrayContaining([
            expect.objectContaining({
                args: [expect.objectContaining({
                    update: expect.objectContaining({
                        _meta: {jetbrains: {air: {version: 1, goal: expect.objectContaining({status: "paused"})}}},
                    }),
                })],
            }),
            expect.objectContaining({
                args: [expect.objectContaining({
                    update: expect.objectContaining({
                        _meta: {jetbrains: {air: {version: 1, goal: expect.objectContaining({status: "active"})}}},
                    }),
                })],
            }),
            expect.objectContaining({
                args: [expect.objectContaining({
                    update: expect.objectContaining({
                        _meta: {jetbrains: {air: {version: 1, goal: null}}},
                    }),
                })],
            }),
        ]));
    });

    it('does not start a continuation turn when goal set routes no app-server turn', async () => {
        const {mockFixture, sessionState, turnStartSpy} = setupPromptFixture();
        // @ts-expect-error - registering local session state for the extension request path
        mockFixture.getCodexAcpAgent().sessions.set("session-id", sessionState);
        const activeTurnCompleted = deferred<TurnCompletedNotification>();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReset()
            .mockReturnValueOnce(activeTurnCompleted.promise);
        const goal = createThreadGoal({objective: "Finish the migration", status: "active"});
        const setGoalSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "setGoal").mockResolvedValue(null);

        const activePrompt = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{type: "text", text: "Work already in progress"}],
        });
        await vi.waitFor(() => expect(turnStartSpy).toHaveBeenCalledTimes(1));

        // Codex 0.156.1 continues an active goal on its own; codex-acp must not race it with a
        // synthetic "Continue working toward the active goal." turn of its own.
        await expect(mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "set",
            objective: goal.objective,
        })).resolves.toEqual({});
        expect(setGoalSpy).toHaveBeenCalledWith("session-id", goal.objective);
        expect(turnStartSpy).toHaveBeenCalledTimes(1);

        activeTurnCompleted.resolve({
            threadId: "session-id",
            turn: createTurn("turn-id", "completed"),
        });
        await expect(activePrompt).resolves.toMatchObject({stopReason: "end_turn"});
    });

    it('serializes a steering turn-start behind an in-flight v2 prompt', async () => {
        const {mockFixture, sessionState, turnStartSpy} = setupPromptFixture();
        // @ts-expect-error - registering local session state for the extension request path
        mockFixture.getCodexAcpAgent().sessions.set("session-id", sessionState);
        const activeTurnCompleted = deferred<TurnCompletedNotification>();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReset()
            .mockReturnValueOnce(activeTurnCompleted.promise)
            .mockResolvedValue({
                threadId: "session-id",
                turn: createTurn("steered-turn", "completed"),
            });
        // Codex reports no active turn to steer into, so the steer falls back to starting a
        // fresh turn instead of injecting into the still-running one.
        vi.spyOn(mockFixture.getCodexAppServerClient(), "turnSteer").mockRejectedValue(
            Object.assign(new Error("Internal error"), {data: {details: "no active turn to steer"}}),
        );

        // The active work is a v2 prompt this time, not v1 `prompt()`, to confirm both go through
        // the same shared turn-start reservation.
        const activePrompt = mockFixture.getCodexAcpAgent().promptV2({
            sessionId: "session-id",
            prompt: [{type: "text", text: "Work already in progress"}],
        });
        await vi.waitFor(() => expect(turnStartSpy).toHaveBeenCalledTimes(1));
        const clientUserMessageId = (turnStartSpy.mock.calls[0]![0] as {clientUserMessageId: string}).clientUserMessageId;
        mockFixture.sendServerNotification({
            method: "item/completed",
            params: {
                threadId: "session-id",
                turnId: "turn-id",
                item: {
                    type: "userMessage",
                    id: "item-user",
                    clientId: clientUserMessageId,
                    content: [{type: "text", text: "Work already in progress", text_elements: []}],
                },
                completedAtMs: 0,
            },
        });
        await expect(activePrompt).resolves.toEqual({messageId: clientUserMessageId});

        const steer = mockFixture.getCodexAcpAgent().extMethod(SESSION_STEERING_METHOD, {
            sessionId: "session-id",
            prompt: [{type: "text", text: "Steer while busy"}],
        });
        await flushAsyncWork();
        // The v2 prompt already answered its request, but its turn is still running: the
        // steering starter waits on the shared reservation instead of racing it.
        expect(turnStartSpy).toHaveBeenCalledTimes(1);

        activeTurnCompleted.resolve({
            threadId: "session-id",
            turn: createTurn("turn-id", "completed"),
        });
        await expect(steer).resolves.toEqual({outcome: "startedNewTurn"});
        expect(turnStartSpy).toHaveBeenCalledTimes(2);
        expect(turnStartSpy).toHaveBeenLastCalledWith(expect.objectContaining({
            input: [expect.objectContaining({text: "Steer while busy"})],
        }));
    });

    it('does not start a continuation turn when resume routes no app-server turn', async () => {
        const {mockFixture, sessionState, turnStartSpy} = setupPromptFixture();
        // @ts-expect-error - registering local session state for the extension request path
        mockFixture.getCodexAcpAgent().sessions.set("session-id", sessionState);
        const goal = createThreadGoal({objective: "Finish the migration", status: "active"});
        const resumeGoalSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "resumeGoal")
            .mockImplementation(async (_sessionId, _onTurnStarted, onGoalSet) => {
                onGoalSet?.(goal);
                return null;
            });

        await expect(mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "resume",
        })).resolves.toEqual({});

        expect(resumeGoalSpy).toHaveBeenCalledWith("session-id", undefined, expect.any(Function));
        expect(turnStartSpy).not.toHaveBeenCalled();
    });

    it('does not start queued goal work after the goal is paused', async () => {
        const {mockFixture, sessionState, turnStartSpy} = setupPromptFixture();
        // @ts-expect-error - registering local session state for the extension request path
        mockFixture.getCodexAcpAgent().sessions.set("session-id", sessionState);
        const activeTurnCompleted = deferred<TurnCompletedNotification>();
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted")
            .mockReset()
            .mockReturnValue(activeTurnCompleted.promise);
        const goal = createThreadGoal({objective: "Finish the migration", status: "active"});
        vi.spyOn(mockFixture.getCodexAcpClient(), "setGoal")
            .mockImplementation(async (_sessionId, _objective, _onTurnStarted, onGoalSet) => {
                onGoalSet?.(goal);
                return null;
            });
        vi.spyOn(mockFixture.getCodexAcpClient(), "setGoalStatus")
            .mockResolvedValue(createThreadGoal({objective: goal.objective, status: "paused"}));

        const activePrompt = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{type: "text", text: "Work already in progress"}],
        });
        await vi.waitFor(() => expect(turnStartSpy).toHaveBeenCalledTimes(1));
        const setGoal = mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "set",
            objective: goal.objective,
        });
        await flushAsyncWork();
        await mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "pause",
        });

        activeTurnCompleted.resolve({
            threadId: "session-id",
            turn: createTurn("turn-id", "completed"),
        });
        await expect(activePrompt).resolves.toMatchObject({stopReason: "end_turn"});
        await expect(setGoal).resolves.toEqual({});
        expect(turnStartSpy).toHaveBeenCalledTimes(1);
    });

    it('does not duplicate an app-server-routed goal turn', async () => {
        const {mockFixture, sessionState, turnStartSpy} = setupPromptFixture();
        // @ts-expect-error - registering local session state for the extension request path
        mockFixture.getCodexAcpAgent().sessions.set("session-id", sessionState);
        const goal = createThreadGoal({objective: "Finish the migration", status: "active"});
        vi.spyOn(mockFixture.getCodexAcpClient(), "setGoal")
            .mockImplementation(async (_sessionId, _objective, _onTurnStarted, onGoalSet) => {
                onGoalSet?.(goal);
                return {
                    threadId: "session-id",
                    turn: createTurn("routed-goal-turn", "completed"),
                };
            });
        const getGoal = vi.spyOn(mockFixture.getCodexAcpClient(), "getGoal");

        await expect(mockFixture.getCodexAcpAgent().extMethod(GOAL_CONTROL_METHOD, {
            sessionId: "session-id",
            action: "set",
            objective: goal.objective,
        })).resolves.toEqual({});

        expect(getGoal).not.toHaveBeenCalled();
        expect(turnStartSpy).not.toHaveBeenCalled();
    });

    it('ignores an older goal refresh that completes after a newer refresh', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const sessionState = createTestSessionState({sessionId: "session-id"});
        // @ts-expect-error - registering local session state for the refresh race
        codexAcpAgent.sessions.set("session-id", sessionState);
        const staleGoal = createThreadGoal({objective: "stale", createdAt: 100});
        const currentGoal = createThreadGoal({objective: "current", createdAt: 200});
        const staleResponse = deferred<ThreadGoal | null>();
        const currentResponse = deferred<ThreadGoal | null>();
        const getGoal = vi.spyOn(mockFixture.getCodexAcpClient(), "getGoal")
            .mockReturnValueOnce(staleResponse.promise)
            .mockReturnValueOnce(currentResponse.promise);

        // @ts-expect-error - exercising the private refresh interleaving directly
        const stalePublish = codexAcpAgent.publishCurrentGoal(sessionState, 0, true);
        await vi.waitFor(() => expect(getGoal).toHaveBeenCalledTimes(1));
        // @ts-expect-error - exercising the private refresh interleaving directly
        const currentPublish = codexAcpAgent.publishCurrentGoal(sessionState, 0, true);
        currentResponse.resolve(currentGoal);
        await currentPublish;
        staleResponse.resolve(staleGoal);
        await stalePublish;

        expect(sessionState.currentGoal).toMatchObject({objective: "current", createdAt: 200000});
        const goalUpdates = mockFixture.getAcpConnectionEvents([]).filter(event =>
            event.method === "sessionUpdate"
            && event.args[0]?.update?.sessionUpdate === "session_info_update"
        );
        expect(goalUpdates).toHaveLength(1);
        expect(goalUpdates[0]?.args[0]?.update?._meta).toEqual({jetbrains: {air: {
            version: 1,
            goal: expect.objectContaining({objective: "current", createdAt: 200000}),
        }}});
    });

    it('suppresses the first routed goal notification after cancellation marks the turn stale', async () => {
        const { mockFixture } = setupPromptFixture();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const goal = createThreadGoal();
        const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
            .mockResolvedValue({ goal });
        const turnInterruptSpy = vi.spyOn(mockFixture.getCodexAcpClient(), "turnInterrupt")
            .mockResolvedValue(undefined);
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        }, controller.signal);

        await vi.waitFor(() => {
            expect(threadGoalSetSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            });
        });

        controller.abort();
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});
        mockFixture.clearAcpConnectionDump();

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });

        mockFixture.sendServerNotification({
            method: "item/agentMessage/delta",
            params: {
                threadId: "session-id",
                turnId: "goal-turn-id",
                itemId: "goal-message-id",
                delta: "leaked goal output",
            },
        });

        await vi.waitFor(() => {
            expect(turnInterruptSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                turnId: "goal-turn-id",
            });
        });
        await flushAsyncWork();
        expect(mockFixture.getAcpConnectionDump([])).not.toContain("leaked goal output");
    });

    it('does not hang when goal set starts no continuation turn', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const goal = createThreadGoal({updatedAt: 1710000300});
        const threadGoalSetSpy = vi.spyOn(codexAppServerClient, "threadGoalSet")
            .mockResolvedValue({ goal });
        const awaitTurnCompletedSpy = vi.spyOn(codexAppServerClient, "awaitTurnCompleted");
        let resultSettled = false;

        const resultPromise = codexAppServerClient.runGoalSet({
            threadId: "session-id",
            objective: "Ship the migration and keep tests green",
            status: "active",
        }, undefined, 0).finally(() => {
            resultSettled = true;
        });

        await vi.waitFor(() => {
            expect(threadGoalSetSpy).toHaveBeenCalledWith({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            });
        });
        await flushAsyncWork();
        expect(resultSettled).toBe(false);

        mockFixture.sendServerNotification({
            method: "thread/goal/updated",
            params: {
                threadId: "session-id",
                turnId: null,
                goal,
            },
        });

        await expect(resultPromise).resolves.toBeNull();
        expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
    });

    it('keeps goal set pending after elapsed startup time until a turn is routed', async () => {
        vi.useFakeTimers();
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAppServerClient = mockFixture.getCodexAppServerClient();
            const goal = createThreadGoal({updatedAt: 1710000400});
            vi.spyOn(codexAppServerClient, "threadGoalSet")
                .mockResolvedValue({ goal });
            const awaitTurnCompletedSpy = vi.spyOn(codexAppServerClient, "awaitTurnCompleted")
                .mockResolvedValue({
                    threadId: "session-id",
                    turn: createTurn("goal-turn-id", "completed"),
                });
            let resultSettled = false;

            const resultPromise = codexAppServerClient.runGoalSet({
                threadId: "session-id",
                objective: "Ship the migration and keep tests green",
                status: "active",
            }, undefined, undefined).finally(() => {
                resultSettled = true;
            });

            await Promise.resolve();
            await vi.advanceTimersByTimeAsync(10_000);
            await Promise.resolve();
            expect(resultSettled).toBe(false);

            mockFixture.sendServerNotification({
                method: "thread/goal/updated",
                params: {
                    threadId: "session-id",
                    turnId: null,
                    goal,
                },
            });
            await Promise.resolve();
            expect(resultSettled).toBe(false);

            mockFixture.sendServerNotification({
                method: "item/agentMessage/delta",
                params: {
                    threadId: "session-id",
                    turnId: "goal-turn-id",
                    itemId: "goal-message-id",
                    delta: "late goal output",
                },
            });

            await Promise.resolve();
            await Promise.resolve();
            await vi.advanceTimersByTimeAsync(0);
            expect(resultSettled).toBe(false);

            mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "goal-turn-id"));
            await vi.advanceTimersByTimeAsync(0);
            await expect(resultPromise).resolves.toMatchObject({
                threadId: "session-id",
                turn: {
                    id: "goal-turn-id",
                    status: "completed",
                },
            });
            expect(awaitTurnCompletedSpy).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('completes the /goal command without a continuation turn when app server starts no turn', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture();
        const goalRunSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "runGoalSet")
            .mockResolvedValue(null);

        const response = await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal Ship the migration and keep tests green" }],
        });

        expect(response.stopReason).toBe("end_turn");
        expect(goalRunSpy).toHaveBeenCalledWith({
            threadId: "session-id",
            objective: "Ship the migration and keep tests green",
            status: "active",
        }, expect.any(Function));
        expect(turnStartSpy).not.toHaveBeenCalled();
    });

    it('reports missing goal slash command input', async () => {
        const { mockFixture } = setupPromptFixture();
        const goalSetSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "threadGoalSet")
            .mockResolvedValue({ goal: createThreadGoal() });
        const goalClearSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "threadGoalClear")
            .mockResolvedValue({ cleared: true });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/goal" }],
        });

        expect(goalSetSpy).not.toHaveBeenCalled();
        expect(goalClearSpy).not.toHaveBeenCalled();
        const [event] = mockFixture.getAcpConnectionEvents([]);
        expect(event).toBeDefined();
        expect(event!.args[0].update.content.text).toBe(
            'Command "/goal" requires [<objective>|clear|pause|resume].'
        );
    });
    it('returns cancelled promptly when non-interruptible slash command startup is cancelled', async () => {
        const { mockFixture } = setupPromptFixture();
        const compactStartSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "threadCompactStart")
            .mockResolvedValue({});
        const controller = new AbortController();

        const promptPromise = mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/compact" }],
        }, controller.signal);

        await vi.waitFor(() => {
            expect(compactStartSpy).toHaveBeenCalledWith({ threadId: "session-id" });
        });

        controller.abort();
        await expect(promptPromise).resolves.toMatchObject({stopReason: "cancelled"});

        mockFixture.sendServerNotification({
            method: "turn/started",
            params: {threadId: "session-id", turn: createTurn("compact-turn-id", "inProgress")},
        });
        mockFixture.sendServerNotification({
            method: "thread/compacted",
            params: { threadId: "session-id", turnId: "compact-turn-id" },
        });
        mockFixture.sendServerNotification(createTurnCompletedNotification("session-id", "compact-turn-id"));
        await flushAsyncWork();
    });

    it('reports missing review slash command input', async () => {
        const { mockFixture } = setupPromptFixture();
        const reviewStartSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "reviewStart")
            .mockResolvedValue(createReviewStartResponse());

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: "session-id",
            prompt: [{ type: "text", text: "/review-branch" }],
        });

        expect(reviewStartSpy).not.toHaveBeenCalled();
        const [event] = mockFixture.getAcpConnectionEvents([]);
        expect(event).toBeDefined();
        expect(event!.args[0].update.content.text).toBe('Command "/review-branch" requires branch name.');
    });

    it('handles logout command', async () => {
        const codexAcpAgent = fixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({protocolVersion: 1});

        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});

        const newSessionResponse = await codexAcpAgent.newSession({cwd: "", mcpServers: []});

        fixture.clearAcpConnectionDump();
        const prompt: acp.ContentBlock[] = [{ type: "text", text: "/logout " }];
        await codexAcpAgent.prompt({sessionId: newSessionResponse.sessionId, prompt: prompt });
        const logoutEvent = fixture.getAcpConnectionEvents(["sessionId"]).find(event =>
            event.args[0]?.update?.sessionUpdate === "agent_message_chunk"
        );
        await expect(JSON.stringify(logoutEvent, null, 2)).toMatchFileSnapshot("data/command-logout.json");
    });

    it('clears active session auth state when logout command signs out', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const model = createTestModel();
        const currentModelId = ModelId.create(model.id, model.defaultReasoningEffort).toString();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getModelProvider").mockReturnValue("openai");
        const getAccountSpy = vi.spyOn(codexAcpClient, "getAccount")
            .mockResolvedValueOnce({
                account: { type: "apiKey" },
                userId: null,
                requiresOpenaiAuth: false,
            })
            .mockResolvedValueOnce({
                account: { type: "apiKey" },
                userId: null,
                requiresOpenaiAuth: false,
            })
            .mockResolvedValueOnce({
                account: null,
                userId: null,
                requiresOpenaiAuth: true,
            })
            .mockResolvedValueOnce({
                account: { type: "apiKey" },
                userId: null,
                requiresOpenaiAuth: false,
            });
        vi.spyOn(codexAcpClient, "newSession")
            .mockResolvedValueOnce({
                sessionId: "session-1",
                currentModelId,
                models: [model],
                collaborationMode: "default",
                additionalDirectories: [],
            })
            .mockResolvedValueOnce({
                sessionId: "session-2",
                currentModelId,
                models: [model],
                collaborationMode: "default",
                additionalDirectories: [],
            });
        const logoutSpy = vi.spyOn(codexAcpClient, "logout").mockResolvedValue();
        const authenticateSpy = vi.spyOn(codexAcpClient, "authenticate").mockResolvedValue(true);

        const session1 = await codexAcpAgent.newSession({cwd: "/workspace", mcpServers: []});
        const session2 = await codexAcpAgent.newSession({cwd: "/workspace", mcpServers: []});
        expect(codexAcpAgent.getSessionState(session1.sessionId).authConfigured).toBe(true);
        expect(codexAcpAgent.getSessionState(session2.sessionId).authConfigured).toBe(true);

        await codexAcpAgent.prompt({
            sessionId: session1.sessionId,
            prompt: [{ type: "text", text: "/logout" }],
        });

        expect(logoutSpy).toHaveBeenCalledOnce();
        expect(getAccountSpy).toHaveBeenCalledTimes(3);
        expect(codexAcpAgent.getSessionState(session1.sessionId)).toMatchObject({
            account: null,
            authConfigured: false,
        });
        expect(codexAcpAgent.getSessionState(session2.sessionId)).toMatchObject({
            account: null,
            authConfigured: false,
        });

        await codexAcpAgent.authenticate({methodId: "api-key"});

        expect(authenticateSpy).toHaveBeenCalledWith({methodId: "api-key"}, undefined, expect.any(AbortSignal));
        expect(getAccountSpy).toHaveBeenCalledTimes(4);
        expect(codexAcpAgent.getSessionState(session1.sessionId)).toMatchObject({
            account: { type: "apiKey" },
            authConfigured: true,
        });
        expect(codexAcpAgent.getSessionState(session2.sessionId)).toMatchObject({
            account: { type: "apiKey" },
            authConfigured: true,
        });
    });

    it('does not overwrite OpenAI session auth state when gateway auth succeeds', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const model = createTestModel();
        const currentModelId = ModelId.create(model.id, model.defaultReasoningEffort).toString();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getModelProvider").mockReturnValue(null);
        const getAccountSpy = vi.spyOn(codexAcpClient, "getAccount")
            .mockResolvedValue({
                account: { type: "apiKey" },
                userId: null,
                requiresOpenaiAuth: false,
            });
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "openai-session",
            currentModelId,
            models: [model],
            collaborationMode: "default",
            modelProvider: "openai",
            additionalDirectories: [],
        });
        const authenticateSpy = vi.spyOn(codexAcpClient, "authenticate").mockResolvedValue(true);

        const session = await codexAcpAgent.newSession({cwd: "/workspace", mcpServers: []});
        expect(codexAcpAgent.getSessionState(session.sessionId)).toMatchObject({
            account: { type: "apiKey" },
            authConfigured: true,
            authProvider: "openai",
        });

        const gatewayAuthRequest: CodexAuthRequest = {
            methodId: "gateway",
            _meta: {
                "gateway": {
                    baseUrl: "https://www.example.com",
                    headers: {
                        "Custom-Auth-Header": "TOKEN",
                    },
                },
            },
        };
        await codexAcpAgent.authenticate(gatewayAuthRequest);

        expect(authenticateSpy).toHaveBeenCalledWith(gatewayAuthRequest, undefined, expect.any(AbortSignal));
        expect(getAccountSpy).toHaveBeenCalledTimes(1);
        expect(codexAcpAgent.getSessionState(session.sessionId)).toMatchObject({
            account: { type: "apiKey" },
            authConfigured: true,
            authProvider: "openai",
        });
    });

    it('keeps custom provider sessions auth configured without account state', async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAcpClient = mockFixture.getCodexAcpClient();
        const model = createTestModel();
        const currentModelId = ModelId.create(model.id, model.defaultReasoningEffort).toString();

        vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
        vi.spyOn(codexAcpClient, "getModelProvider").mockReturnValue("custom-provider");
        const getAccountSpy = vi.spyOn(codexAcpClient, "getAccount")
            .mockResolvedValue({
                account: null,
                userId: null,
                requiresOpenaiAuth: true,
            });
        vi.spyOn(codexAcpClient, "newSession").mockResolvedValue({
            sessionId: "custom-provider-session",
            currentModelId,
            models: [model],
            collaborationMode: "default",
            additionalDirectories: [],
        });
        const logoutSpy = vi.spyOn(codexAcpClient, "logout").mockResolvedValue();

        const session = await codexAcpAgent.newSession({cwd: "/workspace", mcpServers: []});
        expect(codexAcpAgent.getSessionState(session.sessionId)).toMatchObject({
            account: null,
            authConfigured: true,
        });

        await codexAcpAgent.prompt({
            sessionId: session.sessionId,
            prompt: [{ type: "text", text: "/logout" }],
        });

        expect(logoutSpy).toHaveBeenCalledOnce();
        expect(getAccountSpy).not.toHaveBeenCalled();
        expect(codexAcpAgent.getSessionState(session.sessionId)).toMatchObject({
            account: null,
            authConfigured: true,
        });
    });

    it('handles skills command', async () => {
        const codexAcpAgent = fixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({protocolVersion: 1});

        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        vi.spyOn(fixture.getCodexAcpClient(), "listSkills").mockResolvedValue({
            data: [{
                cwd: "/workspace",
                skills: [
                    { name: "build", description: "Build the project", shortDescription: "Build", path: "/workspace/build", scope: "user", enabled: true, pluginId: null },
                    { name: "deploy", description: "Deploy the service", path: "/workspace/deploy", scope: "repo", enabled: true, pluginId: null }
                ],
                errors: []
            }]
        });

        const newSessionResponse = await codexAcpAgent.newSession({cwd: "", mcpServers: []});

        fixture.clearAcpConnectionDump();
        const prompt: acp.ContentBlock[] = [{ type: "text", text: "/skills " }];
        await codexAcpAgent.prompt({sessionId: newSessionResponse.sessionId, prompt: prompt });

        await expect(fixture.getAcpConnectionDump(["sessionId"])).toMatchFileSnapshot("data/command-skills.json");
    });

    it('handles mcp command', async () => {
        const codexAcpAgent = fixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({protocolVersion: 1});

        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        vi.spyOn(fixture.getCodexAcpClient(), "listMcpServers").mockResolvedValue({
            data: [
                {
                    name: "fs",
                    runtimeStatus: null,
                    pluginId: null,
                    httpOrigin: null,
                    serverInfo: null,
                    serverCapabilities: null,
                    toolsError: null,
                    toolListMeta: null,
                    tools: {listFiles: {name: "listFiles", inputSchema: {type: "object"}}},
                    resources: [{name: "workspace", uri: "file:///workspace"}],
                    resourceTemplates: [],
                    authStatus: "bearerToken"
                },
                {
                    name: "browser",
                    runtimeStatus: null,
                    pluginId: null,
                    httpOrigin: null,
                    serverInfo: null,
                    serverCapabilities: null,
                    toolsError: null,
                    toolListMeta: null,
                    tools: {},
                    resources: [],
                    resourceTemplates: [],
                    authStatus: "notLoggedIn"
                }
            ],
            nextCursor: null
        });

        const newSessionResponse = await codexAcpAgent.newSession({cwd: "", mcpServers: []});

        fixture.clearAcpConnectionDump();
        const prompt: acp.ContentBlock[] = [{ type: "text", text: "/mcp " }];
        await codexAcpAgent.prompt({sessionId: newSessionResponse.sessionId, prompt: prompt });
        await expect(fixture.getAcpConnectionDump(["sessionId"])).toMatchFileSnapshot("data/command-mcp.json");
    });

    it('handles builtin slash command locally when prompt has attachments', async () => {
        const codexAcpAgent = fixture.getCodexAcpAgent();
        await codexAcpAgent.initialize({protocolVersion: 1});

        fixture.getCodexAcpClient().readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});

        const newSessionResponse = await codexAcpAgent.newSession({cwd: "", mcpServers: []});
        const prompt: acp.ContentBlock[] = [
            { type: "text", text: "/status " },
            {
                type: "resource_link",
                name: "editor.xml",
                uri: "file:///editor.xml",
                description: "File that is opened in the IDE and is currently viewed by the user",
            },
        ];

        fixture.clearAcpConnectionDump();
        await codexAcpAgent.prompt({sessionId: newSessionResponse.sessionId, prompt: prompt });
        const transportDump = fixture.getAcpConnectionDump([]);
        expect(transportDump).contain(`**Session:** \`${newSessionResponse.sessionId}\``);
    });

    const mockModels: Model[] = [
        {
            id: '5.2-codex',
            model: '5.2-codex',
            upgrade: null,
            upgradeInfo: null,
            availabilityNux: null,
            modelSpecialty: null,
            multiAgentVersion: null,
            availableAccessPrograms: null,
            displayName: 'Codex 5.2',
            description: 'Coding model',
            hidden: false,
            supportedReasoningEfforts: [
                { reasoningEffort: 'high', description: 'Deep' },
                { reasoningEffort: 'medium', description: 'Balanced' }
            ],
            defaultReasoningEffort: 'medium',
            supportsPersonality: false,
            additionalSpeedTiers: [],
            serviceTiers: [],
            defaultServiceTier: null,
            isDefault: false,
            inputModalities: []
        },
        {
            id: '5.1',
            model: '5.1',
            upgrade: null,
            upgradeInfo: null,
            availabilityNux: null,
            modelSpecialty: null,
            multiAgentVersion: null,
            availableAccessPrograms: null,
            displayName: 'Standard 5.1',
            description: 'Standard model',
            hidden: false,
            supportedReasoningEfforts: [
                { reasoningEffort: 'low', description: 'Fast' }
            ],
            defaultReasoningEffort: 'low',
            supportsPersonality: false,
            additionalSpeedTiers: [],
            serviceTiers: [],
            defaultServiceTier: null,
            isDefault: true,
            inputModalities: []
        }
    ];

    it('should fallback to the default model when modelId is null', () => {
        const result = fixture.getCodexAcpClient().createModelId(mockModels, null, 'low');
        expect(result).toEqual(ModelId.create('5.1', 'low'));
    });

    it('should fallback to the model-specific effort when reasoningEffort is null', () => {
        const result = fixture.getCodexAcpClient().createModelId(mockModels, '5.2-codex', null);
        expect(result).toEqual(ModelId.create('5.2-codex', 'medium'));
    });

    it('should keep a model id that is not in the advertised catalog (custom provider)', () => {
        const result = fixture.getCodexAcpClient().createModelId(mockModels, 'MiniMax-M3', 'high');
        expect(result).toEqual(ModelId.create('MiniMax-M3', 'high'));
    });

    it('should default the effort for an uncatalogued model when reasoningEffort is null', () => {
        const result = fixture.getCodexAcpClient().createModelId(mockModels, 'MiniMax-M3', null);
        expect(result).toEqual(ModelId.create('MiniMax-M3', 'medium'));
    });

    /**
     * Sets up a mock fixture with turnStart/awaitTurnCompleted spied on,
     * and a given session state. Returns the fixture and turnStart spy.
     */
    function setupPromptFixture(sessionOverrides?: Partial<SessionState>) {
        const mockFixture = createCodexMockTestFixture();
        const sessionState = createTestSessionState(sessionOverrides);
        const turnStartSpy = vi.spyOn(mockFixture.getCodexAppServerClient(), "turnStart").mockResolvedValue({
            turn: {
                id: "turn-id",
                items: [],
                clientTurnId: null,
                rootTurnId: null,
                itemsView: "notLoaded",
                status: "inProgress",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            }
        });
        vi.spyOn(mockFixture.getCodexAppServerClient(), "awaitTurnCompleted").mockResolvedValue({
            threadId: sessionState.sessionId,
            turn: {
                id: "turn-id",
                items: [],
                clientTurnId: null,
                rootTurnId: null,
                itemsView: "notLoaded",
                status: "completed",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            }
        });
        vi.spyOn(mockFixture.getCodexAcpAgent(), "getSessionState").mockReturnValue(sessionState);
        return { mockFixture, sessionState, turnStartSpy };
    }

    function createReviewStartResponse(
        reviewThreadId: string = "session-id",
        turnId: string = "review-turn-id",
    ): ReviewStartResponse {
        return {
            reviewThreadId,
            turn: {
                id: turnId,
                items: [],
                clientTurnId: null,
                rootTurnId: null,
                itemsView: "notLoaded",
                status: "inProgress",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            }
        };
    }

    function createReviewCompletedNotification(status: "completed" | "interrupted" = "completed"): TurnCompletedNotification {
        return {
            threadId: "session-id",
            turn: {
                id: "review-turn-id",
                items: [],
                clientTurnId: null,
                rootTurnId: null,
                itemsView: "notLoaded",
                status,
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
            }
        };
    }

    function createThreadGoal(overrides?: Partial<ThreadGoal>): ThreadGoal {
        return {
            threadId: "session-id",
            objective: "Ship the migration and keep tests green",
            status: "active",
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            createdAt: 1710000000,
            updatedAt: 1710000000,
            ...overrides,
        };
    }

    it ('should disable reasoning.summary if key authorization is used', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({ account: { type: "apiKey" } });

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt: [{ type: "text", text: "test" }] });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({ summary: "none" }));
    });

    it ('should enable reasoning.summary by default', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({
            account: { type: "chatgpt", email: "test@example.com", planType: "pro", workspaceName: null },
        });

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt: [{ type: "text", text: "test" }] });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({ summary: "auto" }));
    });

    it ('should disable reasoning.summary when model lacks reasoning', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({
            account: { type: "chatgpt", email: "test@example.com", planType: "pro", workspaceName: null },
            supportedReasoningEfforts: [{ reasoningEffort: "none", description: "No reasoning" }],
        });

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt: [{ type: "text", text: "test" }] });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({ summary: "none" }));
    });

    it ('should enable reasoning.summary when model supports reasoning', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({
            account: { type: "chatgpt", email: "test@example.com", planType: "pro", workspaceName: null },
            supportedReasoningEfforts: [
                { reasoningEffort: "none", description: "No reasoning" },
                { reasoningEffort: "medium", description: "Default effort" },
            ],
        });

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt: [{ type: "text", text: "test" }] });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({ summary: "auto" }));
    });

    it ('should reject prompt with images when model does not support image input', async () => {
        const { mockFixture } = setupPromptFixture({
            supportedInputModalities: ["text"],
        });

        const prompt: acp.ContentBlock[] = [
            { type: "text", text: "Hello" },
            { type: "image", mimeType: "image/png", data: "abc123", uri: "https://example.com/image.png" },
        ];

        await expect(mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt }))
            .rejects.toThrow("Invalid request");
    });

    it ('should accept prompt with images when model supports image input', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({
            supportedInputModalities: ["text", "image"],
        });

        const prompt: acp.ContentBlock[] = [
            { type: "text", text: "Hello" },
            { type: "image", mimeType: "image/png", data: "abc123", uri: "https://example.com/image.png" },
        ];

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            input: [
                { type: "text", text: "Hello", text_elements: [] },
                { type: "image", url: "https://example.com/image.png" },
            ]
        }));
    });

    it ('should use inline image data for internal image URIs', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({
            supportedInputModalities: ["text", "image"],
        });

        const prompt: acp.ContentBlock[] = [
            { type: "text", text: "Hello" },
            { type: "image", mimeType: "image/png", data: "abc123", uri: "zed:///agent/pasted-image?name=Image" },
        ];

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            input: [
                { type: "text", text: "Hello", text_elements: [] },
                { type: "image", url: "data:image/png;base64,abc123" },
            ]
        }));
    });

    it ('should use inline image data for local file image URIs', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({
            supportedInputModalities: ["text", "image"],
        });

        const prompt: acp.ContentBlock[] = [
            { type: "image", mimeType: "image/png", data: "abc123", uri: "file:///Users/test/Desktop/Screenshot%201.png" },
        ];

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            input: [
                { type: "image", url: "data:image/png;base64,abc123" },
            ]
        }));
    });

    it ('should preserve data image URLs', async () => {
        const { mockFixture, turnStartSpy } = setupPromptFixture({
            supportedInputModalities: ["text", "image"],
        });

        const prompt: acp.ContentBlock[] = [
            { type: "image", mimeType: "image/png", data: "fallback", uri: "data:image/png;base64,abc123" },
        ];

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "id", prompt });

        expect(turnStartSpy).toHaveBeenCalledWith(expect.objectContaining({
            input: [
                { type: "image", url: "data:image/png;base64,abc123" },
            ]
        }));
    });

    it ('should show rate limits from multiple sources in status', async () => {
        const rateLimits: RateLimitsMap = new Map();
        rateLimits.set("limit-1", {
            limitId: "limit-1",
            limitName: "Standard",
            snapshot: {
                limitId: "limit-1",
                limitName: "Standard",
                primary: { usedPercent: 25, resetsAt: null, windowDurationMins: 60 },
                secondary: null,
                credits: null,
                individualLimit: null,
                spendControlReached: null,
                planType: null,
                rateLimitReachedType: null,
                normalModelSlug: null,
            }
        });
        rateLimits.set("limit-2", {
            limitId: "limit-2",
            limitName: "Fast",
            snapshot: {
                limitId: "limit-2",
                limitName: "Fast",
                primary: { usedPercent: 80, resetsAt: null, windowDurationMins: 1440 },
                secondary: null,
                credits: null,
                individualLimit: null,
                spendControlReached: null,
                planType: null,
                rateLimitReachedType: null,
                normalModelSlug: null,
            }
        });

        const { mockFixture } = setupPromptFixture({ rateLimits });

        await mockFixture.getCodexAcpAgent().prompt({ sessionId: "session-id", prompt: [{ type: "text", text: "/status" }] });
        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/command-status-with-rate-limits.json");
    });

    it.each([
        {unit: "credit", used: "8000", limit: "25000", expected: "8,000 of 25,000 credits"},
        {unit: "usd", used: "8.25", limit: "25", expected: "$8.25 of $25.00"},
    ] as const)('should refresh the complete rate-limit snapshot for status ($unit)', async ({unit, used, limit, expected}) => {
        const {mockFixture, sessionState} = setupPromptFixture();
        vi.spyOn(mockFixture.getCodexAcpClient(), "getRateLimits").mockResolvedValue({
            ordinaryUsageAllowed: null,
            rateLimits: {
                limitId: "codex",
                limitName: "Codex",
                primary: {usedPercent: 15, resetsAt: null, windowDurationMins: 300},
                secondary: {usedPercent: 25, resetsAt: null, windowDurationMins: 10080},
                credits: {hasCredits: false, unlimited: false, balance: "0"},
                individualLimit: {
                    unit,
                    limit,
                    used,
                    remainingPercent: 72,
                    resetsAt: Date.UTC(2026, 8, 30, 12) / 1000,
                },
                spendControlReached: null,
                planType: null,
                rateLimitReachedType: null,
                normalModelSlug: null,
            },
            rateLimitsByLimitId: null,
            rateLimitResetCredits: null,
            accountId: null,
            rateLimitUpsell: null,
        });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "/status"}],
        });

        const dump = mockFixture.getAcpConnectionDump([]);
        expect(dump).toContain("**Codex 5h limit:** 85% left");
        expect(dump).toContain("**Codex Weekly limit:** 75% left");
        expect(dump).toContain("**Codex Credits:** 0");
        expect(dump).toContain(
            `**Codex individual spend limit:** 72% left (${expected} used; resets Sep 30)`,
        );
    });

    it ('should surface thread/compacted as user-visible message', async () => {
        const sessionId = "test-session-id";
        const { mockFixture } = setupPromptFixture({ sessionId });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId,
            prompt: [{ type: "text", text: "test" }],
        });

        mockFixture.clearAcpConnectionDump();

        mockFixture.sendServerNotification({
            method: "thread/compacted",
            params: { threadId: sessionId, turnId: "turn-id" }
        });

        await vi.waitFor(() => {
            const dump = mockFixture.getAcpConnectionDump([]);
            expect(dump.length).toBeGreaterThan(0);
        });

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/thread-compacted.json");
    });

    it ('should surface contextCompaction item lifecycle as a tool call', async () => {
        const sessionId = "test-session-id";
        const { mockFixture } = setupPromptFixture({ sessionId });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId,
            prompt: [{ type: "text", text: "test" }],
        });

        mockFixture.clearAcpConnectionDump();

        mockFixture.sendServerNotification({
            method: "item/started",
            params: {
                threadId: sessionId,
                turnId: "turn-id",
                startedAtMs: 0,
                item: { type: "contextCompaction", id: "context-compaction-id" },
            },
        });
        mockFixture.sendServerNotification({
            method: "item/completed",
            params: {
                threadId: sessionId,
                turnId: "turn-id",
                completedAtMs: 0,
                item: { type: "contextCompaction", id: "context-compaction-id" },
            },
        });

        await vi.waitFor(() => {
            const events = mockFixture.getAcpConnectionEvents([]);
            expect(events).toHaveLength(2);
        });

        await expect(mockFixture.getAcpConnectionDump([])).toMatchFileSnapshot("data/context-compaction-lifecycle.json");
    });

    it ('should accumulate rate limits from multiple notifications', async () => {
        const sessionId = "test-session-id";
        const { mockFixture, sessionState } = setupPromptFixture({ sessionId });

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId,
            prompt: [{ type: "text", text: "test" }],
        });

        mockFixture.sendServerNotification({
            method: "account/rateLimits/updated",
            params: {
                rateLimits: {
                    limitId: "standard-limit",
                    limitName: "Standard",
                    primary: { usedPercent: 30, resetsAt: null, windowDurationMins: 60 },
                    secondary: null,
                    credits: null,
                    individualLimit: null,
                    planType: null,
                    rateLimitReachedType: null,
                    normalModelSlug: null,
                }
            }
        });

        mockFixture.sendServerNotification({
            method: "account/rateLimits/updated",
            params: {
                rateLimits: {
                    limitId: "fast-limit",
                    limitName: "Fast",
                    primary: { usedPercent: 50, resetsAt: null, windowDurationMins: 1440 },
                    secondary: null,
                    credits: null,
                    individualLimit: null,
                    planType: null,
                    rateLimitReachedType: null,
                    normalModelSlug: null,
                }
            }
        });
        await mockFixture.getCodexAcpClient().waitForSessionNotifications(sessionId);

        expect(sessionState.rateLimits).not.toBeNull();
        expect(sessionState.rateLimits!.size).toBe(2);
        expect(sessionState.rateLimits!.get("standard-limit")).toEqual({
            limitId: "standard-limit",
            limitName: "Standard",
            snapshot: {
                limitId: "standard-limit",
                limitName: "Standard",
                primary: { usedPercent: 30, resetsAt: null, windowDurationMins: 60 },
                secondary: null,
                credits: null,
                individualLimit: null,
                planType: null,
                rateLimitReachedType: null,
                normalModelSlug: null,
            }
        });
        expect(sessionState.rateLimits!.get("fast-limit")).toEqual({
            limitId: "fast-limit",
            limitName: "Fast",
            snapshot: {
                limitId: "fast-limit",
                limitName: "Fast",
                primary: { usedPercent: 50, resetsAt: null, windowDurationMins: 1440 },
                secondary: null,
                credits: null,
                individualLimit: null,
                planType: null,
                rateLimitReachedType: null,
                normalModelSlug: null,
            }
        });
    });

    it ('should apply a missing-id rate-limit update to the codex bucket', async () => {
        const sessionId = "test-session-id";
        const rateLimits: RateLimitsMap = new Map([
            ["codex", {
                limitId: "codex",
                limitName: "Codex",
                snapshot: {
                    limitId: "codex",
                    limitName: "Codex",
                    primary: {usedPercent: 10, resetsAt: null, windowDurationMins: 300},
                    secondary: {usedPercent: 20, resetsAt: null, windowDurationMins: 10080},
                    credits: {hasCredits: true, unlimited: false, balance: "25"},
                    individualLimit: null,
                    spendControlReached: null,
                    planType: null,
                    rateLimitReachedType: null,
                    normalModelSlug: null,
                },
            }],
            ["codex_other", {
                limitId: "codex_other",
                limitName: "Other",
                snapshot: {
                    limitId: "codex_other",
                    limitName: "Other",
                    primary: {usedPercent: 30, resetsAt: null, windowDurationMins: 60},
                    secondary: null,
                    credits: null,
                    individualLimit: null,
                    spendControlReached: null,
                    planType: null,
                    rateLimitReachedType: null,
                    normalModelSlug: null,
                },
            }],
        ]);
        const {mockFixture, sessionState} = setupPromptFixture({sessionId, rateLimits});

        await mockFixture.getCodexAcpAgent().prompt({
            sessionId,
            prompt: [{type: "text", text: "test"}],
        });
        mockFixture.sendServerNotification({
            method: "account/rateLimits/updated",
            params: {
                rateLimits: {
                    limitId: null,
                    limitName: null,
                    primary: null,
                    secondary: {usedPercent: 40, resetsAt: null, windowDurationMins: 10080},
                    credits: null,
                    individualLimit: null,
                    spendControlReached: null,
                    planType: null,
                    rateLimitReachedType: null,
                    normalModelSlug: null,
                },
            },
        });
        await mockFixture.getCodexAcpClient().waitForSessionNotifications(sessionId);

        expect([...sessionState.rateLimits!.keys()]).toEqual(["codex", "codex_other"]);
        expect(sessionState.rateLimits!.get("codex")!.snapshot).toMatchObject({
            limitId: "codex",
            primary: null,
            secondary: {usedPercent: 40, resetsAt: null, windowDurationMins: 10080},
            credits: {hasCredits: true, unlimited: false, balance: "25"},
        });
    });
});
