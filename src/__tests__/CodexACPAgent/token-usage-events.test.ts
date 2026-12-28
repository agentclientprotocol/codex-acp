import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {PromptResponse} from '@agentclientprotocol/sdk/unstable';
import type {ServerNotification} from '../../app-server';
import type {TokenUsageBreakdown, TurnStatus} from '../../app-server/v2';
import type {SessionState} from '../../CodexAcpServer';
import type {QuotaMeta} from '../../QuotaMeta';
import {ACPSessionConnection} from '../../ACPSessionConnection';
import {CodexSubagentEventRouter} from '../../subagents/CodexSubagentEventRouter';
import {ClientCapabilities} from '../../tool-calls/ClientCapabilities';
import {createTestEventHandler, setupPromptTestSession, type CodexMockTestFixture} from '../acp-test-utils';
import {createTurn, dump} from './v2-prompt-harness';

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
