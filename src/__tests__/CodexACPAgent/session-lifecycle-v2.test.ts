import {afterEach, describe, expect, it, vi} from 'vitest';
import * as acp from '@agentclientprotocol/sdk/unstable';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {ResponseError} from 'vscode-jsonrpc/node';
import {createAcpAgentRouter} from '../../AcpAgentRouter';
import {AcpV2Connection} from '../../ACPSessionConnection';
import {CodexAcpServer, type SessionFailure} from '../../CodexAcpServer';
import {CodexAcpClient} from '../../CodexAcpClient';
import {CodexAppServerClient} from '../../CodexAppServerClient';
import type {PermissionProfileSummary, SkillsListParams, SkillsListResponse, Thread} from '../../app-server/v2';
import {MODE_CONFIG_ID} from '../../AgentMode';
import {FAST_MODE_CONFIG_ID} from '../../FastModeConfig';
import {createTestModel} from '../acp-test-utils';
import {createMockConnections} from './test-utils';
import {checkV2SessionUpdate, expectConformingV2SessionUpdates} from './v2-session-update-guard';

const sessionId = "thread-1";
const forkedSessionId = "fork-1";
const cwd = "/workspace";

function createThread(overrides?: Partial<Thread>): Thread {
    return {
        id: sessionId,
        sessionId,
        parentThreadId: null,
        threadSource: null,
        originator: null,
        forkedFromId: null,
        preview: "Earlier session",
        ephemeral: false,
        modelProvider: "openai",
        model: null,
        reasoningEffort: null,
        createdAt: 100,
        updatedAt: 200,
        recencyAt: null,
        status: {type: "idle"},
        path: null,
        cwd,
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
        ...overrides,
    };
}

/** Canned Codex app-server responses, keyed by method. */
function codexResponse(method: string, replayTurns: Thread["turns"] = [], thread?: Partial<Thread>): Record<string, unknown> {
    switch (method) {
        case "thread/start":
        case "thread/resume":
            return {
                thread: createThread(thread),
                model: "gpt-5",
                modelProvider: "openai",
                reasoningEffort: "medium",
                serviceTier: null,
                turnsBackwardsCursor: null,
            };
        case "thread/fork":
            return {
                thread: createThread({id: forkedSessionId, sessionId: forkedSessionId}),
                model: "gpt-5",
                modelProvider: "openai",
                reasoningEffort: "medium",
                serviceTier: null,
            };
        case "thread/read":
            // `threadReadWithHistory` reads twice for a "legacy" history-mode thread (once to
            // learn the history mode, once with `includeTurns: true`); returning the full
            // history from both is harmless since only the second response is used.
            return {thread: createThread({...thread, turns: replayTurns})};
        case "model/list":
            return {data: [createTestModel({id: "gpt-5"})], nextCursor: null};
        case "skills/list":
            return {data: []};
        case "config/read":
            return {config: {}, origins: {}, layers: []};
        case "thread/list":
            return {data: [createThread()], nextCursor: null};
        case "thread/backgroundTerminals/list":
            return {data: [], nextCursor: null};
        case "thread/goal/get":
            return {goal: null};
        default:
            return {};
    }
}

/** Methods whose requests the snapshots record; the rest is session-setup noise. */
const recordedCodexMethods = new Set([
    "thread/start",
    "thread/resume",
    "thread/fork",
    "thread/list",
    "thread/unsubscribe",
    "thread/archive",
]);

