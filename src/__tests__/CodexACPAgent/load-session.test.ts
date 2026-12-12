import { describe, it, expect, vi } from "vitest";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import { createCodexMockTestFixture, createTestModel } from "../acp-test-utils";
import type { Model, Thread, ThreadGoal, UserInput } from "../../app-server/v2";

describe("CodexACPAgent - loadSession", () => {
    it("preserves every native user input kind during history replay", async () => {
        const cases: Array<{input: UserInput, content: acp.ContentBlock}> = [
            {input: {type: "text", text: "Request", text_elements: []}, content: {type: "text", text: "Request"}},
            {input: {type: "image", url: "https://example.com/image.png"}, content: {type: "text", text: "[@image](https://example.com/image.png)"}},
            {input: {type: "image", fileId: "saved-image"}, content: {type: "text", text: "image:saved-image"}},
            {input: {type: "localImage", path: "/workspace/image #1.png"}, content: {type: "resource_link", name: "image #1.png", uri: "file:///workspace/image%20%231.png"}},
            {input: {type: "audio", url: "https://example.com/audio.wav"}, content: {type: "text", text: "[@audio](https://example.com/audio.wav)"}},
            {input: {type: "audio", fileId: "saved-audio"}, content: {type: "text", text: "audio:saved-audio"}},
            {input: {type: "localAudio", path: "/workspace/audio.wav"}, content: {type: "resource_link", name: "audio.wav", uri: "file:///workspace/audio.wav"}},
            {input: {type: "mention", name: "Document", path: "/workspace/document.pdf"}, content: {type: "resource_link", name: "Document", uri: "file:///workspace/document.pdf"}},
            {input: {type: "mention", name: "", path: "/workspace/document.pdf"}, content: {type: "resource_link", name: "document.pdf", uri: "file:///workspace/document.pdf"}},
            {input: {type: "mention", name: "File URI", path: "file:///workspace/document%20one.pdf"}, content: {type: "resource_link", name: "File URI", uri: "file:///workspace/document%20one.pdf"}},
            {input: {type: "mention", name: "Issue", path: "https://example.com/issue"}, content: {type: "text", text: "[@Issue](https://example.com/issue)"}},
            {input: {type: "skill", name: "Review", path: "/workspace/SKILL.md"}, content: {type: "text", text: "skill:Review (/workspace/SKILL.md)"}},
            {input: {type: "localImage", path: "image.png"}, content: {type: "text", text: "[@image.png](image.png)"}},
            {input: {type: "localAudio", path: "audio.wav"}, content: {type: "text", text: "[@audio.wav](audio.wav)"}},
            {input: {type: "mention", name: "Relative file", path: "document.pdf"}, content: {type: "text", text: "[@Relative file](document.pdf)"}},
        ];
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        const thread = {
            id: "native-input-history", historyMode: "legacy", turns: [{
                id: "turn-1", itemsView: "full", status: "completed", items: cases.map(({input}, index) => ({
                    type: "userMessage", id: `native-${index}`, clientId: null, content: [input],
                })),
            }],
        } as unknown as Thread;
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread, model: model.id, modelProvider: "openai", cwd: "/workspace",
            approvalPolicy: "never", sandbox: {type: "dangerFullAccess"}, reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread});
        await agent.initialize({protocolVersion: 1, clientCapabilities: {}});
        await agent.loadSession({sessionId: thread.id, cwd: "/workspace", mcpServers: []});
        const updates = fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0].update)
            .filter(update => update.sessionUpdate === "user_message_chunk");
        expect(updates.map(update => ({messageId: update.messageId, content: update.content}))).toEqual(
            cases.map(({content}, index) => ({messageId: `native-${index}`, content})),
        );
    });

    it("replays Desktop attachments as resources in the original user message", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        const texts = [
            '\n# Files pasted by the user:\n\n## "Error log": /workspace/pasted-text.txt\n\n## My request:\nFix job\\_id\n',
            '# Files pasted by the user:\n\n## "Request": /workspace/request.txt\n\nPasted text contains the user\'s request.\n\n## My request:\n\n',
            '# Files mentioned by the user:\n\n## unknown: relative.txt\n\n## My request:\nKeep this text',
            '# Files mentioned by the user:\n\n## screenshot.png: /workspace/screen #1.png\nImage attachment: true\n\n## My request:\nCompare',
        ];
        const thread = {
            id: "attachment-history", historyMode: "legacy", turns: [{
                id: "turn-1", itemsView: "full", status: "completed", items: texts.map((text, index) => ({
                    type: "userMessage", id: `user-${index}`, clientId: null,
                    content: [
                        ...(index === 3 ? [
                            {type: "localImage", path: "/workspace/screen #1.png"},
                            {type: "localAudio", path: "/workspace/screen #1.png"},
                            {type: "mention", name: "Same image", path: "/workspace/screen #1.png"},
                        ] : []),
                        {type: "text", text, text_elements: []},
                        ...(index === 3 ? [{type: "localImage", path: "/workspace/other.png"}] : []),
                    ],
                })),
            }],
        } as unknown as Thread;
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread, model: model.id, modelProvider: "openai", cwd: "/workspace",
            approvalPolicy: "never", sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread});

        await agent.initialize({protocolVersion: 1, clientCapabilities: {}});
        await agent.loadSession({sessionId: thread.id, cwd: "/workspace", mcpServers: []});

        const updates = fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0].update)
            .filter(update => update.sessionUpdate === "user_message_chunk");
        expect(updates.map(update => ({messageId: update.messageId, content: update.content}))).toEqual([
            {messageId: "user-0", content: {type: "resource_link", name: "Error log", uri: "file:///workspace/pasted-text.txt"}},
            {messageId: "user-0", content: {type: "text", text: "Fix job\\_id\n"}},
            {messageId: "user-1", content: {type: "resource_link", name: "Request", uri: "file:///workspace/request.txt"}},
            {messageId: "user-2", content: {type: "text", text: texts[2]}},
            {messageId: "user-3", content: {type: "resource_link", name: "screenshot.png", uri: "file:///workspace/screen%20%231.png"}},
            {messageId: "user-3", content: {type: "text", text: "Compare"}},
            {messageId: "user-3", content: {type: "resource_link", name: "other.png", uri: "file:///workspace/other.png"}},
        ]);
    });

    it("replays native child history and disconnects an orphan", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        const makeThread = (id: string, items: Thread["turns"][number]["items"]): Thread => ({
            id,
            sessionId: id,
            environments: null,
            parentThreadId: id === "root-history" ? null : "root-history",
            threadSource: null,
            originator: null,
            forkedFromId: null,
            preview: id,
            ephemeral: false,
            modelProvider: "openai",
            model: null,
            reasoningEffort: null,
            createdAt: 1,
            updatedAt: 2,
            recencyAt: null,
            status: {type: "idle"},
            path: null,
            cwd: "/workspace",
            cliVersion: "0",
            section: null,
            sectionEnteredAt: null,
            projectId: null,
            historyMode: "legacy",
            source: "cli",
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [{
                id: `turn-${id}`,
                clientTurnId: null,
                rootTurnId: null,
                itemsView: "full",
                status: "completed",
                error: null,
                startedAt: null,
                completedAt: null,
                durationMs: null,
                items,
            }],
        });
        const root = makeThread("root-history", [
            {
                type: "subAgentActivity",
                model: null,
                reasoningEffort: null,
                id: "activity-child-1",
                kind: "started",
                agentThreadId: "child-history",
                agentPath: "/root/history_child",
            },
            {
                type: "subAgentActivity",
                model: null,
                reasoningEffort: null,
                id: "activity-child-1-terminal",
                kind: "interrupted",
                agentThreadId: "child-history",
                agentPath: "/root/history_child",
            },
            {
                type: "subAgentActivity",
                model: null,
                reasoningEffort: null,
                id: "activity-child-2",
                kind: "started",
                agentThreadId: "child-history",
                agentPath: "/root/history_child",
            },
            {
                type: "subAgentActivity",
                model: null,
                reasoningEffort: null,
                id: "activity-child-2-terminal",
                kind: "interrupted",
                agentThreadId: "child-history",
                agentPath: "/root/history_child",
            },
            {
                type: "subAgentActivity",
                model: null,
                reasoningEffort: null,
                id: "activity-orphan",
                kind: "started",
                agentThreadId: "orphan-history",
                agentPath: "/root/orphan_child",
            },
        ]);
        const child = makeThread("child-history", [
            {
                type: "commandExecution",
                id: "child-command-1",
                pluginId: null,
                scriptPath: null,
                command: "python -m http.server",
                cwd: "/workspace",
                processId: "42",
                source: "unifiedExecStartup",
                status: "inProgress",
                commandActions: [],
                aggregatedOutput: null,
                exitCode: null,
                durationMs: null,
            },
            {
                type: "agentMessage",
                id: "child-history-message-1",
                text: "Persisted first-generation output",
                phase: null,
                moderation: null,
                memoryCitation: null,
                delivery: null,
                questions: null,
            },
        ]);
        const firstChildTurn = child.turns[0]!;
        child.turns.push({
            id: "turn-child-history-2",
            clientTurnId: null,
            rootTurnId: firstChildTurn.rootTurnId,
            itemsView: firstChildTurn.itemsView,
            status: firstChildTurn.status,
            error: firstChildTurn.error,
            startedAt: firstChildTurn.startedAt,
            completedAt: firstChildTurn.completedAt,
            durationMs: firstChildTurn.durationMs,
            items: [{
                type: "agentMessage",
                id: "child-history-message-2",
                text: "Persisted second-generation output",
                phase: null,
                moderation: null,
                memoryCitation: null,
                delivery: null,
                questions: null,
            }],
        });
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: root,
            model: model.id,
            modelProvider: "openai",
            cwd: "/workspace",
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread: root});
        // The adapter reads one turn of a child for each generation.
        appServer.threadRead = vi.fn().mockImplementation(({threadId}) => {
            if (threadId === "orphan-history") return Promise.reject(new Error("missing child history"));
            return Promise.resolve({thread: {...child, historyMode: "legacy"}});
        });
        appServer.threadBackgroundTerminalsList = vi.fn().mockImplementation(({threadId}) => Promise.resolve({
            data: threadId === "child-history"
                ? [{itemId: "child-command-1", processId: "42", command: "python -m http.server"}]
                : [],
            nextCursor: null,
        }));

        await agent.initialize({
            protocolVersion: 1,
            clientCapabilities: {
                _meta: {jetbrains: {air: {version: 1, capabilities: ["nativeSubagentSessions", "asyncTasks"]}}},
            },
        });
        await agent.loadSession({sessionId: root.id, cwd: "/workspace", mcpServers: []});

        const updates = fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0]);
        const firstSpawnIndex = updates.findIndex(({update}) => update.subagentSessionId === "child-history"
            && update.sessionUpdate === "subagent_spawned");
        const firstOutputIndex = updates.findIndex(({update}) => update.messageId === "child-history-message-1");
        const childTaskIndex = updates.findIndex(({update}) => update.sessionUpdate === "async_task_spawned"
            && update.asyncTaskId === "child-history:child-command-1");
        const firstTerminalIndex = updates.findIndex(({update}) => update.sessionUpdate === "subagent_state_update"
            && update.subagentSessionId === "child-history");
        const secondSpawnIndex = updates.findIndex(({update}) => update.subagentSessionId === "child-history:generation:2"
            && update.sessionUpdate === "subagent_spawned");
        const secondOutputIndex = updates.findIndex(({update}) => update.messageId === "child-history-message-2");
        const orphanTerminalIndex = updates.findIndex(({update}) => update.subagentSessionId === "orphan-history"
            && update.state === "disconnected");
        expect(firstOutputIndex).toBeGreaterThan(firstSpawnIndex);
        expect(childTaskIndex).toBeGreaterThan(firstSpawnIndex);
        expect(firstTerminalIndex).toBeGreaterThan(childTaskIndex);
        expect(secondSpawnIndex).toBeGreaterThan(firstOutputIndex);
        expect(secondOutputIndex).toBeGreaterThan(secondSpawnIndex);
        expect(orphanTerminalIndex).toBeGreaterThan(secondOutputIndex);
        expect(updates[firstOutputIndex]?.sessionId).toBe("child-history");
        expect(updates[secondOutputIndex]?.sessionId).toBe("child-history:generation:2");
    });

    it("replays a follow-up turn of a finished child as a new generation", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        const turn = (id: string, items: Thread["turns"][number]["items"]): Thread["turns"][number] => ({
            id,
            clientTurnId: null,
            rootTurnId: null,
            itemsView: "full",
            status: "completed",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
            items,
        });
        const makeThread = (id: string, turns: Thread["turns"]): Thread => ({
            id,
            sessionId: id,
            environments: null,
            parentThreadId: id === "root-history" ? null : "root-history",
            threadSource: null,
            originator: null,
            forkedFromId: null,
            preview: id,
            ephemeral: false,
            modelProvider: "openai",
            model: null,
            reasoningEffort: null,
            createdAt: 1,
            updatedAt: 2,
            recencyAt: null,
            status: {type: "idle"},
            path: null,
            cwd: "/workspace",
            cliVersion: "0",
            section: null,
            sectionEnteredAt: null,
            projectId: null,
            historyMode: "legacy",
            source: "cli",
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns,
        });
        const activity = (id: string, kind: "started" | "interacted" | "completed") => ({
            type: "subAgentActivity" as const,
            model: null,
            reasoningEffort: null,
            id,
            kind,
            agentThreadId: "child-history",
            agentPath: "/root/reviewer",
        });
        const message = (id: string) => ({
            type: "agentMessage" as const,
            id,
            text: id,
            phase: null,
            moderation: null,
            memoryCitation: null,
            delivery: null,
            questions: null,
        });
        // Codex records a follow-up to a finished child as an `interacted` activity of the parent.
        const root = makeThread("root-history", [
            turn("root-turn-1", [activity("spawn", "started"), activity("first-done", "completed")]),
            turn("root-turn-2", [activity("followup", "interacted"), activity("followup-done", "completed")]),
            // This interaction started no child turn.
            turn("root-turn-3", [activity("message-only", "interacted")]),
        ]);
        const child = makeThread("child-history", [
            turn("child-turn-1", [message("first-answer")]),
            turn("child-turn-2", [message("followup-answer")]),
        ]);
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: root,
            model: model.id,
            modelProvider: "openai",
            cwd: "/workspace",
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread: root});
        appServer.threadRead = vi.fn().mockResolvedValue({thread: child});

        await agent.initialize({
            protocolVersion: 1,
            clientCapabilities: {
                _meta: {jetbrains: {air: {version: 1, capabilities: ["nativeSubagentSessions"]}}},
            },
        });
        await agent.loadSession({sessionId: root.id, cwd: "/workspace", mcpServers: []});

        const updates = fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0])
            .filter(({update}) => update.sessionUpdate.startsWith("subagent_")
                || update.sessionUpdate === "agent_message_chunk")
            .map(({sessionId, update}) => ({
                sessionId,
                update: update.sessionUpdate === "agent_message_chunk" ? update.messageId : update,
            }));
        expect(updates).toEqual([
            {
                sessionId: "root-history",
                update: {
                    sessionUpdate: "subagent_spawned",
                    subagentSessionId: "child-history",
                    name: "Reviewer",
                    task: "Delegated task for Reviewer",
                    capabilities: {},
                },
            },
            {sessionId: "child-history", update: "first-answer"},
            {
                sessionId: "root-history",
                update: {sessionUpdate: "subagent_state_update", subagentSessionId: "child-history", state: "completed"},
            },
            {
                sessionId: "root-history",
                update: {
                    sessionUpdate: "subagent_spawned",
                    subagentSessionId: "child-history:generation:2",
                    name: "Reviewer",
                    task: "Delegated task for Reviewer",
                    capabilities: {},
                },
            },
            {sessionId: "child-history:generation:2", update: "followup-answer"},
            {
                sessionId: "root-history",
                update: {
                    sessionUpdate: "subagent_state_update",
                    subagentSessionId: "child-history:generation:2",
                    state: "completed",
                },
            },
        ]);
    });

    it("replays the model of a child only when its activity names it", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        const turn = (id: string, items: Thread["turns"][number]["items"]): Thread["turns"][number] => ({
            id,
            clientTurnId: null,
            rootTurnId: null,
            itemsView: "full",
            status: "completed",
            error: null,
            startedAt: null,
            completedAt: null,
            durationMs: null,
            items,
        });
        const makeThread = (id: string, turns: Thread["turns"]): Thread => ({
            id,
            sessionId: "root-history",
            environments: null,
            parentThreadId: id === "root-history" ? null : "root-history",
            threadSource: null,
            originator: null,
            forkedFromId: null,
            preview: id,
            ephemeral: false,
            modelProvider: "openai",
            model: null,
            reasoningEffort: null,
            createdAt: 1,
            updatedAt: 2,
            recencyAt: null,
            status: {type: "idle"},
            path: null,
            cwd: "/workspace",
            cliVersion: "0",
            section: null,
            sectionEnteredAt: null,
            projectId: null,
            historyMode: "legacy",
            source: "cli",
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns,
        });
        const spawn = (childThreadId: string, requestedModel: string | null) => ({
            type: "collabAgentToolCall" as const,
            id: `spawn-${childThreadId}`,
            tool: "spawnAgent" as const,
            status: "completed" as const,
            senderThreadId: "root-history",
            receiverThreadIds: [childThreadId],
            prompt: "Review the diff",
            model: requestedModel,
            reasoningEffort: null,
            agentsStates: {},
        });
        const started = (
            childThreadId: string,
            resolvedModel: string | null,
            kind: "started" | "interacted" | "completed" = "started",
        ) => ({
            type: "subAgentActivity" as const,
            model: resolvedModel,
            reasoningEffort: null,
            id: `${kind}-${childThreadId}`,
            kind,
            agentThreadId: childThreadId,
            agentPath: `/root/${childThreadId}`,
        });
        const root = makeThread("root-history", [
            turn("root-turn-1", [
                spawn("resolved", null),
                started("resolved", model.id),
                started("unknown", "custom-model"),
                // A spawn request does not name the model: a role config can override it.
                spawn("requested", model.id),
                started("requested", null),
                started("resolved", null, "completed"),
            ]),
            // Codex names the model only at the creation, so the follow-up generation reuses it.
            turn("root-turn-2", [started("resolved", null, "interacted")]),
        ]);
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: root,
            model: model.id,
            modelProvider: "openai",
            cwd: "/workspace",
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        appServer.threadReadWithHistory = vi.fn().mockResolvedValue({thread: root});
        appServer.threadRead = vi.fn().mockImplementation(({threadId}: {threadId: string}) =>
            Promise.resolve({thread: makeThread(threadId, [turn(`${threadId}-turn-1`, []), turn(`${threadId}-turn-2`, [])])}));

        await agent.initialize({
            protocolVersion: 1,
            clientCapabilities: {
                _meta: {jetbrains: {air: {version: 1, capabilities: ["nativeSubagentSessions"]}}},
            },
        });
        await agent.loadSession({sessionId: root.id, cwd: "/workspace", mcpServers: []});

        const updates = fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0])
            .filter(({update}) => update.sessionUpdate === "subagent_spawned"
                || (update.sessionUpdate === "config_option_update" && update.configOptions[0]?.category === "model"
                    && update.configOptions.length === 1))
            .map(({sessionId, update}) => update.sessionUpdate === "subagent_spawned"
                ? `${sessionId} subagent_spawned ${update.subagentSessionId}`
                : `${sessionId} model ${update.configOptions[0].currentValue} "${update.configOptions[0].options[0].name}"`);
        expect(updates).toEqual([
            "root-history subagent_spawned resolved",
            `resolved model ${model.id} "${model.id}"`,
            "root-history subagent_spawned unknown",
            `unknown model custom-model "custom-model"`,
            "root-history subagent_spawned requested",
            "root-history subagent_spawned resolved:generation:2",
            `resolved:generation:2 model ${model.id} "${model.id}"`,
        ]);
    });

    it("should replay history during loadSession", async () => {
        const fixture = createCodexMockTestFixture();
        const codexAcpAgent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const codexAppServerClient = fixture.getCodexAppServerClient();

        codexAcpClient.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        codexAcpClient.getAccount = vi.fn().mockResolvedValue({
            account: null,
            requiresOpenaiAuth: false,
        });
        codexAcpClient.listSkills = vi.fn().mockResolvedValue({ data: [] });

        const model: Model = {
            id: "gpt-5.2",
            model: "gpt-5.2",
            upgrade: null,
            upgradeInfo: null,
            availabilityNux: null,
            modelSpecialty: null,
            multiAgentVersion: null,
            availableAccessPrograms: null,
            displayName: "GPT-5.2",
            description: "Test model",
            hidden: false,
            supportedReasoningEfforts: [
                { reasoningEffort: "medium", description: "Medium" },
            ],
            defaultReasoningEffort: "medium",
            inputModalities: ["text", "image"],
            supportsPersonality: false,
            additionalSpeedTiers: [],
            serviceTiers: [],
            defaultServiceTier: null,
            isDefault: true,
        };

        codexAppServerClient.listModels = vi.fn().mockResolvedValue({
            data: [model],
            nextCursor: null,
        });

        const thread: Thread = {
            id: "session-1",
            sessionId: "session-1",
            environments: null,
            parentThreadId: null,
            threadSource: null,
            originator: null,
            forkedFromId: null,
            preview: "Hi",
            ephemeral: false,
            modelProvider: "openai",
            model: null,
            reasoningEffort: null,
            createdAt: 123,
            updatedAt: 124,
            recencyAt: null,
            status: { type: "idle" },
            path: null,
            cwd: "/test/project",
            cliVersion: "0.0.0",
            section: null,
            sectionEnteredAt: null,
            projectId: null,
            historyMode: "legacy",
            source: "cli",
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: "Saved title",
            turns: [
                {
                    id: "turn-1",
                    clientTurnId: null,
                    rootTurnId: null,
                    itemsView: "full",
                    status: "completed",
                    error: null,
                    startedAt: null,
                    completedAt: null,
                    durationMs: null,
                    items: [
                        {
                            type: "userMessage",
                            id: "item-user-1",
                            clientId: null,
                            content: [
                                { type: "text", text: "Hi", text_elements: [] },
                                { type: "image", url: "https://example.com/image.png" },
                                { type: "image", fileId: "file-saved-image" },
                            ],
                        },
                        {
                            type: "agentMessage",
                            id: "item-agent-1",
                            text: "Hello!",
                            phase: null,
                            moderation: null,
                            memoryCitation: null,
                            delivery: null,
                            questions: null,
                        },
                        {
                            type: "reasoning",
                            id: "item-reason-1",
                            summary: ["Thinking..."],
                            content: [],
                        },
                        {
                            type: "commandExecution",
                            id: "item-cmd-1",
                            pluginId: null,
                            scriptPath: null,
                            command: "ls",
                            cwd: "/test/project",
                            processId: null,
                            source: "agent",
                            status: "completed",
                            commandActions: [],
                            aggregatedOutput: "Added.txt\nREADME.md\n",
                            exitCode: 0,
                            durationMs: 5,
                        },
                        {
                            type: "fileChange",
                            id: "item-file-1",
                            changes: [
                                {
                                    path: "/test/project/Added.txt",
                                    kind: { type: "add" },
                                    diff: "Hello\nWorld\n",
                                }
                            ],
                            status: "completed",
                        },
                        {
                            type: "mcpToolCall",
                            environmentId: null,
                            id: "item-mcp-1",
                            server: "github",
                            tool: "search",
                            status: "completed",
                            arguments: {},
                            appContext: null,
                            mcpAppUi: null,
                            readOnlyHint: null,
                            pluginId: null,
                            result: null,
                            error: null,
                            durationMs: null,
                        },
                        {
                            type: "dynamicToolCall",
                            id: "item-dyn-1",
                            namespace: null,
                            tool: "list_apps",
                            arguments: { includeDisabled: false },
                            status: "completed",
                            contentItems: [{ type: "inputText", text: "Done" }],
                            success: true,
                            durationMs: 3,
                        },
                        {
                            type: "imageView",
                            id: "item-image-view-1",
                            path: "/test/project/input.png",
                        },
                        {
                            type: "imageGeneration", generationId: null,
                            id: "item-image-generation-1",
                            status: "completed",
                            revisedPrompt: "A tiny blue square",
                            result: "iVBORw0KGgo=",
                            failure: null,
                            savedPath: "/test/project/generated-blue-square.png",
                        },
                        {
                            type: "contextCompaction",
                            id: "item-context-compaction-1",
                        },
                        {
                            type: "subAgentActivity",
                            model: null,
                            reasoningEffort: null,
                            id: "item-subagent-1",
                            kind: "started",
                            agentThreadId: "thread-child-1",
                            agentPath: "/root/test_audit",
                        },
                    ],
                },
            ],
        };
        const resumeThread: Thread = {
            ...thread,
            turns: thread.turns.map((turn) => ({
                ...turn,
                itemsView: "summary",
                items: turn.items.filter((item) => item.type === "userMessage" || item.type === "agentMessage"),
            })),
        };

        codexAppServerClient.threadResume = vi.fn().mockResolvedValue({
            thread: resumeThread,
            model: model.id,
            modelProvider: "openai",
            cwd: "/test/project",
            approvalPolicy: "never",
            sandbox: { type: "dangerFullAccess" },
            reasoningEffort: model.defaultReasoningEffort,
        });
        codexAppServerClient.threadReadWithHistory = vi.fn().mockResolvedValue({
            thread: thread,
        });
        const goal: ThreadGoal = {
            threadId: thread.id,
            objective: "Keep the restored migration green",
            status: "paused",
            tokenBudget: null,
            tokensUsed: 42,
            timeUsedSeconds: 46,
            createdAt: 1710000000,
            updatedAt: 1710000046,
        };
        codexAppServerClient.threadGoalGet = vi.fn().mockResolvedValue({ goal });

        await codexAcpAgent.initialize({ protocolVersion: 1 });

        const loadParams: acp.LoadSessionRequest = {
            sessionId: thread.id,
            cwd: "/test/project",
            mcpServers: [],
        };
        await codexAcpAgent.loadSession(loadParams);

        expect(codexAppServerClient.threadReadWithHistory).toHaveBeenCalledWith(thread.id);
        expect(codexAppServerClient.threadGoalGet).toHaveBeenCalledWith({ threadId: thread.id });
        await expect(fixture.getAcpConnectionDump([])).toMatchFileSnapshot(
            "data/load-session-history.json"
        );
    });

    it("closes the session again when a history page fails after the replay started", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: {id: "session-1", historyMode: "paginated", turns: [], cwd: "/test/project", name: null, preview: ""},
            itemsBackwardsCursor: "item:last",
            model: model.id,
            modelProvider: "openai",
            cwd: "/test/project",
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        const message = (id: string) => ({turnId: "turn-1", item: {type: "agentMessage", id, text: id, phase: null, memoryCitation: null, delivery: null, questions: null}});
        appServer.threadItemsList = vi.fn()
            .mockResolvedValueOnce({data: [message("last")], nextCursor: null, backwardsCursor: null})
            .mockResolvedValueOnce({data: [message("first")], nextCursor: "page-2", backwardsCursor: null})
            .mockRejectedValueOnce(new Error("History unavailable"));
        const closeSpy = vi.spyOn(client, "closeSession").mockResolvedValue(undefined as never);

        await agent.initialize({protocolVersion: 1});
        await expect(agent.loadSession({sessionId: "session-1", cwd: "/test/project", mcpServers: []}))
            .rejects.toThrow("History unavailable");

        expect(closeSpy).toHaveBeenCalledWith("session-1");
        expect(() => agent.getSessionState("session-1")).toThrow();
    });

    it("stops the history read when the client closes the session during the load", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const client = fixture.getCodexAcpClient();
        const appServer = fixture.getCodexAppServerClient();
        client.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        client.getAccount = vi.fn().mockResolvedValue({account: null, requiresOpenaiAuth: false});
        client.listSkills = vi.fn().mockResolvedValue({data: []});
        const model = createTestModel();
        appServer.listModels = vi.fn().mockResolvedValue({data: [model], nextCursor: null});
        appServer.threadResume = vi.fn().mockResolvedValue({
            thread: {id: "session-1", historyMode: "paginated", turns: [], cwd: "/test/project", name: null, preview: ""},
            itemsBackwardsCursor: "item:last",
            model: model.id,
            modelProvider: "openai",
            cwd: "/test/project",
            approvalPolicy: "never",
            sandbox: {type: "dangerFullAccess"},
            reasoningEffort: model.defaultReasoningEffort,
        });
        const message = (id: string) => ({turnId: "turn-1", item: {type: "agentMessage", id, text: id, phase: null, memoryCitation: null, delivery: null, questions: null}});
        let closed: Promise<unknown> = Promise.resolve();
        appServer.threadItemsList = vi.fn()
            .mockResolvedValueOnce({data: [message("last")], nextCursor: null, backwardsCursor: null})
            .mockResolvedValueOnce({data: [message("first")], nextCursor: "page-2", backwardsCursor: null})
            .mockResolvedValueOnce({data: [message("second")], nextCursor: "page-3", backwardsCursor: null})
            // The adapter reads this page while it sends the page before it.
            .mockImplementationOnce(async () => {
                closed = agent.closeSession({sessionId: "session-1"});
                await closed;
                return {data: [message("third")], nextCursor: "page-4", backwardsCursor: null};
            })
            .mockResolvedValue({data: [message("more")], nextCursor: "page-4", backwardsCursor: null});
        const closeSpy = vi.spyOn(client, "closeSession").mockResolvedValue(undefined as never);

        await agent.initialize({protocolVersion: 1});
        await expect(agent.loadSession({sessionId: "session-1", cwd: "/test/project", mcpServers: []}))
            .rejects.toMatchObject({code: -32600, data: "Session session-1 is closing"});
        await closed;

        // The page that the close interrupted is the last page read. The load does not close the session again.
        expect(appServer.threadItemsList).toHaveBeenCalledTimes(4);
        expect(closeSpy).toHaveBeenCalledTimes(1);
        const texts = JSON.stringify(fixture.getAcpConnectionEvents([])
            .filter(event => event.method === "sessionUpdate")
            .map(event => event.args[0]));
        expect(texts).toContain("first");
        expect(texts).not.toContain("second");
        expect(texts).not.toContain("third");
    });

    it("should not recover session mcp servers during loadSession when request omits them", async () => {
        const fixture = createCodexMockTestFixture();
        const codexAcpAgent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const codexAppServerClient = fixture.getCodexAppServerClient();

        codexAcpClient.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        codexAcpClient.getAccount = vi.fn().mockResolvedValue({
            account: null,
            requiresOpenaiAuth: false,
        });
        codexAcpClient.listSkills = vi.fn().mockResolvedValue({ data: [] });

        const model: Model = {
            id: "gpt-5.2",
            model: "gpt-5.2",
            upgrade: null,
            upgradeInfo: null,
            availabilityNux: null,
            modelSpecialty: null,
            multiAgentVersion: null,
            availableAccessPrograms: null,
            displayName: "GPT-5.2",
            description: "Test model",
            hidden: false,
            supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
            defaultReasoningEffort: "medium",
            inputModalities: ["text"],
            supportsPersonality: false,
            additionalSpeedTiers: [],
            serviceTiers: [],
            defaultServiceTier: null,
            isDefault: true,
        };

        codexAppServerClient.listModels = vi.fn().mockResolvedValue({
            data: [model],
            nextCursor: null,
        });
        const thread: Thread = {
            id: "session-1",
            sessionId: "session-1",
            environments: null,
            parentThreadId: null,
            threadSource: null,
            originator: null,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            model: null,
            reasoningEffort: null,
            createdAt: 0,
            updatedAt: 0,
            recencyAt: null,
            status: { type: "idle" },
            path: null,
            cwd: "/test/project",
            cliVersion: "0.0.0",
            section: null,
            sectionEnteredAt: null,
            projectId: null,
            historyMode: "legacy",
            source: "cli",
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
        };
        codexAppServerClient.threadResume = vi.fn().mockResolvedValue({
            thread: thread,
            model: model.id,
            modelProvider: "openai",
            cwd: "/test/project",
            approvalPolicy: "never",
            sandbox: { type: "dangerFullAccess" },
            reasoningEffort: model.defaultReasoningEffort,
        });
        codexAppServerClient.threadReadWithHistory = vi.fn().mockResolvedValue({
            thread: thread,
        });

        await codexAcpAgent.initialize({ protocolVersion: 1 });
        await codexAcpAgent.loadSession({
            sessionId: "session-1",
            cwd: "/test/project",
            mcpServers: [],
        });

        expect(codexAcpAgent.getSessionState("session-1").sessionMcpServers).toEqual([]);
    });

    it("publishes MCP startup failure for explicitly requested servers during loadSession", async () => {
        const fixture = createCodexMockTestFixture();
        const codexAcpAgent = fixture.getCodexAcpAgent();
        const codexAcpClient = fixture.getCodexAcpClient();
        const codexAppServerClient = fixture.getCodexAppServerClient();

        codexAcpClient.readAuthRequirement = vi.fn().mockResolvedValue({required: false, account: null});
        codexAcpClient.getAccount = vi.fn().mockResolvedValue({
            account: null,
            requiresOpenaiAuth: false,
        });
        codexAcpClient.listSkills = vi.fn().mockResolvedValue({ data: [] });

        const model: Model = {
            id: "gpt-5.2",
            model: "gpt-5.2",
            upgrade: null,
            upgradeInfo: null,
            availabilityNux: null,
            modelSpecialty: null,
            multiAgentVersion: null,
            availableAccessPrograms: null,
            displayName: "GPT-5.2",
            description: "Test model",
            hidden: false,
            supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
            defaultReasoningEffort: "medium",
            inputModalities: ["text"],
            supportsPersonality: false,
            additionalSpeedTiers: [],
            serviceTiers: [],
            defaultServiceTier: null,
            isDefault: true,
        };

        codexAppServerClient.listModels = vi.fn().mockResolvedValue({
            data: [model],
            nextCursor: null,
        });
        const thread: Thread = {
            id: "session-1",
            sessionId: "session-1",
            environments: null,
            parentThreadId: null,
            threadSource: null,
            originator: null,
            forkedFromId: null,
            preview: "",
            ephemeral: false,
            modelProvider: "openai",
            model: null,
            reasoningEffort: null,
            createdAt: 0,
            updatedAt: 0,
            recencyAt: null,
            status: { type: "idle" },
            path: null,
            cwd: "/test/project",
            cliVersion: "0.0.0",
            section: null,
            sectionEnteredAt: null,
            projectId: null,
            historyMode: "legacy",
            source: "cli",
            agentNickname: null,
            agentRole: null,
            gitInfo: null,
            name: null,
            turns: [],
        };
        codexAppServerClient.threadResume = vi.fn().mockResolvedValue({
            thread: thread,
            model: model.id,
            modelProvider: "openai",
            cwd: "/test/project",
            approvalPolicy: "never",
            sandbox: { type: "dangerFullAccess" },
            reasoningEffort: model.defaultReasoningEffort,
        });
        codexAppServerClient.threadReadWithHistory = vi.fn().mockResolvedValue({
            thread: thread,
        });

        await codexAcpAgent.initialize({ protocolVersion: 1 });

        const loadPromise = codexAcpAgent.loadSession({
            sessionId: "session-1",
            cwd: "/test/project",
            mcpServers: [{
                name: "broken-mcp",
                command: "npx",
                args: ["broken"],
                env: [],
            }],
        });

        await vi.waitFor(() => {
            expect(codexAcpAgent.getSessionState("session-1").sessionMcpServers).toEqual(["broken-mcp"]);
        });

        fixture.sendServerNotification({
            method: "mcpServer/startupStatus/updated",
            params: { threadId: "session-1", name: "broken-mcp", status: "failed", error: "boom" }
        });

        await loadPromise;

        await vi.waitFor(() => {
            const dump = fixture.getAcpConnectionDump([]);
            expect(dump).toMatch(/"toolCallId": "mcp_startup\.broken-mcp\.[0-9a-f-]{36}"/);
            expect(dump).toContain('MCP server `broken-mcp` failed to start: boom');
        });
    });
});
