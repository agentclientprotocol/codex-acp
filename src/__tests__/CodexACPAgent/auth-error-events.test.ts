import { describe, expect, it, vi } from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import type { ErrorNotification, TurnCompletedNotification } from "../../app-server/v2";
import type { SessionState } from "../../CodexAcpServer";
import {
    createCodexMockTestFixture,
    createTestEventHandler,
    createTestSessionState,
    deferred,
} from "../acp-test-utils";
import {logger} from "../../Logger";
import type {AcpClientConnection} from "../../ACPSessionConnection";
import {CodexCommands, type CommandHandleResult} from "../../CodexCommands";
import {ClientCapabilities} from "../../tool-calls/ClientCapabilities";

const configuredAuthFailureCases: Array<{
    name: string;
    turnError: ErrorNotification["error"];
    sessionOverrides?: Partial<SessionState>;
}> = [
    {
        name: "rejected API key",
        sessionOverrides: {
            account: null,
            authConfigured: true,
        },
        turnError: {
            message: "API key was rejected",
            codexErrorInfo: "unauthorized",
            additionalDetails: null,
            misalignment: null,
        },
    },
    {
        name: "usage limit exceeded",
        turnError: {
            message: "Usage limits were exceeded",
            codexErrorInfo: "usageLimitExceeded",
            additionalDetails: null,
            misalignment: null,
        },
    },
    {
        name: "HTTP 401",
        turnError: {
            message: "Provider returned 401",
            codexErrorInfo: {
                responseStreamDisconnected: {
                    httpStatusCode: 401,
                },
            },
            additionalDetails: "HTTP status 401",
            misalignment: null,
        },
    },
];

const typedFailureCapabilities: acp.ClientCapabilities = {
    _meta: {jetbrains: {air: {version: 1, capabilities: ["sessionFailure"]}}},
};

const modelRefusalMessage = "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.";
const modelRefusalEnvelope = JSON.stringify({
    type: "error", status: 400, error: {type: "invalid_request_error", message: modelRefusalMessage},
});

// The 400 that an LLM gateway returns when the provider can't decrypt reasoning from an earlier turn.
const invalidEncryptedContentGatewayError = JSON.stringify({
    error: {
        message: "Provider returned error",
        code: 400,
        metadata: {
            raw: JSON.stringify({error: {
                message: "The encrypted content for item rs_1 could not be verified. Reason: Encrypted content could not be decrypted or parsed.",
                type: "invalid_request_error", param: null, code: "invalid_encrypted_content",
            }}, null, 2),
            provider_name: "Azure", is_byok: false, provider_error_code: "invalid_encrypted_content",
        },
    },
    user_id: "org_1",
});