/** Connects a v2 client to the agent through the router, over a mocked Codex app-server. */
async function connectV2Client(options?: {
    replayTurns?: Thread["turns"];
    /** Makes the given Codex app-server method reject, to simulate a Codex-side failure. */
    failMethod?: {method: string; error: Error};
    listSkills?: (params: SkillsListParams) => Promise<SkillsListResponse>;
    air?: boolean;
    thread?: Partial<Thread>;
    beforeThreadRead?: () => Promise<void>;
    beforeSettingsUpdate?: () => Promise<void>;
    permissionProfiles?: PermissionProfileSummary[];
    activePermissionProfileId?: string;
    defaultPermissionProfileId?: string;
    serviceTier?: string | null;
    requirements?: Record<string, unknown>;
}) {
    const mocks = createMockConnections();
    const codexRequests: Array<{method: string, params: unknown}> = [];
    mocks.mockCodexConnection.sendRequest.mockImplementation(async (method: string, params?: unknown) => {
        if (recordedCodexMethods.has(method)) {
            codexRequests.push({method, params});
        }
        if (options?.failMethod?.method === method) {
            throw options.failMethod.error;
        }
        if (method === "skills/list" && options?.listSkills) {
            return options.listSkills(params as SkillsListParams);
        }
        if (method === "thread/read") await options?.beforeThreadRead?.();
        if (method === "thread/settings/update") await options?.beforeSettingsUpdate?.();
        if (method === "permissionProfile/list") {
            return {data: options?.permissionProfiles ?? [], nextCursor: null};
        }
        if (method === "configRequirements/read" && options?.requirements !== undefined) {
            return {requirements: options.requirements};
        }
        if (method === "config/read" && options?.defaultPermissionProfileId !== undefined) {
            return {config: {default_permissions: options.defaultPermissionProfileId}, origins: {}, layers: []};
        }
        const response = codexResponse(method, options?.replayTurns, options?.thread);
        if (options?.serviceTier !== undefined) {
            if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
                response["serviceTier"] = options.serviceTier;
            }
            if (method === "model/list") {
                response["data"] = [createTestModel({id: "gpt-5", additionalSpeedTiers: ["fast"]})];
            }
        }
        if (options?.activePermissionProfileId && ["thread/start", "thread/resume", "thread/fork"].includes(method)) {
            return {...response, activePermissionProfile: {id: options.activePermissionProfileId, extends: null}};
        }
        return response;
    });
    const codexAcpClient = new CodexAcpClient(new CodexAppServerClient(mocks.mockCodexConnection as any));
    vi.spyOn(codexAcpClient, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(codexAcpClient, "getAgentConfiguredModelProvider").mockResolvedValue("openai");
    vi.spyOn(codexAcpClient, "getAccount").mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false});
    vi.spyOn(codexAcpClient, "awaitMcpServerStartup").mockResolvedValue({ready: [], failed: [], cancelled: []});
    let agent: CodexAcpServer | null = null;
    const router = createAcpAgentRouter((connection) => {
        agent = new CodexAcpServer(connection, codexAcpClient);
        return agent;
    });
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    router.connect(acp.ndJsonStream(agentToClient.writable, clientToAgent.readable));

    const updates: acpV2.UpdateSessionNotification[] = [];
    const connection = acpV2.client({name: "test-client"})
        .onNotification(acpV2.methods.client.session.update, (ctx) => {
            checkV2SessionUpdate(ctx.params.update);
            updates.push(ctx.params);
        })
        .connect(acp.ndJsonStream(clientToAgent.writable, agentToClient.readable));
    await connection.agent.request(acpV2.methods.agent.initialize, {
        protocolVersion: 2,
        info: {name: "test-client", version: "1.0.0"},
        ...(options?.air ? {capabilities: {_meta: {jetbrains: {air: {version: 1}}}}} : {}),
    });
    return {connection, agent: () => agent!, codexRequests, updates, emit: mocks.getUnhandledNotificationHandler()!};
}

/**
 * Waits for the updates a session publishes on its own after `session/new` or `session/resume`,
 * and returns them in a stable order (they are published concurrently).
 */
async function waitForSessionUpdates(
    updates: acpV2.UpdateSessionNotification[],
    expected: Array<acpV2.SessionUpdate["sessionUpdate"]>,
) {
    await vi.waitFor(() => expect(updates.map(({update}) => update.sessionUpdate).sort()).toEqual(expected));
    return [...updates].sort((a, b) => a.update.sessionUpdate.localeCompare(b.update.sessionUpdate));
}

function dump(value: unknown): string {
    return `${JSON.stringify(value, null, 2)}\n`;
}

