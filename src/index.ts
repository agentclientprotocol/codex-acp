#!/usr/bin/env node

import {startCodexConnection} from "./CodexJsonRpcConnection";
import {CodexAcpServer, type CodexProcessState} from "./CodexAcpServer";
import {createJsonStream} from "./StdUtils";
import {isCodexAuthRequest} from "./CodexAuthMethod";
import {providerStartupConfig, CodexAcpClient} from "./CodexAcpClient";
import {CodexAppServerClient} from "./CodexAppServerClient";
import packageJson from "../package.json";
import {logger} from "./Logger";
import {appServerStartup, CodexAppServerSupervisor} from "./app-server-recovery/CodexAppServerSupervisor";
import {runLoginCommand} from "./login";
import {runCodexCli} from "./CodexCli";
import {prepareCodexStartupConfig} from "./CodexConfigOverride";
import {createAcpAgentRouter} from "./AcpAgentRouter";
import type {AcpClientConnection, AcpV2Connection} from "./ACPSessionConnection";
import type {McpOverAcpToHttp} from "./McpServerConfig";
import {runSharedAppServerBridge, SHARED_BRIDGE_COMMAND, SHARED_SOCKET_ENV} from "./SharedAppServerBridge";
import {SharedSessionScope, SHARED_SESSIONS_ENV} from "./SharedSessionScope";

if (process.argv.includes("--version")) {
    console.log(`${packageJson.name} ${packageJson.version}`);
    process.exit(0);
}

const sharedSocket = process.env[SHARED_SOCKET_ENV] !== undefined;
const sharedBridge = process.argv[2] === SHARED_BRIDGE_COMMAND;
if ((sharedSocket || sharedBridge) && (process.versions["bun"] || (process.platform !== "darwin" && process.platform !== "linux"))) {
    // A standalone executable cannot use process.execPath to start its JavaScript bridge as a Node child.
    console.error("Shared Codex requires the Node.js package on macOS or Linux.");
    process.exitCode = 1;
} else if (sharedBridge) {
    runSharedAppServerBridge(process.argv[3] ?? "").catch((error: unknown) => {
        console.error("Shared Codex connection:", error instanceof Error ? error.message : "connection failed");
        process.exitCode = 1;
    });
} else if (sharedSocket && process.argv.length > 2) {
    console.error("This agent uses an existing Codex server and only supports ACP sessions.");
    process.exitCode = 1;
} else if (process.argv[2] === "login") {
    const args = process.argv.slice(3);
    runLoginCommand(args)
        .then((success) => process.exit(success ? 0 : 1))
        .catch((error) => {
            console.error("Login error:", error.message);
            process.exit(1);
        });
} else if (process.argv[2] === "cli") {
    const args = process.argv.slice(3);
    runCodexCli(process.env["CODEX_PATH"], args)
        .then((exitCode) => process.exit(exitCode))
        .catch((error) => {
            console.error("Codex CLI error:", error.message);
            process.exit(1);
        });
} else {
    startAcpServer().catch((error: unknown) => {
        console.error("Codex ACP:", error instanceof Error ? error.message : "startup failed");
        process.exitCode = 1;
    });
}

async function startAcpServer() {
    if (sharedSocket && process.env["CODEX_ACP_EXTERNAL_SANDBOX"] === "true") {
        // The IDE's inherited sandbox applies to its children, not to an independently running daemon.
        throw new Error("Shared Codex requires the daemon's own sandbox and cannot use IDE-managed external sandbox mode.");
    }
    // Load the registry before connecting. A missing scope must never expose the daemon's full history.
    const sharedSessions = sharedSocket ? await SharedSessionScope.open(process.env[SHARED_SESSIONS_ENV] ?? "") : undefined;
    const codexPath = process.env["CODEX_PATH"];
    const configString = sharedSocket ? undefined : process.env["CODEX_CONFIG"];
    const authRequestString = sharedSocket ? undefined : process.env["DEFAULT_AUTH_REQUEST"];
    const modelProvider = sharedSocket ? undefined : process.env["MODEL_PROVIDER"];
    const config = configString ? JSON.parse(configString) : undefined;
    const {sessionConfig, appServerStartupArgs} = prepareCodexStartupConfig(config);
    const parsedAuthRequest = authRequestString ? JSON.parse(authRequestString) : undefined;
    const defaultAuthRequest = parsedAuthRequest && isCodexAuthRequest(parsedAuthRequest) ? parsedAuthRequest : undefined;

    logger.log("Startup", {
        name: packageJson.name,
        version: packageJson.version,
        codexPath: codexPath,
        modelProvider: modelProvider ?? null,
        codexConfig: config ?? null,
        authRequest: authRequestString ?? null,
        defaultAuthRequest: defaultAuthRequest ?? null,
    });

    const startupState = {
        appServerStartupArgs,
        providerStartupConfig: providerStartupConfig(modelProvider ?? null, sessionConfig ?? {}, null),
    };
    const startup = appServerStartup(startupState);
    const codexProcessState: CodexProcessState = {
        // The supervisor disposes the connection itself, after the last output of the process was read.
        connection: startCodexConnection(codexPath, {...process.env, ...startup.env}, startup.args, {disposeOnExit: false}),
        codexPath,
        config: sessionConfig,
        ...startupState,
        modelProvider,
        stderr: "",
    };
    const supervisor = new CodexAppServerSupervisor(codexProcessState);
    codexProcessState.supervisor = supervisor;

    process.stdin.on("close", () => {
        // Ends the stdin of the app-server, sends SIGTERM if it is still running 2 s later, and never restarts it.
        supervisor.shutdown();
    });

    const acpJsonStream = createJsonStream(process.stdin, process.stdout);

    function createAgent(connection: AcpClientConnection | AcpV2Connection, toHttp: McpOverAcpToHttp): CodexAcpServer {
        const appServerClient = new CodexAppServerClient(codexProcessState.connection.connection, sharedSessions);
        const codexClient = new CodexAcpClient(appServerClient, sessionConfig, modelProvider, toHttp);
        return new CodexAcpServer(
            connection,
            codexClient,
            defaultAuthRequest,
            undefined,
            undefined,
            codexProcessState,
        );
    }

    createAcpAgentRouter(createAgent).connect(acpJsonStream);
}
