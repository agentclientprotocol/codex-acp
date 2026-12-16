import {describe, expect, it, vi} from 'vitest';
import {createTestModel} from '../acp-test-utils';
import {createMockConnections} from './test-utils';
import {CodexAcpClient, type JsonObject} from '../../CodexAcpClient';
import {CodexAppServerClient} from '../../CodexAppServerClient';

async function startSessionConfig(codexConfig: JsonObject, additionalDirectories: string[]) {
    const codexAppServerClient = new CodexAppServerClient(createMockConnections().mockCodexConnection);
    const codexAcpClient = new CodexAcpClient(codexAppServerClient, codexConfig);
    await codexAcpClient.initialize({});

    vi.spyOn(codexAppServerClient, "configRead").mockResolvedValue({config: {}, origins: {}, layers: []} as any);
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

    await codexAcpClient.newSession({cwd: "/workspace", additionalDirectories, mcpServers: []});
    return threadStartSpy.mock.calls[0]![0].config!;
}

describe('CODEX_CONFIG dotted keys in the session config', () => {
    it.each([
        {
            table: "sandbox_workspace_write",
            codexConfig: {"sandbox_workspace_write.writable_roots": ["/configured"]},
            expected: {writable_roots: ["/configured", "/workspace/extra"]},
        },
        {
            table: "features",
            codexConfig: {"features.unified_exec": true},
            expected: {unified_exec: true, cwd_relative_turn_diffs: false},
        },
        {
            table: "skills",
            codexConfig: {"skills.config": [{name: "local:review", enabled: false}]},
            expected: {config: [{name: "local:review", enabled: false}, {name: "visualize:visualize", enabled: false}]},
        },
    ])('folds a dotted $table key into the table that the adapter edits', async ({table, codexConfig, expected}) => {
        const config = await startSessionConfig(codexConfig, ["/workspace/extra"]);

        expect(Object.keys(config).filter(key => key.startsWith(`${table}.`))).toEqual([]);
        expect(config[table]).toEqual(expected);
    });
});
