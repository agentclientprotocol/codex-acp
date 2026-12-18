import path from "node:path";
import {describe, expect, it, vi} from "vitest";
import {createCodexMockTestFixture} from "../acp-test-utils";
import type {SkillsListEntry, SkillsListParams} from "../../app-server/v2";
import {ModelId} from "../../ModelId";
import {SkillRootsGate} from "../../SkillRoots";

function skill(name: string, file: string, scope: "repo" | "user" = "repo") {
    return {name, description: name, path: file, scope, enabled: true, pluginId: null};
}

/** Answers `skills/list` like Codex: each directory also gets parent-folder and user skills. */
function mockSkillsList(fixture: ReturnType<typeof createCodexMockTestFixture>, skillsByCwd: Record<string, SkillsListEntry["skills"]>) {
    return vi.spyOn(fixture.getCodexAppServerClient(), "listSkills").mockImplementation(async (params: SkillsListParams) => ({
        data: (params.cwds ?? []).map(cwd => ({cwd, skills: skillsByCwd[cwd] ?? [], errors: []})),
    }));
}

const userSkill = skill("user-skill", "/home/user/.agents/skills/user-skill/SKILL.md", "user");

describe("Skills of the additional directories of a session", () => {
    it("lists the skills of the cwd and only the skills inside the skill roots of the additional directories", async () => {
        const fixture = createCodexMockTestFixture();
        const listSkills = mockSkillsList(fixture, {
            "/workspace": [skill("cwd-skill", "/workspace/.agents/skills/cwd-skill/SKILL.md"), userSkill],
            "/repo/view": [
                skill("view-skill", "/repo/view/.agents/skills/view-skill/SKILL.md"),
                // A turn does not get a skill of a parent folder of the additional directory.
                skill("parent-skill", "/repo/.agents/skills/parent-skill/SKILL.md"),
                userSkill,
            ],
        });

        const skills = await fixture.getCodexAcpClient().listSessionSkills({cwd: "/workspace", additionalDirectories: ["/repo/view"]});

        await expect({requests: listSkills.mock.calls.map(call => call[0]), skills})
            .toMatchFileSnapshot("data/session-skill-roots-new-session.json");
    });

    it("lists only the skills of the cwd for a session without additional directories", async () => {
        const fixture = createCodexMockTestFixture();
        const listSkills = mockSkillsList(fixture, {"/workspace": [skill("cwd-skill", "/workspace/.agents/skills/cwd-skill/SKILL.md")]});

        await fixture.getCodexAcpClient().listSessionSkills({cwd: "/workspace", additionalDirectories: []});

        expect(listSkills.mock.calls.map(call => call[0])).toEqual([{cwds: ["/workspace"]}]);
    });
});

/** A gate whose roots and sends are recorded. A send or a set waits for {@link answer} when its kind is held. */
function recordGate(held: Array<"set" | "send"> = []) {
    const log: string[] = [];
    const pending: Array<{label: string; resolve: () => void; reject: (error: Error) => void}> = [];
    const record = async (label: string, kind: "set" | "send") => {
        log.push(label);
        if (held.includes(kind)) await new Promise<void>((resolve, reject) => pending.push({label, resolve, reject}));
    };
    const gate = new SkillRootsGate(roots => record(`set ${JSON.stringify(roots)}`, "set"));
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    return {
        log,
        settle,
        start: (roots: string[], label: string) => gate.start(roots, () => record(label, "send")),
        /** Answers the held set or send with this label. */
        async answer(label: string, error?: Error) {
            await settle();
            const index = pending.findIndex(entry => entry.label === label);
            if (index < 0) throw new Error(`Nothing held for ${label}: ${JSON.stringify(log)}`);
            const [entry] = pending.splice(index, 1);
            if (error) entry!.reject(error); else entry!.resolve();
            await settle();
        },
    };
}

describe("Skill roots of turns", () => {
    it("sets the roots before a start, and only when they change", async () => {
        const {log, start} = recordGate();

        // A new app-server has no extra roots, so a session without additional directories sets none.
        await start([], "start plain");
        await start(["/a"], "start a");
        await start(["/a"], "start a");
        await start([], "start plain");

        expect(log).toEqual(["start plain", 'set ["/a"]', "start a", "start a", "set []", "start plain"]);
    });

    it("runs starts with the same roots together and other roots after them, in order of arrival", async () => {
        const {log, start, answer, settle} = recordGate(["send"]);

        const starts = [
            start(["/a"], "start a1"),
            start(["/a"], "start a2"),
            start(["/b"], "start b"),
            // Waits behind the start with other roots, although its roots are set now.
            start(["/a"], "start a3"),
        ];
        await settle();
        expect(log).toEqual(['set ["/a"]', "start a1", "start a2"]);

        await answer("start a1");
        expect(log).toHaveLength(3);
        await answer("start a2");
        expect(log.slice(3)).toEqual(['set ["/b"]', "start b"]);

        await answer("start b");
        expect(log.slice(5)).toEqual(['set ["/a"]', "start a3"]);
        await answer("start a3");
        await Promise.all(starts);
    });

    it("rejects the starts when the roots cannot be set, and sets them again for the next start", async () => {
        const {log, start, answer} = recordGate(["set"]);

        const failed = expect(start(["/a"], "start a1")).rejects.toThrow("Codex rejected the roots");
        const failedTogether = expect(start(["/a"], "start a2")).rejects.toThrow("Codex rejected the roots");
        await answer('set ["/a"]', new Error("Codex rejected the roots"));
        await failed;
        await failedTogether;

        const next = start(["/a"], "start a3");
        await answer('set ["/a"]');
        await next;
        expect(log).toEqual(['set ["/a"]', 'set ["/a"]', "start a3"]);
    });

    /** Records the app-server requests of a client. */
    function recordAppServer() {
        const fixture = createCodexMockTestFixture();
        const client = fixture.getCodexAppServerClient();
        const requests: string[] = [];
        vi.spyOn(client.connection, "sendRequest").mockImplementation((async (method: string, params: any) => {
            requests.push(method === "skills/extraRoots/set" ? `set ${JSON.stringify(params.extraRoots)}` : `${method} ${params.threadId}`);
            return method === "turn/start" ? {turn: {id: "turn-id"}} : {};
        }) as any);
        return {fixture, client, requests};
    }

    const root = path.join("/a", ".agents", "skills");

    it("sends the skill roots of a session's additional directories before its prompt turn", async () => {
        const {fixture, client, requests} = recordAppServer();
        vi.spyOn(client, "awaitTurnCompleted").mockResolvedValue({} as any);
        const prompt = (sessionId: string, additionalDirectories: string[]) => fixture.getCodexAcpClient().sendPrompt(
            {sessionId, prompt: [{type: "text", text: "hi"}]}, null, ModelId.fromString("gpt-5[medium]"), null, false,
            "/workspace", additionalDirectories);

        await prompt("a", ["/a"]);
        await prompt("plain", []);

        expect(requests).toEqual([`set ${JSON.stringify([root])}`, "turn/start a", "set []", "turn/start plain"]);
    });

    it("sets the skill roots of a session before a review that Codex starts", async () => {
        const {fixture, client, requests} = recordAppServer();
        vi.spyOn(client, "runReview").mockImplementation(async params => {
            requests.push(`review/start ${params.threadId}`);
            return {} as any;
        });

        await fixture.getCodexAcpClient().runReview({sessionId: "a", additionalDirectories: ["/a"]}, {type: "uncommittedChanges"});

        expect(requests).toEqual([`set ${JSON.stringify([root])}`, "review/start a"]);
    });
});