describe("CodexEventHandler - auth error events", () => {
    it.each([
        {name: "terminal", retry: false, turnId: "turn-id"},
        {name: "retry", retry: true, turnId: "turn-id"},
        {name: "foreign turn", retry: false, turnId: "previous-turn"},
    ])("reads a known service message for a typed $name failure", async ({retry, turnId}) => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "service-envelope-session", account: {type: "apiKey"},
        }), {
            message: modelRefusalEnvelope, codexErrorInfo: "badRequest",
            additionalDetails: "raw provider diagnostics", misalignment: null,
        }, retry, typedFailureCapabilities, turnId);
        const failureContainer = retry || turnId !== "turn-id" ? updates[0] : result;
        expect(failureContainer).toMatchObject({
            _meta: {jetbrains: {air: {sessionFailure: {
                title: modelRefusalMessage, category: "request", severity: retry ? "warning" : "error",
            }}}},
        });
        expect(JSON.stringify({result, updates})).not.toContain(modelRefusalEnvelope);
    });

    it.each([false, true])("reads a known service message after a turn ends (retry=%s)", async willRetry => {
        const state = createTestSessionState({sessionId: "late-service-envelope", account: {type: "apiKey"}});
        const updates: unknown[] = [];
        const connection = {
            notify: vi.fn(async (_method: unknown, params: {update: unknown}) => updates.push(params.update)),
        } as unknown as AcpClientConnection;
        const handler = createTestEventHandler(connection, state, {typedSessionFailures: true});
        const notification = {
            method: "error" as const,
            params: {
                threadId: state.sessionId, turnId: "completed-turn", willRetry,
                error: {message: modelRefusalEnvelope, codexErrorInfo: "badRequest" as const,
                    additionalDetails: "raw provider diagnostics", misalignment: null},
            },
        };
        await handler.handleSessionScopedNotification(notification);
        expect(updates).toEqual([expect.objectContaining({
            _meta: {jetbrains: {air: expect.objectContaining({sessionFailure: expect.objectContaining({
                title: modelRefusalMessage, severity: willRetry ? "warning" : "error",
            })})}},
        })]);
        expect(notification.params.error.message).toBe(modelRefusalEnvelope);
        expect(notification.params.error.additionalDetails).toBe("raw provider diagnostics");
    });

    it.each([
        {info: "serverOverloaded", early: false},
        {info: "serverOverloaded", early: true},
        {info: "badRequest", early: false},
        {info: {responseTooManyFailedAttempts: {httpStatusCode: 429}}, early: false},
    ] satisfies Array<{info: ErrorNotification["error"]["codexErrorInfo"]; early: boolean}>)(
        "rejects a terminal untyped v1 provider error ($info, early=$early)",
        async ({info, early}) => {
            const {result, updates} = await runPromptWithError(createTestSessionState({
                sessionId: "legacy-terminal-failure", account: {type: "apiKey"},
            }), {
                message: "Synthetic provider rejection", codexErrorInfo: info,
                additionalDetails: "Synthetic opaque details", misalignment: null,
            }, false, undefined, "turn-id", early);
            expect(result).toMatchObject({
                code: -32603, message: "Internal error",
                data: {message: "Codex turn failed.", codexErrorInfo: info},
            });
            expect(updates).toEqual([expect.objectContaining({
                sessionUpdate: "agent_message_chunk",
                content: {type: "text", text: "Synthetic provider rejection\n\n"},
            })]);
            expect(JSON.stringify(result)).not.toContain("Synthetic opaque details");
        },
    );

    it.each([
        {name: "retry", retry: true, turnId: "turn-id"},
        {name: "foreign turn", retry: false, turnId: "previous-turn"},
    ])("does not fail the active untyped v1 prompt for a $name error", async ({retry, turnId}) => {
        const {result} = await runPromptWithError(createTestSessionState({
            sessionId: "legacy-nonterminal", account: {type: "apiKey"},
        }), {
            message: "Synthetic transient or unrelated error", codexErrorInfo: "serverOverloaded",
            additionalDetails: null, misalignment: null,
        }, retry, undefined, turnId);
        expect(result).toMatchObject({stopReason: "end_turn"});
    });

    it.each([
        {message: "Synthetic failed completion", codexErrorInfo: "serverOverloaded" as const,
            additionalDetails: "Synthetic opaque details", misalignment: null},
        null,
    ])("rejects an untyped v1 failed completion without a separate notification (%s)", async error => {
        const {result, updates} = await runPromptWithCompletedTurn(createTestSessionState({
            sessionId: "legacy-completion-failure", account: {type: "apiKey"},
        }), {}, createTurn("failed", "turn-id", error));
        expect(result).toMatchObject({code: -32603, message: "Internal error",
            data: error ? {message: "Codex turn failed.", codexErrorInfo: error.codexErrorInfo}
                : {message: "Codex turn failed."}});
        expect(JSON.stringify(result)).not.toContain("Synthetic opaque details");
        expect(updates).toEqual([]);
    });

    it.each(["usageLimitExceeded", "apiKeySpendLimitExceeded", "projectSpendLimitExceeded",
        "organizationSpendLimitExceeded"] as const)(
        "preserves the new quota completion error after a generic terminal notification (%s)",
        async info => {
            const quotaError = {message: "Synthetic quota completion", codexErrorInfo: info,
                additionalDetails: "Synthetic opaque quota details", misalignment: null};
            const {result} = await runPromptWithError(createTestSessionState({
                sessionId: "legacy-quota-completion", account: {type: "apiKey"},
            }), {
                message: "Synthetic preceding overload", codexErrorInfo: "serverOverloaded",
                additionalDetails: null, misalignment: null,
            }, false, undefined, "turn-id", false, "turn-id", quotaError);
            expect(result).toMatchObject({code: -32003, message: quotaError.message});
            expect(JSON.stringify(result)).not.toContain("Synthetic opaque quota details");
        },
    );

    it.each([
        {info: {unknownProviderData: {opaque: "synthetic-opaque"}}, expected: {}},
        {info: {responseTooManyFailedAttempts: {httpStatusCode: 429, opaque: "synthetic-opaque"}},
            expected: {codexErrorInfo: {responseTooManyFailedAttempts: {httpStatusCode: 429}}}},
    ])("sanitizes opaque metadata in the untyped v1 rejection", async ({info, expected}) => {
        const {result} = await runPromptWithError(createTestSessionState({
            sessionId: "legacy-opaque-metadata", account: {type: "apiKey"},
        }), {
            message: "synthetic-opaque", codexErrorInfo: info as ErrorNotification["error"]["codexErrorInfo"],
            additionalDetails: "synthetic-opaque", misalignment: null,
        });
        expect(result).toMatchObject({code: -32603, data: {message: "Codex turn failed.", ...expected}});
        expect(JSON.stringify(result)).not.toContain("synthetic-opaque");
    });

    it.each([
        {special: "unauthorized", genericLast: true},
        {special: "unauthorized", genericLast: false},
        {special: "usageLimitExceeded", genericLast: true},
        {special: "usageLimitExceeded", genericLast: false},
    ] as const)("preserves specialized untyped v1 errors ($special, generic last=$genericLast)", async ({special, genericLast}) => {
        const generic: ErrorNotification["error"] = {message: "Synthetic overload", codexErrorInfo: "serverOverloaded",
            additionalDetails: null, misalignment: null};
        const specialized: ErrorNotification["error"] = {message: "Synthetic specialized rejection", codexErrorInfo: special,
            additionalDetails: null, misalignment: null};
        const primary = genericLast ? generic : specialized;
        const {result} = await runPromptWithError(createTestSessionState({
            sessionId: "legacy-error-precedence", account: {type: "apiKey"},
        }), primary, false, undefined, "turn-id", false, "turn-id", primary,
            {before: genericLast ? specialized : generic});
        expect(result).toMatchObject(special === "unauthorized"
            ? {code: -32000, message: "Authentication required"}
            : {code: -32003, message: specialized.message});
    });

    it("preserves cancellation after a terminal untyped v1 notification", async () => {
        const error: ErrorNotification["error"] = {message: "Synthetic interruption race", codexErrorInfo: "serverOverloaded",
            additionalDetails: null, misalignment: null};
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "legacy-interruption", account: {type: "apiKey"},
        }), error, false, undefined, "turn-id", false, "turn-id", error, {interrupted: true});
        expect(result).toMatchObject({stopReason: "cancelled"});
        expect(updates).toEqual([expect.objectContaining({sessionUpdate: "agent_message_chunk",
            content: {type: "text", text: "Synthetic interruption race\n\n"}})]);
    });

    it.each(["auth completion", "null completion"] as const)(
        "preserves the correct rejection after a generic terminal notification (%s)",
        async scenario => {
            const error: ErrorNotification["error"] = {message: "Synthetic overload", codexErrorInfo: "serverOverloaded",
                additionalDetails: null, misalignment: null};
            const completion = scenario === "auth completion"
                ? {message: "Synthetic auth completion", codexErrorInfo: "unauthorized" as const,
                    additionalDetails: null, misalignment: null}
                : null;
            const {result} = await runPromptWithError(createTestSessionState({
                sessionId: "legacy-completion-precedence", account: {type: "apiKey"},
            }), error, false, undefined, "turn-id", false, "turn-id", completion);
            expect(result).toMatchObject(scenario === "auth completion"
                ? {code: -32000, message: "Authentication required"}
                : {code: -32603, data: {message: "Codex turn failed.", codexErrorInfo: "serverOverloaded"}});
        },
    );

    it("publishes the queued markdown plan before rejecting an untyped v1 prompt", async () => {
        const capabilities = {plan: {}};
        const error: ErrorNotification["error"] = {message: "Synthetic overload", codexErrorInfo: "serverOverloaded",
            additionalDetails: null, misalignment: null};
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "legacy-failed-plan", account: {type: "apiKey"},
            clientCapabilities: ClientCapabilities.from(capabilities),
        }), error, false, capabilities, "turn-id", false, "turn-id", error,
            {planDelta: "Synthetic queued plan"});
        expect(result).toMatchObject({code: -32603});
        const plans = updates.filter(update => (update as {sessionUpdate?: string}).sessionUpdate === "plan_update");
        expect(plans).toEqual([expect.objectContaining({plan: {type: "markdown", planId: "review-plan",
            content: "Synthetic queued plan"}})]);
    });

    it("returns the readable quota error and sends it as agent text", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "legacy-service-envelope", account: {type: "apiKey"},
        }), {
            message: modelRefusalEnvelope, codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null,
        });
        expect(updates).toEqual([expect.objectContaining({
            sessionUpdate: "agent_message_chunk", content: {type: "text", text: `${modelRefusalMessage}\n\n`},
        })]);
        expect(result).toMatchObject({code: -32003, message: modelRefusalMessage});
        expect(result).not.toHaveProperty("data.message");
    });

    it.each([
        {name: "legacy error text", capabilities: undefined},
        {name: "typed failure", capabilities: typedFailureCapabilities},
    ])("explains encrypted content from another provider in the $name", async ({capabilities}) => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "encrypted-content-session", account: {type: "apiKey"},
        }), {
            message: invalidEncryptedContentGatewayError, codexErrorInfo: "badRequest", additionalDetails: null, misalignment: null,
        }, false, capabilities);
        await expect(JSON.stringify({result, updates}, null, 2)).toMatchFileSnapshot(
            `data/invalid-encrypted-content-v1-${capabilities ? "typed-failure" : "legacy"}.json`,
        );
    });

    it.each([
        {name: "legacy error text", capabilities: undefined},
        {name: "typed failure", capabilities: typedFailureCapabilities},
    ])("explains an unreachable ChatGPT backend as a connection failure in the $name", async ({capabilities}) => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "workspace-routing-session", account: {type: "chatgpt", email: "user@example.com", planType: "plus", workspaceName: null},
        }), {
            message: "workspace routing discovery failed", codexErrorInfo: "other", additionalDetails: null, misalignment: null,
        }, false, capabilities);
        await expect(JSON.stringify({result, updates}, null, 2)).toMatchFileSnapshot(
            `data/workspace-routing-failed-v1-${capabilities ? "typed-failure" : "legacy"}.json`,
        );
    });

    it.each([
        "Plain error", "", "{invalid JSON}",
        JSON.stringify({type: "error", status: 400, error: {type: "custom_error", message: "custom text"}}),
        JSON.stringify({type: "error", status: 400, error: {type: "invalid_request_error", message: ""}}),
    ])("keeps custom or malformed typed failure text: %s", async message => {
        const {result} = await runPromptWithError(createTestSessionState({
            sessionId: "custom-error-session", account: {type: "apiKey"},
        }), {message, codexErrorInfo: "badRequest", additionalDetails: null, misalignment: null}, false, typedFailureCapabilities);
        expect(result).toMatchObject({_meta: {jetbrains: {air: {sessionFailure: {title: message}}}}});
    });

    it("publishes a typed terminal failure instead of assistant text when AIR negotiated it", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "typed-failure-session",
            account: { type: "apiKey" },
        }), {
            message: "Codex is temporarily overloaded.",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: "secret raw details",
            misalignment: null,
        }, false, typedFailureCapabilities);

        expect(result).toMatchObject({
            stopReason: "end_turn",
            _meta: {
                jetbrains: {
                    air: {
                        version: 1,
                        sessionFailure: {
                            id: "turn-id:error",
                            revision: 1,
                            category: "service",
                            severity: "error",
                            title: "Codex is temporarily overloaded.",
                            actions: ["retry"],
                        },
                    },
                },
            },
        });
        expect(JSON.stringify(result)).not.toContain("secret raw details");
        expect(updates).toEqual([]);

        const wire = JSON.parse(JSON.stringify({jsonrpc: "2.0", id: 1, result}));
        expect(wire.result._meta.jetbrains.air.sessionFailure).toEqual(
            expect.objectContaining({id: "turn-id:error", category: "service"}),
        );
    });

    it("does not attach a foreign turn failure to the active prompt", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "foreign-turn-session",
            account: { type: "apiKey" },
        }), {
            message: "Codex could not complete the previous turn.",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: "secret foreign-turn details",
            misalignment: null,
        }, false, typedFailureCapabilities, "foreign-turn");

        expect(result).toMatchObject({stopReason: "end_turn"});
        expect(JSON.stringify(updates)).not.toContain("secret foreign-turn details");
        expect(updates).toEqual([expect.objectContaining({
            sessionUpdate: "session_info_update",
            _meta: {jetbrains: {air: expect.objectContaining({sessionFailure: expect.objectContaining({
                id: "foreign-turn:error",
                category: "service",
                severity: "error",
            })})}},
        })]);
    });

    it("does not attach a foreign error that arrives before the active turn id", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "early-foreign-turn-session",
            account: { type: "apiKey" },
        }), {
            message: "a delayed previous turn failure",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities, "foreign-turn", true);

        expect(result).toMatchObject({stopReason: "end_turn"});
        expect(updates).toEqual([expect.objectContaining({
            sessionUpdate: "session_info_update",
            _meta: {jetbrains: {air: expect.objectContaining({sessionFailure: expect.objectContaining({
                id: "foreign-turn:error",
                category: "service",
            })})}},
        })]);
    });

    it("buffers a current-turn error until the active turn id is known", async () => {
        const log = vi.spyOn(logger, "log");
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "early-current-turn-session",
            account: { type: "apiKey" },
        }), {
            message: "current turn failed early",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities, "turn-id", true);

        expect(result).toMatchObject({
            stopReason: "end_turn",
            _meta: {jetbrains: {air: {sessionFailure: {id: "turn-id:error", category: "service"}}}},
        });
        expect(updates).toEqual([]);
        const logText = JSON.stringify(log.mock.calls);
        expect(logText).toContain("Buffered app-server error");
        expect(logText).not.toContain("current turn failed early");
        log.mockRestore();
    });

    it("publishes an inline warning while Codex will retry", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "typed-retrying-session",
            account: { type: "apiKey" },
        }), {
            message: "Reconnecting... 1/5",
            codexErrorInfo: {responseStreamDisconnected: {httpStatusCode: null}},
            additionalDetails: "  stream disconnected before completion: idle timeout waiting for websocket\n",
            misalignment: null,
        }, true, typedFailureCapabilities);

        expect(result).toMatchObject({stopReason: "end_turn"});
        expect(updates).toEqual([{
            sessionUpdate: "session_info_update",
            _meta: {
                jetbrains: {
                    air: {
                        version: 1,
                        sessionFailure: {
                            id: "turn-id:error",
                            revision: 1,
                            category: "connection",
                            severity: "warning",
                            title: "Reconnecting... 1/5",
                            details: "stream disconnected before completion: idle timeout waiting for websocket",
                            actions: [],
                        },
                    },
                },
            },
        }]);
    });

    it("publishes a rate-limit warning with its cause while Codex retries HTTP 429", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "typed-rate-limit-retry-session",
            account: { type: "apiKey" },
        }), {
            message: "Rate limit reached. Please try again later.",
            codexErrorInfo: {responseStreamDisconnected: {httpStatusCode: 429}},
            additionalDetails: "HTTP 429 Too Many Requests",
            misalignment: null,
        }, true, typedFailureCapabilities);

        expect(result).toMatchObject({stopReason: "end_turn"});
        expect(updates).toEqual([{
            sessionUpdate: "session_info_update",
            _meta: {
                jetbrains: {
                    air: {
                        version: 1,
                        sessionFailure: {
                            id: "turn-id:error",
                            revision: 1,
                            category: "limit",
                            severity: "warning",
                            title: "Rate limit reached. Please try again later.",
                            details: "HTTP 429 Too Many Requests",
                            actions: [],
                        },
                    },
                },
            },
        }]);
    });

    it("uses the ACP login error without forwarding provider details", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "typed-auth-session",
            account: null,
            authConfigured: false,
        }), {
            message: "Authentication required",
            codexErrorInfo: "unauthorized",
            additionalDetails: "secret authentication details",
            misalignment: null,
        }, false, typedFailureCapabilities);

        expect(result).toMatchObject({code: -32000, message: "Authentication required"});
        expect(JSON.stringify(result)).not.toContain("secret authentication details");
        expect(JSON.stringify(result)).not.toContain("sessionFailure");
        expect(updates).toEqual([]);
    });

    it("does not forward an auth error from another turn", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "foreign-auth-session",
            account: {type: "apiKey"},
        }), {
            message: "Sign in to continue",
            codexErrorInfo: "unauthorized",
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities, "foreign-turn");

        expect(result).toMatchObject({stopReason: "end_turn"});
        expect(updates).toEqual([]);
    });

    it("uses the ACP login error when auth arrives before the turn id", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "early-auth-session",
            account: {type: "apiKey"},
        }), {
            message: "Sign in to continue",
            codexErrorInfo: "unauthorized",
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities, "turn-id", true);

        expect(result).toMatchObject({code: -32000, message: "Authentication required"});
        expect(updates).toEqual([]);
    });

    it("uses the ACP login error when only the failed turn reports auth", async () => {
        const {result, updates} = await runPromptWithCompletedTurn(
            createTestSessionState({sessionId: "completion-auth-session", account: {type: "apiKey"}}),
            typedFailureCapabilities,
            createTurn("failed", "turn-id", {
                message: "Sign in to continue",
                codexErrorInfo: "unauthorized",
                additionalDetails: null,
                misalignment: null,
            }),
        );

        expect(result).toMatchObject({code: -32000, message: "Authentication required"});
        expect(updates).toEqual([]);
    });

    it("accepts a newer additive typed-failure capability version", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "newer-capability-session",
            account: { type: "apiKey" },
        }), {
            message: "Codex is temporarily overloaded.",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: null,
            misalignment: null,
        }, false, {_meta: {jetbrains: {air: {version: 2, capabilities: ["sessionFailure"]}}}});

        expect(result).toMatchObject({
            stopReason: "end_turn",
            _meta: {jetbrains: {air: {version: 1, sessionFailure: {category: "service"}}}},
        });
        expect(updates).toEqual([]);
    });

    it.each([null, "1", 1.1, 0, -1])("ignores malformed AIR capability version %s", async (version) => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: `malformed-version-${String(version)}`,
            account: {type: "apiKey"},
        }), {
            message: "legacy fallback",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: null,
            misalignment: null,
        }, false, {_meta: {jetbrains: {air: {version, capabilities: ["sessionFailure"]}}}} as acp.ClientCapabilities);

        expect(result).toMatchObject({code: -32603, message: "Internal error",
            data: {message: "Codex turn failed.", codexErrorInfo: "serverOverloaded"}});
        expect(JSON.stringify(result)).not.toContain("sessionFailure");
        expect(updates).toEqual([expect.objectContaining({sessionUpdate: "agent_message_chunk"})]);
    });

    it.each([
        ["connection", {responseStreamDisconnected: {httpStatusCode: 503}}],
        ["limit", {responseStreamDisconnected: {httpStatusCode: 429}}],
        ["limit", "usageLimitExceeded"],
        ["service", "serverOverloaded"],
        ["service", "flexUnavailable"],
        ["limit", "contextWindowExceeded"],
        ["limit", "sessionBudgetExceeded"],
        ["request", "cyberPolicy"],
        ["request", "badRequest"],
        ["service", "internalServerError"],
        ["service", "threadRollbackFailed"],
        ["service", "sandboxError"],
        ["service", "tooManyDenials"],
        ["service", "other"],
        ["connection", {httpConnectionFailed: {httpStatusCode: null}}],
        ["connection", {responseStreamConnectionFailed: {httpStatusCode: 503}}],
        ["connection", {responseTooManyFailedAttempts: {httpStatusCode: 503}}],
        ["service", {activeTurnNotSteerable: {turnKind: "review"}}],
    ] as const)("maps a terminal Codex error to %s", async (category, codexErrorInfo) => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: `category-${category}`,
            account: { type: "apiKey" },
        }), {
            message: "raw error",
            codexErrorInfo,
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities);

        const meta = {_meta: {jetbrains: {air: {sessionFailure: {category}}}}};
        expect(result).toMatchObject(codexErrorInfo === "usageLimitExceeded" ? {code: -32003, data: meta} : meta);
        expect(updates).toEqual([]);
    });

    it("keeps a historical failure and clears only producer runtime state after recovery", async () => {
        const sessionState = createTestSessionState({
            sessionId: "recovered-session",
            account: { type: "apiKey" },
            sessionFailure: {
                id: "failed-turn:error",
                revision: 3,
                category: "service",
                severity: "error",
                title: "Codex is temporarily overloaded.",
                actions: ["retry"],
            },
        });

        const {result, updates} = await runSuccessfulPrompt(sessionState, typedFailureCapabilities);

        expect(result).toMatchObject({stopReason: "end_turn"});
        expect(updates).toEqual([]);
        expect(sessionState.sessionFailure).toBeUndefined();
    });

    it("uses a new failure id for each failed turn", async () => {
        const sessionState = createTestSessionState({
            sessionId: "retry-chain-session",
            account: {type: "apiKey"},
        });

        const first = await runPromptWithError(sessionState, {
            message: "first failure",
            codexErrorInfo: "serverOverloaded",
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities, "turn-1", false, "turn-1");
        const second = await runPromptWithError(sessionState, {
            message: "second failure",
            codexErrorInfo: "internalServerError",
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities, "turn-2", false, "turn-2");
        const recovered = await runSuccessfulPrompt(sessionState, typedFailureCapabilities, "turn-3");

        expect(first.result).toMatchObject({
            _meta: {jetbrains: {air: {sessionFailure: {id: "turn-1:error", revision: 1}}}},
        });
        expect(second.result).toMatchObject({
            _meta: {jetbrains: {air: {sessionFailure: {
                id: "turn-2:error",
                revision: 1,
            }}}},
        });
        expect(first.updates).toEqual([]);
        expect(second.updates).toEqual([]);
        expect(recovered.updates).toEqual([]);
    });

    it("publishes a typed failure when a failed completion has no error notification", async () => {
        const sessionState = createTestSessionState({
            sessionId: "failed-completion-session",
            account: {type: "apiKey"},
        });
        const {result, updates} = await runPromptWithCompletedTurn(
            sessionState,
            typedFailureCapabilities,
            createTurn("failed", "failed-turn", {
                message: "Codex is temporarily overloaded.",
                codexErrorInfo: "serverOverloaded",
                additionalDetails: "secret completion details",
                misalignment: null,
            }),
        );

        expect(result).toMatchObject({
            stopReason: "end_turn",
            _meta: {jetbrains: {air: {sessionFailure: {
                id: "failed-turn:error",
                category: "service",
            }}}},
        });
        expect(updates).toEqual([]);
        expect(JSON.stringify(result)).not.toContain("secret completion details");
    });

    it("publishes a late idle error through the session-scoped subscription", async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const sessionState = createTestSessionState({
            sessionId: "idle-error-session",
            account: {type: "apiKey"},
        });
        await codexAcpAgent.initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: typedFailureCapabilities,
        });
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);
        vi.spyOn(codexAppServerClient, "turnStart").mockResolvedValue({
            turn: createTurn("inProgress", "completed-turn"),
        });
        vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
            threadId: sessionState.sessionId,
            turn: createTurn("completed", "completed-turn"),
        });

        await codexAcpAgent.prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "finish before the late error"}],
        });
        mockFixture.clearAcpConnectionDump();

        mockFixture.sendServerNotification({
            method: "error",
            params: {
                threadId: sessionState.sessionId,
                turnId: "completed-turn",
                willRetry: false,
                error: {
                    message: "Codex is temporarily overloaded.",
                    codexErrorInfo: "serverOverloaded",
                    additionalDetails: "secret late details",
                    misalignment: null,
                },
            },
        });
        await mockFixture.getCodexAcpClient().waitForSessionNotifications(sessionState.sessionId);

        const updates = mockFixture.getAcpConnectionEvents([]).map(event => event.args[0].update);
        expect(updates).toEqual([{
            sessionUpdate: "session_info_update",
            _meta: {
                jetbrains: {
                    air: {
                        version: 1,
                        sessionFailure: {
                            id: "completed-turn:error",
                            revision: 1,
                            category: "service",
                            severity: "error",
                            title: "Codex is temporarily overloaded.",
                            actions: ["retry"],
                        },
                    },
                },
            },
        }]);
        expect(JSON.stringify(updates)).not.toContain("secret late details");
    });

    it("publishes a retrying late idle error as a typed warning", async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const codexAppServerClient = mockFixture.getCodexAppServerClient();
        const sessionState = createTestSessionState({
            sessionId: "idle-retry-session",
            account: {type: "apiKey"},
        });
        await codexAcpAgent.initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: typedFailureCapabilities,
        });
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);
        vi.spyOn(codexAppServerClient, "turnStart").mockResolvedValue({
            turn: createTurn("inProgress", "completed-turn"),
        });
        vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
            threadId: sessionState.sessionId,
            turn: createTurn("completed", "completed-turn"),
        });
        await codexAcpAgent.prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "finish before retry diagnostic"}],
        });
        mockFixture.clearAcpConnectionDump();

        mockFixture.sendServerNotification({
            method: "error",
            params: {
                threadId: sessionState.sessionId,
                turnId: "completed-turn",
                willRetry: true,
                error: {
                    message: "Reconnecting... 1/5",
                    codexErrorInfo: {responseStreamDisconnected: {httpStatusCode: null}},
                    additionalDetails: "idle timeout waiting for websocket",
                    misalignment: null,
                },
            },
        });
        await mockFixture.getCodexAcpClient().waitForSessionNotifications(sessionState.sessionId);

        const updates = mockFixture.getAcpConnectionEvents([]).map(event => event.args[0].update);
        expect(updates).toEqual([{
            sessionUpdate: "session_info_update",
            _meta: {
                jetbrains: {
                    air: {
                        version: 1,
                        sessionFailure: {
                            id: "completed-turn:error",
                            revision: 1,
                            category: "connection",
                            severity: "warning",
                            title: "Reconnecting... 1/5",
                            details: "idle timeout waiting for websocket",
                            actions: [],
                        },
                    },
                },
            },
        }]);
        expect(sessionState.sessionFailure).toMatchObject({id: "completed-turn:error", severity: "warning"});
    });

    it("drains a terminal error that arrives during a local slash command", async () => {
        const commandResult = deferred<CommandHandleResult>();
        const commandSpy = vi.spyOn(CodexCommands.prototype, "tryHandleCommand")
            .mockReturnValue(commandResult.promise);
        try {
            const mockFixture = createCodexMockTestFixture();
            const codexAcpAgent = mockFixture.getCodexAcpAgent();
            const sessionState = createTestSessionState({
                sessionId: "local-command-error-session",
                account: {type: "apiKey"},
            });
            await codexAcpAgent.initialize({
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities: typedFailureCapabilities,
            });
            vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

            const promptPromise = codexAcpAgent.prompt({
                sessionId: sessionState.sessionId,
                prompt: [{type: "text", text: "/status"}],
            });
            await vi.waitFor(() => expect(commandSpy).toHaveBeenCalled());
            mockFixture.sendServerNotification({
                method: "error",
                params: {
                    threadId: sessionState.sessionId,
                    turnId: "late-provider-turn",
                    willRetry: false,
                    error: {
                        message: "Codex is temporarily overloaded.",
                        codexErrorInfo: "serverOverloaded",
                        additionalDetails: "secret slash command detail",
                        misalignment: null,
                    },
                },
            });
            await mockFixture.getCodexAcpClient().waitForSessionNotifications(sessionState.sessionId);
            expect(sessionState.sessionFailure).toBeUndefined();

            commandResult.resolve({handled: true});
            await expect(promptPromise).resolves.toMatchObject({stopReason: "end_turn"});

            const updates = mockFixture.getAcpConnectionEvents([]).map(event => event.args[0].update);
            expect(updates).toEqual([{
                sessionUpdate: "session_info_update",
                _meta: {
                    jetbrains: {
                        air: {
                            version: 1,
                            sessionFailure: {
                                id: "late-provider-turn:error",
                                revision: 1,
                                category: "service",
                                severity: "error",
                                title: "Codex is temporarily overloaded.",
                                actions: ["retry"],
                            },
                        },
                    },
                },
            }]);
            expect(sessionState.sessionFailure).toMatchObject({severity: "error", revision: 1});
            expect(JSON.stringify(updates)).not.toContain("secret slash command detail");
        } finally {
            commandSpy.mockRestore();
        }
    });

    it("preserves provider turn identity after recreating the consumer", async () => {
        const createFailureId = async (): Promise<string> => {
            const state = createTestSessionState({
                sessionId: "restored-session",
                account: {type: "apiKey"},
            });
            const updates: Array<{_meta?: Record<string, unknown>}> = [];
            const connection = {
                notify: vi.fn(async (_method: unknown, params: {update: {_meta?: Record<string, unknown>}}) => {
                    updates.push(params.update);
                }),
            } as unknown as AcpClientConnection;
            const handler = createTestEventHandler(connection, state, {typedSessionFailures: true});
            await handler.handleSessionScopedNotification({
                method: "error",
                params: {
                    threadId: state.sessionId,
                    turnId: "old-turn",
                    willRetry: false,
                    error: {
                        message: "provider failed",
                        codexErrorInfo: "serverOverloaded",
                        additionalDetails: null,
                        misalignment: null,
                    },
                },
            });
            return (updates[0]!._meta as {
                jetbrains: {air: {sessionFailure: {id: string}}};
            }).jetbrains.air.sessionFailure.id;
        };

        const firstId = await createFailureId();
        const restartedId = await createFailureId();

        expect(firstId).toBe("old-turn:error");
        expect(restartedId).toBe(firstId);
    });

    it("does not recommend a new session for an exhausted account usage quota", async () => {
        const {result} = await runPromptWithError(createTestSessionState({
            sessionId: "usage-quota-actions-session",
            account: {type: "apiKey"},
        }), {
            message: "You have no usage left.",
            codexErrorInfo: "usageLimitExceeded",
            additionalDetails: null,
            misalignment: null,
        }, false, typedFailureCapabilities);

        expect(result).toMatchObject({
            code: -32003, data: {_meta: {jetbrains: {air: {sessionFailure: {category: "limit", actions: []}}}}},
        });
    });

    it("starts a new incident when turn output proves a retry warning recovered", async () => {
        const state = createTestSessionState({
            sessionId: "two-reconnect-incidents",
            currentTurnId: "turn-id",
            account: {type: "apiKey"},
        });
        const updates: Array<{_meta?: Record<string, unknown>}> = [];
        const connection = {
            notify: vi.fn(async (_method: unknown, params: {update: {_meta?: Record<string, unknown>}}) => {
                updates.push(params.update);
            }),
        } as unknown as AcpClientConnection;
        const handler = createTestEventHandler(connection, state, {typedSessionFailures: true});
        const retryError = (message: string) => ({
            method: "error" as const,
            params: {
                threadId: state.sessionId,
                turnId: "turn-id",
                willRetry: true,
                error: {
                    message,
                    codexErrorInfo: {responseStreamDisconnected: {httpStatusCode: null}},
                    additionalDetails: null,
                    misalignment: null,
                },
            },
        });

        await handler.handleNotification(retryError("First reconnect incident"));
        await handler.handleNotification({
            method: "item/agentMessage/delta",
            params: {threadId: state.sessionId, turnId: "turn-id", itemId: "message", delta: "Recovered."},
        });
        await handler.handleNotification(retryError("Second reconnect incident"));

        const failures = updates.flatMap(update => {
            const air = (update._meta as {jetbrains?: {air?: {sessionFailure?: {id: string; revision: number}}}} | undefined)
                ?.jetbrains?.air;
            return air?.sessionFailure === undefined ? [] : [air.sessionFailure];
        });
        expect(failures).toHaveLength(2);
        expect(failures[0]).toEqual(expect.objectContaining({id: "turn-id:error", revision: 1}));
        expect(failures[1]).toEqual(expect.objectContaining({revision: 1}));
        expect(failures[1]!.id).not.toBe(failures[0]!.id);
    });

    it("preserves negotiated prompt validation RequestErrors", async () => {
        const mockFixture = createCodexMockTestFixture();
        const codexAcpAgent = mockFixture.getCodexAcpAgent();
        const sessionState = createTestSessionState({
            sessionId: "typed-validation-session",
            account: {type: "apiKey"},
            supportedInputModalities: ["text"],
        });
        await codexAcpAgent.initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: typedFailureCapabilities,
        });
        vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

        await expect(codexAcpAgent.prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "image", mimeType: "image/png", data: "AA=="}],
        })).rejects.toMatchObject({
            code: -32600,
        });
        expect(sessionState.sessionFailure).toBeUndefined();
    });

    it("keeps the prompt alive for a retryable HTTP 401", async () => {
        const {result: response, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "retrying-session",
            account: { type: "apiKey" },
        }), {
            message: "Reconnecting after provider returned 401",
            codexErrorInfo: {
                responseStreamDisconnected: {
                    httpStatusCode: 401,
                },
            },
            additionalDetails: "HTTP status 401",
            misalignment: null,
        }, true);

        expect(response).toMatchObject({
            stopReason: "end_turn",
        });
        expect(updates).toEqual([]);
    });

    it("returns AuthRequired for auth errors when no auth is configured", async () => {
        const {result: error} = await runPromptWithError(createTestSessionState({
            sessionId: "unauthenticated-session",
            account: null,
            authConfigured: false,
        }), {
            message: "Authentication is required",
            codexErrorInfo: "unauthorized",
            additionalDetails: null,
            misalignment: null,
        });

        expect(error).toMatchObject({code: -32000, message: "Authentication required"});
        expect(JSON.stringify(error)).not.toContain("Authentication is required");
    });

    it.each(configuredAuthFailureCases)(
        "returns the ACP failure for $name when auth is configured",
        async ({turnError, sessionOverrides}) => {
            const {result: error} = await runPromptWithError(createTestSessionState({
                sessionId: "authenticated-session",
                account: { type: "apiKey" },
                ...sessionOverrides,
            }), turnError);

            if (turnError.codexErrorInfo === "usageLimitExceeded") {
                expect(error).toMatchObject({code: -32003, message: turnError.message});
            } else {
                expect(error).toMatchObject({code: -32000, message: "Authentication required"});
                expect(JSON.stringify(error)).not.toContain(turnError.message);
            }
        },
    );
});

