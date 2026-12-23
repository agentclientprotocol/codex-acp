import {mkdir, mkdtemp, realpath, rm, symlink, unlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {describe, expect, it, onTestFinished, vi} from "vitest";
import {ResponseError} from "vscode-jsonrpc";
import {connectSession, createThread, cwd, sessionId} from "./v2-prompt-harness";

describe("session/list", () => {
    const project = {...createThread(), id: "sess-1", sessionId: "sess-1", cwd: "/repo/project", preview: "First session"};

    async function connect(version: 1 | 2 = 1) {
        const h = await connectSession(version, {openSession: false});
        onTestFinished(() => h.connection.close());
        return h;
    }

    it("filters by cwd and preserves the page cursor", async () => {
        const h = await connect();
        const list = vi.fn().mockResolvedValue({
            data: [project, {...createThread(), cwd: "/repo/other"}],
            nextCursor: "next-cursor",
        });
        h.setCodexResponse("thread/list", list);

        const response = await h.request("session/list", {cwd: project.cwd});
        expect(list).toHaveBeenCalledWith(expect.objectContaining({
            sortKey: "recency_at",
            sourceKinds: ["cli", "vscode", "appServer", "unknown"],
            useStateDbOnly: true,
        }));
        await expect(JSON.stringify(response, null, 2)).toMatchFileSnapshot("data/list-sessions.json");
    });

    it.each([1, 2] as const)("lists sessions through a symlink on ACP v%s", async version => {
        const root = await realpath(await mkdtemp(join(tmpdir(), "codex-acp-list-")));
        onTestFinished(() => rm(root, {recursive: true, force: true}));
        const workspace = join(root, "workspace");
        const alias = join(root, "alias");
        await mkdir(workspace);
        await symlink(workspace, alias, "junction");

        const h = await connect(version);
        h.setCodexResponse("thread/list", async () => ({
            data: [{...createThread(), cwd: workspace}], nextCursor: null,
        }));
        expect((await h.request("session/list", {cwd: alias})).sessions).toMatchObject([{sessionId, cwd: workspace}]);
        await unlink(alias);
        expect((await h.request("session/list", {cwd: alias})).sessions).toEqual([]);
    });

    it.each([1, 2] as const)("reports a rejected Codex cursor as invalid params on ACP v%s", async version => {
        const h = await connect(version);
        h.setCodexResponse("thread/list", async () => { throw new ResponseError(-32600, "invalid cursor: bad"); });
        await expect(h.request("session/list", {cursor: "bad"})).rejects.toMatchObject({code: -32602});
    });

    it("passes empty cursors through and preserves unrelated list errors", async () => {
        const h = await connect();
        const list = vi.fn().mockRejectedValue(new ResponseError(-32600, "invalid sort key"));
        h.setCodexResponse("thread/list", list);
        await expect(h.request("session/list", {cursor: ""})).rejects.toMatchObject({code: -32603});
        expect(list).toHaveBeenCalledWith(expect.objectContaining({cursor: ""}));
    });

    it("sends one thread/list request for an empty page", async () => {
        const h = await connect();
        const list = vi.spyOn(h.appServer, "threadList");
        expect((await h.request("session/list", {cwd: project.cwd})).sessions).toEqual([]);
        expect(list).toHaveBeenCalledTimes(1);
    });

    it("normalizes Windows cwd filters before comparing absolute paths", async () => {
        const h = await connect();
        const windows = {...project, cwd: "D:\\workspace\\sample-project\\"};
        h.setCodexResponse("thread/list", async () => ({
            data: [windows, {...createThread(), cwd: "D:\\workspace\\other-project"}], nextCursor: null,
        }));

        const response = await h.request("session/list", {cwd: "d:/workspace/sample-project"});
        expect(response.sessions).toMatchObject([{sessionId: windows.id, cwd: windows.cwd}]);
    });

    it("prefers the explicit thread name over its preview", async () => {
        const h = await connect();
        h.setCodexResponse("thread/list", async () => ({data: [{...project, name: "Saved title"}], nextCursor: null}));

        const response = await h.request("session/list", {cwd: null});
        await expect(JSON.stringify(response, null, 2) + "\n").toMatchFileSnapshot("data/list-sessions-thread-name.json");
    });

    it("includes tracked additional directories for active sessions", async () => {
        const h = await connect();
        h.setCodexResponse("thread/list", async () => ({data: [createThread()], nextCursor: null}));
        await h.request("session/new", {cwd, additionalDirectories: ["/repo/extra"], mcpServers: []});

        const response = await h.request("session/list", {});
        expect(response.sessions[0].additionalDirectories).toEqual(["/repo/extra"]);
    });
});
