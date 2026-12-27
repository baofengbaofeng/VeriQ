// Disposable Linux loopback deployment only. Real compiler, CLI, Chromium, journal and dual APIs.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const env = process.env;
const a = env.VERIQ_A,
    b = env.VERIQ_B;
for (const origin of [a, b]) assert.equal(new URL(origin).hostname, "127.0.0.1");
const dir = await mkdtemp(join(tmpdir(), "veriq-disconnected-"));
const key = join(dir, "signing.der");
const assetKey = env.VERIQ_ASSET_KEY ?? randomBytes(32).toString("hex");
const bin = resolve(env.CARGO_TARGET_DIR ?? "target", "debug");
const agent = env.VERIQ_AGENT ?? join(bin, "veriq-agent");
const execute = promisify(execFile);
const instance = randomUUID();
let actor;
async function api(origin, path, body, status = 200, token = actor) {
    const response = await fetch(origin + "/api/v1/" + path, {
        method: body === undefined ? "GET" : "POST",
        body: JSON.stringify(body),
        headers: {
            "content-type": "application/json",
            "x-veriq-instance": instance,
            ...(token ? { authorization: "Bearer " + token } : {}),
        },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + " HTTP " + response.status + " " + (result.code ?? ""));
    return result;
}
async function until(label, read) {
    for (let i = 0; i < 180; i++) {
        const found = await read();
        if (found) return found;
        await sleep(500);
    }
    assert.fail("Missing " + label);
}

const apis = [];
function service(binary, args, settings) {
    const child = spawn(join(bin, binary), args, { env: settings, stdio: ["ignore", "ignore", "inherit"] });
    const closed = once(child, "close");
    return {
        child,
        async stop() {
            child.kill("SIGTERM");
            await closed;
        },
    };
}
async function startAPIs() {
    for (const origin of [a, b]) {
        const item = service("veriq-server", ["--listen", new URL(origin).host], {
            ...env,
            VERIQ_OFFLINE_SIGNING_KEY_FILE: key,
            VERIQ_ASSET_KEY: assetKey,
        });
        apis.push(item);
        await until("isolated offline API", async () => {
            assert.equal(item.child.exitCode, null);
            const res = await fetch(origin + "/ready", { signal: AbortSignal.timeout(3000) }).catch(() => null);
            await res?.body?.cancel();
            return res?.ok;
        });
    }
}
async function stopAPIs() {
    await Promise.all(apis.splice(0).map((service) => service.stop()));
}
async function disconnected() {
    for (const origin of [a, b]) {
        // An idle HTTP connection can report UND_ERR_SOCKET after its peer
        // exits. Prove the listener is down with a new connection on each port.
        const { hostname, port } = new URL(origin);
        const socket = createConnection({ host: hostname, port: Number(port) });
        try {
            await assert.rejects(once(socket, "connect", { signal: AbortSignal.timeout(1500) }), {
                code: "ECONNREFUSED",
            });
        } finally {
            socket.destroy();
        }
    }
}
let compiler;
try {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    await writeFile(key, privateKey.export({ format: "der", type: "pkcs8" }), { flag: "wx", mode: 0o600 });
    await writeFile(key + ".pub", publicKey.export({ format: "der", type: "spki" }).subarray(-32), { flag: "wx" });
    await disconnected();
    await startAPIs();
    compiler = service("veriq-compiler", [], env);
    const session = await api(a, "login", { email: "admin@example.test", password: env.VERIQ_ADMIN_PASSWORD });
    actor = session.token;
    const workspace = session.workspaces.find((x) => x.role === "OWNER").workspaceId;
    const root = "workspaces/" + workspace + "/";
    const engineId = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
    const grant = await api(a, root + "devices", { name: "offline-" + randomUUID(), quota: 1, engineId });
    const device = await api(b, "runtime/enroll", { enrollmentToken: grant.enrollmentToken }, 200, null);
    const publication = await api(
        a,
        root + "publications",
        {
            engineId,
            title: "Offline receipt",
            timeoutMs: 55000,
            dependencies: [],
            source:
                "export default async function test({page,expect}) { await " +
                "page.setContent('<b>Offline</b>'); await expect(page.locator('b')).toHaveText('Offline')" +
                "; }",
        },
        202,
    );
    const record = await until("published compilation", async () => {
        const item = await api(b, root + "compilations/" + publication.compilationId);
        assert.notEqual(item.state, "FAILED", "Offline script failed compilation");
        return item.state === "PUBLISHED" && item;
    });
    const requestId = randomUUID();
    const file = join(dir, "package.json"),
        profile = join(dir, "profile");
    const shared = { VERIQ_SERVER: a, VERIQ_WORKSPACE: workspace };
    for (const name of [
        "PATH",
        "HOME",
        "VERIQ_SUPERVISOR",
        "VERIQ_WORKER",
        "VERIQ_TRUSTED_TESTS",
        "PLAYWRIGHT_BROWSERS_PATH",
    ]) {
        if (env[name]) shared[name] = env[name];
    }
    const employee = join(dir, "employee");
    await writeFile(employee, actor, { mode: 0o600 });
    const cli = async (...args) =>
        JSON.parse(
            (
                await execute(join(bin, "veriq"), args, {
                    env: { ...shared, VERIQ_EMPLOYEE_TOKEN_FILE: employee },
                    timeout: 30000,
                })
            ).stdout,
        );
    const args = ["offline-package", record.publicationId, device.runtimeId, file, "--request-id", requestId];
    const receipt = await cli(...args);
    await assert.rejects(cli(...args));
    const signed = JSON.parse(await readFile(file));
    const payload = JSON.parse(signed.payload);
    assert.equal(payload.publicationId, record.publicationId);
    assert.equal(payload.packageId, receipt.packageId);
    assert.equal(payload.user, session.accountId);
    const input = {
        requestId,
        runtimeId: device.runtimeId,
        publicationId: record.publicationId,
        validSeconds: 3600,
    };
    assert.deepEqual(await api(b, root + "offline-packages", input), signed);
    await api(a, root + "offline-packages", { ...input, validSeconds: 3500 }, 409);
    assert.equal(payload.data.publication.resourceId, publication.compilationId);
    assert.deepEqual(payload.data.secretVersions, []);
    const secretRef = "account_" + randomUUID();
    const secret = randomUUID();
    const credential = await api(a, root + "assets/rotate-credential", {
        key: secretRef,
        title: "Offline inspection",
        secret: { password: secret },
        expectedRevision: 0,
        allowedIdentities: ["inspection"],
    });
    const pinned = await api(
        a,
        root + "publications",
        {
            engineId,
            title: "Credential reference",
            timeoutMs: 55000,
            dependencies: [credential.id],
            source: "export default async function test({page}) { await page.setContent('<b>Inspect</b>'); }",
        },
        202,
    );
    const inspection = await until("credential-linked publication", async () => {
        const item = await api(b, root + "compilations/" + pinned.compilationId);
        assert.notEqual(item.state, "FAILED");
        return item.state === "PUBLISHED" && item;
    });
    const inspect = { ...input, publicationId: inspection.publicationId, requestId: randomUUID() };
    await api(a, root + "offline-packages", { ...inspect, debug: null }, 422);
    await api(a, root + "offline-packages", { ...inspect, debug: false }, 409);
    const debug = await api(a, root + "offline-packages", { ...inspect, debug: true });
    const inspected = JSON.parse(debug.payload);
    assert.equal(inspected.v, 2);
    assert.deepEqual(inspected.data.secretVersions, [{ secretRef, versionId: credential.id }]);
    assert.equal(debug.payload.includes(secret), false);
    const query = ["offline-report", payload.packageId];
    assert.equal((await cli(...query)).report, null);
    const local = { ...shared, VERIQ_USER: payload.user, VERIQ_DEVICE: device.runtimeId, VERIQ_PROFILE: profile };
    const offline = { ...local, VERIQ_OFFLINE_PACKAGE: file, VERIQ_OFFLINE_PUBLIC_KEY: key + ".pub" };
    await stopAPIs();
    await disconnected();
    // Neither employee nor device bearer credentials are present in this process.
    await execute(agent, [], { env: offline, timeout: 90000 });
    await assert.rejects(execute(agent, [], { env: offline, timeout: 15000 }));
    const journal = new DatabaseSync(join(profile, "database/runtime.db"), { readOnly: true });
    const row = () =>
        journal.prepare("SELECT report,receipt FROM veriq_offline_queue WHERE package=?").get(payload.packageId);
    assert.equal(row().receipt, null);
    const exported = JSON.parse(row().report);
    const metadata = journal
        .prepare("SELECT assignment FROM veriq_attempt_journal WHERE attempt=?")
        .get(exported.attemptId);
    assert.equal(JSON.parse(metadata.assignment).publicationId, record.publicationId);
    assert.equal(exported.outcome, "PASSED");
    assert.equal(exported.manifest.packageSha256, createHash("sha256").update(signed.payload).digest("hex"));
    assert.deepEqual(
        JSON.parse(await readFile(join(profile, "execution/attempts", exported.attemptId, "report.json"))),
        exported,
    );
    await disconnected();
    await startAPIs();
    const tokenFile = join(dir, "device");
    await writeFile(tokenFile, device.token, { mode: 0o600 });
    const child = spawn(agent, [], {
        env: { ...local, VERIQ_TOKEN_FILE: tokenFile },
        stdio: ["ignore", "ignore", "pipe"],
    });
    const stopped = once(child, "close");
    child.stderr.resume();
    try {
        const acknowledgment = await until("durable import receipt", () => {
            assert.equal(child.exitCode, null, "Agent stopped during reconciliation");
            return row().receipt;
        });
        const result = await cli(...query);
        assert.equal(result.source, "OFFLINE_IMPORT");
        assert.equal(result.report.receipt, acknowledgment);
        assert.equal(result.report.outcome, "PASSED");
        assert.deepEqual(result.report.manifest, exported.manifest);
        assert.ok(exported.manifest.artifacts.some((f) => f.name === "trace.zip"));
        for (const file of exported.manifest.artifacts) {
            const state = journal
                .prepare("SELECT sealed,confirmed_bytes FROM veriq_upload_queue WHERE attempt=? AND sha256=?")
                .get(exported.attemptId, file.sha256);
            assert.equal(state.sealed, 1);
            assert.equal(state.confirmed_bytes, file.size);
            const path = root + "offline-packages/" + payload.packageId + "/artifacts/" + file.sha256;
            const response = await fetch(b + "/api/v1/" + path, { headers: { authorization: "Bearer " + actor } });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get("cache-control"), "no-store");
            const bytes = Buffer.from(await response.arrayBuffer());
            assert.equal(bytes.length, file.size);
            assert.equal(createHash("sha256").update(bytes).digest("hex"), file.sha256);
            assert.deepEqual(
                bytes,
                await readFile(join(profile, "execution/attempts", exported.attemptId, "evidence", file.name)),
            );
            await api(a, path.replace(payload.packageId, randomUUID()), undefined, 404);
            await api(b, path, undefined, 401, device.token);
        }
    } finally {
        journal.close();
        child.kill("SIGTERM");
        await stopped;
    }
    // A different instance can take over only after the live ownership window.
    await sleep(16000);
    await api(b, "runtime/presence", {}, 200, device.token);
    const upload = (origin, data, status) => api(origin, "runtime/offline", data, status, device.token);
    const [left, right] = await Promise.all([upload(a, exported), upload(b, exported)]);
    assert.equal(left.receipt, right.receipt);
    const attemptId = randomUUID();
    await upload(b, { ...exported, attemptId, proof: { ...exported.proof, attempt_id: attemptId } }, 409);
    await upload(a, { ...exported, outcome: "ERROR" }, 409);
    await upload(b, { ...exported, manifest: { ...exported.manifest, scriptSha256: "0".repeat(64) } }, 409);
    await upload(a, { ...exported, packageId: randomUUID() }, 403);
    await upload(b, { ...exported, manifest: { ...exported.manifest, reason: "unexpected free text" } }, 422);
    await upload(
        a,
        {
            ...exported,
            manifest: { ...exported.manifest, artifacts: [{ name: "arbitrary", size: 1, sha256: "a".repeat(64) }] },
        },
        422,
    );
    assert.equal((await cli(...query)).report.receipt, left.receipt);
    // A second signed package carries a synthetic, explicitly untrusted result.
    // Exercise cross-node recovery and denial without a second browser process.
    const next = await api(a, root + "offline-packages", { ...input, requestId: randomUUID() });
    const nextId = JSON.parse(next.payload).packageId;
    const data = Buffer.alloc(1024 * 1024 + 7, 42);
    const sum = (v) => createHash("sha256").update(v).digest("hex");
    const hash = sum(data);
    const declared = {
        ...exported,
        packageId: nextId,
        attemptId,
        proof: { ...exported.proof, attempt_id: attemptId },
        manifest: {
            ...exported.manifest,
            packageSha256: sum(next.payload),
            artifacts: [{ name: "downloads.tar", size: data.length, sha256: hash }],
        },
    };
    await upload(
        b,
        {
            ...declared,
            packageId: inspected.packageId,
            manifest: { ...declared.manifest, scriptSha256: inspected.sha256, packageSha256: sum(debug.payload) },
        },
        403,
    );
    assert.equal((await cli("offline-report", inspected.packageId)).report, null);
    const receipt2 = await upload(a, declared);
    assert.equal(receipt2.transfer, "CHUNKED");
    const transfer = "uploads/offline/" + receipt2.receipt + "/" + hash;
    const download = root + "offline-packages/" + nextId + "/artifacts/" + hash;
    const put = async (origin, bytes, offset, status) => {
        const res = await fetch(origin + "/api/v1/" + transfer, {
            method: "PUT",
            headers: {
                authorization: "Bearer " + device.token,
                "x-veriq-instance": instance,
                "x-upload-offset": String(offset),
                "x-chunk-sha256": sum(bytes),
                "content-type": "application/octet-stream",
            },
            body: bytes,
        });
        assert.equal(res.status, status);
        return res.json();
    };
    await api(b, download, undefined, 404);
    await api(b, transfer.replace(hash, "0".repeat(64)), undefined, 403, device.token);
    const chunk = data.subarray(0, 1024 * 1024);
    await put(a, chunk, 0, 200);
    assert.equal((await api(b, transfer, undefined, 200, device.token)).offset, chunk.length);
    await put(b, chunk, 0, 200);
    await put(a, Buffer.alloc(chunk.length, 1), 0, 409);
    await put(b, data.subarray(chunk.length), chunk.length, 200);
    const seal = async (origin) => {
        const res = await fetch(origin + "/api/v1/" + transfer, {
            method: "POST",
            headers: { authorization: "Bearer " + device.token, "x-veriq-instance": instance },
        });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).complete, true);
    };
    await Promise.all([seal(a), seal(b)]);
    const delivered = await fetch(b + "/api/v1/" + download, { headers: { authorization: "Bearer " + actor } });
    assert.equal(delivered.status, 200);
    assert.deepEqual(Buffer.from(await delivered.arrayBuffer()), data);
    await api(a, root + "devices/" + device.runtimeId + "/revoke", {});
    await api(b, transfer, undefined, 401, device.token);
    await upload(a, exported, 401);
    await api(a, "logout", {});
    console.log(
        "PASS signed publication, both APIs down, headless offline Chromium, local export, restart, " +
            "receipt deduplication, evidence, cross-node chunk replay, duplicate seal and revocation",
    );
} finally {
    await stopAPIs();
    await compiler?.stop();
    await rm(dir, { recursive: true, force: true });
}
