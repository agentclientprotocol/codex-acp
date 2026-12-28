import {mkdtemp, rm, symlink, unlink, writeFile} from "node:fs/promises";
import {homedir, tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {afterEach, describe, expect, it, onTestFinished, vi} from "vitest";
import {OPENAI_PROVIDER_ID} from "../../CodexAcpClient";
import {createSymlinkedMacWorkspace, createTestModel, deferred} from "../acp-test-utils";
import {codexResponse, connectSession, createThread, createThreadGoal, createTurn, cwd, sessionId, turnCompleted, turnStarted, userMessageItem, type PromptSession} from "./v2-prompt-harness";

vi.mock("../../ModelCatalog", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../ModelCatalog")>(),
    // The model list test reads the options of the session, not the catalog of the app-server.
    readBundledModelCatalog: vi.fn(async () => ({models: []})),
}));

const models = [
    createTestModel({id: "default"}),
    createTestModel({id: "advanced", isDefault: false, additionalSpeedTiers: ["fast"], supportedReasoningEfforts: [
        {reasoningEffort: "medium", description: "Balanced"},
        {reasoningEffort: "high", description: "Thorough"},
    ]}),
    createTestModel({id: "ultra", isDefault: false, serviceTiers: [
        {id: "priority", name: "Fast", description: "Faster responses"},
        {id: "ultrafast", name: "Ultrafast", description: "The fastest available responses for latency-sensitive work."},
    ]}),
];

