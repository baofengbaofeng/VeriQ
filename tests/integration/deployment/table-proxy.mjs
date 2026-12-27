// Run against two disposable loopback APIs and the cluster Nginx template with local upstreams.
// Trust only the fixture's own TLS certificate via NODE_EXTRA_CA_CERTS.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";

const { VERIQ_A: a, VERIQ_B: b, VERIQ_PROXY: proxy, VERIQ_ADMIN_PASSWORD: password } = process.env;
assert(password && new Set([a, b, proxy]).size === 3);
for (const url of [a, b, proxy]) assert.match(url, /^https?:\/\/127\.0\.0\.1:\d+$/);
const instance = randomUUID();
const limit = 64 * 1024 * 1024 + 4096;
const standard = 32 * 1024 * 1024;
const headers = { "x-veriq-instance": instance, "content-type": "application/json" };

// Expect/continue lets Nginx reject oversized bodies before the first byte of an upload is sent.
async function call(origin, method, path, body, status = 200, bytes) {
    const content = body && JSON.stringify(body);
    const size = bytes ?? (content ? Buffer.byteLength(content) : 0);
    const client = origin.startsWith("https:") ? https : http;
    const response = await new Promise((resolve, reject) => {
        const req = client.request(origin + "/api/v1/" + path, {
            method,
            signal: AbortSignal.timeout(120000),
            headers: { ...headers, ...(size && { "content-length": size, expect: "100-continue" }) },
        });
        req.on("error", reject);
        req.on("response", resolve);
        if (!size) req.end();
        else req.on("continue", () => req.end(content.padEnd(size)));
    });
    let text = "";
    for await (const chunk of response) text += chunk;
    assert.equal(response.statusCode, status, method + " " + size + " bytes via " + origin + " " + response.statusCode);
    if (size >= standard - 1) console.log(method, size, "bytes", origin === proxy ? "proxy" : "direct", status);
    if (status === 200) return JSON.parse(text);
}

const login = await call(a, "POST", "login", { email: "admin@example.test", password });
headers.authorization = "Bearer " + login.token;
const ws = await call(a, "POST", "workspaces", { requestId: randomUUID(), name: "Proxy " + randomUUID() });
const route = "workspaces/" + ws.workspaceId + "/table-queries";
const rows = Array.from({ length: 4200 }, (_, index) => ({
    id: "r" + index,
    value: { index, row: { key: "Line_" + index, values: { score: index, note: "x".repeat(8192) } } },
}));
for (const origin of [a, proxy]) {
    const kind = "DATASET_ROWS";
    const { id, revision } = await call(origin, "POST", route, { kind, rows });
    const path = route + "/" + id;
    try {
        assert.equal(revision, 1);
        rows[0].value.row.values.score++;
        const updated = await call(origin, "PUT", path, { revision, rows });
        assert.equal(updated.id, id);
        assert.equal(updated.revision, 2);
        const read = await call(b, "GET", path + "?revision=2&size=1");
        assert.equal(read.total, rows.length);
        assert.deepEqual(read.items, [rows[0]]);
    } finally {
        await call(b, "DELETE", path, null, 204);
    }
    // Whitespace separates the transport limit from the independent JSON projection limit.
    for (const bytes of [standard - 1, standard + 1, limit]) {
        const sample = [rows[0]];
        const table = await call(origin, "POST", route, { kind, rows: sample }, 200, bytes);
        const item = route + "/" + table.id;
        try {
            const updated = await call(origin, "PUT", item, { revision: 1, rows: sample }, 200, bytes);
            assert.equal(updated.revision, 2);
            await call(origin, "PUT", item, { revision: 2, rows: [] }, 413, limit + 1);
            assert.deepEqual((await call(b, "GET", item + "?revision=2")).items, sample);
        } finally {
            await call(b, "DELETE", item, null, 204);
        }
    }
    await call(origin, "POST", route, { kind, rows: [] }, 413, limit + 1);
}
for (const path of [route + "/unrelated", route + "/" + randomUUID() + "/nested", "workspaces"]) {
    await call(proxy, "PUT", path, {}, 413, standard + 1);
}
console.log("PASS TLS proxy and direct API upload limits, revisions, and cross-node readback");