describe("CodexEventHandler - usage limit text", () => {
    it("sends the message as agent text and fails the prompt with Quota exceeded", async () => {
        const {result, updates} = await runPromptWithError(createTestSessionState({
            sessionId: "limited-session",
            account: {type: "apiKey"},
        }), {
            message: "Usage limits were exceeded",
            codexErrorInfo: "usageLimitExceeded",
            additionalDetails: null,
            misalignment: null,
        });

        expect(result).toMatchObject({code: -32003, message: "Usage limits were exceeded"});
        expect(JSON.stringify(updates)).toContain("Usage limits were exceeded");
    });
});

async function runPromptWithError(
    sessionState: SessionState,
    turnError: ErrorNotification["error"],
    willRetry = false,
    clientCapabilities?: acp.ClientCapabilities,
    errorTurnId = "turn-id",
    errorBeforeTurnStarts = false,
    activeTurnId = "turn-id",
    completionError: ErrorNotification["error"] | null = turnError,
    scenario?: {before?: ErrorNotification["error"]; interrupted?: boolean; planDelta?: string},
): Promise<{result: unknown; updates: unknown[]}> {
    const mockFixture = createCodexMockTestFixture();
    const codexAcpAgent = mockFixture.getCodexAcpAgent();
    const codexAppServerClient = mockFixture.getCodexAppServerClient();
    if (clientCapabilities) {
        await codexAcpAgent.initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities,
        });
    }
    const turnStarted = deferred<{turn: ReturnType<typeof createTurn>}>();
    if (!errorBeforeTurnStarts) {
        turnStarted.resolve({turn: createTurn("inProgress", activeTurnId)});
    }
    const turnCompleted = deferred<TurnCompletedNotification>();
    const turnStartSpy = vi.spyOn(codexAppServerClient, "turnStart").mockReturnValue(turnStarted.promise);
    vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockReturnValue(turnCompleted.promise);
    vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

    const promptPromise = codexAcpAgent.prompt({
        sessionId: sessionState.sessionId,
        prompt: [{ type: "text", text: "test" }],
    });

    await vi.waitFor(() => {
        expect(turnStartSpy).toHaveBeenCalled();
    });

    const errorNotification = {
        method: "error",
        params: {
            threadId: sessionState.sessionId,
            turnId: errorTurnId,
            willRetry,
            error: turnError,
        },
    } as const;
    if (scenario?.planDelta !== undefined) {
        await vi.waitFor(() => expect(sessionState.currentTurnId).toBe(activeTurnId));
        mockFixture.sendServerNotification({method: "item/plan/delta", params: {
            threadId: sessionState.sessionId, turnId: activeTurnId, itemId: "review-plan", delta: scenario.planDelta,
        }});
    }
    if (scenario?.before) {
        mockFixture.sendServerNotification({...errorNotification, params: {...errorNotification.params, error: scenario.before}});
    }
    if (errorBeforeTurnStarts) {
        mockFixture.sendServerNotification(errorNotification);
        await new Promise(resolve => setImmediate(resolve));
        turnStarted.resolve({turn: createTurn("inProgress", activeTurnId)});
        await vi.waitFor(() => {
            expect(sessionState.currentTurnId).toBe(activeTurnId);
        });
    } else {
        mockFixture.sendServerNotification(errorNotification);
    }

    const completedNotification: TurnCompletedNotification = {
        threadId: sessionState.sessionId,
        turn: scenario?.interrupted ? createTurn("interrupted", activeTurnId)
            : !willRetry && errorTurnId === activeTurnId
                ? createTurn("failed", activeTurnId, completionError)
                : createTurn("completed", activeTurnId),
    };
    mockFixture.sendServerNotification({method: "turn/completed", params: completedNotification});
    turnCompleted.resolve(completedNotification);

    let result: unknown;
    try {
        result = await promptPromise;
    } catch (error) {
        result = error;
    }
    return {
        result,
        updates: mockFixture.getAcpConnectionEvents([]).map(event => event.args[0].update),
    };
}

