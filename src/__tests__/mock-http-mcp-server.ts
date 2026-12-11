import {once} from "node:events";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";

/** An HTTP server that only speaks the initialize-based protocol. */
export async function startHttpMcpServer() {
    const methods: string[] = [];
    const server = createServer(async (req, res) => {
        if (req.method !== "POST") { res.writeHead(405).end(); return; }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const {id, method} = JSON.parse(Buffer.concat(chunks).toString());
        methods.push(method);
        if (id == null) { res.writeHead(202).end(); return; }
        const outcome = method === "initialize" ? {result: {
            protocolVersion: "2025-06-18", serverInfo: {name: "legacy", version: "1"}, capabilities: {tools: {}},
        }} : method === "tools/list" ? {result: {tools: []}} : {error: {code: -32601, message: "Method not found"}};
        res.writeHead(200, {"content-type": "application/json"}).end(JSON.stringify({jsonrpc: "2.0", id, ...outcome}));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {server, methods, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`};
}
