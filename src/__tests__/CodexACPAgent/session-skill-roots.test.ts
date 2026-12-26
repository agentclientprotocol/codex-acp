import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {pathToFileURL} from "node:url";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createCodexMockTestFixture, createTestModel} from "../acp-test-utils";
import type {SkillsListEntry, SkillsListParams} from "../../app-server/v2";

const temporaryDirectories: string[] = [];

afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, {recursive: true, force: true});
});

function temporaryDirectory(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "skill-roots-"));
    temporaryDirectories.push(directory);
    return directory;
}

function skill(name: string, file: string, scope: "repo" | "user" = "repo") {
    return {name, description: name, path: file, scope, enabled: true, pluginId: null};
}

/** Answers `skills/list` like Codex: each directory also gets parent-folder and user skills. */
function mockSkillsList(fixture: ReturnType<typeof createCodexMockTestFixture>, skillsByCwd: Record<string, SkillsListEntry["skills"]>) {
    return vi.spyOn(fixture.getCodexAppServerClient(), "listSkills").mockImplementation(async (params: SkillsListParams) => ({
        data: (params.cwds ?? []).map(cwd => ({cwd, skills: skillsByCwd[cwd] ?? [], errors: []})),
    }));
}

function writeRollout(threadId: string, meta: Record<string, unknown>): string {
    const file = path.join(temporaryDirectory(), `rollout-${threadId}.jsonl`);
    const lines = [
        {type: "session_meta", payload: {id: threadId, cwd: "/workspace", ...meta}},
        {type: "event_msg", payload: {type: "user_message", message: "hi"}},
    ];
    fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
    return file;
}

const userSkill = skill("user-skill", "/home/user/.agents/skills/user-skill/SKILL.md", "user");

describe("Skills of the skill roots of a session", () => {
    it("lists the skills of the cwd and only the skills inside the roots of a new session", async () => {
        const fixture = createCodexMockTestFixture();
        const client = fixture.getCodexAcpClient();
        vi.spyOn(fixture.getCodexAppServerClient(), "threadStart").mockResolvedValue({
            thread: {id: "thread-id", path: null} as any,
            model: "gpt-5",
            reasoningEffort: "medium",
            serviceTier: null,
        } as any);
        vi.spyOn(fixture.getCodexAppServerClient(), "listModels").mockResolvedValue({data: [createTestModel({id: "gpt-5"})], nextCursor: null});
        const listSkills = mockSkillsList(fixture, {
            "/workspace": [skill("cwd-skill", "/workspace/.agents/skills/cwd-skill/SKILL.md"), userSkill],
            "/repo/view": [
                skill("view-skill", "/repo/view/.agents/skills/view-skill/SKILL.md"),
                // A turn does not get a skill of a parent folder of the additional directory.
                skill("parent-skill", "/repo/.agents/skills/parent-skill/SKILL.md"),
                userSkill,
            ],
        });

        const session = await client.newSession({cwd: "/workspace", additionalDirectories: ["/repo/view"], mcpServers: []});
        const skills = await client.listSessionSkills({sessionId: session.sessionId, cwd: "/workspace", rolloutPath: null});

        await expect({requests: listSkills.mock.calls.map(call => call[0]), skills})
            .toMatchFileSnapshot("data/session-skill-roots-new-session.json");
    });

    it("reads the roots of a resumed thread from its rollout, whatever the directories of the session are", async () => {
        const fixture = createCodexMockTestFixture();
        const view = temporaryDirectory();
        const root = path.join(view, ".agents", "skills");
        fs.mkdirSync(root, {recursive: true});
        // Codex reports resolved paths, for example `/private/var` for `/var` on macOS.
        const resolvedView = fs.realpathSync(view);
        const rolloutPath = writeRollout("thread-id", {
            selected_capability_roots: [{id: "additional-directory-0", location: {type: "environment", environmentId: "local", path: pathToFileURL(root).href}}],
        });
        const listSkills = mockSkillsList(fixture, {
            "/workspace": [skill("cwd-skill", "/workspace/.agents/skills/cwd-skill/SKILL.md")],
            [view]: [skill("view-skill", path.join(resolvedView, ".agents", "skills", "view-skill", "SKILL.md")), userSkill],
        });

        const skills = await fixture.getCodexAcpClient().listSessionSkills({sessionId: "thread-id", cwd: "/workspace", rolloutPath});

        expect(listSkills.mock.calls.map(call => call[0])).toEqual([{cwds: ["/workspace"]}, {cwds: [view]}]);
        expect(skills.data.flatMap(entry => entry.skills.map(skill => skill.name))).toEqual(["cwd-skill", "view-skill"]);
    });

    it.each([
        ["a thread without saved roots", () => writeRollout("thread-id", {})],
        ["the rollout of another thread", () => writeRollout("other-thread-id", {
            selected_capability_roots: [{id: "r", location: {type: "environment", environmentId: "local", path: "file:///repo/view/.agents/skills"}}],
        })],
        ["a rollout that cannot be read", () => "/missing/rollout.jsonl"],
        ["a thread without a rollout", () => null],
    ])("lists only the skills of the cwd for %s", async (_name, rolloutPath) => {
        const fixture = createCodexMockTestFixture();
        const listSkills = mockSkillsList(fixture, {"/workspace": [skill("cwd-skill", "/workspace/.agents/skills/cwd-skill/SKILL.md")]});

        await fixture.getCodexAcpClient().listSessionSkills({sessionId: "thread-id", cwd: "/workspace", rolloutPath: rolloutPath()});

        expect(listSkills.mock.calls.map(call => call[0])).toEqual([{cwds: ["/workspace"]}]);
    });
});