async function runSuccessfulPrompt(
    sessionState: SessionState,
    clientCapabilities: acp.ClientCapabilities,
    turnId = "turn-id",
): Promise<{result: unknown; updates: unknown[]}> {
    return runPromptWithCompletedTurn(sessionState, clientCapabilities, createTurn("completed", turnId));
}

async function runPromptWithCompletedTurn(
    sessionState: SessionState,
    clientCapabilities: acp.ClientCapabilities,
    completedTurn: ReturnType<typeof createTurn>,
): Promise<{result: unknown; updates: unknown[]}> {
    const mockFixture = createCodexMockTestFixture();
    const codexAcpAgent = mockFixture.getCodexAcpAgent();
    const codexAppServerClient = mockFixture.getCodexAppServerClient();
    await codexAcpAgent.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities,
    });
    vi.spyOn(codexAppServerClient, "turnStart").mockResolvedValue({
        turn: createTurn("inProgress", completedTurn.id),
    });
    vi.spyOn(codexAppServerClient, "awaitTurnCompleted").mockResolvedValue({
        threadId: sessionState.sessionId,
        turn: completedTurn,
    });
    vi.spyOn(codexAcpAgent, "getSessionState").mockReturnValue(sessionState);

    let result: unknown;
    try {
        result = await codexAcpAgent.prompt({
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "retry"}],
        });
    } catch (error) {
        result = error;
    }
    return {
        result,
        updates: mockFixture.getAcpConnectionEvents([]).map(event => event.args[0].update),
    };
}

function createTurn(
    status: "inProgress" | "completed" | "failed" | "interrupted",
    id = "turn-id",
    error: ErrorNotification["error"] | null = null,
) {
    return {
        id,
        items: [],
        clientTurnId: null,
        rootTurnId: null,
        itemsView: "notLoaded" as const,
        status,
        error,
        startedAt: null,
        completedAt: null,
        durationMs: null,
    };
}
