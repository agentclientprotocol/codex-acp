import {describe, expect, it, vi} from "vitest";
import * as acp from "@agentclientprotocol/sdk/unstable";
import {ResponseError} from "vscode-jsonrpc";
import {CodexAppServerClient} from "../../CodexAppServerClient";
import {CodexAcpClient} from "../../CodexAcpClient";
import {CodexAcpServer} from "../../CodexAcpServer";
import {createTestSessionState} from "../acp-test-utils";
import type {HookOutputEntry, HookRunStatus} from "../../app-server/v2";
import {createMockConnections} from "./test-utils";

const noticeCapabilities: acp.ClientCapabilities = {
    session: {notices: {}},
};

const typedFailureCapabilities: acp.ClientCapabilities = {
    _meta: {jetbrains: {air: {version: 1, capabilities: ["sessionFailure"]}}},
};

describe("typed session failures over ACP transport", () => {
    it("negotiates native subagents through AIR metadata across the SDK boundary", async () => {
        const fixture = createWireFixture();
        const response = await fixture.client.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {
                _meta: {
                    jetbrains: {
                        air: {version: 1, capabilities: ["nativeSubagentSessions"]},
                    },
                },
            },
        });

        expect((response.agentCapabilities!.sessionCapabilities as {subagents?: unknown}).subagents)
            .toEqual({});
        expect(response._meta).toMatchObject({
            jetbrains: {
                air: {
                    version: 1,
                    capabilities: expect.arrayContaining(["nativeSubagentSessions"]),
                },
            },
        });
    });

    it("returns a sanitized process-exit failure in the decoded prompt response", async () => {
        const fixture = createWireFixture({
            exitCode: 1,
            stderr: "secret process stderr must stay server-side",
        });
        await fixture.initialize();
        const sessionState = createTestSessionState({
            sessionId: "wire-process-exit",
            account: {type: "apiKey"},
        });
        vi.spyOn(fixture.server, "getSessionState").mockReturnValue(sessionState);
        vi.spyOn(fixture.appServer, "turnStart").mockRejectedValue(
            new Error("raw transport rejection must not cross ACP"),
        );

        const response = await fixture.client.request(acp.methods.agent.session.prompt, {
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "trigger process failure"}],
        });

        expect(response).toMatchObject({
            stopReason: "end_turn",
            _meta: {
                jetbrains: {
                    air: {
                        version: 1,
                        sessionFailure: {
                            category: "connection",
                            severity: "error",
                            title: "Connection to Codex was lost.",
                            actions: ["retry", "new_session"],
                        },
                    },
                },
            },
        });
        expect(JSON.stringify(response)).not.toContain("secret process stderr");
        expect(JSON.stringify(response)).not.toContain("raw transport rejection");
        expect(fixture.updates).toEqual([]);
    });

    const rejectedSettings = "invalid thread settings override: invalid value for `approvals_reviewer`: "
        + "`AutoReview` is not in the allowed set [User] (set by enterprise-managed requirements)";
    it.each([
        {failure: "an app-server rejection", error: new ResponseError(-32600, rejectedSettings), title: rejectedSettings},
        {failure: "an unexpected adapter error", error: new Error("raw adapter error"), title: "Codex encountered an internal error."},
    ])("titles the prompt failure of $failure with its readable message", async ({error, title}) => {
        const fixture = createWireFixture();
        await fixture.initialize();
        const sessionState = createTestSessionState({sessionId: "wire-turn-start-failure", account: {type: "apiKey"}});
        vi.spyOn(fixture.server, "getSessionState").mockReturnValue(sessionState);
        vi.spyOn(fixture.appServer, "turnStart").mockRejectedValue(error);

        const response = await fixture.client.request(acp.methods.agent.session.prompt, {
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "trigger turn/start failure"}],
        });

        expect(response).toMatchObject({
            stopReason: "end_turn",
            _meta: {
                jetbrains: {
                    air: {
                        sessionFailure: {category: "service", severity: "error", title, actions: ["retry", "new_session"]},
                    },
                },
            },
        });
        expect(JSON.stringify(response)).not.toContain("raw adapter error");
    });

    it("rejects the prompt with an ACP request error instead of a record", async () => {
        const fixture = createWireFixture();
        await fixture.initialize();
        const sessionState = createTestSessionState({sessionId: "wire-request-error", account: {type: "apiKey"}});
        vi.spyOn(fixture.server, "getSessionState").mockReturnValue(sessionState);
        vi.spyOn(fixture.appServer, "turnStart").mockRejectedValue(acp.RequestError.invalidParams(undefined, "bad prompt"));

        await expect(fixture.client.request(acp.methods.agent.session.prompt, {
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "trigger request error"}],
        })).rejects.toMatchObject({code: -32602});
        expect(fixture.updates).toEqual([]);
    });

    it("keeps the legacy process-exit rejection when the capability is absent", async () => {
        const fixture = createWireFixture({
            exitCode: 1,
            stderr: "legacy process stderr",
        });
        await fixture.initialize({});
        const sessionState = createTestSessionState({
            sessionId: "wire-legacy-process-exit",
            account: {type: "apiKey"},
        });
        vi.spyOn(fixture.server, "getSessionState").mockReturnValue(sessionState);
        vi.spyOn(fixture.appServer, "turnStart").mockRejectedValue(new Error("transport closed"));

        await expect(fixture.client.request(acp.methods.agent.session.prompt, {
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "keep legacy rejection"}],
        })).rejects.toThrow("Codex process has exited with code 1:\nlegacy process stderr");
        expect(fixture.updates).toEqual([]);
    });

    it("delivers an idle terminal error as a decoded session update", async () => {
        const fixture = createWireFixture();
        await fixture.initialize();
        const sessionState = createTestSessionState({
            sessionId: "wire-idle-error",
            account: {type: "apiKey"},
        });
        vi.spyOn(fixture.server, "getSessionState").mockReturnValue(sessionState);
        vi.spyOn(fixture.appServer, "turnStart").mockResolvedValue({
            turn: createTurn("inProgress"),
        });
        vi.spyOn(fixture.appServer, "awaitTurnCompleted").mockResolvedValue({
            threadId: sessionState.sessionId,
            turn: createTurn("completed"),
        });

        await fixture.client.request(acp.methods.agent.session.prompt, {
            sessionId: sessionState.sessionId,
            prompt: [{type: "text", text: "complete before late error"}],
        });
        fixture.updates.splice(0);

        fixture.sendServerNotification({
            method: "error",
            params: {
                threadId: sessionState.sessionId,
                turnId: "turn-id",
                willRetry: false,
                error: {
                    message: "Codex is temporarily overloaded.",
                    codexErrorInfo: "serverOverloaded",
                    additionalDetails: "secret idle detail",
                },
            },
        });
        await fixture.codexClient.waitForSessionNotifications(sessionState.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(1));

        expect(fixture.updates[0]).toMatchObject({
            sessionId: sessionState.sessionId,
            update: {
                sessionUpdate: "session_info_update",
                _meta: {
                    jetbrains: {
                        air: {
                            sessionFailure: {
                                id: "turn-id:error",
                                category: "service",
                                severity: "error",
                                title: "Codex is temporarily overloaded.",
                            },
                        },
                    },
                },
            },
        });
        const wireFailure = (fixture.updates[0]!.update._meta as {
            jetbrains: {air: {sessionFailure: Record<string, unknown>}};
        }).jetbrains.air.sessionFailure;
        expect(wireFailure).not.toHaveProperty("turnId");
        expect(wireFailure).not.toHaveProperty("safeMessage");
        expect(JSON.stringify(fixture.updates)).not.toContain("secret idle detail");
    });

    it("delivers an app-server warning as a typed advisory instead of assistant text", async () => {
        const fixture = await createIdleFixture("wire-warning");

        fixture.sendServerNotification({
            method: "warning",
            params: {
                threadId: fixture.sessionId,
                message: "Heads up: Long threads and multiple compactions can cause the model to be less accurate.",
            },
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(1));

        expect(fixture.updates[0]).toMatchObject({
            update: {
                sessionUpdate: "session_info_update",
                _meta: {
                    jetbrains: {
                        air: {
                            sessionFailure: {
                                id: expect.stringMatching(/^wire-warning:notice:[0-9a-f-]+:\d+$/),
                                category: "unknown",
                                severity: "warning",
                                revision: 1,
                                actions: [],
                                title:
                                    "Heads up: Long threads and multiple compactions can cause the model to be less accurate.",
                            },
                        },
                    },
                },
            },
        });
        // The whole point of the change: it must not arrive as an agent message chunk.
        expect(JSON.stringify(fixture.updates)).not.toContain("agent_message_chunk");
        expect(JSON.stringify(fixture.updates)).not.toContain("Warning: ");
    });

    it("folds a config warning's details into the advisory message", async () => {
        const fixture = await createIdleFixture("wire-config-warning");

        fixture.sendServerNotification({
            method: "configWarning",
            params: {summary: "Unknown key `foo`", details: "in ~/.codex/config.toml"},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(1));

        expect(fixture.updates[0]).toMatchObject({
            update: {
                _meta: {
                    jetbrains: {
                        air: {
                            sessionFailure: {
                                category: "unknown",
                                severity: "warning",
                                title: "Unknown key `foo` — in ~/.codex/config.toml",
                            },
                        },
                    },
                },
            },
        });
    });

    it("surfaces a deprecation notice that used to be dropped outright", async () => {
        const fixture = await createIdleFixture("wire-deprecation");

        fixture.sendServerNotification({
            method: "deprecationNotice",
            params: {summary: "`--legacy-flag` is deprecated", details: "Use `--flag` instead."},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(1));

        expect(fixture.updates[0]).toMatchObject({
            update: {
                sessionUpdate: "session_info_update",
                _meta: {
                    jetbrains: {
                        air: {
                            sessionFailure: {
                                category: "unknown",
                                severity: "warning",
                                title: "`--legacy-flag` is deprecated — Use `--flag` instead.",
                            },
                        },
                    },
                },
            },
        });
    });

    it("still drops a deprecation notice when the capability is absent", async () => {
        const fixture = await createIdleFixture("wire-legacy-deprecation", {});

        fixture.sendServerNotification({
            method: "deprecationNotice",
            params: {summary: "`--legacy-flag` is deprecated", details: null},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);

        // This notification produced nothing before typed records existed; a client that did not
        // negotiate them must not suddenly start seeing it.
        expect(fixture.updates).toEqual([]);
    });

    it("uses details only when a notice is too large for the title", async () => {
        const fixture = await createIdleFixture("wire-long-warning");
        const details = "A".repeat(300);

        fixture.sendServerNotification({
            method: "configWarning",
            params: {summary: "Configuration requires attention", details},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(1));

        expect(fixture.updates[0]!.update).toMatchObject({
            _meta: {jetbrains: {air: {sessionFailure: {
                title: "Configuration requires attention",
                details,
            }}}},
        });
    });

    it("keeps warnings as assistant text when the capability is absent", async () => {
        const fixture = await createIdleFixture("wire-legacy-warning", {});

        fixture.sendServerNotification({
            method: "warning",
            params: {threadId: fixture.sessionId, message: "legacy advisory"},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(1));

        expect(fixture.updates[0]!.update).toMatchObject({
            sessionUpdate: "agent_message_chunk",
            content: {type: "text", text: "Warning: legacy advisory\n\n"},
        });
    });

    it("keeps an advisory in its own id namespace so it never bumps an active failure's revision", async () => {
        const fixture = await createIdleFixture("wire-mixed");

        fixture.sendServerNotification({
            method: "error",
            params: {
                threadId: fixture.sessionId,
                turnId: "turn-id",
                willRetry: false,
                error: {message: "provider blew up", codexErrorInfo: "serverOverloaded", additionalDetails: null},
            },
        });
        fixture.sendServerNotification({
            method: "warning",
            params: {threadId: fixture.sessionId, message: "unrelated advisory"},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(2));

        const records = fixture.updates.map(update => (update.update._meta as {
            jetbrains: {air: {sessionFailure: {id: string; revision: number; severity?: string}}};
        }).jetbrains.air.sessionFailure);
        // Distinct ids, each starting its own revision sequence at 1.
        expect(records[0]).toMatchObject({revision: 1, category: "service", severity: "error"});
        expect(records[1]).toMatchObject({revision: 1, category: "unknown", severity: "warning"});
        expect(records[0]!.id).not.toEqual(records[1]!.id);
    });

    it("reuses id and advances revision for a repeated warning", async () => {
        const fixture = await createIdleFixture("wire-repeated-warning");
        const notification = {
            method: "warning" as const,
            params: {threadId: fixture.sessionId, message: "Same warning"},
        };

        fixture.sendServerNotification(notification);
        fixture.sendServerNotification(notification);
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(2));

        const records = fixture.updates.map(update => (update.update._meta as {
            jetbrains: {air: {sessionFailure: {id: string; revision: number}}};
        }).jetbrains.air.sessionFailure);
        expect(records[1]!.id).toBe(records[0]!.id);
        expect(records.map(record => record.revision)).toEqual([1, 2]);
    });

    it("uses a new id when the same warning occurs again after another incident", async () => {
        const fixture = await createIdleFixture("wire-recurring-warning");

        for (const message of ["Recurring warning", "Different warning", "Recurring warning"]) {
            fixture.sendServerNotification({
                method: "warning",
                params: {threadId: fixture.sessionId, message},
            });
        }
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(3));

        const records = fixture.updates.map(update => (update.update._meta as {
            jetbrains: {air: {sessionFailure: {id: string; revision: number}}};
        }).jetbrains.air.sessionFailure);
        expect(records.map(record => record.revision)).toEqual([1, 1, 1]);
        expect(records[2]!.id).not.toBe(records[0]!.id);
    });

    it("gives the advisory of each prompt its own id", async () => {
        const fixture = await createIdleFixture("wire-hook-blocked");
        vi.spyOn(fixture.appServer, "awaitTurnCompleted").mockImplementation(async () => {
            fixture.sendServerNotification(hookCompleted(fixture.sessionId, "blocked", [{kind: "feedback", text: "blocked by policy"}]));
            await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
            return {threadId: fixture.sessionId, turn: createTurn("completed")};
        });

        for (const text of ["first", "second"]) {
            await fixture.client.request(acp.methods.agent.session.prompt, {sessionId: fixture.sessionId, prompt: [{type: "text", text}]});
        }

        const records = fixture.updates.map(update => (update.update._meta as {
            jetbrains: {air: {sessionFailure: {id: string; revision: number; title: string}}};
        }).jetbrains.air.sessionFailure);
        expect(records).toHaveLength(2);
        expect(records[0]).toMatchObject({revision: 1, title: "UserPromptSubmit hook blocked the prompt — blocked by policy"});
        expect(records[1]!.id).not.toBe(records[0]!.id);
    });

    it("updates one late retry incident from warning attempts to terminal error", async () => {
        const fixture = await createIdleFixture("wire-late-retry-chain");
        const error = {
            message: "Connection to Codex was lost.",
            codexErrorInfo: {responseStreamDisconnected: {httpStatusCode: null}},
            additionalDetails: null,
        };

        for (const [willRetry, message] of [
            [true, "Reconnecting to Codex, attempt 1 of 2."],
            [true, "Reconnecting to Codex, attempt 2 of 2."],
            [false, "Connection to Codex was lost after 2 attempts."],
        ] as const) {
            fixture.sendServerNotification({
                method: "error",
                params: {threadId: fixture.sessionId, turnId: "turn-id", willRetry, error: {...error, message}},
            });
        }
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(3));

        const records = fixture.updates.map(update => (update.update._meta as {
            jetbrains: {air: {sessionFailure: {id: string; revision: number; severity: string; actions: string[]}}};
        }).jetbrains.air.sessionFailure);
        expect(new Set(records.map(record => record.id)).size).toBe(1);
        expect(records.map(record => record.revision)).toEqual([1, 2, 3]);
        expect(records.map(record => record.severity)).toEqual(["warning", "warning", "error"]);
        expect(records.slice(0, 2).every(record => record.actions.length === 0)).toBe(true);

        fixture.sendServerNotification({
            method: "error",
            params: {threadId: fixture.sessionId, turnId: "turn-id", willRetry: false, error},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(4));
        const next = (fixture.updates[3]!.update._meta as {
            jetbrains: {air: {sessionFailure: {id: string; revision: number}}};
        }).jetbrains.air.sessionFailure;
        expect(next.id).toBe(records[0]!.id);
        expect(next.revision).toBe(4);
    });

    it("carries the retry cause of each revision as details and none on the terminal revision", async () => {
        const fixture = await createIdleFixture("wire-retry-details");

        for (const [willRetry, message, additionalDetails] of [
            [true, "Reconnecting... 1/5", " idle timeout waiting for websocket "],
            [true, "Reconnecting... 2/5", "stream disconnected before completion"],
            [true, "Reconnecting... 3/5", null],
            [true, "Reconnecting... 4/5", "   "],
            [false, "Connection to Codex was lost.", "stream disconnected after 5 attempts"],
        ] as const) {
            fixture.sendServerNotification({
                method: "error",
                params: {
                    threadId: fixture.sessionId,
                    turnId: "turn-id",
                    willRetry,
                    error: {
                        message,
                        codexErrorInfo: {responseStreamDisconnected: {httpStatusCode: null}},
                        additionalDetails,
                    },
                },
            });
        }
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.wireUpdates).toHaveLength(5));

        const records = fixture.wireUpdates.map(update => (update.params.update["_meta"] as {
            jetbrains: {air: {sessionFailure: Record<string, unknown>}};
        }).jetbrains.air.sessionFailure);
        expect(records).toStrictEqual([
            {
                id: "turn-id:error",
                revision: 1,
                category: "connection",
                severity: "warning",
                title: "Reconnecting... 1/5",
                details: "idle timeout waiting for websocket",
                actions: [],
            },
            {
                id: "turn-id:error",
                revision: 2,
                category: "connection",
                severity: "warning",
                title: "Reconnecting... 2/5",
                details: "stream disconnected before completion",
                actions: [],
            },
            {
                id: "turn-id:error",
                revision: 3,
                category: "connection",
                severity: "warning",
                title: "Reconnecting... 3/5",
                actions: [],
            },
            {
                id: "turn-id:error",
                revision: 4,
                category: "connection",
                severity: "warning",
                title: "Reconnecting... 4/5",
                actions: [],
            },
            {
                id: "turn-id:error",
                revision: 5,
                category: "connection",
                severity: "error",
                title: "Connection to Codex was lost.",
                actions: ["retry", "new_session"],
            },
        ]);
    });
});

describe("standard session notices over ACP transport", () => {
    it.each([
        ["without AIR session failures", noticeCapabilities],
        ["with AIR session failures", {...typedFailureCapabilities, ...noticeCapabilities}],
    ])("serializes standard notices %s", async (_name, clientCapabilities) => {
        const fixture = await createNegotiatedNoticeFixture("wire-notices", clientCapabilities);

        for (const notification of [
            {
                method: "warning",
                params: {
                    threadId: fixture.sessionId,
                    message: "Heads up: Long threads and multiple compactions can cause the model to be less accurate.",
                },
            },
            {
                method: "configWarning",
                params: {summary: "Unknown key `foo`", details: "in ~/.codex/config.toml"},
            },
            {
                method: "deprecationNotice",
                params: {summary: "`--legacy-flag` is deprecated", details: "Use `--flag` instead."},
            },
        ]) {
            fixture.sendServerNotification(notification);
        }
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(3));
        expect(fixture.updates).toEqual(fixture.wireUpdates.map(({params}) => params));

        await expect(`${JSON.stringify(fixture.wireUpdates, null, 2)}\n`).toMatchFileSnapshot(
            "data/session-notices-wire.json",
        );
    });

    it("preserves absent and empty descriptions and supplies nonempty titles", async () => {
        const fixture = await createNegotiatedNoticeFixture("wire-notice-defaults");

        for (const notification of [
            {method: "warning", params: {threadId: fixture.sessionId, message: ""}},
            {method: "configWarning", params: {summary: "", details: null}},
            {method: "deprecationNotice", params: {summary: "", details: null}},
            {method: "configWarning", params: {summary: "Configuration details", details: ""}},
            {method: "deprecationNotice", params: {summary: "Deprecated option", details: ""}},
        ]) {
            fixture.sendServerNotification(notification);
        }
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(5));
        expect(fixture.updates).toEqual(fixture.wireUpdates.map(({params}) => params));

        await expect(`${JSON.stringify(fixture.wireUpdates, null, 2)}\n`).toMatchFileSnapshot(
            "data/session-notices-defaults-wire.json",
        );
    });

    it("emits each repeated warning as an independent notice", async () => {
        const fixture = await createNegotiatedNoticeFixture("wire-repeated-notice");

        for (const message of ["Repeated warning", "Repeated warning", "Different warning", "Repeated warning"]) {
            fixture.sendServerNotification({
                method: "warning",
                params: {threadId: fixture.sessionId, message},
            });
        }
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(4));
        expect(fixture.updates).toEqual(fixture.wireUpdates.map(({params}) => params));

        await expect(`${JSON.stringify(fixture.wireUpdates, null, 2)}\n`).toMatchFileSnapshot(
            "data/session-notices-repeated-wire.json",
        );
    });

    it("keeps notices separate from the revision sequence of a typed failure", async () => {
        const fixture = await createNegotiatedNoticeFixture("wire-mixed", {
            ...typedFailureCapabilities,
            ...noticeCapabilities,
        });
        const failure = {
            method: "error",
            params: {
                threadId: fixture.sessionId,
                turnId: "turn-id",
                willRetry: false,
                error: {message: "provider blew up", codexErrorInfo: "serverOverloaded", additionalDetails: null},
            },
        };

        fixture.sendServerNotification(failure);
        fixture.sendServerNotification({
            method: "warning",
            params: {threadId: fixture.sessionId, message: "Unrelated advisory"},
        });
        fixture.sendServerNotification(failure);
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(3));
        expect(fixture.updates).toEqual(fixture.wireUpdates.map(({params}) => params));

        await expect(`${JSON.stringify(fixture.wireUpdates, null, 2)}\n`).toMatchFileSnapshot(
            "data/session-notices-with-failure-wire.json",
        );
    });

    it.each<{name: string; capabilities?: unknown}>([
        {name: "omitted capabilities"},
        {name: "empty capabilities", capabilities: {}},
        {name: "null session capabilities", capabilities: {session: null}},
        {name: "empty session capabilities", capabilities: {session: {}}},
        {name: "null notice capability", capabilities: {session: {notices: null}}},
        {name: "array notice capability", capabilities: {session: {notices: []}}},
        {name: "true notice capability", capabilities: {session: {notices: true}}},
        {name: "false notice capability", capabilities: {session: {notices: false}}},
        {name: "string notice capability", capabilities: {session: {notices: "supported"}}},
        {name: "numeric notice capability", capabilities: {session: {notices: 1}}},
    ])("retains legacy behavior without notice support: $name", async ({capabilities}) => {
        const wireFixture = createWireFixture();
        const initialize = vi.spyOn(wireFixture.server, "initialize");
        await wireFixture.client.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            // Intentionally send malformed values through the real SDK capability parser.
            ...(capabilities === undefined ? {} : {clientCapabilities: capabilities as acp.ClientCapabilities}),
        });
        expect(initialize.mock.calls[0]![0].clientCapabilities?.session?.notices ?? null).toBeNull();
        const fixture = await settleSession(wireFixture, "wire-legacy-notices");

        fixture.sendServerNotification({
            method: "warning",
            params: {threadId: fixture.sessionId, message: "Legacy warning"},
        });
        fixture.sendServerNotification({
            method: "configWarning",
            params: {summary: "Legacy configuration warning", details: "Configuration details"},
        });
        fixture.sendServerNotification({
            method: "deprecationNotice",
            params: {summary: "Legacy deprecation", details: "Deprecated configuration details"},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(2));
        expect(fixture.updates).toEqual(fixture.wireUpdates.map(({params}) => params));

        await expect(`${JSON.stringify(fixture.wireUpdates, null, 2)}\n`).toMatchFileSnapshot(
            "data/session-notices-legacy-wire.json",
        );
    });

    it("delivers notices to the SDK client and allows it to continue prompting", async () => {
        const fixture = await createNegotiatedNoticeFixture("wire-notice-client");

        fixture.sendServerNotification({
            method: "warning",
            params: {threadId: fixture.sessionId, message: "A warning before the next prompt"},
        });
        await fixture.codexClient.waitForSessionNotifications(fixture.sessionId);
        await vi.waitFor(() => expect(fixture.updates).toHaveLength(1));
        expect(fixture.updates).toEqual(fixture.wireUpdates.map(({params}) => params));
        expect(fixture.updates[0]!.update).toEqual({
            sessionUpdate: "notice",
            severity: "warning",
            title: "A warning before the next prompt",
        });

        const response = await fixture.client.request(acp.methods.agent.session.prompt, {
            sessionId: fixture.sessionId,
            prompt: [{type: "text", text: "continue after the notice"}],
        });

        expect(response.stopReason).toBe("end_turn");
        expect(fixture.updates).toHaveLength(1);
        expect(fixture.appServer.turnStart).toHaveBeenCalledTimes(2);
    });
});

