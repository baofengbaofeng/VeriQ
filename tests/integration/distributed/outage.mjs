// F17 and part of F19. Use a dedicated API and loopback test services only.
// The TCP gates interrupt only this child. They never stop MySQL or the object store.
import { resolve } from "node:path";
import { createServer, createConnection } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
const env = process.env;
const loop = "127.0.0.1";
async function gate(port) {
    const sockets = new Set();
    let blocked = false;
    const s = createServer((client) => {
        if (blocked) {
            client.destroy();
            return;
        }
        const peer = createConnection(port, loop);
        for (const sock of [client, peer]) {
            sockets.add(sock);
            sock.on("error", () => sock.destroy());
            sock.on("close", () => {
                sockets.delete(sock);
                client.destroy();
                peer.destroy();
            });
        }
        client.pipe(peer).pipe(client);
    });
    s.listen(0, loop);
    await once(s, "listening");
    return {
        port: s.address().port,
        disconnect() {
            blocked = true;
            for (const socket of sockets) socket.destroy();
        },
        restore() {
            blocked = false;
        },
        stop() {
            this.disconnect();
            s.close();
        },
    };
}
const db = new URL(env.VERIQ_DATABASE_URL);
const s3 = env.VERIQ_S3_BUCKET ? new URL(env.AWS_ENDPOINT) : null;
assert.equal(db.protocol, "mysql:");
assert.equal(db.hostname, loop);
assert.match(db.pathname, /^\/veriq_[a-z0-9_]*test$/);
assert.ok(env.VERIQ_ADMIN_PASSWORD);
if (s3) {
    assert.equal(s3.protocol, "http:");
    assert.equal(s3.hostname, loop);
}
const port = Number(env.TEST_PORT_OUTAGE ?? 13200);
assert.ok(Number.isInteger(port) && port > 1024 && port <= 65535);
const reservation = createServer();
reservation.listen(port, loop);
await once(reservation, "listening");
const api = "http://127.0.0.1:" + port;
const mysql = await gate(Number(db.port || 3306));
const bucket = s3 ? await gate(Number(s3.port || 80)) : null;
db.port = mysql.port;
if (s3) s3.port = bucket.port;
const binary = resolve(env.CARGO_TARGET_DIR ?? "target", "debug", "veriq-server");
const childEnv = { ...env, VERIQ_DATABASE_URL: db.href, VERIQ_ORIGIN: api };
delete childEnv.VERIQ_ADMIN_PASSWORD;
if (s3) childEnv.AWS_ENDPOINT = s3.origin;
await new Promise((done) => reservation.close(done));
const app = spawn(binary, ["--listen", "127.0.0.1:" + port], { env: childEnv, stdio: ["ignore", "ignore", "inherit"] });
const exit = once(app, "exit");
const request = (path, headers = {}, body) =>
    fetch(api + path, {
        headers,
        body,
        method: body ? "POST" : "GET",
        signal: AbortSignal.timeout(10000),
        redirect: "error",
    });
try {
    for (let i = 0; i < 30; i++) {
        if (
            await request("/ready")
                .then((r) => r.ok)
                .catch(() => false)
        )
            break;
        await sleep(250);
    }
    assert.equal(app.exitCode, null, "outage fixture could not bind its test port");
    assert.equal((await request("/ready")).status, 200);
    const credentials = JSON.stringify({ email: "admin@example.test", password: env.VERIQ_ADMIN_PASSWORD });
    const login = await request("/api/v1/login", { "content-type": "application/json" }, credentials);
    assert.equal(login.status, 200);
    const session = await login.json();
    const headers = { authorization: "Bearer " + session.token, "content-type": "application/json" };
    const devices = "/api/v1/workspaces/" + session.workspaces[0].workspaceId + "/devices";
    const count = async () => {
        const response = await request(devices, headers);
        assert.equal(response.status, 200);
        const { total } = await response.json();
        assert.ok(Number.isSafeInteger(total));
        return total;
    };
    const before = await count();
    mysql.disconnect();
    assert.equal((await request("/live")).status, 200);
    assert.equal((await request("/ready")).status, 503);
    assert.equal((await request(devices, headers, JSON.stringify({ name: "unavailable", quota: 1 }))).status, 503);
    mysql.restore();
    assert.equal((await request("/ready")).status, 200);
    assert.equal(await count(), before);
    console.log("PASS MySQL connection outage denied registration, readiness failed and recovered, no spurious device");
    if (bucket) {
        bucket.disconnect();
        assert.equal((await request("/live")).status, 200);
        assert.equal((await request("/ready")).status, 503);
        bucket.restore();
        assert.equal((await request("/ready")).status, 200);

        console.log("PASS S3 outage and recovery reflected by readiness, liveness preserved");
    }
    assert.equal((await request("/api/v1/logout", headers, "{}")).status, 200);
} finally {
    app.kill("SIGTERM");
    await exit;
    mysql.stop();
    bucket?.stop();
}
