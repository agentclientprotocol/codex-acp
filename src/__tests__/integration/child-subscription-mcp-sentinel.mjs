import {appendFileSync} from "node:fs";
import {spawn} from "node:child_process";

const [mode, markerPath, label] = process.argv.slice(2);
appendFileSync(markerPath, `${JSON.stringify({pid: process.pid, ppid: process.ppid, mode, label})}\n`);

if (mode === "--wrapper") {
    const child = spawn(process.execPath, [process.argv[1], "--mcp", markerPath, label], {stdio: "inherit"});
    child.once("exit", (code, signal) => process.exit(signal ? 1 : code ?? 1));
} else if (mode === "--mcp") {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => {
        input += chunk;
        while (input.includes("\n")) {
            const boundary = input.indexOf("\n");
            const line = input.slice(0, boundary);
            input = input.slice(boundary + 1);
            let message;
            try { message = JSON.parse(line); } catch { continue; }
            if (message.id === undefined) continue;
            let result;
            if (message.method === "initialize") {
                result = {protocolVersion: "2025-06-18", capabilities: {tools: {}}, serverInfo: {name: "child-subscription-sentinel", version: "1"}};
            } else if (message.method === "tools/list") {
                result = {tools: [{name: "sentinel", description: "Lifecycle fixture", inputSchema: {type: "object", properties: {}}}]};
            } else if (message.method === "tools/call") {
                result = {content: [{type: "text", text: "sentinel acknowledged"}]};
            } else if (message.method === "ping") {
                result = {};
            } else {
                process.stdout.write(`${JSON.stringify({jsonrpc: "2.0", id: message.id, error: {code: -32601, message: "Method not found"}})}\n`);
                continue;
            }
            process.stdout.write(`${JSON.stringify({jsonrpc: "2.0", id: message.id, result})}\n`);
        }
    });
} else {
    process.exitCode = 2;
}
