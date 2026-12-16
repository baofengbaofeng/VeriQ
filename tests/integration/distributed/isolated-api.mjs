// F17, F18 and part of F19. Use a dedicated API and loopback test services only.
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
    let dropAck = false;
    let dropped = false;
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
        // F18 uses a dedicated disposable test connection. SQLx sends a single
        // COM_QUERY with a six-byte COMMIT. Match across TCP fragments without
        // retaining request data. Let MySQL finish, then discard only its reply.
        const commit = Buffer.from([7, 0, 0, 0, 3, ...Buffer.from("COMMIT")]);
        let matched = 0;
        client.on("data", (chunk) => {
            if (!dropAck) return;
            for (const byte of chunk) {
                matched = byte === commit[matched] ? matched + 1 : Number(byte === commit[0]);
                if (matched !== commit.length) continue;
                dropAck = false;
                peer.unpipe(client);
                peer.once("data", () => {
                    dropped = true;
                    client.destroy();
                });
                peer.resume();
                break;
            }
        });
    });
    s.listen(0, loop);
    await once(s, "listening");
    return {
        port: s.address().port,
        loseNextCommitReply() {
            assert.ok(!dropped && !dropAck);
            dropAck = true;
        },
        get droppedCommitReply() {
            return dropped;
        },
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
export async function isolatedApi(run, captureStderr, { commitFault = false } = {}) {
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
    if (commitFault) {
        // Only this loopback test child uses an unencrypted disposable DB link.
        // Never override a configured TLS policy on a supplied connection.
        assert.ok([null, "disabled"].includes(db.searchParams.get("ssl-mode")));
        assert.ok(!db.searchParams.has("sslmode"));
        db.searchParams.set("ssl-mode", "disabled");
    }
    db.port = mysql.port;
    if (s3) s3.port = bucket.port;
    const binary = resolve(env.CARGO_TARGET_DIR ?? "target", "debug", "veriq-server");
    const childEnv = { ...env, VERIQ_DATABASE_URL: db.href, VERIQ_ORIGIN: api };
    delete childEnv.VERIQ_ADMIN_PASSWORD;
    if (s3) childEnv.AWS_ENDPOINT = s3.origin;
    await new Promise((done) => reservation.close(done));
    const app = spawn(binary, ["--listen", "127.0.0.1:" + port], {
        env: childEnv,
        stdio: ["ignore", "ignore", captureStderr ? "pipe" : "inherit"],
    });
    if (captureStderr) app.stderr.setEncoding("utf8").on("data", captureStderr);
    const exit = once(app, "close");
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
        const terminate = async (signal) => {
            assert.ok(app.kill(signal));
            assert.deepEqual(await exit, [0, null]);
        };
        return await run({ api, request, bucket, mysql, terminate });
    } finally {
        app.kill("SIGTERM");
        await exit;
        mysql.stop();
        bucket?.stop();
    }
}
