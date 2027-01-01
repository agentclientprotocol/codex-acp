import {describe, expect, it, vi} from "vitest";
import {CODEX_HOOKS_LIST_METHOD, CODEX_HOOKS_TRUST_METHOD} from "../../CodexHookTrust";
import {connectSession, cwd, sessionId} from "./v2-prompt-harness";

describe.each([1, 2] as const)("ACP v%s session paths", version => {
    it.each(["session/options", "session/new", "session/resume", "session/fork", "session/list", ...(version === 1 ? ["session/load"] : [])])(
        "rejects a relative cwd before dispatching %s", async method => {
            const h = await connectSession(version);
            try {
                const spies = [vi.spyOn(h.agent, "newSession"), vi.spyOn(h.agent, "resumeSession"),
                    vi.spyOn(h.agent, "forkSession"), vi.spyOn(h.agent, "loadSession"), vi.spyOn(h.agent, "listSessions")];
                await expect(h.request(method, {sessionId, cwd: "relative", mcpServers: []}))
                    .rejects.toMatchObject({code: -32602});
                for (const spy of spies) expect(spy).not.toHaveBeenCalled();
            } finally { h.connection.close(); }
        },
    );

    if (version === 1) {
        it.each([
            [CODEX_HOOKS_LIST_METHOD, {cwd: "relative"}],
            [CODEX_HOOKS_TRUST_METHOD, {cwd: "relative", hooks: [{key: "hook-1", currentHash: "hash-1"}]}],
        ])("rejects a relative cwd before dispatching %s", async (method, params) => {
            const h = await connectSession(version);
            try {
                const spies = [vi.spyOn(h.agent, "listHooks"), vi.spyOn(h.agent, "trustHooks")];
                await expect(h.request(method, params))
                    .rejects.toMatchObject({code: -32602, message: expect.stringContaining("cwd must be an absolute path")});
                for (const spy of spies) expect(spy).not.toHaveBeenCalled();
            } finally { h.connection.close(); }
        });
    }

    it.each(["session/options", "session/new", "session/resume", "session/fork", ...(version === 1 ? ["session/load"] : [])])(
        "rejects relative additional roots before dispatching %s", async method => {
            const h = await connectSession(version);
            try {
                await expect(h.request(method, {sessionId, cwd, mcpServers: [], additionalDirectories: ["relative"]}))
                    .rejects.toMatchObject({code: -32602});
            } finally { h.connection.close(); }
        },
    );

    it("does not interpret unknown fields as workspace settings", async () => {
        const h = await connectSession(version);
        try {
            await expect(h.request("session/list", {cwd, additionalDirectories: ["relative"]}))
                .resolves.toHaveProperty("sessions");
            await expect(h.request("session/set_config_option", {
                sessionId, configId: "mode", type: "id", value: "agent", cwd: "relative",
            })).resolves.toHaveProperty("configOptions");
        } finally { h.connection.close(); }
    });
});
