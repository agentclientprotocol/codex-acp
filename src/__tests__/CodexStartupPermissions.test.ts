import {describe, expect, it, onTestFinished} from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {prepareCodexStartupConfig} from "../CodexConfigOverride";
import {startCodexConnection} from "../CodexJsonRpcConnection";
import {createBaseTestFixture, removeDirectoryWithRetry} from "./acp-test-utils";

describe("Codex startup permission profiles", {timeout: 40_000}, () => {
    it("starts the app-server with CODEX_CONFIG profiles and lists them", async () => {
        const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acp-startup-permissions-"));
        onTestFinished(() => removeDirectoryWithRetry(codexHome));
        const {appServerStartupArgs} = prepareCodexStartupConfig({
            default_permissions: "team",
            permissions: {team: {extends: ":workspace"}},
        });
        const codex = startCodexConnection(undefined, {...process.env, CODEX_HOME: codexHome}, appServerStartupArgs);
        onTestFinished(() => { codex.process.kill(); });
        const fixture = createBaseTestFixture({
            connection: codex.connection,
            getExitCode: () => codex.process.exitCode,
        });

        await fixture.getCodexAcpAgent().initialize({protocolVersion: 1});
        const profiles = await fixture.getCodexAppServerClient().listPermissionProfiles({cwd: codexHome});

        expect(profiles.data.map(profile => profile.id)).toContain("team");
    });
});