/** A fixture whose session already completed a turn, so notifications route to a live event handler. */
async function createIdleFixture(
    sessionId: string,
    clientCapabilities: acp.ClientCapabilities = typedFailureCapabilities,
) {
    const fixture = createWireFixture();
    await fixture.initialize(clientCapabilities);
    return settleSession(fixture, sessionId);
}

async function createNegotiatedNoticeFixture(
    sessionId: string,
    clientCapabilities: acp.ClientCapabilities = noticeCapabilities,
) {
    const fixture = createWireFixture();
    const initialize = vi.spyOn(fixture.server, "initialize");
    await fixture.initialize(clientCapabilities);
    expect(initialize.mock.calls[0]![0].clientCapabilities?.session?.notices).toEqual({});
    return settleSession(fixture, sessionId);
}

async function settleSession(fixture: ReturnType<typeof createWireFixture>, sessionId: string) {
    const sessionState = createTestSessionState({sessionId, account: {type: "apiKey"}});
    vi.spyOn(fixture.server, "getSessionState").mockReturnValue(sessionState);
    vi.spyOn(fixture.appServer, "turnStart").mockResolvedValue({turn: createTurn("inProgress")});
    vi.spyOn(fixture.appServer, "awaitTurnCompleted").mockResolvedValue({
        threadId: sessionId,
        turn: createTurn("completed"),
    });

    await fixture.client.request(acp.methods.agent.session.prompt, {
        sessionId,
        prompt: [{type: "text", text: "settle the session"}],
    });
    fixture.updates.splice(0);
    fixture.wireUpdates.splice(0);

    return {...fixture, sessionId};
}

