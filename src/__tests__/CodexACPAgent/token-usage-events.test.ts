import {appendFile, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {zstdCompressSync} from 'node:zlib';
import {afterEach, beforeEach, describe, expect, it, onTestFinished, vi} from 'vitest';
import type {PromptResponse} from '@agentclientprotocol/sdk/unstable';
import type {ServerNotification} from '../../app-server';
import type {TokenUsageBreakdown, TurnStatus} from '../../app-server/v2';
import type {SessionState} from '../../CodexAcpServer';
import type {QuotaMeta} from '../../QuotaMeta';
import {ACPSessionConnection} from '../../ACPSessionConnection';
import {openRollout, readRolloutRows} from '../../CodexRollout';
import {CompactionTokenUsage, recordedCalls} from '../../CompactionTokenUsage';
import {PromptTokenUsage, ThreadTokenUsage} from '../../TokenCount';
import {CodexSubagentEventRouter} from '../../subagents/CodexSubagentEventRouter';
import {ClientCapabilities} from '../../tool-calls/ClientCapabilities';
import {createTestEventHandler, setupPromptTestSession, type CodexMockTestFixture} from '../acp-test-utils';
import {
    agentMessageDelta, codexResponse, connectSession, createThread, createTurn, cwd, dump, isState, itemCompleted, itemStarted,
    sessionId as threadId, settle, turnCompleted, turnId, turnStarted as startOfTurn, userMessageItem,
} from './v2-prompt-harness';

const sessionId = 'test-session-id';
const childId = 'child-thread-id';
const first = breakdown(1000, 800, 0, 200);

function breakdown(totalTokens: number, inputTokens: number, cachedInputTokens: number, outputTokens: number, reasoningOutputTokens = 0): TokenUsageBreakdown {
    return {totalTokens, inputTokens, cachedInputTokens, cacheWriteInputTokens: 0, outputTokens, reasoningOutputTokens};
}

function usage(total: TokenUsageBreakdown, last = total): ServerNotification {
    return {
        method: 'thread/tokenUsage/updated',
        params: {threadId: sessionId, turnId: 'turn-id', tokenUsage: {total, last, modelContextWindow: 128000}},
    };
}

function reasoningStarted(threadId = sessionId): ServerNotification {
    return {
        method: 'item/started',
        params: {
            threadId, turnId: 'turn-id', startedAtMs: 0,
            item: {type: 'reasoning', id: 'reasoning-id', summary: [], content: []},
        },
    };
}

function quotaOf(response: PromptResponse): QuotaMeta {
    return response._meta?.['quota'] as QuotaMeta;
}

describe('Token usage events', () => {
    let mockFixture: CodexMockTestFixture;
    let sessionState: SessionState;

    beforeEach(() => {
        ({mockFixture, sessionState} = setupPromptTestSession({sessionId}));
    });

    async function prompt(notifications: ServerNotification[], status: TurnStatus = 'completed') {
        vi.mocked(mockFixture.getCodexAppServerClient().awaitTurnCompleted).mockImplementationOnce(async (threadId, turnId) => {
            for (const notification of notifications) mockFixture.sendServerNotification(notification);
            return {threadId, turn: createTurn(status, turnId)};
        });
        return mockFixture.getCodexAcpAgent().prompt({sessionId, prompt: [{type: 'text', text: 'test prompt'}]});
    }

    it('reports the last request as context and excludes inherited history from the prompt', async () => {
        const response = await prompt([
            reasoningStarted(),
            usage(breakdown(5000, 4000, 1000, 900, 100), breakdown(2500, 2000, 500, 450, 50)),
        ]);

        await expect(dump(response)).toMatchFileSnapshot('data/token-usage-end-turn.json');
        await expect(dump(mockFixture.getAcpConnectionEvents([])[0])).toMatchFileSnapshot('data/token-usage-session-update.json');
    });

    it('reports each context snapshot and sums all calls, including equally expensive ones', async () => {
        const response = await prompt([
            reasoningStarted(),
            usage(first),
            usage(breakdown(2000, 1600, 0, 400), first),
            usage(breakdown(3500, 2800, 500, 600, 100), breakdown(1500, 1200, 500, 200, 100)),
        ]);

        await expect(dump(response)).toMatchFileSnapshot('data/token-usage-multiple-updates.json');
        await expect(dump(mockFixture.getAcpConnectionEvents([]))).toMatchFileSnapshot('data/token-usage-session-update-multiple.json');
    });

    it('keeps the usage reported before cancellation', async () => {
        const response = await prompt([
            reasoningStarted(),
            usage(breakdown(3000, 2500, 0, 500), breakdown(1500, 1200, 0, 300)),
        ], 'interrupted');

        await expect(dump(response)).toMatchFileSnapshot('data/token-usage-cancelled.json');
    });

    it('reports no prompt usage when Codex sends none', async () => {
        const response = await prompt([reasoningStarted()]);
        await expect(dump(response)).toMatchFileSnapshot('data/token-usage-null.json');
    });

    it('uses the change in thread totals for this prompt even when Codex omits an intermediate call', async () => {
        await prompt([reasoningStarted(), usage(first)]);
        const response = await prompt([
            usage(breakdown(2500, 2000, 600, 500), breakdown(1500, 1200, 600, 300)),
            usage(breakdown(4500, 3700, 1800, 800), breakdown(1000, 900, 500, 100)),
        ]);

        expect(quotaOf(response).token_count).toMatchObject({totalTokens: 3500, inputTokens: 1100, cachedInputTokens: 1800, outputTokens: 600});
    });

    it('counts each new call once on a resumed thread with an unknown starting total', async () => {
        const second = usage(breakdown(105000, 102700, 82000, 2300), breakdown(3000, 2700, 2000, 300));
        const response = await prompt([
            reasoningStarted(),
            usage(breakdown(102000, 100000, 80000, 2000), breakdown(2000, 1800, 1500, 200)),
            second, second,
        ]);

        expect(quotaOf(response).token_count).toMatchObject({totalTokens: 5000, inputTokens: 1000, cachedInputTokens: 3500, outputTokens: 500});
    });

    const history = usage(breakdown(100000, 98000, 80000, 2000), breakdown(40000, 39000, 30000, 1000));

    it.each([
        {name: 'one call', previous: usage(first), total: breakdown(4000, 3500, 2000, 500)},
        {name: 'several calls', previous: history, total: breakdown(103000, 100700, 82000, 2300)},
    ])('ignores history of $name repeated before the first model output', async ({previous, total}) => {
        sessionState.clientCapabilities = ClientCapabilities.from({session: {tokenUsage: {}}});
        const response = await prompt([previous, reasoningStarted(), usage(total, breakdown(3000, 2700, 2000, 300))]);

        const calls = mockFixture.getAcpConnectionEvents([])
            .filter(event => event.method === 'sessionUpdate' && event.args[0].update.sessionUpdate === 'token_usage');
        expect(calls.map(event => event.args[0].update.usage.totalTokens)).toEqual([3000]);
        expect(quotaOf(response).token_count).toMatchObject({totalTokens: 3000, inputTokens: 700, cachedInputTokens: 2000});
    });

    it('counts compaction but skips the history Codex repeats before its request', async () => {
        const response = await prompt([
            {
                method: 'item/started',
                params: {threadId: sessionId, turnId: 'turn-id', startedAtMs: 0, item: {type: 'contextCompaction', id: 'compaction-id'}},
            },
            history,
            usage(breakdown(102000, 99500, 80000, 2500), breakdown(2000, 1500, 0, 500)),
        ]);

        expect(quotaOf(response).token_count?.totalTokens).toBe(2000);
    });

    it('does not reuse the previous prompt total for a command without a turn', async () => {
        await prompt([reasoningStarted(), usage(first)]);
        const response = await mockFixture.getCodexAcpAgent().prompt({sessionId, prompt: [{type: 'text', text: '/status'}]});

        expect(quotaOf(response)).toEqual({token_count: null, model_usage: []});
    });

    it('sums calls after a counter reset even if the total passes its starting value again', async () => {
        await prompt([reasoningStarted(), usage(breakdown(2000, 1600, 0, 400))]);
        const response = await prompt([
            usage(breakdown(1500, 1200, 0, 300), breakdown(500, 400, 0, 100)),
            usage(breakdown(2500, 2000, 0, 500), first),
        ]);

        expect(quotaOf(response).token_count).toMatchObject({totalTokens: 1500, inputTokens: 1200});
    });

    describe('compaction', () => {
        const compaction = {type: 'contextCompaction', id: 'compaction-id'} as const;
        const turnStarted: ServerNotification = {method: 'turn/started', params: {threadId: sessionId, turn: createTurn('inProgress', 'turn-id')}};
        const started: ServerNotification = {method: 'item/started', params: {threadId: sessionId, turnId: 'turn-id', startedAtMs: 0, item: compaction}};
        const completed: ServerNotification = {method: 'item/completed', params: {threadId: sessionId, turnId: 'turn-id', completedAtMs: 0, item: compaction}};
        const ended: ServerNotification = {method: 'turn/completed', params: {threadId: sessionId, turn: createTurn('completed', 'turn-id')}};
        const summary = breakdown(250000, 245000, 244000, 5000);
        const next = breakdown(3000, 2800, 2000, 200);
        // A record name inside the history is no record, and the row is longer than the part that the reader keeps.
        const compacted = row('compacted', {message: '', replacement_history: [{type: 'message', content: '"type":"token_usage_record"'.repeat(5000)}]});
        let directory: string;
        let path: string;

        function row(type: string, payload: object): string {
            return JSON.stringify({timestamp: '2026-01-01T00:00:00.000Z', ordinal: 1, type, payload}) + '\n';
        }

        function recorded(call: TokenUsageBreakdown) {
            return {
                input_tokens: call.inputTokens, cached_input_tokens: call.cachedInputTokens, cache_write_input_tokens: 0,
                output_tokens: call.outputTokens, reasoning_output_tokens: 0, total_tokens: call.totalTokens,
            };
        }

        function record(call: TokenUsageBreakdown, threadId = sessionId, turnId = 'turn-id'): string {
            return row('token_usage_record', {thread_id: threadId, turn_id: turnId, response_id: 'response', usage: recorded(call)});
        }

        function counted(total: TokenUsageBreakdown, last: TokenUsageBreakdown): string {
            return row('event_msg', {type: 'token_count', info: {total_token_usage: recorded(total), last_token_usage: recorded(last)}});
        }

        beforeEach(async () => {
            directory = await mkdtemp(join(tmpdir(), 'compaction-usage-'));
            path = join(directory, 'rollout.jsonl');
            await writeFile(path, record(summary, sessionId, 'earlier-turn') + compacted);
            sessionState.clientCapabilities = ClientCapabilities.from({session: {tokenUsage: {}}});
            await sessionState.compactionTokenUsage.follow({id: sessionId, path});
            sessionState.promptTokenUsage = new PromptTokenUsage();
        });
        afterEach(async () => { await rm(directory, {recursive: true, force: true}); });

        async function handle(...steps: (ServerNotification | string)[]) {
            const handler = createTestEventHandler(mockFixture.getAcpConnection(), sessionState);
            for (const step of steps) {
                if (typeof step === 'string') await appendFile(path, step);
                else await handler.handleNotification(step);
            }
            return mockFixture.getAcpConnectionEvents([])
                .filter(event => event.method === 'sessionUpdate' && event.args[0].update.sessionUpdate === 'token_usage')
                .map(event => event.args[0].update.usage.totalTokens);
        }

        it.each([
            {name: 'in order', late: false},
            {name: 'when the notifications arrive after the records', late: true},
        ])('reports the calls that Codex leaves out of its totals $name', async ({late}) => {
            const total = breakdown(4000, 3600, 2000, 400);
            // The next turn can start before the adapter handles the end of this one.
            const records = record(first) + counted(first, first) + record(summary) + compacted + counted(first, breakdown(0, 0, 0, 0))
                + record(next) + counted(total, next) + record(next) + compacted + record(summary, sessionId, 'next-turn') + compacted;
            const calls = await handle(
                ...(late ? [records] : []), turnStarted, reasoningStarted(), usage(first), started, completed,
                usage(total, next), started, completed, ...(late ? [] : [records]), ended,
            );

            expect(calls).toEqual([1000, 3000, 250000, 3000]);
            expect(sessionState.promptTokenUsage?.usage()?.totalTokens).toBe(257000);
        });

        it('does not repeat a call that Codex reported', async () => {
            const total = breakdown(251000, 245800, 244000, 5200);
            const calls = await handle(
                turnStarted, reasoningStarted(), usage(first), started, usage(total, summary), completed,
                record(first) + counted(first, first) + record(summary) + counted(total, summary) + compacted, ended,
            );

            expect(calls).toEqual([1000, 250000]);
            expect(sessionState.promptTokenUsage?.usage()?.totalTokens).toBe(251000);
        });

        it('counts an incomplete response, which Codex adds to the total only', async () => {
            const total = breakdown(4000, 3600, 2000, 400);
            const calls = await handle(
                turnStarted, reasoningStarted(), usage(first), started, usage(total, first),
                record(first) + counted(first, first) + record(next) + counted(total, first), ended,
            );

            expect(calls).toEqual([1000, 3000]);
            expect(sessionState.promptTokenUsage?.usage()?.totalTokens).toBe(4000);
        });

        it('reports a remote compaction that did not succeed', async () => {
            const calls = await handle(turnStarted, reasoningStarted(), usage(first), started, record(first) + counted(first, first) + record(summary), ended);

            expect(calls).toEqual([1000, 250000]);
        });

        it('ignores the records of another thread', async () => {
            expect(await handle(turnStarted, started, record(next, 'other-thread') + compacted, completed, ended)).toEqual([]);
        });

        it('ignores the compaction of a thread that is no subagent of the session', async () => {
            const onOther = <T extends ServerNotification>(notification: T) =>
                JSON.parse(JSON.stringify(notification).replaceAll(sessionId, 'other-thread')) as T;
            const thread = {...createThread(), id: 'other-thread', path};
            expect(await handle(
                {method: 'thread/started', params: {thread}}, record(next, 'other-thread') + compacted,
                onOther(turnStarted), onOther(started), onOther(completed), onOther(ended),
            )).toEqual([]);
        });

        it('reads the rollout only for a turn with a compaction', async () => {
            expect(await handle(turnStarted, record(next), ended)).toEqual([]);
        });

        const turnEnd = (type: string, id: string) => row('event_msg', {type, turn_id: id});

        it.each([{compactsFirst: true}, {compactsFirst: false}])('keeps two turns apart, the first one compacts: $compactsFirst', async ({compactsFirst}) => {
            const second = <T extends ServerNotification>(notification: T) =>
                JSON.parse(JSON.stringify(notification).replaceAll('"turn-id"', '"second-turn"')) as T;
            const calls = await handle(
                turnStarted, reasoningStarted(), usage(summary), ...(compactsFirst ? [started, completed] : []),
                record(summary) + turnEnd('task_complete', 'turn-id'), ended,
                second(turnStarted), second(started), second(completed),
                record(summary, sessionId, 'second-turn') + compacted + turnEnd('task_complete', 'second-turn'), second(ended),
            );

            expect(calls).toEqual([250000, 250000]);
        });

        it.each(['task_complete', 'turn_aborted'])('reads a turn up to its own %s row', async type => {
            const before = record(next, sessionId, 'earlier-turn') + turnEnd('task_complete', 'earlier-turn');
            const turn = record(summary) + compacted + turnEnd(type, 'turn-id');
            await writeFile(path, before + turn + record(first, sessionId, 'next-turn'));

            await expect(recordedCalls(path, 0, sessionId, 'turn-id'))
                .resolves.toEqual({calls: [summary], end: Buffer.byteLength(before + turn)});
        });

        it('does not read a compressed rollout', async () => {
            await rm(path);
            await writeFile(path + '.zst', zstdCompressSync(record(summary) + compacted));
            sessionState.compactionTokenUsage = new CompactionTokenUsage();
            const thread = {...createThread(), id: sessionId, path};
            expect(await handle({method: 'thread/started', params: {thread}}, turnStarted, started, completed, ended)).toEqual([]);
        });

        it('cuts a long row and gives the position after each row', async () => {
            const long = 'a'.repeat(200_000);
            await writeFile(path, `first\n${long}\nlast\n`);
            const rollout = await openRollout(path);
            onTestFinished(() => rollout.file.close());
            const rows: {row: string, end: number}[] = [];
            for await (const entry of readRolloutRows(rollout, 6)) rows.push(entry);

            expect(rows).toEqual([{row: 'a'.repeat(64 * 1024), end: 200_007}, {row: 'last', end: 200_012}]);
        });

        it('counts an incomplete first response once when the total before it is known', async () => {
            sessionState.tokenUsageByThread.set(sessionId, new ThreadTokenUsage(first));
            const total = breakdown(4000, 3600, 2000, 400);
            const calls = await handle(
                turnStarted, reasoningStarted(), usage(total, breakdown(0, 0, 0, 0)), started, completed,
                record(next) + counted(total, breakdown(0, 0, 0, 0)) + record(summary) + compacted, ended,
            );

            expect(calls).toEqual([3000, 250000]);
        });

        it('keeps a compaction that has the usage of the call before an incomplete response', async () => {
            const total = breakdown(4000, 3600, 2000, 400);
            const calls = await handle(
                turnStarted, reasoningStarted(), usage(first), started, completed, usage(total, first),
                record(first) + counted(first, first) + record(first) + compacted + record(next) + counted(total, first), ended,
            );

            expect(calls).toEqual([1000, 3000, 1000]);
        });

        it('reports the compactions of two turns that Codex wrote before the adapter handles them', async () => {
            const total = breakdown(251000, 245800, 244000, 5200);
            const second = <T extends ServerNotification>(notification: T) =>
                JSON.parse(JSON.stringify(notification).replaceAll('"turn-id"', '"second-turn"')) as T;
            const calls = await handle(
                // The second turn has a counted call with the usage of the compaction of the first turn.
                record(first) + counted(first, first) + record(summary) + compacted + turnEnd('task_complete', 'turn-id')
                    + record(summary, sessionId, 'second-turn') + counted(total, summary)
                    + record(next, sessionId, 'second-turn') + compacted + turnEnd('task_complete', 'second-turn'),
                turnStarted, reasoningStarted(), usage(first), started, completed, ended,
                second(turnStarted), usage(total, summary), second(started), second(completed), second(ended),
            );

            expect(calls).toEqual([1000, 250000, 250000, 3000]);
        });

        it.each([
            {name: 'after them', records: [first, next, next, summary], changes: [first, breakdown(6000, 5600, 4000, 400)]},
            {name: 'between them', records: [first, next, summary, next], changes: [first, breakdown(6000, 5600, 4000, 400)]},
            {name: 'that fits into the change', compaction: 1000, records: [first, breakdown(1000, 900, 0, 100), next], changes: [breakdown(4000, 3600, 2000, 400)]},
            {name: 'before two more calls', compaction: 1000, records: [first, breakdown(1000, 900, 0, 100), next, breakdown(2000, 1800, 1000, 200)], changes: [breakdown(6000, 5400, 3000, 600)]},
            {name: 'after a repeated call', records: [first, next, summary, first], changes: [breakdown(4000, 3600, 2000, 400), first]},
        ])('does not repeat calls that Codex reported as one change of the total, with a compaction $name', async ({records, changes, compaction = 250000}) => {
            let total = breakdown(0, 0, 0, 0);
            const reports = changes.map(change => {
                total = breakdown(total.totalTokens + change.totalTokens, total.inputTokens + change.inputTokens,
                    total.cachedInputTokens + change.cachedInputTokens, total.outputTokens + change.outputTokens);
                return usage(total, change);
            });
            const calls = await handle(
                turnStarted, reasoningStarted(), ...reports, started, completed, records.map(call => record(call)).join('') + compacted, ended,
            );

            expect(calls).toEqual([...changes.map(change => change.totalTokens), compaction]);
        });

        describe.each([1, 2] as const)('over ACP v%i', version => {
            it.each([{resumes: false}, {resumes: true}])('reports the call before the prompt ends, resumes: $resumes', async ({resumes}) => {
                const thread = {...createThread(), path};
                const client = await connectSession(version, {
                    v1ClientCapabilities: {session: {tokenUsage: {}}},
                    codexResponses: {
                        'thread/start': async () => ({...codexResponse('thread/start') as object, thread}),
                        'thread/resume': async () => ({
                            ...codexResponse('thread/resume') as object, thread: {...thread, status: {type: 'active', activeFlags: []}},
                        }),
                    },
                });
                onTestFinished(() => client.connection.close());
                const item = {type: 'contextCompaction', id: 'compaction-id'} as const;
                const tokenUsage = (total: TokenUsageBreakdown, last: TokenUsageBreakdown): ServerNotification => ({
                    method: 'thread/tokenUsage/updated',
                    params: {threadId, turnId, tokenUsage: {total, last, modelContextWindow: 128000}},
                });

                const response = client.sendPrompt([{type: 'text', text: 'Hello'}]);
                await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
                client.emit(startOfTurn());
                const clientId = client.turnStartParams[0]!['clientUserMessageId'] as string | undefined;
                client.emit(itemCompleted(userMessageItem(clientId ?? null)));
                client.emit(agentMessageDelta('Reply'));
                client.emit(tokenUsage(first, first));
                client.emit(itemStarted(item));
                await client.waitForNotifications();
                if (resumes) await client.request('session/resume', {sessionId: threadId, cwd, ...(version === 1 && {mcpServers: []})});
                await appendFile(path, record(first, threadId, turnId) + counted(first, first)
                    + record(summary, threadId, turnId) + compacted + record(next, threadId, turnId));
                client.emit(itemCompleted(item));
                client.emit(tokenUsage(breakdown(4000, 3600, 2000, 400), next));
                client.emit(turnCompleted());
                const result = await response;
                await client.promptRunFinished();
                await settle();

                const end = client.transcript.findIndex(version === 1 ? entry => 'promptResponse' in entry : isState('idle'));
                const reported = client.transcript.flatMap((entry, index) =>
                    'sessionUpdate' in entry && entry.sessionUpdate.sessionUpdate === 'token_usage'
                        ? [{total: (entry.sessionUpdate.usage as {totalTokens: number}).totalTokens, beforeEnd: index < end}] : []);
                expect(reported).toEqual([1000, 3000, 250000].map(total => ({total, beforeEnd: true})));
                const idle = client.transcript[end] as {sessionUpdate?: {_meta?: unknown}};
                expect(version === 1 ? result._meta : idle.sessionUpdate?._meta).toMatchObject({quota: {token_count: {totalTokens: 254000}}});
            });
        });

        it('reports nothing when the rollout is missing', async () => {
            await rm(path);
            expect(await handle(turnStarted, reasoningStarted(), usage(first), started, completed, ended)).toEqual([1000]);
        });
    });

    it.each([1, 2] as const)('takes the first report after the resume of an idle session as history over ACP v%i', async version => {
        const client = await connectSession(version, {v1ClientCapabilities: {session: {tokenUsage: {}}}});
        onTestFinished(() => client.connection.close());
        const report = (id: string, total: TokenUsageBreakdown, last: TokenUsageBreakdown): ServerNotification => ({
            method: 'thread/tokenUsage/updated', params: {threadId, turnId: id, tokenUsage: {total, last, modelContextWindow: 128000}},
        });
        client.emit(startOfTurn());
        client.emit(agentMessageDelta('Reply'));
        client.emit(report(turnId, first, first));
        client.emit(turnCompleted());
        await client.waitForNotifications();

        await client.request('session/resume', {sessionId: threadId, cwd, ...(version === 1 && {mcpServers: []})});
        // Another client used the thread in the meantime.
        client.emit(report('other-turn', breakdown(9000, 8000, 0, 1000), breakdown(3000, 2500, 0, 500)));
        await client.waitForNotifications();
        await settle();

        const calls = client.transcript.flatMap(entry =>
            'sessionUpdate' in entry && entry.sessionUpdate.sessionUpdate === 'token_usage' ? [entry.sessionUpdate.usage] : []);
        expect(calls).toEqual([expect.objectContaining({totalTokens: 1000})]);
    });

    describe('child threads', () => {
        const child = breakdown(50000, 49000, 40000, 1000);
        const childUsage: ServerNotification = {
            method: 'thread/tokenUsage/updated',
            params: {threadId: childId, turnId: 'child-turn-id', tokenUsage: {total: child, last: child, modelContextWindow: 200000}},
        };

        it('reports calls and context on the native subagent session', async () => {
            await mockFixture.getCodexAcpAgent().initialize({
                protocolVersion: 1,
                clientCapabilities: {_meta: {jetbrains: {air: {version: 1, capabilities: ['nativeSubagentSessions']}}}},
            });
            sessionState.clientCapabilities = ClientCapabilities.from({session: {tokenUsage: {}}});
            sessionState.subagents = new CodexSubagentEventRouter(
                sessionId, true, new ACPSessionConnection(mockFixture.getAcpConnection(), sessionId),
                () => {}, () => ({currentModel: null, availableModels: []}),
            );
            const response = await prompt([
                {
                    method: 'item/started',
                    params: {
                        threadId: sessionId, turnId: 'turn-id', startedAtMs: 0,
                        item: {type: 'subAgentActivity', model: null, reasoningEffort: null, id: 'activity-started',
                            kind: 'started', agentThreadId: childId, agentPath: '/root/worker'},
                    },
                },
                reasoningStarted(), usage(first), reasoningStarted(childId), childUsage,
                {method: 'turn/completed', params: {threadId: childId, turn: createTurn('completed', 'child-turn-id')}},
            ]);

            const updates = mockFixture.getAcpConnectionEvents([]).filter(event => event.method === 'sessionUpdate').map(event => event.args[0]);
            expect(updates.filter(({update}) => update.sessionUpdate === 'usage_update')).toMatchObject([
                {sessionId, update: {used: 1000, size: 128000}},
                {sessionId: childId, update: {used: 50000, size: 200000}},
            ]);
            expect(updates.filter(({update}) => update.sessionUpdate === 'token_usage')).toMatchObject([
                {sessionId, update: {usage: {totalTokens: 1000}}},
                {sessionId: childId, update: {usage: {totalTokens: 50000}}},
            ]);
            expect(sessionState.lastTokenUsage?.totalTokens).toBe(1000);
            expect(sessionState.totalTokenUsage?.totalTokens).toBe(1000);
            expect(sessionState.modelContextWindow).toBe(128000);
            expect(quotaOf(response).token_count?.totalTokens).toBe(1000);
        });

        it('ignores usage from an unrelated thread', async () => {
            const handler = createTestEventHandler(mockFixture.getAcpConnection(), sessionState);
            await handler.handleNotification(childUsage);

            expect(mockFixture.getAcpConnectionEvents([])).toEqual([]);
            expect(sessionState.lastTokenUsage).toBeNull();
        });
    });
});
