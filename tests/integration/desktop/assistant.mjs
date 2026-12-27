import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";

const id = randomUUID();
let downloads = 0;
export const rights = () => (downloads < 4 ? ["download"] : []);
let streams = 0;
let passwordAttempts = 0;
let revocations = 0;
export const expected = [
    "resource page",
    "source directory",
    "source bytes",
    "INVALID_RESPONSE",
    "CI report",
    "JUnit",
    "ARTIFACT_DOWNLOAD_DENIED",
    "ARTIFACT_CHANGED",
    "saved",
    "ARTIFACT_PATH_INVALID",
    "ARTIFACT_DOWNLOAD_DENIED",
    "device",
    "INVALID_QUERY",
    "HOST_OPERATION_UNAVAILABLE",
    "member revision",
    "report stream",
    "WORKSPACE_DENIED",
    "settings",
    "directory",
    "STREAM_BUSY",
    "utf8",
    "STREAM_TRANSPORT_UNAVAILABLE",
    "reuse",
    "other session",
    "STREAM_TRANSPORT_UNAVAILABLE",
    "all retired",
    "SIGNED_OUT",
];

export async function assistant(req, res, workspaceId) {
    const url = new URL(req.url, "http://127.0.0.1");
    const root = `/api/v1/workspaces/${workspaceId}/agent/`;
    const reply = (body) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (req.method === "DELETE" && url.pathname === `/api/v1/account/sessions/${id}`) {
        assert.equal(++revocations, 1);
        return reply({});
    }
    if (req.method === "POST" && url.pathname.startsWith("/api/v1/account/")) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (url.pathname === "/api/v1/account/sessions/revoke") {
            assert.equal(++revocations, 2);
            assert.deepEqual(body, {});
            return reply({});
        }
        assert.equal(url.pathname, "/api/v1/account/password");
        assert.deepEqual(body, { currentPassword: "probe-current-only", newPassword: "probe-new-only" });
        if (++passwordAttempts === 1) return res.writeHead(403).end(JSON.stringify({ code: "FORBIDDEN" }));
        return reply({});
    }
    const workspace = `/api/v1/workspaces/${workspaceId}`;
    if (req.method === "GET" && url.pathname === `${workspace}/resources/${id}/versions/${id}/compiled-source`) {
        const path = url.searchParams.get("path");
        if (path === null) return reply({ files: [{ path: "source/目录 A.js" }] });
        if (path === "wrong.js") return reply({ invalid: true });
        assert.equal(path, "source/目录 A.js");
        return res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("中文 🧪\r\n");
    }
    if (req.method === "GET" && url.pathname === `${workspace}/runs/${id}/ci-report`)
        return reply({ data: { gatePassed: true } });
    if (req.method === "GET" && url.pathname === `${workspace}/runs/${id}/junit`)
        return res.writeHead(200, { "content-type": "application/xml; charset=utf-8" }).end("<testsuite/>");
    if (
        url.pathname === `${workspace}/requirement-documents/${id}/original` ||
        url.pathname === `${workspace}/test-defects/${id}/attachments/${id}`
    ) {
        assert.equal(req.method, "GET");
        downloads++;
        if (downloads === 2) {
            assert.equal(url.pathname, `${workspace}/requirement-documents/${id}/original`);
            assert.equal(url.searchParams.get("attachmentId"), id);
        } else assert.equal(url.pathname, `${workspace}/test-defects/${id}/attachments/${id}`);
        const bytes = Buffer.from(downloads === 2 ? "source fixture" : "defect fixture");
        return res
            .writeHead(200, {
                "content-type": "application/octet-stream",
                "content-disposition": "attachment",
                "content-digest": `sha-256=:${createHash("sha256").update(bytes).digest("base64")}:`,
            })
            .end(downloads === 1 ? "changed" : bytes);
    }
    if (
        req.method === "GET" &&
        url.pathname === `${workspace}/resources` &&
        url.searchParams.get("q") === "A & 中"
    ) {
        assert.equal(url.searchParams.get("size"), "2");
        assert.equal(url.searchParams.get("page"), "2");
        return reply({ items: [{ id }], page: 2, size: 2, total: 3, totalPages: 2 });
    }
    if (req.method === "GET" && url.pathname === `${workspace}/devices/${id}`) {
        return reply({ runtimeId: id, name: "Linux", online: true, engineId: "probe" });
    }
    if (req.method === "DELETE" && url.pathname === `${workspace}/members/${id}`) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { expectedRevision: 2 });
        return reply({ removed: true });
    }
    if (req.method === "POST" && url.pathname === `${workspace}/runs/${id}/events/stream`) {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { projection: "header" });
        return res.writeHead(200, { "content-type": "text/event-stream" }).end("event: status\ndata: CLOSED\n\n");
    }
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
    assert.equal(path, `sessions/${id}/turns/stream`);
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
    assert.equal(downloads, 4);
    console.log(
        "PASS native attachment save, wrong scope, altered response, no overwrite and revocation during transfer",
    );
    assert.equal(streams, 2);
    assert.equal(passwordAttempts, 2);
    assert.equal(revocations, 2);
    console.log(
        "PASS Tauri single and all-session revocation, active stream closure, rejected and " +
            "successful password rotation",
    );
    console.log(
        "PASS Tauri resources, device projection, revision guard, report stream, private sessions, " +
            "split UTF-8 SSE, scope checks, handle reuse and pending cancellation",
    );
}
