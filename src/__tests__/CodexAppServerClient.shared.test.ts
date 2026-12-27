import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {CodexAppServerClient} from "../CodexAppServerClient";
import {SharedSessionScope} from "../SharedSessionScope";
import type {Thread} from "../app-server/v2";
import {createMockConnections} from "./CodexACPAgent/test-utils";

const directories: string[] = [];
const OWN_ID = "00000000-0000-7000-8000-000000000001";
const OTHER_ID = "00000000-0000-7000-8000-000000000002";

afterEach(async () => {
    await Promise.all(directories.splice(0).map(path => rm(path, {force: true, recursive: true})));
});

async function newScope() {
    const directory = await mkdtemp(join(tmpdir(), "codex-sync-scope-"));
    directories.push(directory);
    return {directory, scope: await SharedSessionScope.open(directory)};
}

function clientOnSocket(scope?: SharedSessionScope) {
    const mocks = createMockConnections();
    const client = new CodexAppServerClient(mocks.mockCodexConnection, scope);
    return {...mocks, client};
}

describe.skipIf(process.platform === "win32")("shared app-server client", () => {
    it("detaches without waiting for a peer to release the thread", async () => {
        const {scope} = await newScope();
        const {client, mockCodexConnection} = clientOnSocket(scope);
        const threadId = OWN_ID;
        await scope.register({id: threadId, ephemeral: false});
        mockCodexConnection.sendRequest
            .mockResolvedValueOnce({thread: {id: threadId}})
            .mockResolvedValueOnce({status: "unsubscribed"});

        await client.threadResume({threadId, config: {thread_unload_delay_secs: 0}});
        await expect(client.threadUnsubscribe({threadId})).resolves.toEqual({status: "unsubscribed"});
        expect(mockCodexConnection.sendRequest).toHaveBeenLastCalledWith("thread/unsubscribe", {threadId});
    });

    it("keeps auth and configuration mutations off the shared daemon", async () => {
        const operations = (client: CodexAppServerClient) => [
            client.accountLogin({type: "chatgpt"}),
            client.accountLoginCancel({loginId: "login-id"}),
            client.accountLogout(),
            client.accountRead({refreshToken: true}),
            client.configBatchWrite({edits: []}),
            client.mcpServerReload(),
            client.mcpServerOauthLogin({name: "server", threadId: "thread"}),
        ];
        const shared = clientOnSocket((await newScope()).scope);
        await Promise.all(operations(shared.client).map(operation =>
            expect(operation).rejects.toThrow("cannot change the shared Codex host")));
        expect(shared.mockCodexConnection.sendRequest).not.toHaveBeenCalled();

        shared.mockCodexConnection.sendRequest.mockResolvedValue({});
        await shared.client.accountRead({refreshToken: false});
        await shared.client.configRead({includeLayers: false});
        expect(shared.mockCodexConnection.sendRequest.mock.calls).toEqual([
            ["account/read", {refreshToken: false}],
            ["config/read", {includeLayers: false}],
        ]);

        const ordinary = clientOnSocket();
        ordinary.mockCodexConnection.sendRequest.mockResolvedValue({});
        await Promise.all(operations(ordinary.client));
        expect(ordinary.mockCodexConnection.sendRequest).toHaveBeenCalledTimes(7);
    });

    it("registers new sessions, retains their scope across restart and rejects unrelated reads and writes", async () => {
        const {directory, scope} = await newScope();
        const initial = clientOnSocket(scope);
        initial.mockCodexConnection.sendRequest.mockResolvedValueOnce({thread: {id: OWN_ID, ephemeral: false}});
        await initial.client.threadStart({});

        const {client, mockCodexConnection} = clientOnSocket(await SharedSessionScope.open(directory));
        await expect(client.threadRead({threadId: OTHER_ID})).rejects.toThrow("outside the shared adapter");
        await expect(client.threadResume({threadId: OTHER_ID})).rejects.toThrow("outside the shared adapter");
        await expect(client.threadDelete({threadId: OTHER_ID})).rejects.toThrow("outside the shared adapter");
        await expect(client.threadSettingsUpdate({threadId: OWN_ID, approvalPolicy: "never"}))
            .rejects.toThrow("on the Codex host");
        expect(mockCodexConnection.sendRequest).not.toHaveBeenCalled();
        mockCodexConnection.sendRequest.mockResolvedValue({thread: {id: OWN_ID}});
        await expect(client.threadRead({threadId: OWN_ID})).resolves.toEqual({thread: {id: OWN_ID}});
        expect(mockCodexConnection.sendRequest).toHaveBeenCalledExactlyOnceWith("thread/read", {threadId: OWN_ID});
    });

    it("limits searches to enrolled IDs and rejects an unscoped daemon response", async () => {
        const {scope} = await newScope();
        const {client, mockCodexConnection} = clientOnSocket(scope);
        await expect(client.threadList({})).resolves.toMatchObject({data: [], nextCursor: null});
        expect(mockCodexConnection.sendRequest).not.toHaveBeenCalled();
        await scope.register({id: OWN_ID, ephemeral: false});
        mockCodexConnection.sendRequest.mockResolvedValueOnce({data: [{id: OTHER_ID}], nextCursor: "unscoped"});
        await expect(client.threadList({includedThreadIds: [OWN_ID, OTHER_ID]})).rejects.toThrow("honor the session scope");
        expect(mockCodexConnection.sendRequest).toHaveBeenCalledExactlyOnceWith("thread/list", {includedThreadIds: [OWN_ID]});
    });

    it("reopens nested child history only after verifying the daemon's parent links", async () => {
        const {scope} = await newScope();
        await scope.register({id: OWN_ID, ephemeral: false});
        const childId = "00000000-0000-7000-8000-000000000003";
        const grandchildId = "00000000-0000-7000-8000-000000000004";
        const {client, mockCodexConnection} = clientOnSocket(scope);
        mockCodexConnection.sendRequest
            .mockResolvedValueOnce({thread: {id: OTHER_ID, parentThreadId: null}})
            .mockResolvedValueOnce({thread: {id: childId, parentThreadId: OWN_ID}})
            .mockResolvedValueOnce({thread: {id: grandchildId, parentThreadId: childId}})
            .mockResolvedValueOnce({thread: {id: grandchildId, turns: []}});
        await expect(client.admitSharedReplayChild(OWN_ID, OTHER_ID)).rejects.toThrow("confirm the child thread");
        await expect(client.threadRead({threadId: OTHER_ID, includeTurns: true})).rejects.toThrow("outside the shared adapter");
        await client.admitSharedReplayChild(OWN_ID, childId);
        await client.admitSharedReplayChild(childId, grandchildId);
        await expect(client.threadRead({threadId: grandchildId, includeTurns: true})).resolves.toMatchObject({thread: {id: grandchildId}});
        expect(mockCodexConnection.sendRequest.mock.calls).toEqual([
            ["thread/read", {threadId: OTHER_ID, includeTurns: false}],
            ["thread/read", {threadId: childId, includeTurns: false}],
            ["thread/read", {threadId: grandchildId, includeTurns: false}],
            ["thread/read", {threadId: grandchildId, includeTurns: true}],
        ]);
    });

    it("paginates scoped lists larger than the daemon's filter limit", async () => {
        const {scope} = await newScope();
        const ids = Array.from({length: 101}, (_, index) =>
            `00000000-0000-7000-8000-${(index + 1).toString(16).padStart(12, "0")}`);
        await Promise.all(ids.map(id => scope.register({id, ephemeral: false})));
        const request = async ({includedThreadIds}: {includedThreadIds?: string[] | null}) => ({
            data: includedThreadIds!.map(id => ({id, createdAt: 1}) as Thread),
            nextCursor: null,
            backwardsCursor: null,
        });
        const first = await scope.list({limit: 100}, request);
        const second = await scope.list({limit: 100, cursor: first.nextCursor}, request);
        expect(first.data.map(thread => thread.id)).toEqual(ids.slice(1).reverse());
        expect(second.data.map(thread => thread.id)).toEqual(ids.slice(0, 1));
        expect(second.nextCursor).toBeNull();
    });
});
