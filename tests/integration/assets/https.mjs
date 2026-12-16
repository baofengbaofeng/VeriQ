// A private test CA signs only the loopback HTTPS fixture. The service must
// never follow a redirect or return fields marked sensitive by dataset policy.
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";

const root = mkdtempSync(join(tmpdir(), "veriq-https-"));
const ssl = (...args) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });
const file = (name) => readFileSync(join(root, name), "utf8");
const key = ["-newkey", "rsa:2048", "-nodes"];
let child, source;
try {
    ssl(
        "req",
        "-x509",
        "-new",
        ...key,
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
        "-subj",
        "/CN=Dataset fixture",
        "-days",
        "1",
        "-addext",
        "basicConstraints=critical,CA:TRUE",
    );
    ssl("req", "-new", ...key, "-keyout", "site.key", "-out", "site.csr", "-subj", "/CN=127.0.0.1");
    writeFileSync(
        join(root, "ext"),
        "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
    );
    ssl(
        "x509",
        "-req",
        "-in",
        "site.csr",
        "-CA",
        "ca.pem",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        "site.pem",
        "-days",
        "1",
        "-extfile",
        "ext",
    );
    const sockets = new Set();
    let reads = 0,
        quantity = 7;
    source = createServer({ key: file("site.key"), cert: file("site.pem") }, (req, res) => {
        if (req.url === "/redirect") {
            res.writeHead(302, { location: "/data" });
            return res.end();
        }
        if (req.url === "/secret") return res.end(JSON.stringify([{ key: "z", accessToken: "private-value" }]));
        sockets.add(req.socket);
        reads++;
        res.end(JSON.stringify([{ key: "z", quantity }]));
    });
    source.listen(0, "127.0.0.1");
    await once(source, "listening");
    const url = "https://127.0.0.1:" + source.address().port;
    const item = { workspace: 10000, kind: "HTTP", url: url + "/data", caPem: file("ca.pem") };
    const registry = {
        orders: item,
        separate: item,
        redirection: { ...item, url: url + "/redirect" },
        sensitive: { ...item, url: url + "/secret" },
        untrusted: { ...item, caPem: undefined },
    };
    const port = Number(process.env.TEST_HTTPS_API_PORT ?? 13559);
    const api = "http://127.0.0.1:" + port;
    const { VERIQ_ADMIN_PASSWORD: password, ...env } = process.env;
    child = spawn(process.argv[2], ["--listen", "127.0.0.1:" + port], {
        env: { ...env, VERIQ_ORIGIN: api, VERIQ_ASSET_SOURCES: JSON.stringify(registry) },
        stdio: "ignore",
    });
    for (let i = 0; i < 100; i++) {
        if (child.exitCode !== null) throw Error("API exited");
        if (
            await fetch(api + "/ready").then(
                (r) => r.ok,
                () => false,
            )
        )
            break;
        await sleep(100);
    }
    const call = async (path, data, status, token) => {
        const r = await fetch(api + "/api/v1/" + path, {
            method: "POST",
            headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) },
            body: JSON.stringify(data),
        });
        const raw = await r.text();
        assert.equal(r.status, status, path);
        assert.ok(!raw.includes("private-value") && !raw.includes("BEGIN CERTIFICATE") && !raw.includes(url));
        return JSON.parse(raw);
    };
    const login = await call("login", { email: "admin@example.test", password }, 200);
    const action = (op, data, status = 200) =>
        call("workspaces/" + login.workspaces[0].workspaceId + "/assets/" + op, data, status, login.token);
    await action("check-dataset", { source: "untrusted" }, 502);
    await action("check-dataset", { source: "redirection" }, 502);
    await action("check-dataset", { source: "sensitive" }, 400);
    await action("check-dataset", { source: "orders", caPem: item.caPem }, 400);
    assert.equal(reads, 0);
    const { sha256 } = await action("check-dataset", { source: "orders" });
    assert.equal(reads, 1);
    quantity = 8;
    const request = {
        source: "orders",
        key: "DATA_" + randomUUID().toUpperCase(),
        title: "HTTPS",
        expectedRevision: 0,
        expectedSha256: sha256,
    };
    await action("import-dataset", request, 409);
    assert.deepEqual((await action("list-versions", { q: request.key })).items, []);
    request.expectedSha256 = (await action("check-dataset", { source: "orders" })).sha256;
    assert.notEqual(request.expectedSha256, sha256);
    const { id } = await action("import-dataset", request);
    assert.equal(reads, 4);
    assert.equal(sockets.size, 1, "one TLS connection across four distinct reads");
    await action("check-dataset", { source: "separate" });
    assert.equal(sockets.size, 2, "different source alias has its own client");
    await action("check-dataset", { source: "untrusted" }, 502);
    quantity = 9;
    assert.deepEqual((await action("get-version", { id })).body.rows, [{ key: "z", quantity: 8 }]);
    console.log(
        "PASS HTTPS private CA, redirect and sensitive-field denial, source change detection and immutable snapshot",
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
