import {once} from "node:events";
import {chmod, mkdir, mkdtemp, rm, symlink} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {PassThrough} from "node:stream";
import {expect, it} from "vitest";
import {WebSocketServer} from "ws";
import {runSharedAppServerBridge} from "../SharedAppServerBridge";

it("keeps the existing server alive and leaves server requests to the paired client", async () => {
    const directory = await mkdtemp(join(tmpdir(), "acp-ws-"));
    const socket = join(directory, "s");
    const rendezvous = join(directory, "rendezvous");
    const server = createServer();
    const peers = new WebSocketServer({server});
    peers.on("error", () => {});
    const input = new PassThrough();
    const output = new PassThrough();
    const incoming: unknown[] = [];
    output.on("data", (chunk: Buffer) => incoming.push(...chunk.toString().trim().split("\n").map(line => JSON.parse(line))));
    const write = (value: object) => input.write(JSON.stringify(value) + "\n");
    try {
        server.listen(socket);
        await once(server, "listening");
        await chmod(socket, 0o600);
        await symlink(socket, rendezvous);
        const connected = once(peers, "connection");
        const bridge = runSharedAppServerBridge(rendezvous, input, output);
        const [peer] = await Promise.race([connected, bridge.then(() => { throw new Error("Bridge disconnected"); })]);
        const sent: unknown[] = [];
        peer.on("message", (data: Buffer) => sent.push(JSON.parse(data.toString())));
        const init = {method: "initialize", id: 1};
        write(init);
        await expect.poll(() => sent).toEqual([init]);

        const ignored = {id: 20, method: "item/tool/call"};
        const first = {id: 21, method: "item/commandExecution/requestApproval"};
        const second = {id: 22, method: "item/commandExecution/requestApproval"};
        const resolved = {method: "serverRequest/resolved", params: {threadId: "fixture", requestId: 21}};
        const initialized = {id: 1, result: {}};
        for (const message of [ignored, first, second, resolved, initialized]) peer.send(JSON.stringify(message));
        await expect.poll(() => incoming).toEqual([resolved, initialized]);

        const next = {method: "thread/read", id: 2, params: {threadId: "fixture"}};
        write({id: 20, error: {code: -32601}});
        write({id: 21, result: {decision: "accept"}});
        write({id: 22, error: {code: -32600}});
        write(next);
        await expect.poll(() => sent).toEqual([init, next]);

        const closed = once(peer, "close");
        input.end();
        await bridge;
        await closed;
        expect(server.listening).toBe(true);
    } finally {
        input.end();
        for (const client of peers.clients) client.terminate();
        peers.close();
        server.close();
        await rm(directory, {recursive: true, force: true});
    }
});

it("fails when the selected daemon socket does not exist", async () => {
    const directory = await mkdtemp(join(tmpdir(), "acp-ws-"));
    try {
        await expect(runSharedAppServerBridge(join(directory, "missing"))).rejects.toThrow("does not exist");
    } finally {
        await rm(directory, {recursive: true, force: true});
    }
});

it.each([
    {description: "a socket with group or other permissions", socketMode: 0o660, aliasParentMode: 0o700,
        error: "not a private Unix socket"},
    {description: "an alias in a directory writable by other users without the sticky bit", socketMode: 0o600,
        aliasParentMode: 0o777, error: "not protected from replacement"},
])("rejects $description before connecting", async ({socketMode, aliasParentMode, error}) => {
    const directory = await mkdtemp(join(tmpdir(), "acp-ws-"));
    const socket = join(directory, "s");
    const aliasParent = join(directory, "alias");
    const rendezvous = join(aliasParent, "rendezvous");
    const server = createServer();
    server.on("connection", peer => peer.destroy());
    try {
        await mkdir(aliasParent);
        await chmod(aliasParent, aliasParentMode);
        server.listen(socket);
        await once(server, "listening");
        await chmod(socket, socketMode);
        await symlink(socket, rendezvous);
        await expect(runSharedAppServerBridge(rendezvous)).rejects.toThrow(error);
    } finally {
        server.close();
        await rm(directory, {recursive: true, force: true});
    }
});
