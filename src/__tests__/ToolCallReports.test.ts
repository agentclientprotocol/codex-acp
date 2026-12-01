import {describe, expect, it} from "vitest";
import {ToolCallReports} from "../ToolCallReports";

describe("v2 tool-call reports", () => {
    it("resends the MCP marker after a metadata reset on a completed call", () => {
        const reports = new ToolCallReports(true);
        reports.compareMeta = false;
        const update = {sessionUpdate: "tool_call_update", toolCallId: "mcp"} as const;
        const marker = {...update, _meta: {is_mcp_tool_call: true}};
        const completion = {...marker, status: "completed"} as const;
        expect(reports.prepare("s", completion)).toEqual(completion);
        expect(reports.prepare("s", completion)).toBeNull();
        expect(reports.prepare("s", {...update, _meta: null})).toEqual({...update, _meta: null});
        expect(reports.prepare("s", marker)).toEqual(marker);
    });

    it("keeps a call from returning to pending or changing status after its final report", () => {
        const reports = new ToolCallReports(true);
        const update = {sessionUpdate: "tool_call_update", toolCallId: "call"} as const;
        reports.prepare("s", {...update, status: "in_progress"});
        for (const status of ["pending", null] as const) {
            expect(reports.prepare("s", {...update, status})).toBeNull();
        }
        expect(reports.prepare("s", {...update, status: "completed"})).toEqual({...update, status: "completed"});
        expect(reports.prepare("s", {...update, status: "failed", title: "New title"}))
            .toEqual({...update, title: "New title"});
        expect(reports.prepare("s", {...update, sessionUpdate: "tool_call", status: "in_progress", title: "New title"})).toBeNull();
        expect(reports.unfinished("s")).toEqual([]);
    });
});

describe("ToolCallReports", () => {
    it("removes fields that did not change since the start", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {
            sessionUpdate: "tool_call",
            toolCallId: "web-1",
            kind: "search",
            title: "Web search: acp",
            status: "in_progress",
            rawInput: {query: "acp"},
            _meta: {codex: {tool: "web"}},
        });

        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "web-1",
            title: "Web search: acp",
            status: "completed",
            rawInput: {query: "acp"},
            _meta: {codex: {tool: "web"}},
        })).toEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "web-1",
            status: "completed",
        });
    });

    it("keeps every _meta key for a client that is not AIR, because ACP defines no merge for _meta", () => {
        const reports = new ToolCallReports();
        reports.compareMeta = false;
        reports.prepare("s", {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-1",
            title: "npm test",
            status: "in_progress",
            _meta: {terminal_info: {cwd: "/w", terminal_id: "cmd-1"}, codex: {tool: "exec"}},
        });

        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            title: "npm test",
            status: "completed",
            _meta: {terminal_info: {cwd: "/w", terminal_id: "cmd-1"}, codex: {tool: "exec"}},
        })).toEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            status: "completed",
            _meta: {terminal_info: {cwd: "/w", terminal_id: "cmd-1"}, codex: {tool: "exec"}},
        });
        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            _meta: {codex: {tool: "exec"}},
        })).toEqual({sessionUpdate: "tool_call_update", toolCallId: "cmd-1", _meta: {codex: {tool: "exec"}}});
    });

    it("keeps fields that changed since the start", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {
            sessionUpdate: "tool_call",
            toolCallId: "web-1",
            title: "Web search",
            status: "in_progress",
            rawInput: {query: ""},
            _meta: {codex: {tool: "web"}, other: 1},
        });

        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "web-1",
            title: "Web search: acp",
            status: "completed",
            rawInput: {query: "acp"},
            _meta: {codex: {tool: "web"}, other: 2},
        })).toEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "web-1",
            title: "Web search: acp",
            status: "completed",
            rawInput: {query: "acp"},
            _meta: {other: 2},
        });
    });

    it("drops an update that carries no change", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {
            sessionUpdate: "tool_call",
            toolCallId: "search-1",
            title: "Search",
            status: "in_progress",
            locations: [{path: "/a"}],
        });

        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "search-1",
            title: "Search",
            status: "in_progress",
            locations: [{path: "/a"}],
        })).toBeNull();
    });

    it("never compares appended output chunks", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "ls", status: "in_progress"});
        const chunk = {
            sessionUpdate: "tool_call_update" as const,
            toolCallId: "cmd-1",
            _meta: {terminal_output_delta: {data: "same\n", terminal_id: "cmd-1"}},
        };

        expect(reports.prepare("s", chunk)).toEqual(chunk);
        expect(reports.prepare("s", chunk)).toEqual(chunk);
    });

    it("sends every field of a tool call that it does not know", () => {
        const reports = new ToolCallReports();
        const update = {
            sessionUpdate: "tool_call_update" as const,
            toolCallId: "unknown",
            name: "exec_command",
            status: "completed" as const,
        };

        expect(reports.prepare("s", update)).toEqual(update);
    });

    it("keeps only the small fields of a finished tool call and separates sessions", () => {
        const reports = new ToolCallReports();
        const start = {
            sessionUpdate: "tool_call" as const,
            toolCallId: "t",
            title: "A",
            status: "in_progress" as const,
            rawInput: {command: "ls"},
        };
        reports.prepare("s", start);
        reports.prepare("s", {sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed"});

        expect(reports.prepare("s", {sessionUpdate: "tool_call_update", toolCallId: "t", title: "A"})).toBeNull();
        const input = {sessionUpdate: "tool_call_update" as const, toolCallId: "t", rawInput: {command: "ls"}};
        expect(reports.prepare("s", input)).toEqual(input);
        reports.prepare("s", start);
        const repeated = {sessionUpdate: "tool_call_update" as const, toolCallId: "t", title: "A"};
        expect(reports.prepare("other", repeated)).toEqual(repeated);
    });
});

