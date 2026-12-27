import { certificate } from "./loopback-cert.mjs";
// A private test CA signs only the loopback HTTPS fixture. The service must
// never follow a redirect or return fields marked sensitive by dataset policy.
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { randomUUID, createHmac } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const root = mkdtempSync(join(tmpdir(), "veriq-https-"));
let child, source;
try {
    const file = certificate(root);
    const admin = process.env.VERIQ_A;
    const password = process.env.VERIQ_ADMIN_PASSWORD;
    const api = "http://127.0.0.1:" + Number(process.env.TEST_PREVIEW_API_PORT ?? 13561);
    const secret = randomUUID();
    const call = async (host, path, token, data, status = 200, method = "POST") => {
        const result = await fetch(host + "/api/v1/" + path, {
            method,
            headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
            body: JSON.stringify(data),
        });
        const body = await result.text();
        assert.ok(
            !body.includes(secret) &&
                !body.includes("Confidential") &&
                !body.includes("private-row-") &&
                !body.includes("BEGIN CERTIFICATE"),
        );
        assert.equal(
            result.status,
            status,
            path + " " + result.status + " " + (result.ok ? "" : body.slice(0, 128)),
        );
        return body ? JSON.parse(body) : null;
    };
    const { accountId, token } = await call(admin, "login", null, { email: "admin@example.test", password });
    const ws = (await call(admin, "workspaces", token, { requestId: randomUUID(), name: "HTTP " + randomUUID() }))
        .workspaceId;
    const prefix = "workspaces/" + ws + "/";
    const connection = randomUUID(),
        secretRef = "fixture_key";
    const credential = await call(
        admin,
        prefix + "credentials",
        token,
        { secretRef, allowedIdentityIds: ["dataset:" + connection], value: { key: secret } },
        201,
    );
    const sign = (query) => createHmac("sha256", secret).update(query).digest("hex");
    const sockets = new Set();
    let reads = 0;
    let lastPage = 2;
    let mode = "normal";
    source = createServer({ key: file("site.key"), cert: file("site.pem") }, (req, res) => {
        reads++;
        sockets.add(req.socket);
        const query = req.url.split("?")[1];
        if (req.url.startsWith("/redirect")) {
            res.writeHead(302, { location: "/orders" });
            return res.end();
        }
        if (
            !req.url.startsWith("/orders?") ||
            req.headers["x-signature"] !== sign(query) ||
            !(mode === "cycle"
                ? ["name=foo%20bar&name=%2B", "name=foo%20bar&name=%2B&page=repeat"].includes(query)
                : query.startsWith("name=foo%20bar&name=%2B&page="))
        ) {
            res.writeHead(401);
            return res.end();
        }
        if (mode === "stall") return;
        const number = mode === "cycle" ? reads : Number(new URLSearchParams(query).get("page"));
        res.setHeader("Content-Type", "application/json");
        res.end(
            JSON.stringify({
                more: mode === "cycle" ? "repeat" : number < lastPage,
                padding: mode === "large" ? "x".repeat(1100000) : undefined,
                items: [{ id: "private-row-" + number, label: "Confidential", token: "Confidential" }],
            }),
        );
    });
    source.listen(0, "127.0.0.1");
    await once(source, "listening");
    const registry = {
        [connection]: {
            workspaceId: ws,
            userIds: [accountId],
            origin: "https://127.0.0.1:" + source.address().port,
            address: "127.0.0.1",
            caPem: file("ca.pem"),
            routes: { "/orders": ["GET"], "/redirect": ["GET"] },
            signatureHeader: "x-signature",
            authKinds: ["HMAC_SHA256"],
            credentials: { [secretRef]: { versionId: credential.versionId, purposes: ["HMAC_SHA256"] } },
        },
    };
    const second = randomUUID();
    registry[second] = registry[connection];
    registry[randomUUID()] = { ...registry[connection], userIds: [randomUUID()] };
    registry[randomUUID()] = { ...registry[connection], workspaceId: randomUUID() };
    registry[randomUUID()] = { ...registry[connection], environmentVersionId: randomUUID() };
    const env = {
        ...process.env,
        VERIQ_ORIGIN: api,
        VERIQ_HTTP_DATASETS: JSON.stringify(registry),
    };
    delete env.VERIQ_ADMIN_PASSWORD;
    child = spawn(process.argv[2], ["--listen", new URL(api).host], { env, stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) throw Error("preview API exited");
        if (
            await fetch(api + "/ready").then(
                (r) => r.ok,
                () => false,
            )
        )
            break;
        await sleep(100);
    }
    const connections = (query, status = 200) =>
        call(api, prefix + "resources/http-connections" + query, token, undefined, status, "GET");
    const ids = [connection, second].sort();
    const items = ids.map((id) => ({ id, environmentVersionId: null }));
    assert.deepEqual(await connections(""), { items, page: 1, size: 25, total: 2, totalPages: 1 });
    assert.deepEqual((await connections("?size=1&page=2")).items, [items[1]]);
    assert.deepEqual((await connections("?size=1&page=3")).items, []);
    assert.deepEqual((await connections("?q=" + ids[1])).items, [items[1]]);
    for (const bad of ["?size=101", "?page=0", "?q=a&q=b", "?userId=" + accountId]) await connections(bad, 422);
    assert.equal(reads, 0);
    const document = {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields: { name: { type: "string", required: true, nullable: false } },
        source: {
            kind: "HTTP",
            connectionRef: connection,
            environmentVersionId: null,
            method: "GET",
            path: "/orders",
            query: [
                { name: "name", value: { parameter: "q" } },
                { name: "name", value: "+" },
            ],
            parameters: { q: "string" },
            headers: {},
            body: null,
            auth: {
                kind: "SIGNED",
                header: "X-Signature",
                algorithm: "HMAC_SHA256",
                secretRef,
                secretVersionId: credential.versionId,
                input: { op: "QUERY" },
            },
            pagination: { kind: "PAGE", parameter: "page", next: "/more", maxPages: 2 },
            mapping: { rows: "/items", key: "/id", values: { name: "/label" } },
        },
    };
    const resource = await call(
        admin,
        prefix + "resources",
        token,
        { kind: "DATASET", key: "HTTP_TEST", name: "Test", content: { kind: "DATASET", document } },
        201,
    );
    const path = prefix + "resources/" + resource.id + "/http-preview";
    const validation = path.replace(/http-preview$/, "validation-preview");
    await call(admin, validation, token, undefined, 422, "GET");
    assert.equal((await call(api, validation, token, undefined, 200, "GET")).revision, 1);
    const input = { document, arguments: { q: "foo bar" } };
    const preview = (opts, status = 200) => call(api, path, token, { ...input, ...opts }, status);
    const expected = sign("name=foo%20bar&name=%2B&page=1");
    const verify = (expected) => preview({ verifySignature: { at: "2026-04-01T00:00:00Z", expected } });
    assert.deepEqual(await verify(expected), { signatureMatches: true });
    assert.deepEqual(await verify("0".repeat(64)), { signatureMatches: false });
    const override = (change, status) =>
        preview({ document: { ...document, source: { ...document.source, ...change } } }, status);
    await override({ path: "/unregistered" }, 422);
    await override({ headers: { "X-Signature": "test" } }, 422);
    await override({ environmentVersionId: randomUUID() }, 422);
    await override({ auth: { ...document.source.auth, secretVersionId: randomUUID() } }, 422);
    const paged = (maxPages, status, kind = "PAGE") =>
        override({ pagination: { ...document.source.pagination, kind, maxPages } }, status);
    for (const count of [0, -1, 1.5]) await paged(count, 400);
    assert.equal(reads, 0);
    const { context, rowCount } = await preview({ samplePage: {} });
    assert.equal(rowCount, 2);
    assert.equal(sockets.size, 1);
    const samplePage = { id: context.id, revision: context.revision, size: 1, page: 2, q: "Name" };
    const page = await preview({ samplePage });
    assert.deepEqual(page.items, [{ id: "1", value: { fields: ["name"] } }]);
    assert.equal(page.total, 2);
    await preview({ samplePage, arguments: { q: "different" } }, 404);
    await preview({ samplePage: { ...samplePage, revision: 2 } }, 409);
    assert.equal(reads, 2);
    await override({ path: "/redirect" }, 502);
    assert.equal(reads, 3);
    await paged(1, 422);
    assert.equal(reads, 4);
    lastPage = 48;
    assert.equal((await paged(48, 200)).rowCount, 48);
    assert.equal(reads, 52);
    lastPage = 2;
    assert.equal((await paged(1001, 200)).rowCount, 2);
    assert.equal((await paged(undefined, 200)).rowCount, 2);
    mode = "cycle";
    await paged(48, 422, "CURSOR");
    assert.equal(reads, 58);
    mode = "large";
    await paged(48, 400);
    assert.equal(reads, 60);
    mode = "stall";
    await paged(48, 502);
    assert.equal(reads, 61);
    mode = "normal";
    if (process.env.VERIQ_TEST_WORKSPACE_UI === "1")
        await (
            await import("../../e2e/browser/journeys/rust-http-preview.mjs")
        ).checkHttpPreview(api, ws, resource.id);
    const beforeRevoke = reads;
    await call(
        admin,
        prefix + "credentials/" + secretRef + "/versions/" + credential.versionId + "/revoke",
        token,
        {},
    );
    await call(api, validation, token, undefined, 422, "GET");
    await preview({ samplePage }, 422);
    await preview({}, 422);
    await call(admin, prefix + "table-queries/" + context.id, token, undefined, 204, "DELETE");
    assert.equal(reads, beforeRevoke);
    console.log(
        "PASS HTTPS signature verification without I/O, pooled paging, masked samples, input binding," +
            " redirect refusal and credential revocation",
    );
} finally {
    if (child && child.exitCode === null && child.signalCode === null) {
        const done = once(child, "exit");
        child.kill("SIGTERM");
        await done;
    }
    source?.closeAllConnections();
    source?.close();
    rmSync(root, { recursive: true, force: true });
}