function createWireFixture(options: {exitCode?: number | null; stderr?: string} = {}) {
    const mockConnections = createMockConnections();
    const appServer = new CodexAppServerClient(mockConnections.mockCodexConnection);
    const codexClient = new CodexAcpClient(appServer);
    vi.spyOn(appServer, "initialize").mockResolvedValue({codexHome: null} as never);

    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const wireUpdates: Array<{
        jsonrpc: "2.0";
        method: "session/update";
        params: {sessionId: string; update: Record<string, unknown>};
    }> = [];
    const decoder = new TextDecoder();
    let pending = "";
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            pending += decoder.decode(chunk, {stream: true});
            let newline: number;
            while ((newline = pending.indexOf("\n")) !== -1) {
                const message = JSON.parse(pending.slice(0, newline));
                pending = pending.slice(newline + 1);
                if (message.method === "session/update") wireUpdates.push(message);
            }
            controller.enqueue(chunk);
        },
    });
    const updates: acp.SessionNotification[] = [];
    let server!: CodexAcpServer;
    const client = acp.client()
        .onRequest(acp.methods.client.session.requestPermission, () => ({outcome: {outcome: "cancelled"}}))
        .onNotification(acp.methods.client.session.update, ctx => { updates.push(ctx.params); })
        .connect(acp.ndJsonStream(clientToAgent.writable, agentToClient.readable)).agent;
    const agentConnection = acp.agent()
        .onRequest(acp.methods.agent.initialize, ctx => server.initialize(ctx.params))
        .onRequest(acp.methods.agent.session.prompt, ctx => server.prompt(ctx.params, ctx.signal))
        .connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable));
    server = new CodexAcpServer(
        agentConnection.client,
        codexClient,
        undefined,
        () => options.exitCode ?? null,
        () => options.stderr ?? "",
    );

    return {
        client,
        codexClient,
        appServer,
        updates,
        wireUpdates,
        get server(): CodexAcpServer {
            return server;
        },
        async initialize(clientCapabilities: acp.ClientCapabilities = typedFailureCapabilities): Promise<void> {
            await client.request(acp.methods.agent.initialize, {
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities,
            });
        },
        sendServerNotification(notification: Record<string, unknown>): void {
            const handler = mockConnections.getUnhandledNotificationHandler();
            if (!handler) throw new Error("App-server notification handler was not installed");
            handler(notification);
        },
    };
}

function hookCompleted(threadId: string, status: HookRunStatus, entries: HookOutputEntry[]) {
    return {
        method: "hook/completed",
        params: {
            threadId,
            turnId: "turn-id",
            run: {
                id: "user-prompt-submit:0", eventName: "userPromptSubmit", handlerType: "command", executionMode: "sync",
                scope: "turn", sourcePath: "/hooks/config.toml", source: "user", displayOrder: 0, status,
                statusMessage: null, startedAt: 1, completedAt: 1, durationMs: 1, entries,
            },
        },
    };
}

function createTurn(status: "inProgress" | "completed") {
    return {
        id: "turn-id",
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