describe("ToolCallReports turn end", () => {
    it("forgets open tool calls of the ended session only", () => {
        const reports = new ToolCallReports();
        const start = (sessionId: string) => reports.prepare(sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Run",
            status: "in_progress",
        });
        const repeat = (sessionId: string) => reports.prepare(sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-1",
            title: "Run",
        });
        start("ended");
        start("other");

        reports.releaseOpen("ended");

        expect(repeat("ended")).toEqual({sessionUpdate: "tool_call_update", toolCallId: "tool-1", title: "Run"});
        expect(repeat("other")).toBeNull();
    });
});

describe("ToolCallReports sent reports", () => {
    const start = {sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Run", status: "in_progress"} as const;
    const finish = {sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed"} as const;

    it("resolves a waiter when the report of the tool call is sent on its session", async () => {
        const reports = new ToolCallReports();
        const waiting = reports.whenSent("s", "tool-1", AbortSignal.timeout(1000));
        reports.sent("other", start);
        reports.sent("s", {...start, toolCallId: "tool-2"});
        await expect(Promise.race([waiting, Promise.resolve("waiting")])).resolves.toBe("waiting");

        reports.sent("s", start);

        await expect(waiting).resolves.toBe(true);
        await expect(reports.whenSent("s", "tool-1", AbortSignal.abort())).resolves.toBe(true);
    });

    it.each([
        ["never sent", (_reports: ToolCallReports) => {}],
        ["finished", (reports: ToolCallReports) => { reports.sent("s", start); reports.sent("s", finish); }],
        ["released at the turn end", (reports: ToolCallReports) => { reports.sent("s", start); reports.releaseOpen("s"); }],
    ])("resolves false at the abort for a tool call that was %s", async (_name, arrange) => {
        const reports = new ToolCallReports();
        arrange(reports);
        const abort = new AbortController();
        const waiting = reports.whenSent("s", "tool-1", abort.signal);
        abort.abort();
        await expect(waiting).resolves.toBe(false);
    });
});

describe("ToolCallReports late output", () => {
    it("drops output chunks that arrive after the tool call finished", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "ls", status: "in_progress"});
        reports.prepare("s", {sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "completed"});

        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            _meta: {terminal_output_delta: {data: "late\n", terminal_id: "cmd-1"}},
        })).toBeNull();
        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            _meta: {mcp_output_delta: {data: "late"}},
        })).toBeNull();
    });

    it("keeps the output of a completion report after a start with the final status, without the status", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "ls", status: "completed"});
        const output = {terminal_output_delta: {data: "a.txt\n", terminal_id: "cmd-1"}};

        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            status: "completed",
            _meta: output,
        })).toEqual({sessionUpdate: "tool_call_update", toolCallId: "cmd-1", _meta: output});
    });

    it("keeps the large fields of a repeated report after a start with the final status, and drops the small ones", () => {
        const reports = new ToolCallReports();
        const start = {
            sessionUpdate: "tool_call" as const,
            toolCallId: "cmd-1",
            title: "ls",
            kind: "execute" as const,
            status: "completed" as const,
            rawInput: {command: "ls"},
            rawOutput: {stdout: "a.txt\n"},
            content: [{type: "content" as const, content: {type: "text" as const, text: "a.txt"}}],
            _meta: {codex: {tool: "exec"}},
        };
        expect(reports.prepare("s", start)).toEqual(start);

        expect(reports.prepare("s", {...start, sessionUpdate: "tool_call_update"})).toEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-1",
            rawInput: {command: "ls"},
            rawOutput: {stdout: "a.txt\n"},
            content: [{type: "content", content: {type: "text", text: "a.txt"}}],
            _meta: {codex: {tool: "exec"}},
        });
    });

    it("accepts output again when the tool call id starts a new tool call", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "ls", status: "completed"});
        reports.prepare("s", {sessionUpdate: "tool_call", toolCallId: "cmd-1", title: "ls", status: "in_progress"});
        const chunk = {
            sessionUpdate: "tool_call_update" as const,
            toolCallId: "cmd-1",
            _meta: {terminal_output_delta: {data: "new\n", terminal_id: "cmd-1"}},
        };

        expect(reports.prepare("s", chunk)).toEqual(chunk);
    });
});