describe.each([1, 2] as const)("ACP v%s session options", version => {
    const idKey = version === 1 ? "id" : "configId";
    const idValue = (configId: string, value: string) => ({
        configId, value, ...(version === 2 ? {type: "id"} : {}),
    });
    let h: PromptSession;

    async function connect(options: Parameters<typeof connectSession>[1] = {}) {
        const start = vi.fn().mockResolvedValue({...codexResponse("thread/start") as object, model: "default"});
        const resume = vi.fn().mockResolvedValue({...codexResponse("thread/resume") as object, model: "advanced"});
        h = await connectSession(version, {
            openSession: false,
            ...options,
            codexResponses: {
                "model/list": async () => ({data: models, nextCursor: null}),
                "thread/start": start,
                "thread/resume": resume,
                "thread/read": async () => ({thread: {
                    ...createThread(), model: "advanced", reasoningEffort: "medium", status: {type: "active", activeFlags: []},
                }}),
                "thread/fork": async () => ({
                    ...codexResponse("thread/start") as object, thread: {...createThread(), id: "fork-id"}, model: "default",
                }),
            },
        });
        return {start, resume};
    }

    afterEach(() => {
        h?.connection.close();
        vi.unstubAllEnvs();
    });

    const readOnly = {
        ...codexResponse("thread/resume") as object, sandbox: {type: "readOnly", networkAccess: false},
        approvalPolicy: "on-request", approvalsReviewer: "user", activePermissionProfile: null,
    };

    async function prompt(threadId: string) {
        h.setTurnStart(async params => {
            const turn = createTurn("inProgress");
            setImmediate(() => {
                h.emit({method: "turn/started", params: {threadId, turn}});
                const item = userMessageItem(typeof params["clientUserMessageId"] === "string" ? params["clientUserMessageId"] : null);
                h.emit({method: "item/completed", params: {threadId, turnId: turn.id, item, completedAtMs: 0}});
                h.emit({method: "turn/completed", params: {threadId, turn: {...turn, status: "completed"}}});
            });
            return {turn};
        });
        await h.request("session/prompt", {sessionId: threadId, prompt: [{type: "text", text: "hello"}]});
        return h.turnStartParams.at(-1)!;
    }

    async function runGoal(command: string, previousPrompts = 0) {
        const goal = createThreadGoal();
        h.setCodexResponse("thread/goal/set", async () => {
            setImmediate(() => {
                h.emit({method: "thread/goal/updated", params: {threadId: sessionId, turnId: null, goal}});
                h.emit(turnStarted("goal-turn"));
                h.emit(turnCompleted("goal-turn"));
            });
            return {goal};
        });
        await h.sendPrompt([{type: "text", text: `/goal ${command}`}]);
        await h.promptRunFinished(previousPrompts);
    }

    function expectInheritedPermissions(turn: Record<string, unknown>) {
        for (const key of ["sandboxPolicy", "permissions", "approvalsReviewer", "approvalPolicy"]) {
            expect(turn).not.toHaveProperty(key);
        }
    }

    const selectMode = (modeId: string) => version === 1
        ? h.request("session/set_mode", {sessionId, modeId})
        : h.request("session/set_config_option", {sessionId, ...idValue("mode", modeId)});

    const hostPolicy = {
        approvalPolicy: "untrusted", approvalsReviewer: "user", sandboxPolicy: {type: "externalSandbox", networkAccess: "restricted"},
    };

    it.each([
        {mode: "agent-full-access", command: "Ship it", approvalPolicy: "never", sandboxPolicy: {type: "dangerFullAccess"}},
        {mode: "read-only", command: "resume", approvalPolicy: "on-request", sandboxPolicy: {type: "readOnly", networkAccess: false}},
        {mode: "external-sandbox", command: "Ship it", ...hostPolicy},
    ])("applies $mode before Codex can start /goal $command", async ({mode, command, approvalPolicy, sandboxPolicy}) => {
        vi.stubEnv("CODEX_ACP_EXTERNAL_SANDBOX", "true");
        await connect();
        await h.request("session/new", {cwd, mcpServers: []});
        if (command === "resume") {
            await selectMode("agent-full-access");
            await prompt(sessionId);
            await h.promptRunFinished();
        }
        await selectMode(mode);
        const settings = {threadId: sessionId, approvalPolicy, approvalsReviewer: "user", sandboxPolicy};
        expect(h.backend).toHaveBeenCalledWith("thread/settings/update", settings);
        h.backend.mockClear();
        await runGoal(command, command === "resume" ? 1 : 0);
        expect(h.backend.mock.calls.filter(([method]: [string]) =>
            method === "thread/settings/update" || method === "thread/goal/set",
        )).toEqual([
            ["thread/settings/update", settings],
            ["thread/goal/set", {threadId: sessionId, status: "active", ...(command !== "resume" && {objective: command})}],
        ]);
    });

    it("does not start a goal cancelled while Codex applies permissions", async () => {
        await connect();
        await h.request("session/new", {cwd, mcpServers: [], configOptions: [idValue("mode", "read-only")]});
        h.setCodexResponse("thread/settings/update", async () => {
            await h.cancel();
            // Wait for the agent to receive the cancellation notification.
            await h.request("session/list", {});
            return {};
        });
        const response = h.sendPrompt([{type: "text", text: "/goal Ship it"}]);
        if (version === 1) await expect(response).resolves.toMatchObject({stopReason: "cancelled"});
        else await expect(response).rejects.toMatchObject({code: -32800});
        await h.promptRunFinished();
        expect(h.backend).not.toHaveBeenCalledWith("thread/goal/set", expect.anything());
    });

    it.each([{model: "default"}, {model_reasoning_effort: "medium"}])(
        "respects an explicit CODEX_CONFIG override %j on a cold resume", async codexConfig => {
            const {resume} = await connect({codexConfig});
            h.setCodexResponse("thread/read", async () => ({thread: {
                ...createThread(), model: "advanced", reasoningEffort: "high", status: {type: "notLoaded"},
            }}));
            resume.mockResolvedValue({...codexResponse("thread/resume") as object, model: "default"});
            const preview = await h.request("session/options", {cwd, sessionId});
            const restored = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
            expect(resume.mock.calls[0]![0].config).toMatchObject(codexConfig);
            expect(preview.configOptions).toEqual(restored.configOptions);
        },
    );

    it.each([
        {mode: "read-only", access: "read", config: {}},
        {mode: "agent", access: "write", config: {sandbox_workspace_write: {exclude_slash_tmp: true}}},
        {mode: "workspace-write", access: "write", config: {approvals_reviewer: "user"}},
        {mode: "workspace-write", access: "external", config: {}},
    ])("keeps the saved model, effort and resolved $mode from cold preview through the first turn ($access)", async ({mode, access, config}) => {
        const reviewer = access === "external" ? "user" : "auto_review";
        const {resume} = await connect({codexConfig: {model_provider: "company", ...config}});
        const dir = await mkdtemp(join(tmpdir(), "stored-mode-"));
        onTestFinished(() => rm(dir, {recursive: true, force: true}));
        const path = join(dir, "rollout.jsonl");
        await writeFile(path, JSON.stringify({type: "event_msg", payload: {
            type: "thread_settings_applied", thread_id: sessionId, thread_settings: {
                collaboration_mode: {mode: "default"}, approvals_reviewer: reviewer,
                permission_profile: access === "external" ? {type: "external", network: "restricted"}
                    : {type: "managed", file_system: {type: "restricted", entries: [{access}]}},
            },
        }}));
        const saved = {modelProvider: "company", model: "advanced", reasoningEffort: "high"};
        const thread = {...createThread(), ...saved, path, status: {type: "notLoaded"}};
        h.setCodexResponse("config/read", async () => ({config: {model_provider: "company", model: "default", model_reasoning_effort: "medium"}}));
        h.setCodexResponse("thread/read", async () => ({thread}));
        resume.mockResolvedValue({
            ...codexResponse("thread/resume") as object, ...saved, thread,
            sandbox: {type: access === "read" ? "readOnly" : "workspaceWrite"},
            approvalsReviewer: config.approvals_reviewer ?? reviewer,
        });
        const params = {cwd, sessionId, additionalDirectories: ["/extra"]};
        const preview = await h.request("session/options", params);
        const restored = await h.request(version === 1 ? "session/load" : "session/resume", {...params, mcpServers: []});
        expect(preview.configOptions).toEqual(restored.configOptions);
        expect(preview.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: mode}));
        if (version === 1) expect(preview.modes.currentModeId).toBe(mode);
        const [request] = resume.mock.calls[0]!;
        expect(request).toMatchObject({runtimeWorkspaceRoots: [cwd, "/extra"]});
        expect(request).not.toHaveProperty("modelProvider");
        expect(request.config).not.toHaveProperty("model_provider");
        expect(request.config.sandbox_workspace_write).toEqual(config.sandbox_workspace_write);
        const turn = await prompt(sessionId);
        expect(turn).toMatchObject({model: saved.model, effort: saved.reasoningEffort});
        expectInheritedPermissions(turn);
    });

    it.each([
        {reviewer: "user", mode: "workspace-write", requirements: null},
        {reviewer: "auto_review", mode: "agent", requirements: {allowedApprovalsReviewers: ["auto_review"]}},
    ])("keeps configured permissions and extra directories on the first $mode prompt", async ({reviewer, mode, requirements}) => {
        const {start} = await connect();
        h.setCodexResponse("configRequirements/read", async () => ({requirements}));
        h.setCodexResponse("config/read", async () => ({config: {
            approval_policy: "never", sandbox_workspace_write: {writable_roots: ["/cache"], network_access: true},
        }}));
        start.mockResolvedValue({
            ...codexResponse("thread/start") as object, model: "default", activePermissionProfile: null,
            approvalPolicy: "never", approvalsReviewer: reviewer,
            sandbox: {type: "workspaceWrite", writableRoots: ["/cache", "/extra"], networkAccess: true},
        });
        const params = {cwd, additionalDirectories: ["/extra"]};
        const preview = await h.request("session/options", params);
        const setup = await h.request("session/new", {...params, mcpServers: []});
        expect(setup.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: mode}));
        expect(preview.configOptions).toEqual(setup.configOptions);
        const [request] = start.mock.calls[0]!;
        expect(request.runtimeWorkspaceRoots).toEqual([cwd, "/extra"]);
        expect(request.config).not.toHaveProperty("sandbox_workspace_write");
        expect(request).not.toHaveProperty("approvalsReviewer");
        expectInheritedPermissions(await prompt(sessionId));
    });

    it.each([
        {initialMode: "read-only", modeId: "read-only"},
        {initialMode: "workspace-write", modeId: "workspace-write"},
        {initialMode: "agent-full-access", modeId: "read-only"},
        {initialMode: "read-only", modeId: "workspace-write"},
    ])("applies $modeId permissions with INITIAL_AGENT_MODE=$initialMode", async ({initialMode, modeId}) => {
        vi.stubEnv("INITIAL_AGENT_MODE", initialMode);
        await connect();
        const setup = await h.request("session/new", {cwd, additionalDirectories: ["/extra"], mcpServers: []});
        expect(setup.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: initialMode}));
        if (initialMode !== modeId) await selectMode(modeId);
        await prompt(sessionId);
        const policies = h.turnStartParams.map(({approvalPolicy, approvalsReviewer, sandboxPolicy}) => ({
            approvalPolicy, approvalsReviewer, sandboxPolicy,
        }));
        await expect(JSON.stringify(policies, null, 2) + "\n").toMatchFileSnapshot(`data/${modeId}-mode-policy.json`);
    });

    it("previews and resumes in Host sandbox but keeps a switch to Read-only on a fork", async () => {
        vi.stubEnv("CODEX_ACP_EXTERNAL_SANDBOX", "true");
        vi.stubEnv("INITIAL_AGENT_MODE", "external-sandbox");
        await connect();
        h.setCodexResponse("thread/resume", async () => readOnly);
        const preview = await h.request("session/options", {cwd, sessionId});
        const resume = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
        for (const result of [preview, resume]) {
            expect(result.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: "external-sandbox"}));
        }
        expect(await prompt(sessionId)).toMatchObject(hostPolicy);
        await h.promptRunFinished();
        await selectMode("read-only");
        h.setCodexResponse("thread/fork", async () => ({...readOnly, thread: {...createThread(), id: "fork-id"}}));
        const child = await h.request("session/fork", {cwd, sessionId, mcpServers: []});
        expect(child.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: "read-only"}));
        expect(await prompt(child.sessionId)).toMatchObject({approvalPolicy: "on-request", sandboxPolicy: {type: "readOnly"}});
    });

    it("keeps macOS goals and prompts in the workspace opened through a symlink", async () => {
        const {alias, project} = createSymlinkedMacWorkspace();
        const {start} = await connect();
        h.setCodexResponse("config/read", async () => ({config: {projects: {[alias]: {trust_level: "untrusted"}}}}));
        await h.request("session/new", {cwd: alias, mcpServers: []});
        const [request] = start.mock.calls[0]!;
        expect(request).toMatchObject({cwd: alias, runtimeWorkspaceRoots: [project]});
        expect(request.config).not.toHaveProperty("projects");

        await unlink(alias);
        await runGoal("Ship it");
        expect(h.backend).toHaveBeenCalledWith("thread/settings/update", {threadId: sessionId, cwd: project});
        const turn = await prompt(sessionId);
        expect(turn["environments"]).toEqual([{environmentId: "local", cwd: project, runtimeWorkspaceRoots: [project]}]);
        expectInheritedPermissions(turn);
    });

    it("loads named profiles through the original macOS project path until its target changes", async () => {
        const {alias, project} = createSymlinkedMacWorkspace();
        await connect();
        h.setCodexResponse("permissionProfile/list", async () => ({data: [{id: "review", allowed: true}], nextCursor: null}));
        await h.request("session/new", {cwd: alias, mcpServers: []});
        await selectMode("permission-profile:review");
        const profile = {cwd: alias, permissions: "review"};
        expect(h.backend).toHaveBeenCalledWith("thread/settings/update", expect.objectContaining(profile));
        expect(await prompt(sessionId)).toMatchObject({...profile, environments: [{cwd: project}]});
        await h.promptRunFinished();

        await unlink(alias);
        await symlink(resolve(project, ".."), alias, "junction");
        await expect(prompt(sessionId)).rejects.toMatchObject({code: -32600});
        expect(h.turnStartParams).toHaveLength(1);
    });

    it("merges dotted feature and skill settings even without MCP servers", async () => {
        const skillRule = {name: "local:review", enabled: false};
        const {start} = await connect({codexConfig: {
            features: {unified_exec: false, send_message_to_user_async: {subagents: true}, sleep_tool: {enabled: false}},
            "features.send_message_to_user_async": false,
            "features.sleep_tool": {mode: "always_on"},
            "features.unified_exec": true,
            "features.multi_agent_v2": true,
            "features.multi_agent_v2.max_concurrent_threads_per_session": 4,
            "skills.config": [skillRule],
        }});
        await h.request("session/new", {cwd, mcpServers: []});
        const {config} = start.mock.calls[0]![0];
        expect(Object.keys(config).filter(key => /^(features|skills)\./.test(key))).toEqual([]);
        expect(config.features).toEqual({
            unified_exec: true, cwd_relative_turn_diffs: false,
            multi_agent_v2: {enabled: true, max_concurrent_threads_per_session: 4},
            send_message_to_user_async: {root_agent: false, subagents: true},
            sleep_tool: {enabled: false, mode: "always_on"},
        });
        expect(config.skills.config).toEqual([skillRule, {name: "visualize:visualize", enabled: false}]);
    });

    it("honors workspace settings from config and CODEX_CONFIG when switching from read-only", async () => {
        const {resume} = await connect({codexConfig: {
            sandbox_workspace_write: {writable_roots: ["../cache", "~/build"], exclude_slash_tmp: true},
            "sandbox_workspace_write.exclude_tmpdir_env_var": true,
        }});
        h.setCodexResponse("config/read", async () => ({config: {
            sandbox_workspace_write: {writable_roots: ["/old"], network_access: true, exclude_slash_tmp: false},
        }}));
        resume.mockResolvedValue(readOnly);
        await h.request("session/resume", {sessionId, cwd, additionalDirectories: ["/extra"], mcpServers: []});
        expect(resume.mock.calls[0]![0].config.sandbox_workspace_write).toMatchObject({
            exclude_slash_tmp: true, exclude_tmpdir_env_var: true,
        });
        await selectMode(version === 1 ? "workspace-write" : "agent");
        const writableRoots = [resolve(cwd, "../cache"), join(homedir(), "build")];
        expect(await prompt(sessionId)).toMatchObject({
            approvalsReviewer: version === 1 ? "user" : "auto_review",
            // Managed profile allowlists reject writable roots that are not workspace roots.
            runtimeWorkspaceRoots: [cwd, "/extra", ...writableRoots],
            sandboxPolicy: {
                type: "workspaceWrite", writableRoots, networkAccess: true,
                excludeSlashTmp: true, excludeTmpdirEnvVar: true,
            },
        });
    });

    it.each(["new", "resume"])("releases the thread if requirements exclude its read-only mode on %s", async operation => {
        await connect();
        h.setCodexResponse("configRequirements/read", async () => ({requirements: {allowedSandboxModes: ["workspace-write"]}}));
        h.setCodexResponse(operation === "new" ? "thread/start" : "thread/resume", async () => readOnly);
        const params = {cwd, mcpServers: [], ...(operation === "resume" && {sessionId})};
        await expect(h.request(`session/${operation}`, params)).rejects.toMatchObject({code: -32600});
        expect(h.backend).toHaveBeenCalledWith("thread/unsubscribe", {threadId: sessionId});
    });

    it("offers host isolation without changing the default and applies it to each fork after selection", async () => {
        vi.stubEnv("CODEX_ACP_EXTERNAL_SANDBOX", "true");
        await connect();
        const setup = await h.request("session/new", {cwd, mcpServers: []});
        expect(setup.configOptions).toContainEqual(expect.objectContaining({
            [idKey]: "mode", currentValue: "agent",
            options: expect.arrayContaining([expect.objectContaining({value: "external-sandbox"})]),
        }));
        await selectMode("external-sandbox");
        const turn = await prompt(sessionId);
        expect(turn).toMatchObject(hostPolicy);
        expect(turn).not.toHaveProperty("permissions");
        await h.promptRunFinished();

        const fork = vi.fn(async ({threadId}) => ({
            ...readOnly, thread: {...createThread(), id: threadId + "-fork"}, activePermissionProfile: {id: ":read-only"},
        }));
        h.setCodexResponse("thread/fork", fork);
        const child = await h.request("session/fork", {cwd, sessionId, mcpServers: []});
        expect(fork.mock.calls[0]![0]).not.toHaveProperty("permissions");
        expect(h.backend).toHaveBeenCalledWith("thread/settings/update", {threadId: child.sessionId, ...hostPolicy});
        expect(child.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: "external-sandbox"}));
        expect(await prompt(child.sessionId)).toMatchObject(hostPolicy);

        h.setCodexResponse("thread/settings/update", async () => { throw new Error("Host isolation unavailable"); });
        await expect(h.request("session/fork", {cwd, sessionId: child.sessionId, mcpServers: []})).rejects.toThrow();
        expect(h.backend).toHaveBeenCalledWith("thread/unsubscribe", {threadId: child.sessionId + "-fork"});
    });

    it("releases the fork if Codex substitutes a writable profile for Read-only", async () => {
        await connect();
        await h.request("session/new", {cwd, mcpServers: [], configOptions: [idValue("mode", "read-only")]});
        h.setCodexResponse("thread/fork", async () => ({
            ...codexResponse("thread/start") as object, thread: {...createThread(), id: "fork-id"},
            activePermissionProfile: {id: ":workspace"}, sandbox: {type: "workspaceWrite"},
            approvalPolicy: "on-request", approvalsReviewer: "user",
        }));
        await expect(h.request("session/fork", {sessionId, cwd, mcpServers: []})).rejects.toMatchObject({code: -32600});
        expect(h.backend).toHaveBeenCalledWith("thread/unsubscribe", {threadId: "fork-id"});
    });

    it("inherits the resumed thread's permissions after a rejected mode change", async () => {
        const {resume} = await connect();
        await h.request("session/new", {cwd, mcpServers: []});
        h.setCodexResponse("thread/settings/update", async () => { throw new Error("Settings failed"); });
        await expect(selectMode("agent-full-access")).rejects.toMatchObject({code: -32603});

        resume.mockResolvedValue(readOnly);
        const resumed = await h.request("session/resume", {sessionId, cwd, mcpServers: []});
        expect(resumed.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: "read-only"}));
        expectInheritedPermissions(await prompt(sessionId));
    });

    it("uses the latest pending mode for prompts but retains the last accepted mode if both writes fail", async () => {
        await connect();
        await h.request("session/new", {cwd, mcpServers: [], configOptions: [idValue("mode", "workspace-write")]});
        const held = deferred<never>();
        const save = vi.fn(() => held.promise);
        h.setCodexResponse("thread/settings/update", save);
        const changes = Promise.allSettled([selectMode("agent-full-access"), selectMode("read-only")]);
        try {
            // An unrelated config update must not publish either pending choice.
            const response = await h.request("session/set_config_option", {sessionId, ...idValue("model", "advanced")});
            expect(response.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: "workspace-write"}));
            expect(await prompt(sessionId)).toMatchObject({sandboxPolicy: {type: "readOnly"}});
            await h.promptRunFinished();
            expect(save).toHaveBeenCalledOnce();
        } finally {
            held.reject(new Error("Settings failed"));
        }
        expect(await changes).toMatchObject([{status: "rejected"}, {status: "rejected"}]);
        expect(await prompt(sessionId)).toMatchObject({sandboxPolicy: {type: "workspaceWrite"}});
    });

    it("applies an explicit mode instead of keeping the thread's permissions", async () => {
        await connect();
        h.setCodexResponse("thread/resume", async () => ({
            ...codexResponse("thread/resume") as object, activePermissionProfile: {id: ":workspace"},
            approvalPolicy: "on-request", approvalsReviewer: "auto_review",
        }));
        await h.request("session/resume", {sessionId, cwd, mcpServers: [], configOptions: [idValue("mode", "read-only")]});
        expect(await prompt(sessionId)).toMatchObject({
            approvalPolicy: "on-request", approvalsReviewer: "user", sandboxPolicy: {type: "readOnly"},
        });
    });

    it.each([
        {mode: "read-only", selection: {permissions: ":read-only"}, reviewer: "user", directories: ["/extra"]},
        {mode: "workspace-write", selection: {sandbox: "workspace-write"}, reviewer: "user", directories: []},
        {mode: "agent", selection: {sandbox: "workspace-write"}, reviewer: "auto_review", directories: []},
    ])("forks the source's $mode selection and keeps the resolved profile on the first turn", async ({mode, selection, reviewer, directories}) => {
        await connect();
        h.setCodexResponse("config/read", async () => ({config: {sandbox_workspace_write: {exclude_slash_tmp: true}}}));
        await h.request("session/new", {cwd, mcpServers: []});
        await h.request("session/set_config_option", {sessionId, ...idValue("mode", mode)});
        const thread = {...createThread(), id: "fork-id"};
        const fork = vi.fn().mockResolvedValue({
            ...codexResponse("thread/start") as object, thread, activePermissionProfile: null,
            sandbox: {type: mode === "read-only" ? "readOnly" : "workspaceWrite"},
            approvalPolicy: "on-request", approvalsReviewer: reviewer,
        });
        h.setCodexResponse("thread/fork", fork);
        h.setCodexResponse("thread/read", async () => ({thread}));
        const result = await h.request("session/fork", {cwd, sessionId, additionalDirectories: directories, mcpServers: []});
        const [request] = fork.mock.calls[0]!;
        expect(request).toMatchObject({
            threadId: sessionId, cwd, ...selection, approvalPolicy: "on-request", approvalsReviewer: reviewer,
            runtimeWorkspaceRoots: [cwd, ...directories],
        });
        expect(request).not.toHaveProperty("config.sandbox_workspace_write");
        const preview = await h.request("session/options", {cwd, sessionId: result.sessionId, additionalDirectories: directories});
        const expected = expect.objectContaining({[idKey]: "mode", currentValue: mode});
        expect(result.configOptions).toContainEqual(expected);
        expect(preview.configOptions).toContainEqual(expected);
        expectInheritedPermissions(await prompt(result.sessionId));
    });

    it("previews new and stored options without opening a thread or sending session updates", async () => {
        const {start, resume} = await connect();
        const fresh = await h.request("session/options", {cwd, additionalDirectories: null, sessionId: null});
        const stored = await h.request("session/options", {cwd, sessionId});
        expect(fresh.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "default"}));
        expect(stored.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "advanced"}));
        expect(stored.configOptions).toContainEqual(expect.objectContaining({
            [idKey]: "fast-mode", type: "select",
        }));
        expect(start).not.toHaveBeenCalled();
        expect(resume).not.toHaveBeenCalled();
        expect(h.scopedUpdates).toEqual([]);

        const created = await h.request("session/new", {cwd, mcpServers: [], configOptions: null});
        expect(fresh.configOptions).toEqual(created.configOptions);
        if (version === 1) {
            expect(fresh.modes).toEqual(created.modes);
            expect(fresh).not.toHaveProperty("availableCommands");
        } else {
            expect(fresh).not.toHaveProperty("modes");
            expect(fresh.availableCommands).toContainEqual(expect.objectContaining({name: "review"}));
            for (const command of fresh.availableCommands) expect(created.availableCommands).toContainEqual(command);
        }
        h.setCodexResponse("thread/read", async () => ({thread: {...createThread(), model: "default"}}));
        h.setCodexResponse("thread/resume", async () => ({...codexResponse("thread/resume") as object, model: "default"}));
        const updated = await h.request("session/set_config_option", {sessionId, ...idValue("mode", "read-only")});
        const active = await h.request("session/options", {cwd, sessionId});
        expect(active.configOptions).toEqual(updated.configOptions);
        const restored = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(restored.configOptions).toEqual(active.configOptions);
    });

    it("previews a new session on the default model of a model list, as session/new starts it", async () => {
        // Codex's default model is listed, but not first.
        vi.stubGlobal("fetch", vi.fn(async () => Response.json({object: "list", x_air: {v: 1}, data: [
            {id: "vendor/advanced", object: "model", x_air: {v: 1, key: "advanced", behavesAs: "advanced"}},
            {id: "default", object: "model", x_air: {v: 1, key: "default"}},
        ]}, {headers: {"X-Air-Model-List-Revision": "1"}})));
        onTestFinished(() => void vi.unstubAllGlobals());
        await connect();
        await h.request("providers/set", {
            providerId: OPENAI_PROVIDER_ID, apiType: "openai", baseUrl: "https://gateway.example/v1/", headers: {},
        });

        const fresh = await h.request("session/options", {cwd});
        const created = await h.request("session/new", {cwd, mcpServers: []});

        expect(fresh.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "vendor/advanced"}));
        expect(fresh.configOptions).toEqual(created.configOptions);
    });

    it("returns Resource not found for an unknown session", async () => {
        await connect();
        h.setCodexResponse("thread/read", async () => { throw new Error("no rollout found for thread id missing"); });
        await expect(h.request("session/options", {cwd, sessionId: "missing"})).rejects.toMatchObject({code: -32002});
    });

    it("retains a live model with its effective effort while the catalog offers it", async () => {
        await connect();
        const efforts = models[1]!.supportedReasoningEfforts;
        h.setCodexResponse("model/list", async () => ({
            data: [{...models[0]!, supportedReasoningEfforts: efforts}, models[1]], nextCursor: null,
        }));
        h.setCodexResponse("thread/start", async () => ({
            ...codexResponse("thread/start") as object, model: "default", reasoningEffort: "high",
        }));
        h.setCodexResponse("thread/read", async () => ({thread: {...createThread(), model: "default", reasoningEffort: "medium"}}));
        h.setCodexResponse("thread/resume", async () => ({
            ...codexResponse("thread/resume") as object, model: "default", reasoningEffort: "medium",
        }));
        const selected = await h.request("session/new", {
            cwd, mcpServers: [], configOptions: [idValue("model", "advanced")],
        });
        expect(selected.configOptions).toContainEqual(expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}));
        const restored = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(restored.configOptions).toEqual(selected.configOptions);

        h.setCodexResponse("model/list", async () => ({data: [models[0]], nextCursor: null}));
        const preview = await h.request("session/options", {cwd, sessionId});
        expect(preview.configOptions).toContainEqual(expect.objectContaining({[idKey]: "model", currentValue: "default"}));
        expect((await h.request("session/resume", {cwd, sessionId, mcpServers: []})).configOptions).toEqual(preview.configOptions);
    });

    it("gives a restored thread the default effort of its model when the model lacks the saved effort", async () => {
        await connect();
        // `default` offers only `medium`.
        const saved = {model: "default", reasoningEffort: "high"};
        h.setCodexResponse("thread/read", async () => ({thread: {
            ...createThread(), ...saved, status: {type: "active", activeFlags: []},
        }}));
        h.setCodexResponse("thread/resume", async () => ({...codexResponse("thread/resume") as object, ...saved}));

        const restored = await h.request("session/resume", {cwd, sessionId, mcpServers: []});

        expect(restored.configOptions).toContainEqual(expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "medium"}));
        expect((await h.request("session/options", {cwd, sessionId})).configOptions).toEqual(restored.configOptions);
    });

    it.each([
        {model: "advanced", speed: "fast"},
        {model: "ultra", speed: "ultrafast"},
    ])("retains the selected $speed across a resume while the model hides it", async ({model, speed}) => {
        await connect();
        await h.request("session/new", {
            cwd, mcpServers: [], configOptions: [idValue("model", model), idValue("fast-mode", speed)],
        });
        const setModel = (model: string) => h.request("session/set_config_option", {sessionId, ...idValue("model", model)});
        await setModel("default");
        const resumed = await h.request("session/resume", {cwd, sessionId, mcpServers: []});
        expect(resumed.configOptions).not.toContainEqual(expect.objectContaining({[idKey]: "fast-mode"}));
        const switched = await setModel(model);
        const selected = expect.objectContaining({[idKey]: "fast-mode", currentValue: speed});
        expect(switched.configOptions).toContainEqual(selected);
        expect((await h.request("session/resume", {cwd, sessionId, mcpServers: []})).configOptions).toContainEqual(selected);
    });

    it("resolves workspace settings", async () => {
        await connect();
        const project = "/another/workspace";
        const config = {
            model: "advanced", model_reasoning_effort: "high", service_tier: "priority", default_permissions: "dev",
        };
        const workspaceConfig = vi.fn(async () => ({config}));
        const profiles = vi.fn(async () => ({data: [{id: "dev", allowed: true}], nextCursor: null}));
        h.setCodexResponse("config/read", workspaceConfig);
        h.setCodexResponse("permissionProfile/list", profiles);
        const response = await h.request("session/options", {cwd: project, additionalDirectories: ["/shared"]});
        expect(workspaceConfig).toHaveBeenCalledWith(expect.objectContaining({cwd: project}));
        expect(profiles).toHaveBeenCalledWith(expect.objectContaining({cwd: project}));
        expect(response.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({[idKey]: "model", currentValue: "advanced"}),
            expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}),
            expect.objectContaining({[idKey]: "fast-mode", type: "select", currentValue: "fast"}),
            expect.objectContaining({[idKey]: "mode", currentValue: "permission-profile:dev"}),
        ]));
        // A thread from another provider cannot supply this workspace's model and effort.
        h.setCodexResponse("thread/read", async () => ({thread: {
            ...createThread(), modelProvider: "other", model: "default", reasoningEffort: "medium", status: {type: "notLoaded"},
        }}));
        expect(await h.request("session/options", {cwd: project, sessionId})).toEqual(response);
        h.setCodexResponse("config/read", async () => ({config: {...config, features: {fast_mode: false}}}));
        const standard = await h.request("session/options", {cwd: project});
        expect(standard.configOptions).toContainEqual(expect.objectContaining({[idKey]: "fast-mode", currentValue: "off"}));
    });

    it("offers Ultrafast in the Speed select and switches between speeds", async () => {
        await connect();
        const speed = (currentValue: string, offered: string[]) => expect.arrayContaining([
            expect.objectContaining({
                [idKey]: "fast-mode", type: "select", currentValue, category: "speed", name: "Speed",
                options: offered.map(value => expect.objectContaining({value})),
            }),
        ]);
        const all = ["off", "fast", "ultrafast"];
        const config = {model: "ultra", service_tier: "ultrafast"};
        h.setCodexResponse("config/read", async () => ({config}));
        expect((await h.request("session/options", {cwd})).configOptions).toEqual(speed("ultrafast", all));
        h.setCodexResponse("config/read", async () => ({config: {...config, features: {ultrafast_mode: false}}}));
        expect((await h.request("session/options", {cwd})).configOptions).toEqual(speed("off", all));

        const created = await h.request("session/new", {
            cwd, mcpServers: [], configOptions: [idValue("model", "ultra"), idValue("fast-mode", "ultrafast")],
        });
        expect(created.configOptions).toEqual(speed("ultrafast", all));
        const set = (value: string) => h.request("session/set_config_option", {sessionId, ...idValue("fast-mode", value)});
        expect((await set("fast")).configOptions).toEqual(speed("fast", all));
        expect((await set("ultrafast")).configOptions).toEqual(speed("ultrafast", all));
        expect((await set("off")).configOptions).toEqual(speed("off", all));

        // A model without Ultrafast lists Standard and Fast only, and shows the hidden selection as Standard.
        await set("ultrafast");
        const fastOnly = await h.request("session/set_config_option", {sessionId, ...idValue("model", "advanced")});
        expect(fastOnly.configOptions).toEqual(speed("off", ["off", "fast"]));
    });

    it.each([
        {name: "on", entry: {value: "on"}},
        {name: "true", entry: {type: "boolean", value: true}},
    ])("ignores the value $name of the former Fast mode toggle in the initial options", async ({entry}) => {
        await connect();
        const response = await h.request("session/new", {
            cwd, mcpServers: [], configOptions: [
                idValue("model", "advanced"), {configId: "fast-mode", ...(version === 2 && !entry.type ? {type: "id"} : {}), ...entry},
            ],
        });
        expect(response.configOptions).toContainEqual(expect.objectContaining({[idKey]: "fast-mode", currentValue: "off"}));
    });

    it("previews the unnamed mode selected by a sandbox override over a configured permission profile", async () => {
        await connect({codexConfig: {sandbox_mode: "read-only"}});
        h.setCodexResponse("config/read", async () => ({config: {default_permissions: "dev"}}));
        h.setCodexResponse("thread/start", async () => ({...readOnly, model: "default"}));
        h.setCodexResponse("permissionProfile/list", async () => ({data: [{id: "dev", allowed: true}], nextCursor: null}));
        const preview = await h.request("session/options", {cwd});
        const setup = await h.request("session/new", {cwd, mcpServers: []});
        expect(preview.configOptions).toContainEqual(expect.objectContaining({[idKey]: "mode", currentValue: "read-only"}));
        expect(preview.configOptions).toEqual(setup.configOptions);
    });

    it.each([
        {trust: "trusted", disabledReason: null, model: "advanced", fast: true},
        {trust: "untrusted", disabledReason: `${cwd} is marked as untrusted in the effective configuration.`, model: "default", fast: false},
        {trust: "unset", disabledReason: `To load project-local config, add ${cwd} as a trusted project in config.toml.`, model: "advanced", fast: true},
        {trust: "disabled for another reason", disabledReason: "Project settings disabled by policy.", model: "default", fast: false},
    ])("previews the effective project layer when inherited trust is $trust", async ({disabledReason, model, fast}) => {
        await connect();
        h.setCodexResponse("model/list", async () => ({data: [
            {...models[1], id: "default", model: "default", isDefault: true}, models[1],
        ], nextCursor: null}));
        h.setCodexResponse("config/read", async () => ({config: {model: "default"}, layers: [
            {name: {type: "sessionFlags"}, config: {model_reasoning_effort: "high"}},
            {name: {type: "project", dotCodexFolder: cwd + "/sub/.codex"}, disabledReason,
                config: {model: "advanced", model_reasoning_effort: "medium", service_tier: "priority"}},
        ]}));
        const preview = await h.request("session/options", {cwd: cwd + "/sub/child", additionalDirectories: [cwd]});
        expect(preview.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({[idKey]: "model", currentValue: model}),
            expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}),
            expect.objectContaining({[idKey]: "fast-mode", currentValue: fast ? "fast" : "off"}),
        ]));
    });

    it.each([false, true])("reports an archived thread with separate archive support %s", async indexed => {
        const capabilities = {_meta: {jetbrains: {air: {version: 1, capabilities: ["sessionIndex"]}}}};
        await connect(indexed ? {v1ClientCapabilities: capabilities, clientCapabilities: capabilities} : {});
        h.setCodexResponse("thread/read", async () => ({thread: {
            ...createThread(), path: "/codex/archived_sessions/session.jsonl",
        }}));
        await expect(h.request("session/options", {cwd, sessionId})).rejects.toMatchObject(
            indexed ? {code: -32600, data: {reason: "archived", sessionId}} : {code: -32002},
        );
    });

    it.each(["session/new", "session/resume", "session/fork", ...(version === 1 ? ["session/load"] : [])])(
        "%s applies values in order and returns the resulting settings", async method => {
            await connect();
            const response = await h.request(method, {
                cwd, mcpServers: [], ...(method === "session/new" ? {} : {sessionId}),
                configOptions: [
                    idValue("model", "advanced"),
                    idValue("reasoning_effort", "high"),
                    idValue("mode", "read-only"),
                    idValue("fast-mode", "fast"),
                ],
            });
            expect(response.configOptions).toEqual(expect.arrayContaining([
                expect.objectContaining({[idKey]: "model", currentValue: "advanced"}),
                expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "high"}),
                expect.objectContaining({[idKey]: "mode", currentValue: "read-only"}),
                expect.objectContaining({[idKey]: "fast-mode", currentValue: "fast"}),
            ]));
            if (version === 1) expect(response.modes.currentModeId).toBe("read-only");
            expect(h.scopedUpdates.map(({update}) => update.sessionUpdate)).not.toContain("config_option_update");
        },
    );

    it("skips stale options, keeps the requested permission mode on refusal and applies later entries", async () => {
        await connect();
        const refused = vi.fn(async () => { throw new Error("Settings refused by Codex"); });
        h.setCodexResponse("thread/settings/update", refused);
        const response = await h.request("session/new", {cwd, mcpServers: [], configOptions: [
            idValue("unknown", "stale"),
            idValue("reasoning_effort", "high"), // Only available after selecting advanced.
            idValue("mode", "read-only"),
            idValue("collaboration_mode", "plan"),
            idValue("model", "advanced"),
            {configId: "fast-mode", type: "boolean", value: true},
        ]});
        expect(refused).toHaveBeenCalledTimes(2);
        expect(response.configOptions).toEqual(expect.arrayContaining([
            expect.objectContaining({[idKey]: "model", currentValue: "advanced"}),
            expect.objectContaining({[idKey]: "reasoning_effort", currentValue: "medium"}),
            expect.objectContaining({[idKey]: "mode", currentValue: "read-only"}),
            expect.objectContaining({[idKey]: "collaboration_mode", currentValue: "default"}),
            expect.objectContaining({[idKey]: "fast-mode", currentValue: "off"}),
        ]));
        expect(await prompt(sessionId)).toMatchObject({sandboxPolicy: {type: "readOnly"}, approvalPolicy: "on-request"});
    });

    it("rejects malformed and duplicate values before creating a thread", async () => {
        const {start} = await connect();
        for (const configOptions of [
            "bad", [null], [{type: "id", value: "missing-key"}], [{configId: "mode", type: "boolean", value: "yes"}],
            [idValue("unknown", "one"), idValue("unknown", "two")],
            ...(version === 2 ? [[{configId: "mode", value: "read-only"}], [{configId: "mode", type: "text", value: "read-only"}]] : []),
        ]) {
            await expect(h.request("session/new", {cwd, mcpServers: [], configOptions}))
                .rejects.toMatchObject({code: -32602});
        }
        expect(start).not.toHaveBeenCalled();
    });
});