describe('Session lifecycle over ACP v2', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        vi.clearAllMocks();
        expectConformingV2SessionUpdates();
    });

    it('creates a session with initial commands instead of an initial command notification', async () => {
        const {connection, codexRequests, updates} = await connectV2Client();
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.new, {cwd});
        const sessionUpdates = await waitForSessionUpdates(updates, []);

        await expect(dump({response, codexRequests, updates: sessionUpdates}))
            .toMatchFileSnapshot('data/session-lifecycle-v2-new.json');
    });

    it('creates a session with v2 mcpServers', async () => {
        const {connection, codexRequests} = await connectV2Client();
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.new, {
            cwd,
            mcpServers: [
                {type: "stdio", name: "files", command: "/usr/local/bin/mcp-fs", args: ["--root", cwd]},
                {type: "http", name: "remote", url: "https://example.com/mcp"},
            ],
        });

        expect(response.sessionId).toBe(sessionId);
        await expect(dump(codexRequests)).toMatchFileSnapshot('data/session-lifecycle-v2-new-mcp-servers.json');
    });

    it.each([
        {operation: "new", replayFrom: undefined},
        {operation: "resume", replayFrom: null},
        {operation: "resume", replayFrom: {type: "start"}},
        {operation: "fork", replayFrom: undefined},
    ] as const)('restores the active profile over v2 $operation with replayFrom=$replayFrom', async ({operation, replayFrom}) => {
        const {connection} = await connectV2Client({
            permissionProfiles: [{id: "team-default", description: null, allowed: true}],
            activePermissionProfileId: "team-default",
        });
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session[operation], {
            sessionId, cwd, ...(replayFrom === undefined ? {} : {replayFrom}),
        });

        expect(response.configOptions?.find(option => option.configId === MODE_CONFIG_ID))
            .toMatchObject({type: "select", currentValue: "permission-profile:team-default"});
    });

    it('offers only the modes that managed requirements allow over v2', async () => {
        const {connection} = await connectV2Client({requirements: {allowedApprovalsReviewers: ["user"]}});
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.new, {cwd});

        await expect(dump(response.configOptions?.find(option => option.configId === MODE_CONFIG_ID)))
            .toMatchFileSnapshot('data/session-lifecycle-v2-mode-requirements.json');
    });

    describe.each([
        {operation: "new", replayFrom: undefined},
        {operation: "resume", replayFrom: null},
        {operation: "resume", replayFrom: {type: "start"}},
        {operation: "fork", replayFrom: undefined},
    ] as const)('Fast mode over v2 $operation with replayFrom=$replayFrom', ({operation, replayFrom}) => {
        it.each([
            {serviceTier: "fast", enabled: true},
            {serviceTier: "priority", enabled: true},
            {serviceTier: "flex", enabled: false},
            {serviceTier: null, enabled: false},
            {serviceTier: "unknown", enabled: false},
        ])('restores Fast mode from the app-server tier $serviceTier', async ({serviceTier, enabled}) => {
            const {connection} = await connectV2Client({serviceTier});
            closeClient = () => connection.close();

            const response = await connection.agent.request(acpV2.methods.agent.session[operation], {
                sessionId, cwd, ...(replayFrom === undefined ? {} : {replayFrom}),
            });

            await expect(dump(response.configOptions?.find(option => option.configId === FAST_MODE_CONFIG_ID)))
                .toMatchFileSnapshot(`data/session-lifecycle-v2-fast-mode-${enabled ? "on" : "off"}.json`);
        });
    });

    it.each([null, {type: "start"}] as const)(
        'preserves the profile and speed on an unprompted v2 resume with replayFrom=%s', async replayFrom => {
            const {connection} = await connectV2Client({
                serviceTier: "priority",
                permissionProfiles: [{id: "dev", description: null, allowed: true}],
                activePermissionProfileId: "dev",
                defaultPermissionProfileId: "dev",
                failMethod: {method: "thread/resume", error: new Error(`no rollout found for thread id ${sessionId}`)},
            });
            closeClient = () => connection.close();
            await connection.agent.request(acpV2.methods.agent.session.new, {cwd});

            const preview = await connection.agent.request(acpV2.methods.agent.session.options, {sessionId, cwd});
            const response = await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd, replayFrom});

            expect(response.configOptions).toEqual(preview.configOptions);
            expect(response.configOptions?.find(option => option.configId === FAST_MODE_CONFIG_ID)?.currentValue).toBe(true);
            expect(response.configOptions?.find(option => option.configId === MODE_CONFIG_ID)?.currentValue)
                .toBe("permission-profile:dev");
        },
    );

    const skills = (name: string): SkillsListResponse => ({
        data: [{
            cwd,
            errors: [],
            skills: [{
                name, description: `Run ${name}`,
                path: `${cwd}/.agents/skills/${name}/SKILL.md`,
                scope: "repo", enabled: true, pluginId: null,
            }],
        }],
    });

    it('rejects duplicate options on an AIR resume before reserving session delivery', async () => {
        const {connection, agent} = await connectV2Client({air: true});
        closeClient = () => connection.close();
        const option = {configId: "model", type: "id" as const, value: "gpt-5"};
        await expect(connection.agent.request(acpV2.methods.agent.session.resume, {
            cwd, sessionId, configOptions: [option, option],
        })).rejects.toMatchObject({code: -32602});
        expect(agent()["clientDelivery"].sessionSetupReady(sessionId)).toBeNull();
    });

    it.each([false, true])('returns skills and text inputs while preserving AIR metadata (AIR: %s)', async (air) => {
        const listSkills = vi.fn(async () => skills("deploy"));
        const {connection, updates} = await connectV2Client({air, listSkills});
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.new, {cwd});

        expect(listSkills).toHaveBeenCalledExactlyOnceWith({cwds: [cwd]});
        expect(updates).toEqual([]);
        await expect(dump(response.availableCommands))
            .toMatchFileSnapshot(`data/initial-commands-v2-${air ? "air" : "standard"}.json`);
    });

    it('does not offer the Visualize skill, whose output ACP clients cannot render', async () => {
        const listed = skills("deploy");
        listed.data[0]!.skills.push({
            ...listed.data[0]!.skills[0]!,
            name: "visualize:visualize",
            pluginId: "visualize@openai-bundled",
        });
        const {connection} = await connectV2Client({listSkills: async () => listed});
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.new, {cwd});

        const commands = response.availableCommands?.map(command => command.name);
        expect(commands).toContain("$deploy");
        expect(commands).not.toContain("$visualize:visualize");
    });

    it('loads commands for the fork cwd and publishes only subsequent changes', async () => {
        let currentSkills = skills("fork-skill");
        const listSkills = vi.fn(async () => currentSkills);
        const {connection, updates, emit} = await connectV2Client({listSkills});
        closeClient = () => connection.close();
        const forkCwd = "/fork-workspace";

        const response = await connection.agent.request(acpV2.methods.agent.session.fork, {sessionId, cwd: forkCwd});
        expect(response.availableCommands?.some(command => command.name === "$fork-skill")).toBe(true);
        expect(listSkills).toHaveBeenCalledExactlyOnceWith({cwds: [forkCwd]});

        emit({method: "skills/changed", params: {}});
        await vi.waitFor(() => expect(listSkills).toHaveBeenCalledTimes(2));
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(updates).toEqual([]);

        currentSkills = skills("new-fork-skill");
        emit({method: "skills/changed", params: {}});
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        const update = updates[0]!;
        expect(update.sessionId).toBe(forkedSessionId);
        expect(update.update).toEqual({
            sessionUpdate: "available_commands_update",
            availableCommands: response.availableCommands?.map(command =>
                command.name === "$fork-skill"
                    ? {type: "command", name: "$new-fork-skill", description: "Run new-fork-skill", input: null}
                    : command),
        });
    });

    it('keeps setup successful when skill discovery fails and can publish commands later', async () => {
        let fail = true;
        const {connection, updates, emit} = await connectV2Client({
            listSkills: async () => {
                if (fail) throw new Error("Skills unavailable");
                return skills("recovered");
            },
        });
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.new, {cwd});
        expect(response.sessionId).toBe(sessionId);
        expect(response).not.toHaveProperty("availableCommands");
        expect(updates).toEqual([]);

        fail = false;
        emit({method: "skills/changed", params: {}});
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        expect(updates[0]!.update).toMatchObject({
            sessionUpdate: "available_commands_update",
            availableCommands: expect.arrayContaining([{type: "command", name: "$recovered", description: "Run recovered", input: null}]),
        });
    });

    it('does not overwrite a newer command list when initial discovery finishes late', async () => {
        let resolveInitial!: (response: SkillsListResponse) => void;
        const initial = new Promise<SkillsListResponse>(resolve => { resolveInitial = resolve; });
        const listSkills = vi.fn()
            .mockImplementationOnce(() => initial)
            .mockResolvedValue(skills("newer"));
        const {connection, updates, emit} = await connectV2Client({listSkills});
        closeClient = () => connection.close();
        const pending = connection.agent.request(acpV2.methods.agent.session.new, {cwd});
        await vi.waitFor(() => expect(listSkills).toHaveBeenCalledTimes(1));

        emit({method: "skills/changed", params: {}});
        await vi.waitFor(() => expect(updates).toHaveLength(1));
        resolveInitial(skills("older"));
        const response = await pending;

        expect(response.availableCommands?.some(command => command.name === "$newer")).toBe(true);
        expect(response.availableCommands?.some(command => command.name === "$older")).toBe(false);
        expect(updates[0]!.update).toMatchObject({availableCommands: response.availableCommands});
    });

    it('rejects setup if the session closes during initial command discovery', async () => {
        let resolveInitial!: (response: SkillsListResponse) => void;
        const initial = new Promise<SkillsListResponse>(resolve => { resolveInitial = resolve; });
        const listSkills = vi.fn(() => initial);
        const {connection, agent, updates} = await connectV2Client({listSkills});
        closeClient = () => connection.close();
        const pending = connection.agent.request(acpV2.methods.agent.session.new, {cwd});
        const rejected = expect(pending).rejects.toMatchObject({code: -32600});
        await vi.waitFor(() => expect(listSkills).toHaveBeenCalledOnce());

        await connection.agent.request(acpV2.methods.agent.session.close, {sessionId});
        resolveInitial(skills("late"));

        await rejected;
        expect(() => agent().getSessionState(sessionId)).toThrow(`Session ${sessionId} not found`);
        expect(updates).toEqual([]);
    });

    it('lists sessions', async () => {
        const {connection, codexRequests} = await connectV2Client();
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.list, {cwd});

        await expect(dump({response, codexRequests})).toMatchFileSnapshot('data/session-lifecycle-v2-list.json');
    });

    it('closes a session', async () => {
        const {connection, agent, codexRequests} = await connectV2Client();
        closeClient = () => connection.close();
        await connection.agent.request(acpV2.methods.agent.session.new, {cwd});
        codexRequests.splice(0);

        const response = await connection.agent.request(acpV2.methods.agent.session.close, {sessionId});

        expect(() => agent().getSessionState(sessionId)).toThrow(`Session ${sessionId} not found`);
        await expect(dump({response, codexRequests})).toMatchFileSnapshot('data/session-lifecycle-v2-close.json');
    });

    it('deletes a session', async () => {
        const {connection, agent, codexRequests} = await connectV2Client();
        closeClient = () => connection.close();
        await connection.agent.request(acpV2.methods.agent.session.new, {cwd});
        codexRequests.splice(0);

        const response = await connection.agent.request(acpV2.methods.agent.session.delete, {sessionId});

        expect(() => agent().getSessionState(sessionId)).toThrow(`Session ${sessionId} not found`);
        await expect(dump({response, codexRequests})).toMatchFileSnapshot('data/session-lifecycle-v2-delete.json');
    });

    it.each([
        {replayFrom: undefined, snapshot: 'data/session-lifecycle-v2-resume.json'},
        {replayFrom: null, snapshot: 'data/session-lifecycle-v2-resume-null-replay.json'},
    ])('resumes with current session info and state when replayFrom is $replayFrom', async ({replayFrom, snapshot}) => {
        const {connection, codexRequests, updates} = await connectV2Client();
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId, cwd, ...(replayFrom === undefined ? {} : {replayFrom}),
        });
        expect(updates.at(-1)?.update).toEqual({sessionUpdate: "state_update", state: "idle", background: []});
        // Commands are in the response; current info and foreground state are notified.
        const sessionUpdates = await waitForSessionUpdates(updates, ["session_info_update", "session_info_update", "state_update"]);

        await expect(dump({response, codexRequests, updates: sessionUpdates}))
            .toMatchFileSnapshot(snapshot);
    });

    it.each([
        {name: "Current name", preview: "Old preview", title: "Current name"},
        {name: null, preview: "", title: null},
    ])('synchronizes the current title as $title rather than leaving a retained title', async ({name, preview, title}) => {
        const {connection, updates} = await connectV2Client({thread: {name, preview}});
        closeClient = () => connection.close();

        await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd});
        expect(updates[0]?.update).toEqual({
            sessionUpdate: "session_info_update",
            title,
            _meta: null,
        });
    });

    it.each([undefined, null, {type: "start" as const}])('resynchronizes metadata with replayFrom %s', async replayFrom => {
        const {connection, agent, updates} = await connectV2Client();
        closeClient = () => connection.close();
        await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd});
        const failure: SessionFailure = {id: "current-incident", revision: 1, category: "service",
            severity: "warning", title: "Retrying", actions: ["retry"]};
        agent().getSessionState(sessionId).sessionFailure = failure;
        // @ts-expect-error - exercise the shared outbound path as well as direct v2 publication
        const outbound = agent().connection as acp.AgentContext;
        await outbound.notify(acp.methods.client.session.update, {sessionId, update: {
            sessionUpdate: "session_info_update", _meta: {shared: {nested: null}, removed: true, ns: {old: true}},
        }, _meta: {sharedEvent: {literal: null}}});
        await vi.waitFor(() => expect(updates.at(-1)?._meta).toEqual({sharedEvent: {literal: null}}));
        await AcpV2Connection.of(outbound)!.client.notify("session/update", {sessionId, update: {
            sessionUpdate: "session_info_update", _meta: {direct: true, removed: null, ns: {literal: null},
                jetbrains: {air: {version: 1, sessionFailure: failure}}},
        }, _meta: {oneOff: {literal: null}}});
        await vi.waitFor(() => expect(updates.at(-1)?._meta).toEqual({oneOff: {literal: null}}));

        const start = updates.length;
        await connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId, cwd, ...(replayFrom === undefined ? {} : {replayFrom}),
        });
        const info = updates.slice(start).filter(({update}) => update.sessionUpdate === "session_info_update");
        expect(info.some(({update}) => update._meta === null)).toBe(true);
        let stored: Record<string, unknown> = {unseenByAgent: true};
        for (const {update} of info) {
            if (update._meta === null) stored = {};
            else if (update._meta && typeof update._meta === "object") {
                for (const [key, value] of Object.entries(update._meta)) {
                    if (value === null) delete stored[key];
                    else stored[key] = value;
                }
            }
        }
        // Both kinds of active resume retain current metadata despite state reinstallation.
        expect(stored).toEqual({
            codex: {threadStatus: {type: "idle"}},
            shared: {nested: null}, direct: true, ns: {literal: null},
            jetbrains: {air: {version: 1, sessionFailure: failure}},
        });
        expect(agent().getSessionState(sessionId).sessionFailure).toEqual(failure);
    });

    it('does not restore metadata from a closed session lifetime', async () => {
        const {connection, agent, updates} = await connectV2Client();
        closeClient = () => connection.close();
        await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd});
        // @ts-expect-error - publish metadata before closing this session lifetime
        const outbound = agent().connection as acp.AgentContext;
        await outbound.notify(acp.methods.client.session.update, {sessionId, update: {
            sessionUpdate: "session_info_update", _meta: {oldLifetime: true},
        }});
        await connection.agent.request(acpV2.methods.agent.session.close, {sessionId});
        updates.splice(0);
        await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd});
        const info = updates.filter(({update}) => update.sessionUpdate === "session_info_update");
        expect(info.map(({update}) => update._meta)).toEqual([null, {codex: {threadStatus: {type: "idle"}}}]);
    });

    it('rejects resume with an unknown replayFrom type', async () => {
        const {connection, agent, codexRequests} = await connectV2Client();
        closeClient = () => connection.close();

        const error = await connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: {type: "_checkpoint", checkpointId: "c-1"},
        }).then(() => null, (err) => ({code: err.code, message: err.message, data: err.data}));

        expect(codexRequests).toEqual([]);
        expect(() => agent().getSessionState(sessionId)).toThrow(`Session ${sessionId} not found`);
        await expect(dump(error)).toMatchFileSnapshot('data/session-lifecycle-v2-resume-unknown-replay.json');
    });

    it('rejects resume of a session that cannot continue on the current model provider, same as v1', async () => {
        const {connection, agent} = await connectV2Client({failMethod: {method: "thread/resume", error: new ResponseError(-32600,
            "failed to load configuration: Cannot change this thread's model provider from `wire` to `custom-gateway` on resume.")}});
        closeClient = () => connection.close();

        const error = await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd})
            .then(() => null, (err) => ({code: err.code, message: err.message, data: err.data}));

        expect(() => agent().getSessionState(sessionId)).toThrow(`Session ${sessionId} not found`);
        await expect(dump(error)).toMatchFileSnapshot('data/session-lifecycle-v2-resume-provider-mismatch.json');
    });

    /** A turn with a prompt-inserted user message, a legacy one, an agent message and a tool call. */
    const replayTurns: Thread["turns"] = [{
        id: "turn-1",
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
                clientId: "client-user-1",
                content: [{type: "text", text: "Inserted via session/prompt", text_elements: []}],
            },
            {
                type: "userMessage",
                id: "item-user-2",
                clientId: null,
                content: [{type: "text", text: "A legacy message with no clientId", text_elements: []}],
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
                type: "commandExecution",
                id: "item-cmd-1",
                pluginId: null,
                scriptPath: null,
                command: "ls",
                cwd,
                processId: null,
                source: "agent",
                status: "completed",
                commandActions: [],
                aggregatedOutput: "README.md\n",
                exitCode: 0,
                durationMs: 5,
            },
        ],
    }];

    it('replays history before answering resume with replayFrom start', async () => {
        const {connection, agent, codexRequests, updates} = await connectV2Client({replayTurns});
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId,
            cwd,
            replayFrom: {type: "start"},
        });

        // Every replayed update must have already arrived by the time the response
        // resolves; nothing should still be pending afterwards.
        const replayedUpdates = [...updates];
        expect(agent().getSessionState(sessionId)).toBeTruthy();
        expect(replayedUpdates.at(-1)?.update).toEqual({sessionUpdate: "state_update", state: "idle", background: []});

        await expect(dump({response, codexRequests, updates: replayedUpdates}))
            .toMatchFileSnapshot('data/session-lifecycle-v2-resume-start-replay.json');
    });

    it('ends an empty replay before current-state updates', async () => {
        const {connection, updates} = await connectV2Client();
        closeClient = () => connection.close();
        await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd, replayFrom: {type: "start"}});
        expect(updates[0]?.update).toEqual({sessionUpdate: "replay_complete"});
        expect(updates.filter(({update}) => update.sessionUpdate === "replay_complete")).toHaveLength(1);
        expect(updates.at(-1)?.update).toEqual({sessionUpdate: "state_update", state: "idle", background: []});
    });

    it('applies initial settings before sending replayed messages', async () => {
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const beforeSettingsUpdate = vi.fn(() => held);
        const {connection, updates} = await connectV2Client({replayTurns, beforeSettingsUpdate});
        closeClient = () => connection.close();
        const resumed = connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId, cwd, replayFrom: {type: "start"},
            configOptions: [{configId: "collaboration_mode", type: "id", value: "plan"}],
        });
        try {
            await vi.waitFor(() => expect(beforeSettingsUpdate).toHaveBeenCalledOnce());
            await connection.agent.request(acpV2.methods.agent.session.list, {});
            expect(updates).toEqual([]);
        } finally {
            release();
        }
        const response = await resumed;
        expect(response.configOptions).toContainEqual(expect.objectContaining({
            configId: "collaboration_mode", currentValue: "plan",
        }));
        expect(updates.some(({update}) => update.sessionUpdate === "agent_message_chunk")).toBe(true);
        expect(updates.some(({update}) => update.sessionUpdate === "config_option_update")).toBe(false);
    });

    it('does not activate an inactive session at replay_complete', async () => {
        const {connection, agent, updates} = await connectV2Client();
        closeClient = () => connection.close();
        let release!: () => void;
        const held = new Promise<void>(resolve => { release = resolve; });
        const server = agent() as any;
        const snapshot = server.snapshotSessionStateV2.bind(server);
        vi.spyOn(server, "snapshotSessionStateV2").mockImplementation(async () => {
            await held;
            await snapshot(sessionId);
        });
        const resumed = connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd, replayFrom: {type: "start"}});
        try {
            await vi.waitFor(() => expect(updates.some(({update}) => update.sessionUpdate === "replay_complete")).toBe(true));
            await expect(connection.agent.request(acpV2.methods.agent.session.prompt, {
                sessionId, prompt: [{type: "text", text: "Too early"}],
            })).rejects.toMatchObject({code: -32002});
        } finally { release(); await resumed; }
    });

    it('snapshots a live rename after replay rather than restoring the older history title', async () => {
        let releaseRead!: () => void;
        let readStarted!: () => void;
        const reading = new Promise<void>(resolve => { readStarted = resolve; });
        const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
        const {connection, updates, emit} = await connectV2Client({
            replayTurns,
            thread: {name: "Before replay"},
            beforeThreadRead: async () => { readStarted(); await readGate; },
        });
        closeClient = () => connection.close();

        const resumed = connection.agent.request(acpV2.methods.agent.session.resume, {
            sessionId, cwd, replayFrom: {type: "start"},
        });
        await reading;
        const renamed = emit({
            method: "thread/name/updated",
            params: {threadId: sessionId, threadName: "Renamed during replay"},
        });
        releaseRead();
        await resumed;
        await renamed;

        const info = updates.filter(({update}) => update.sessionUpdate === "session_info_update" && "title" in update);
        expect(info.at(-1)?.update).toEqual({
            sessionUpdate: "session_info_update",
            title: "Renamed during replay",
            _meta: null,
        });
        const lastHistoryIndex = updates.map(({update}) => update.sessionUpdate).lastIndexOf("agent_message_chunk");
        expect(updates.indexOf(info.at(-1)!)).toBeGreaterThan(lastHistoryIndex);
        const boundary = updates.findIndex(({update}) => update.sessionUpdate === "replay_complete");
        expect(boundary).toBeGreaterThan(lastHistoryIndex);
        expect(updates.filter(({update}) => update.sessionUpdate === "session_info_update")
            .every(info => updates.indexOf(info) > boundary)).toBe(true);
    });

    it('does not replay any history when replayFrom is absent', async () => {
        const {connection, updates} = await connectV2Client({replayTurns});
        closeClient = () => connection.close();

        await connection.agent.request(acpV2.methods.agent.session.resume, {sessionId, cwd});
        await waitForSessionUpdates(updates, ["session_info_update", "session_info_update", "state_update"]);

        expect(updates.some(({update}) => update.sessionUpdate.endsWith("_message_chunk")
            || update.sessionUpdate.endsWith("_message")
            || update.sessionUpdate === "tool_call" || update.sessionUpdate === "replay_complete")).toBe(false);
    });

    it('forks a session, dropping modes and using v2-shaped configOptions', async () => {
        const {connection, codexRequests, updates} = await connectV2Client();
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.fork, {
            sessionId,
            cwd,
            mcpServers: [],
        });

        expect("modes" in response).toBe(false);
        expect(Array.isArray(response.configOptions)).toBe(true);
        // The fork advertises its own commands in the response, without a notification.
        expect(updates.some(({update}) => update.sessionUpdate === "available_commands_update")).toBe(false);
        await expect(dump({response, codexRequests})).toMatchFileSnapshot('data/session-lifecycle-v2-fork.json');
    });

    it('installs the forked session so it is immediately usable', async () => {
        const {connection, agent} = await connectV2Client();
        closeClient = () => connection.close();

        const response = await connection.agent.request(acpV2.methods.agent.session.fork, {
            sessionId,
            cwd,
            mcpServers: [],
        });

        expect(agent().getSessionState(response.sessionId)).toBeTruthy();
    });

    it('rejects fork with an unresolved AIR fork point, same as v1', async () => {
        const {connection} = await connectV2Client();
        closeClient = () => connection.close();

        const error = await connection.agent.request(acpV2.methods.agent.session.fork, {
            sessionId,
            cwd,
            mcpServers: [],
            _meta: {jetbrains: {air: {fork: {version: 1, messageId: "missing-item"}}}},
        }).then(() => null, (err) => ({code: err.code, message: err.message}));

        await expect(dump(error)).toMatchFileSnapshot('data/session-lifecycle-v2-fork-invalid-params.json');
    });

    it('rejects fork of an unknown session with its ACP ID', async () => {
        const {connection} = await connectV2Client({
            failMethod: {method: "thread/fork", error: new Error("no rollout found for thread id unknown-source")},
        });
        closeClient = () => connection.close();

        const error = await connection.agent.request(acpV2.methods.agent.session.fork, {
            sessionId: "unknown-source",
            cwd,
            mcpServers: [],
        }).then(() => null, (err) => ({code: err.code, message: err.message, data: err.data}));

        await expect(dump(error)).toMatchFileSnapshot('data/session-lifecycle-v2-fork-unknown-session.json');
    });

    it('does not register session/load on v2', async () => {
        const {connection} = await connectV2Client();
        closeClient = () => connection.close();

        await expect(connection.agent.request("session/load", {sessionId, cwd, mcpServers: []}))
            .rejects.toMatchObject({code: -32601});
    });
});