describe("ToolCallReports large fields", () => {
    const diff = (newText: string) => [{type: "diff" as const, path: "/w/a.ts", oldText: null, newText}];
    const start = (newText: string) => ({
        sessionUpdate: "tool_call" as const,
        toolCallId: "patch-1",
        title: "Edit a.ts",
        kind: "edit" as const,
        status: "in_progress" as const,
        content: diff(newText),
        _meta: {codex: {changes: [{path: "/w/a.ts", diff: newText}]}},
    });

    it("drops large content that did not change, and keeps a change that keeps the length", () => {
        const text = "line\n".repeat(200_000);
        const changed = `${text.slice(0, 500_000)}LINE\n${text.slice(500_005)}`;
        // A separate string with the same text, as a parsed app-server message would hold.
        const copy = Buffer.from(text).toString("utf8");
        expect(changed.length).toBe(text.length);
        const reports = new ToolCallReports();
        reports.prepare("s", start(text));

        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "patch-1",
            content: diff(copy),
            _meta: {codex: {changes: [{path: "/w/a.ts", diff: copy}]}},
        })).toBeNull();
        expect(reports.prepare("s", {
            sessionUpdate: "tool_call_update",
            toolCallId: "patch-1",
            status: "completed",
            content: diff(changed),
            _meta: {codex: {changes: [{path: "/w/a.ts", diff: changed}]}},
        })).toEqual({
            sessionUpdate: "tool_call_update",
            toolCallId: "patch-1",
            status: "completed",
            content: diff(changed),
            _meta: {codex: {changes: [{path: "/w/a.ts", diff: changed}]}},
        });
    });

    it("sends content that changed in place after the earlier report", () => {
        const reports = new ToolCallReports();
        const update = start("a");
        reports.prepare("s", update);
        update.content[0]!.newText = "b";

        expect(reports.prepare("s", {sessionUpdate: "tool_call_update", toolCallId: "patch-1", content: update.content}))
            .toEqual({sessionUpdate: "tool_call_update", toolCallId: "patch-1", content: diff("b")});
    });

    it("sends input whose keys changed order, because its serialized text changed", () => {
        const reports = new ToolCallReports();
        reports.prepare("s", {sessionUpdate: "tool_call", toolCallId: "t", title: "A", rawInput: {a: 1, b: 2}});

        expect(reports.prepare("s", {sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: {b: 2, a: 1}}))
            .toEqual({sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: {b: 2, a: 1}});
        expect(reports.prepare("s", {sessionUpdate: "tool_call_update", toolCallId: "t", rawInput: {b: 2, a: 1, c: undefined}}))
            .toBeNull();
    });
});
