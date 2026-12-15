import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const id = randomUUID();
let streams = 0;
export const expected = [
    "WORKSPACE_DENIED", "settings", "directory", "STREAM_BUSY", "utf8",
    "STREAM_TRANSPORT_UNAVAILABLE", "reuse", "STREAM_TRANSPORT_UNAVAILABLE",
];

export async function assistant(req, res, workspaceId) {
    const url = new URL(req.url, "http://127.0.0.1");
    const root = "/api/v1/workspaces/" + workspaceId + "/agent/";
    const reply = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (!url.pathname.startsWith(root)) return res.writeHead(404).end();
    const path = url.pathname.slice(root.length);
    if (req.method === "GET" && path === "settings") return reply({ enabled: true });
    if (req.method === "GET" && path === "sessions" && url.searchParams.get("q") === "私密 & 标题") {
        assert.equal(url.searchParams.get("size"), "8");
        return reply({ items: [{ id }] });
    }
    if (req.method !== "POST") return res.writeHead(404).end();
    const data = [];
    for await (const chunk of req) data.push(chunk);
    const body = JSON.parse(Buffer.concat(data).toString());
    if (path === "sessions") {
        assert.equal(body.title, "私密标题");
        return reply({ id });
    }
    assert.equal(path, "sessions/" + id + "/turns/stream");
    assert.equal(body.text, "私密问题");
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.flushHeaders();
    streams++;
    if (streams === 1) {
        const bytes = Buffer.from("event: delta\ndata: 私密回复\n\n");
        res.write(bytes.subarray(0, 20));
        setTimeout(() => res.end(bytes.subarray(20)), 100);
    }
}

export function verifyStreams() {
    assert.equal(streams, 2);
    console.log("PASS Tauri private sessions, split UTF-8 SSE, scope checks, handle reuse and pending cancellation");
}
