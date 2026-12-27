// Build veriq-agent and veriq-supervisor first and provision the pinned browser.
// The supervisor-loss fixture verifies child identity with Linux /proc or macOS libproc.
// A local HTTP fixture injects response loss. The Agent, Supervisor and Worker are real.
import assert from "node:assert/strict";
import { reattach } from "../desktop/reattach.mjs";
import { checkControl } from "../../contracts/logging/verify.mjs";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const engineId = `node24-playwright1.65.0-chromium1254-${process.platform}-${process.arch}`;
const device = randomUUID();
const workspace = randomUUID();
const token = randomUUID();
const scope = { device, workspace, user: "local" };

async function until(check) {
    for (let i = 0; i < 500; i++) {
        const result = await check();
        if (result) return result;
        await sleep(100);
    }
    assert.fail("timed out waiting for runtime transition");
}

// On macOS "running" precedes browser discovery. Interrupt only after the Supervisor
// has armed its exit watch, since these scenarios require a verifiable stop receipt.
async function waitForBrowserWatch(profile, attempt) {
    if (process.platform !== "darwin") return;
    const dir = join(profile, "execution/attempts", attempt);
    await until(async () => (await readdir(dir)).includes("controlled.json"));
}

// The socket is bound before the nonce is published. After a crash both
// files can also outlive their owner. Wait for this boot's publication.
async function bootNonce(profile) {
    try {
        return await readFile(join(profile, "nonce"), "utf8");
    } catch (err) {
        if (err.code !== "ENOENT") throw err;
    }
}

async function ipc(profile, op, fields = {}) {
    const id = randomUUID();
    const nonce = await readFile(join(profile, "nonce"), "utf8");
    const socket = createConnection(join(profile, "agent.sock"));
    socket.write(`${JSON.stringify({ ...scope, id, nonce, v: 1, op, ...fields })}\n`);
    let data = "";
    for await (const chunk of socket) data += chunk;
    const reply = JSON.parse(data);
    assert.equal(reply.id, id);
    return reply;
}

// Four readers can keep their connections without occupying the short command budget.
async function retainedStatus(profile) {
    const nonce = await readFile(join(profile, "nonce"), "utf8");
    const clients = [];
    async function read(client, fields = {}) {
        const id = randomUUID();
        client.socket.write(
            JSON.stringify({ ...scope, id, nonce, v: 1, op: "status", keepAlive: true, ...fields }) + "\n",
        );
        const line = await client.lines.next();
        if (line.done) return;
        const reply = JSON.parse(line.value);
        assert.equal(reply.id, id);
        return reply;
    }
    try {
        for (let index = 0; index < 5; index++) {
            const socket = createConnection(join(profile, "agent.sock"));
            const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
            const client = { socket, lines };
            clients.push(client);
            const reply = await read(client);
            assert.ok(reply.ok);
            assert.equal(reply.keepAlive, index < 4 ? true : undefined);
        }
        assert.ok((await clients[4].lines.next()).done);
        assert.ok((await ipc(profile, "status")).ok);
        assert.equal((await read(clients[0])).data.device, scope.device);
        assert.equal((await read(clients[1], { workspace: randomUUID() })).ok, false);
        assert.ok((await clients[1].lines.next()).done);
        assert.equal(await read(clients[2], { op: "pause", keepAlive: false }), undefined);
        assert.equal(await read(clients[3], { nonce: randomUUID() }), undefined);
        assert.equal((await read(clients[0])).data.paused, false);
    } finally {
        for (const { socket } of clients) socket.destroy();
    }
}

async function localReports(call, runId, attemptId) {
    const report = (operation, fields = {}) =>
        call("report", { request: { operation, workspaceId: scope.workspace, ...fields } });
    const directory = await report("historyPage", {
        query: { state: "FINISHED", size: 1, q: runId.slice(2, 9), sort: "state:asc,createdAt:desc" },
    });
    assert.equal(directory.ok, true);
    const history = directory.data.report;
    assert.equal(history.total, 1);
    assert.equal(history.items[0].id, runId);
    assert.equal(history.items[0].phaseAllowsCancel, false);
    assert.equal((await report("historyPage", { query: { page: 2, size: 1 } })).data.report.items.length, 0);
    assert.equal((await report("runPage", { query: { sources: "CONNECTED_LOCAL" } })).data.report.total, 0);
    const runs = (
        await report("runPage", { query: { sources: "OFFLINE_IMPORT", outcomes: "PASSED", sort: "outcome:desc" } })
    ).data.report;
    assert.equal(runs.items[0].gateNow, false);
    assert.equal(Object.hasOwn(runs.items[0], "phaseAllowsCancel"), false);
    const header = (await report("reportHeader", { runId })).data.report;
    assert.equal(header.run.source, "OFFLINE_IMPORT");
    assert.equal(header.finishedCaseCount, 1);
    assert.equal(header.gateAtExecution.passed, false);
    const row = (await report("casesPage", { runId, query: { status: "PASSED", caseExecutionId: attemptId } })).data
        .report.items[0];
    assert.equal(row.attempts[0].id, attemptId);
    assert.equal(row.provenance.publicationId, null);
    assert.equal(row.attempts[0].gateNow.passed, false);
    const fields = { runId, attemptId };
    const events = (await report("reportEvents", { ...fields, afterSequence: 0 })).data.report;
    assert.ok(
        events.items.length > 0 &&
            events.items.every((v, i) => v.sequence === i + 1 && !v.valuesAvailable && v.payload.withheld),
    );
    assert.equal(
        (await report("reportEvents", { ...fields, afterSequence: events.nextSequence })).data.report.items.length,
        0,
    );
    const artifacts = (await report("artifactPage", { ...fields, query: { sort: "sizeBytes:desc" } })).data.report;
    assert.ok(artifacts.items.every((v) => v.sensitivity === "CREDENTIAL_RESTRICTED" && !("name" in v)));
    assert.equal((await report("reportDisplay", fields)).data.report.metadataStatus, "ABSENT");
    assert.doesNotMatch(
        JSON.stringify([history, runs, header, row, events, artifacts]),
        /profile|leaseToken|nonce|script"|\bpid\b/,
    );
    for (const [op, bad] of [
        ["historyPage", { query: { size: 101 } }],
        ["runPage", { query: { sort: "attempt:asc" } }],
        ["reportHeader", { runId: randomUUID() }],
        ["reportHeader", { runId, workspaceId: randomUUID() }],
        ["artifactPage", { runId, attemptId: randomUUID() }],
        ["reportEvents", { ...fields, afterSequence: 100000 }],
        ["reportDisplay", { ...fields, attemptId: randomUUID() }],
    ]) {
        assert.equal((await report(op, bad)).ok, false, op);
    }
}

test(
    "single-use offline grant, parallel slots, crash recovery and exact receipt replay",
    { timeout: 180000 },
    async (t) => {
        const root = await mkdtemp(join(tmpdir(), "veriq-test-"));
        const profile = join(root, "profile");
        const host = process.env.VERIQ_REATTACH_HOST_TEST;
        const employee = randomUUID();
        const pending = [];
        const assigned = new Map();
        const diagnostics = [];
        const activationTraces = new Set();
        const complete = new Map();
        const heartbeats = new Set();
        const lanes = new WeakMap();
        const reused = new Set();
        const proofs = new Map();
        const files = new Set();
        const uploads = new Map();
        const offlineReceipt = randomUUID();
        let lostChunk, interruptUpload;
        let resumed = false;
        let report;
        let first;
        let lost;
        let owner, candidate, expired, lostStop;
        let reconciles = 0;
        let restarting = false;
        const server = createServer(async (req, res) => {
            if (host && req.headers.authorization === "Bearer " + employee) {
                if (req.url !== "/api/v1/me") return res.writeHead(404).end();
                return res.end(
                    JSON.stringify({
                        accountId: scope.user,
                        email: "viewer@example.test",
                        workspaces: [{ workspaceId: workspace, name: "local", role: "VIEWER", permissions: [] }],
                    }),
                );
            }
            assert.equal(req.headers.authorization, `Bearer ${token}`);
            const parts = req.url.split("/");
            const op = parts.at(-1);
            const lane = parts[3] === "uploads" || op === "offline" ? "transfer" : "control";
            if (lanes.has(req.socket)) {
                assert.equal(lanes.get(req.socket), lane, "a transfer cannot borrow a control connection");
                reused.add(lane);
            } else lanes.set(req.socket, lane);
            const instance = req.headers["x-veriq-instance"];
            const trace = req.headers["x-trace-id"];
            const child = req.headers["x-cspanid"];
            if (op === "activate") activationTraces.add(trace);
            if (["presence", "activate", "offline"].includes(op)) {
                res.on("finish", () =>
                    diagnostics.push({
                        method: req.method,
                        status: res.statusCode,
                        op,
                        headers: { "x-trace-id": trace, "x-cspanid": child },
                    }),
                );
            }
            assert.match(instance, /^[0-9a-f-]{36}$/);
            if (!owner) {
                assert.equal(op, "presence");
                owner = instance;
            }
            if (restarting) {
                assert.equal(op, "presence");
                assert.notEqual(instance, owner);
                if (!candidate) {
                    candidate = instance;
                    return res.writeHead(409).end();
                }
                assert.equal(candidate, instance);
                owner = instance;
                restarting = false;
            }
            assert.equal(instance, owner);
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const bytes = Buffer.concat(chunks);
            const send = (value) => res.end(JSON.stringify(value));
            if (parts[3] === "uploads") {
                const id = parts.at(-2);
                if (parts[4] === "offline") {
                    assert.equal(id, offlineReceipt);
                    assert.equal(req.headers["x-lease-token"], undefined);
                    assert.equal(req.headers["x-fencing-token"], undefined);
                } else {
                    assert.ok(proofs.has(id), "attempt must stop before transferring bytes");
                    assert.equal(req.headers["x-lease-token"], assigned.get(id).leaseToken);
                    assert.equal(req.headers["x-fencing-token"], "1");
                }
                const status = uploads.get(id + op);
                assert.ok(status);
                if (req.method === "PUT") {
                    assert.equal(Number(req.headers["x-upload-offset"]), status.offset);
                    assert.equal(req.headers["x-chunk-sha256"], digest(bytes));
                    status.chunks.push(digest(bytes));
                    status.offset += bytes.length;
                    if (!lostChunk && id === interruptUpload) {
                        lostChunk = id + op;
                        return req.socket.destroy();
                    }
                } else if (req.method === "POST") {
                    assert.equal(status.size, status.offset);
                    status.complete = true;
                    files.add(op);
                } else {
                    assert.equal(req.method, "GET");
                    if (lostChunk === id + op && status.offset > 0) resumed = true;
                }
                return send(status);
            }
            const body = JSON.parse(bytes);
            if (op === "presence") {
                return send({ runtimeId: device, workspaceId: workspace, sessionEpoch: "1", quota: 2 });
            }
            if (op === "offline") {
                report = body;
                for (const { sha256, size } of body.manifest.artifacts) {
                    if (!uploads.has(offlineReceipt + sha256))
                        uploads.set(offlineReceipt + sha256, {
                            size,
                            offset: 0,
                            complete: false,
                            chunks: [],
                            chunkSize: 1024 * 1024,
                        });
                }
                return send({ receipt: offlineReceipt, transfer: "CHUNKED" });
            }
            if (op === "claims") {
                if (!first) {
                    first = bytes;
                    return req.socket.destroy();
                }
                if (!assigned.size) assert.deepEqual(bytes, first);
                if (!pending.length) return res.writeHead(204).end();
                const a = pending.shift();
                assigned.set(a.attemptId, a);
                return send(a);
            }
            const id = parts.at(-2);
            if (op === "reconcile") {
                assert.equal(id, expired);
                assert.equal(body.leaseToken, undefined);
                assert.deepEqual(body.proof, proofs.get(id));
                reconciles++;
                return send({
                    phase: reconciles === 1 ? "SETTLING" : "CLOSED",
                    capacity: "RELEASED",
                    cancel: false,
                    serverTime: new Date().toISOString(),
                    expiresAt: new Date(Date.now() - 5000).toISOString(),
                    receipt: null,
                });
            }
            assert.equal(body.leaseToken, assigned.get(id).leaseToken);
            assert.equal(body.fencingToken, "1");
            if (op === "heartbeat") heartbeats.add(id);
            if (op === "stop") {
                assert.equal(body.proof.drained, true);
                assert.equal(body.proof.attempt_id, id);
                proofs.set(id, body.proof);
                for (const { sha256, size } of body.uploads) {
                    if (!uploads.has(id + sha256))
                        uploads.set(id + sha256, {
                            size,
                            offset: 0,
                            complete: false,
                            chunks: [],
                            chunkSize: 1024 * 1024,
                        });
                }
                if (id === expired) {
                    if (!lostStop) {
                        lostStop = bytes;
                        return req.socket.destroy();
                    }
                    assert.deepEqual(bytes, lostStop);
                    return res.writeHead(409).end();
                }
            }
            if (op === "complete") {
                assert.ok(proofs.has(id));
                if (!lost) {
                    lost = { id, bytes };
                    return req.socket.destroy();
                }
                if (id === lost.id) assert.deepEqual(bytes, lost.bytes);
                complete.set(id, body);
            }
            return send({
                phase: op === "complete" ? "CLOSED" : op === "stop" ? "SETTLING" : "RUNNING",
                capacity: ["complete", "stop"].includes(op) ? "RELEASED" : "HELD",
                cancel: false,
                serverTime: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 60000).toISOString(),
                receipt: op === "complete" ? id : null,
            });
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const origin = `http://127.0.0.1:${server.address().port}`;
        const env = {
            ...process.env,
            VERIQ_SERVER: origin,
            VERIQ_PROFILE: profile,
            VERIQ_USER: scope.user,
            VERIQ_TOKEN_FILE: join(root, "token"),
            VERIQ_DEVICE: device,
            VERIQ_WORKSPACE: workspace,
            VERIQ_OFFLINE_PUBLIC_KEY: join(root, "trusted.key"),
        };
        delete env.VERIQ_OFFLINE_PACKAGE;
        await writeFile(env.VERIQ_TOKEN_FILE, token, { mode: 0o600 });
        const logs = [];
        let agent;
        const start = (more = {}) => {
            agent = spawn(resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug/veriq-agent"), [], {
                env: { ...env, ...more },
            });
            agent.stderr.on("data", (b) => logs.push(String(b)));
            return once(agent, "exit");
        };
        t.after(async () => {
            if (agent?.exitCode == null && !agent?.signalCode) agent.kill("SIGKILL");
            server.closeAllConnections();
            server.close();
            if (!t.passed) console.error(logs.join("").slice(-2000));
            await rm(root, { recursive: true, force: true });
        });
        const { privateKey, publicKey } = generateKeyPairSync("ed25519");
        await writeFile(
            env.VERIQ_OFFLINE_PUBLIC_KEY,
            publicKey.export({ format: "der", type: "spki" }).subarray(-32),
        );
        const script =
            "export default async ({page,expect,data})=>{await page.setContent('<b>hello</b>');" +
            "expect(await page.textContent('b')).toBe('hello');await page.waitForTimeout(data.delay)}";
        const common = { script, sha256: digest(script), timeoutMs: 50000, title: "greeting" };
        const pkg = {
            ...common,
            v: 1,
            packageId: randomUUID(),
            runtimeId: device,
            workspaceId: workspace,
            user: "local",
            engineId,
            server: origin,
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 120000).toISOString(),
            data: { delay: 10 },
        };
        const payload = JSON.stringify(pkg);
        const signature = sign(null, Buffer.from(payload), privateKey).toString("hex");
        const offline = { VERIQ_OFFLINE_PACKAGE: join(root, "offline.json") };
        await writeFile(offline.VERIQ_OFFLINE_PACKAGE, JSON.stringify({ payload: `${payload} `, signature }));
        assert.equal((await start(offline))[0], 1);
        await writeFile(offline.VERIQ_OFFLINE_PACKAGE, JSON.stringify({ payload, signature }));
        assert.equal((await start(offline))[0], 0);
        assert.equal((await start(offline))[0], 1);
        const attempts = join(profile, "execution/attempts");
        const [offlineId] = await readdir(attempts);
        const exported = JSON.parse(await readFile(join(attempts, offlineId, "report.json")));
        assert.equal(exported.outcome, "PASSED");
        // Simulate a crash with a durable report but no local close on an older Agent.
        const legacy = new DatabaseSync(join(profile, "database/runtime.db"));
        try {
            const record = legacy
                .prepare(
                    "SELECT j.phase,o.report FROM veriq_attempt_journal j JOIN veriq_offline_queue o USING(attempt)",
                )
                .get();
            assert.equal(record.phase, "CLOSED");
            assert.deepEqual(JSON.parse(record.report), exported);
            legacy
                .prepare("UPDATE veriq_attempt_journal SET phase='SETTLING',receipt=NULL WHERE attempt=?")
                .run(offlineId);
        } finally {
            legacy.close();
        }
        const assignment = (delay) => ({
            ...common,
            timeoutMs: 120000,
            nonce: randomUUID(),
            jobId: randomUUID(),
            attemptId: randomUUID(),
            leaseToken: randomUUID(),
            fencingToken: "1",
            data: { delay },
        });
        const a = assignment(30000);
        const b = assignment(12000);
        interruptUpload = b.attemptId;
        pending.push(a, b);
        const firstExit = start();
        await until(() => bootNonce(profile));
        const call = (op, fields) => ipc(profile, op, fields);
        // Recovery serves a read-only status until registration completes.
        await until(async () => !(await call("status")).data.readOnly);
        assert.equal((await call("pause", { workspace: randomUUID() })).ok, false);
        assert.equal((await call("stop", { device: randomUUID() })).ok, false);
        await retainedStatus(profile);
        await until(async () => {
            const db = new DatabaseSync(join(profile, "database/runtime.db"), { readOnly: true });
            try {
                const row = db
                    .prepare("SELECT phase,receipt FROM veriq_attempt_journal WHERE attempt=?")
                    .get(offlineId);
                return row.phase === "CLOSED" && row.receipt === "LOCAL_EXPORT";
            } finally {
                db.close();
            }
        });
        assert.deepEqual(JSON.parse(await readFile(join(attempts, offlineId, "report.json"))), exported);
        await localReports(call, pkg.packageId, offlineId);
        const settings = { ...(await call("status")).data.settings, limit: 2, memoryMiB: 128 };
        assert.equal((await call("configure", { settings })).ok, true);
        assert.equal((await call("configure", { settings })).ok, false);
        await until(async () => (await call("status")).data.running === 2);
        const snapshot = (await call("pause")).data;
        assert.equal(snapshot.running, 2);
        assert.equal((await call("maintenance")).ok, false);
        assert.equal((await call("status")).data.running, 2);
        await waitForBrowserWatch(profile, a.attemptId);
        const slot = snapshot.slots.find((s) => s.attempt === a.attemptId);
        const cancel = { slot: slot.slot, state: "running", attempt: slot.attempt, generation: slot.generation };
        assert.equal((await call("cancel", { ...cancel, generation: 2 })).ok, false);
        assert.equal((await call("cancel", cancel)).ok, true);
        // The server stored the first chunk, but the old process never saw its acknowledgment.
        await until(() => lostChunk);
        assert.ok(
            exported.manifest.artifacts.length > 0 &&
                exported.manifest.artifacts.every((f) => uploads.get(offlineReceipt + f.sha256)?.complete),
        );
        const uploading = (await call("status")).data;
        assert.ok(uploading.uploadBacklog > 0);
        assert.equal((await call("maintenance")).ok, false);
        assert.ok(!uploading.slots.some((slot) => slot.attempt === b.attemptId));
        assert.equal(complete.has(b.attemptId), false);
        agent.kill("SIGKILL");
        assert.deepEqual(await firstExit, [null, "SIGKILL"]);
        const oldOwner = owner;
        owner = undefined;
        const resumedExit = start();
        await until(() => complete.size === 2);
        assert.notEqual(owner, oldOwner);
        assert.equal(assigned.size, 2, "resuming uploads must not reexecute browser work");
        assert.equal(complete.get(a.attemptId).outcome, "CANCELLED");
        assert.equal(complete.get(b.attemptId).outcome, "PASSED");
        assert.ok(heartbeats.has(b.attemptId));
        assert.deepEqual([...reused].sort(), ["control", "transfer"]);
        assert.equal(resumed, true, "lost chunk acknowledgment must resume from server cursor");
        assert.equal(complete.get(b.attemptId).manifest.artifacts.length, 2);
        assert.ok(complete.get(b.attemptId).manifest.artifacts.every((hash) => files.has(hash)));
        assert.deepEqual(report, exported);
        assert.equal((await call("cancel", cancel)).ok, false);
        const c = assignment(host ? 100000 : 30000);
        pending.push(c);
        await call("resume");
        await until(async () => (await call("status")).data.running === 1);
        if (host) {
            const current = async () => {
                const { data } = await call("status");
                const live = data.slots.find((s) => s.attempt === c.attemptId);
                assert.equal(live.state, "running");
                return [String(agent.pid), live.attempt, String(live.generation), String(live.slot)];
            };
            const expected = await current();
            await reattach({ host, root, profile, origin, employee, scope, expected });
            assert.deepEqual(await current(), expected);
            assert.equal(assigned.size, 3);
            console.log("PASS Tauri SIGKILL, same Agent PID and running Attempt, generation and slot after reopen");
        }
        await waitForBrowserWatch(profile, c.attemptId);
        agent.kill("SIGKILL");
        await resumedExit;
        await until(async () => (await readdir(join(attempts, c.attemptId))).includes("stopped.json"));
        restarting = true;
        expired = c.attemptId;
        // A bound profile can already answer status while the owner lease is contested.
        // Termination during this window must be graceful and leave recovery pending.
        const blockedExit = start();
        await until(() => candidate);
        const recovering = (await call("status")).data;
        assert.equal(recovering.readOnly, true);
        assert.equal(recovering.reason, "recovering");
        assert.equal((await call("resume")).ok, false);
        assert.equal((await call("stop")).ok, false);
        agent.kill("SIGTERM");
        assert.deepEqual((await blockedExit).slice(0, 2), [0, null]);
        assert.equal(reconciles, 0);
        assert.equal(complete.has(expired), false);
        candidate = undefined;
        // Age only this disposable profile with the Agent stopped. A signed
        // offline run and the interrupted attempt must keep their payloads.
        const database = join(profile, "database/runtime.db");
        const fixture = new DatabaseSync(database);
        try {
            fixture.exec("UPDATE veriq_attempt_journal SET updated_at=datetime('now','-32 days')");
        } finally {
            fixture.close();
        }
        const lastExit = start();
        await until(() => reconciles === 2);
        await until(async () => !(await call("status")).data.slots.some((slot) => slot.attempt === expired));
        assert.equal(complete.has(expired), false);
        const policy = { metadataDays: 90, bundleDays: 14, rawSuccessDays: 30, rawFailureDays: 30, batchSize: 1 };
        for (const fields of [
            { workspace: randomUUID() },
            { user: "other" },
            { device: randomUUID() },
            { policy: { ...policy, rawSuccessDays: 0 } },
            { policy: { ...policy, batchSize: 101 } },
        ]) {
            assert.equal((await call("prune", { policy, ...fields })).ok, false);
        }
        const retired = join(attempts, b.attemptId);
        assert.ok((await readdir(retired)).includes("evidence"));
        const denied = await call("prune", { policy: { ...policy, rawSuccessDays: 40, rawFailureDays: 40 } });
        assert.equal(denied.data.outcome.examinedRuns, 0);
        const cleaned = await call("prune", { policy });
        assert.equal(cleaned.data.outcome.rawRetiredRuns, 1);
        assert.equal(cleaned.data.outcome.metadataRetiredRuns, 0);
        assert.equal(cleaned.data.outcome.bundlesRetired, 0);
        assert.equal(cleaned.data.outcome.retained, 0);
        // A was cancelled before B finished. One request cannot retire both.
        assert.equal(cleaned.data.outcome.hasMore, true);
        assert.equal((await readdir(join(attempts, a.attemptId))).includes("evidence"), false);
        assert.ok((await readdir(retired)).includes("evidence"));
        const second = await call("prune", { policy: { ...policy, rawFailureDays: 40 } });
        assert.equal(second.data.outcome.rawRetiredRuns, 1);
        assert.equal(second.data.outcome.hasMore, false);
        assert.equal((await readdir(retired)).includes("evidence"), false);
        assert.equal((await call("prune", { policy })).data.outcome.examinedRuns, 0);
        const kept = await readdir(retired);
        assert.ok(kept.includes("logs") && kept.includes("stopped.json"));
        assert.ok((await readdir(join(attempts, offlineId))).includes("evidence"));
        assert.ok((await readdir(join(attempts, expired))).includes("workspace"));
        const stopped = JSON.parse(await readFile(join(attempts, expired, "stopped.json")));
        assert.equal(stopped.outcome, "INCOMPLETE");
        assert.equal(assigned.size, 3);
        assert.equal((await call("maintenance")).ok, false);
        assert.equal((await call("pause")).data.paused, true);
        assert.equal((await call("maintenance", { device: randomUUID() })).ok, false);
        const backups = async () =>
            (await readdir(join(profile, "database"))).filter((f) => f.startsWith("maintenance-"));
        assert.deepEqual(await backups(), []);
        const receipt = await until(async () => {
            const reply = await call("maintenance");
            return reply.ok && reply;
        });
        const { backupId, ...confirmed } = receipt.data;
        assert.deepEqual(confirmed, { ...scope, stopped: true });
        assert.match(backupId, /^[a-f0-9-]{36}$/);
        assert.deepEqual(await backups(), [`maintenance-${backupId}.db`]);
        const bytes = await readFile(join(profile, "database", `maintenance-${backupId}.db`));
        assert.equal(bytes.subarray(0, 15).toString(), "SQLite format 3");
        assert.equal((await lastExit)[0], 0);
        const audit = new DatabaseSync(database, { readOnly: true });
        try {
            const summary = audit.prepare(
                "SELECT phase,receipt,cleanup_state FROM veriq_attempt_journal WHERE attempt=?",
            );
            assert.deepEqual(
                { ...summary.get(b.attemptId) },
                {
                    phase: "CLOSED",
                    receipt: b.attemptId,
                    cleanup_state: "CLEANED",
                },
            );
            assert.equal(summary.get(expired).cleanup_state, "KEPT");
            assert.equal(summary.get(offlineId).cleanup_state, "KEPT");
        } finally {
            audit.close();
        }
        assert.ok(!logs.join("").includes(token));
        assert.equal(activationTraces.size, 3, "Distinct attempts must not reuse trace contexts");
        const lines = logs.join("").split("\n");
        assert.ok(diagnostics.some((r) => r.status === 409));
        assert.ok(diagnostics.some((r) => r.op === "offline"));
        for (const item of diagnostics) {
            const records = lines.filter((l) => l.includes("||cspanid=" + item.headers["x-cspanid"] + "||"));
            assert.equal(records.length, 1, item.op);
            checkControl(
                records[0],
                item,
                item.op === "offline" ? "runtime.offline_upload" : "runtime.control_json",
            );
        }
    },
);

test(
    "device rotation survives a lost stage acknowledgement and crash before confirmation",
    { timeout: 60000 },
    async (t) => {
        const root = await mkdtemp(join(tmpdir(), "veriq-rotate-"));
        const file = join(root, "credential");
        const initial = digest(randomUUID());
        await writeFile(file, initial, { mode: 0o600 });
        let agent,
            proposal,
            confirmed = false,
            interrupted = false,
            claimed = false,
            revision = 0;
        const logs = [];
        const server = createServer(async (req, res) => {
            const op = req.url.split("/").at(-1);
            const key = req.headers.authorization.slice(7);
            const chunks = [];
            for await (const p of req) chunks.push(p);
            const body = JSON.parse(Buffer.concat(chunks));
            const state = { runtimeId: device, sessionEpoch: "1", rotationRevision: String(revision) };
            if (op === "renew") {
                assert.ok(key === initial && !confirmed);
                const { nextTokenHash, ...params } = body;
                assert.match(nextTokenHash, /^[a-f0-9]{64}$/);
                assert.deepEqual(params, {
                    sessionEpoch: "1",
                    credentialVersion: "1",
                    rotationRevision: String(revision),
                });
                assert.ok((await readFile(file, "utf8")) === initial);
                assert.ok(nextTokenHash !== proposal);
                proposal = nextTokenHash;
                if (++revision === 1) return req.socket.destroy();
                assert.equal(revision, 2);
                return res.end(
                    JSON.stringify({ ...state, rotationRevision: "2", credentialVersion: "1", pending: true }),
                );
            }
            if (op === "presence") {
                if (key !== initial) {
                    assert.ok(digest(key) === proposal);
                    assert.ok((await readFile(file, "utf8")) === key);
                    if (!interrupted) {
                        interrupted = true;
                        agent.kill("SIGKILL");
                        return req.socket.destroy();
                    }
                    confirmed = true;
                } else assert.ok(!interrupted);
                return res.end(
                    JSON.stringify({
                        ...state,
                        workspaceId: workspace,
                        quota: 1,
                        credentialVersion: confirmed ? "2" : "1",
                        rotationDue: !confirmed,
                    }),
                );
            }
            assert.ok(confirmed && digest(key) === proposal);
            assert.equal(op, "claims");
            claimed = true;
            res.writeHead(204).end();
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(async () => {
            if (agent && agent.exitCode === null && !agent.signalCode) agent.kill("SIGKILL");
            server.closeAllConnections();
            server.close();
            await rm(root, { recursive: true, force: true });
        });
        const start = () => {
            const env = {
                ...process.env,
                VERIQ_PROFILE: join(root, "profile"),
                VERIQ_TOKEN_FILE: file,
                VERIQ_SERVER: "http://127.0.0.1:" + server.address().port,
            };
            delete env.VERIQ_OFFLINE_PACKAGE;
            agent = spawn(resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug/veriq-agent"), [], { env });
            agent.stderr.on("data", (data) => logs.push(data.toString()));
            return once(agent, "exit");
        };
        assert.deepEqual(await start(), [null, "SIGKILL"]);
        assert.equal(interrupted, true);
        assert.equal((await stat(file)).mode & 0o777, 0o600);
        const exit = start();
        await until(() => claimed);
        agent.kill("SIGTERM");
        assert.deepEqual(await exit, [0, null]);
        for (const value of [initial, proposal, await readFile(file, "utf8")])
            assert.ok(!logs.join("").includes(value));
    },
);

// Read the same microsecond process start time as the native macOS Supervisor.
// ps only exposes whole seconds and cannot safely identify a reused PID.
function macProcessReader(profile) {
    const path = join(profile, "read-child");
    execFileSync("/usr/bin/xcrun", ["clang", "-x", "c", "-", "-o", path], {
        input: `
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
int main(int argc, char **argv) {
    struct proc_bsdinfo info;
    if (argc != 2) return 1;
    int pid = atoi(argv[1]);
    if (pid <= 1 || proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != sizeof info) return 1;
    printf("%u %llu", info.pbi_ppid, (unsigned long long)info.pbi_start_tvsec * 1000000 + info.pbi_start_tvusec);
    return 0;
}
`,
    });
    return (pid) =>
        execFileSync(path, [String(pid)], { encoding: "utf8" })
            .split(" ")
            .map(Number);
}

test("supervisor loss leaves an occupied quarantined slot across restart", { timeout: 85000 }, async (t) => {
    const profile = await mkdtemp(join(tmpdir(), "vq-supervisor-"));
    const dir = resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug");
    const script = "export default async () => {}";
    const task = {
        script,
        sha256: digest(script),
        timeoutMs: 30000,
        title: "lost supervisor",
        data: {},
        nonce: randomUUID(),
        jobId: randomUUID(),
        attemptId: randomUUID(),
        leaseToken: randomUUID(),
        fencingToken: "1",
    };
    const attempt = join(profile, "execution/attempts", task.attemptId);
    let claims = 0;
    let presence = 0;
    let killed = false;
    const forbidden = [];
    let agent;
    const server = createServer(async (req, res) => {
        assert.equal(req.headers.authorization, "Bearer " + token);
        const op = req.url.split("/").at(-1);
        for await (const _ of req) {
            /*
             * Drain the complete body before answering the simulated Agent.
             */
        }
        const send = (v) => res.end(JSON.stringify(v));
        if (op === "presence") {
            presence++;
            return send({ runtimeId: device, workspaceId: workspace, sessionEpoch: "1", quota: 1 });
        }
        if (op === "claims" && ++claims === 1) return send(task);
        if (op === "activate" && !killed) {
            assert.ok(req.url.endsWith("/" + task.attemptId + "/activate"));
            // Interrupt our fixture's child at the activation boundary, before
            // the Worker receives START. A missing process is not a drain proof.
            const ready = JSON.parse(await readFile(join(attempt, "prepared.json")));
            assert.equal(ready.attempt_id, task.attemptId);
            assert.equal(ready.nonce, task.nonce);
            const pid = ready.supervisor_pid;
            assert.ok(Number.isSafeInteger(pid) && pid > 1);
            if (readChild) {
                assert.deepEqual(readChild(pid), [agent.pid, ready.supervisor_start]);
            } else {
                const stat = await readFile("/proc/" + pid + "/stat", "utf8");
                const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
                assert.equal(Number(fields[1]), agent.pid);
                assert.equal(Number(fields[19]), ready.supervisor_start);
            }
            process.kill(pid, "SIGKILL");
            killed = true;
            return send({
                phase: "RUNNING",
                capacity: "HELD",
                cancel: false,
                serverTime: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 30000).toISOString(),
                receipt: null,
            });
        }
        forbidden.push(op);
        return res.writeHead(409).end();
    });
    t.after(async () => {
        if (agent && agent.exitCode === null && !agent.signalCode) {
            const exit = once(agent, "exit");
            agent.kill("SIGTERM");
            await exit;
        }
        server.closeAllConnections();
        server.close();
        await rm(profile, { recursive: true, force: true });
    });
    const readChild = process.platform === "darwin" ? macProcessReader(profile) : null;
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const env = {
        ...process.env,
        VERIQ_SERVER: "http://127.0.0.1:" + server.address().port,
        VERIQ_PROFILE: profile,
        VERIQ_USER: scope.user,
        VERIQ_TOKEN_FILE: join(profile, "token"),
        VERIQ_SUPERVISOR: join(dir, "veriq-supervisor"),
        VERIQ_LIMIT: "1",
    };
    delete env.VERIQ_OFFLINE_PACKAGE;
    await writeFile(env.VERIQ_TOKEN_FILE, token, { mode: 0o600 });
    let lastVersion = "";
    for (let boot = 0; boot < 2; boot++) {
        const before = presence;
        const previous = await bootNonce(profile);
        agent = spawn(join(dir, "veriq-agent"), [], { env, stdio: "ignore" });
        const exit = once(agent, "exit");
        await until(async () => {
            const current = await bootNonce(profile);
            return presence > before && current && current !== previous;
        });
        const blocked = await until(async () => {
            const { data } = await ipc(profile, "status");
            return data?.online && data.quarantined === 1 && data;
        });
        assert.equal(killed, true);
        assert.match(blocked.snapshotVersion, /^[0-9a-f]{32}$/);
        assert.ok(blocked.snapshotVersion.slice(0, 16) > lastVersion.slice(0, 16));
        assert.equal(blocked.reason, "stop_unconfirmed");
        assert.equal(blocked.available, 0);
        assert.equal(blocked.slots[0].attempt, task.attemptId);
        assert.equal(blocked.slots[0].state, "quarantined");
        assert.equal(blocked.slots[0].reason, "stop_unconfirmed");
        assert.equal((await ipc(profile, "recover", { workspace: randomUUID() })).ok, false);
        const rechecked = (await ipc(profile, "recover")).data;
        assert.ok(rechecked.snapshotVersion > blocked.snapshotVersion);
        lastVersion = rechecked.snapshotVersion;
        assert.equal(rechecked.quarantined, 1);
        assert.equal(rechecked.available, 0);
        assert.equal(rechecked.slots[0].attempt, task.attemptId);
        assert.equal(rechecked.settings.revision, blocked.settings.revision);
        assert.equal((await ipc(profile, "resume")).data.available, 0);
        await sleep(2300);
        assert.equal((await ipc(profile, "status")).data.quarantined, 1);
        assert.ok(!(await readdir(attempt)).includes("stopped.json"));
        // The Agent can exit, but must withhold a successful stop receipt.
        const stop = await ipc(profile, "stop");
        assert.equal(stop.ok, false);
        assert.equal(stop.data?.stopped, undefined);
        assert.equal((await exit)[0], 0);
        assert.equal(claims, 1);
        assert.deepEqual(forbidden, []);
    }
});

test("desktop package shares Agent admission, cancellation and proof", { timeout: 65000 }, async (t) => {
    const profile = await mkdtemp(join(tmpdir(), "vq-local-"));
    const target = randomUUID();
    const receipt = randomUUID();
    let report;
    const server = createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        if (req.url === "/api/v1/runtime/presence") {
            return res.end(
                JSON.stringify({ runtimeId: device, workspaceId: workspace, sessionEpoch: "1", quota: 1 }),
            );
        }
        if (req.url === "/api/v1/runtime/claims") return res.writeHead(204).end();
        if (req.url === "/api/v1/runtime/offline") {
            report = JSON.parse(raw);
            return res.end(JSON.stringify({ receipt, transfer: "CHUNKED" }));
        }
        res.writeHead(404).end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const bytes = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const trust = {
        ...scope,
        server: origin,
        issuer: "test",
        key: bytes.toString("hex"),
        fingerprint: digest(bytes),
        revision: 1,
        revoked: [],
    };
    const script = "export default async ({page}) => { await page.waitForTimeout(30000); }";
    const payload = JSON.stringify({
        v: 1,
        packageId: target,
        publicationId: randomUUID(),
        runtimeId: device,
        workspaceId: workspace,
        user: scope.user,
        server: origin,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 120000).toISOString(),
        engineId,
        title: "desktop",
        script,
        sha256: digest(script),
        timeoutMs: 45000,
        data: {},
    });
    const signature = sign(null, Buffer.from(payload), privateKey).toString("hex");
    const save = (file, value) => writeFile(join(profile, file), value, { mode: 0o600 });
    await save("offline-issuer.json", JSON.stringify(trust));
    await save("offline-package-" + target + ".json", JSON.stringify({ payload, signature }));
    await save("token", token);
    const env = {
        ...process.env,
        VERIQ_SERVER: origin,
        VERIQ_PROFILE: profile,
        VERIQ_USER: scope.user,
        VERIQ_TOKEN_FILE: join(profile, "token"),
    };
    delete env.VERIQ_OFFLINE_PACKAGE;
    const binary = resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug/veriq-agent");
    const agent = spawn(binary, [], { env, stdio: "ignore" });
    const exit = once(agent, "exit");
    t.after(async () => {
        if (agent.exitCode === null) agent.kill("SIGTERM");
        await exit;
        server.close();
        server.closeAllConnections();
        await rm(profile, { recursive: true, force: true });
    });

    await until(() => bootNonce(profile));
    const call = (op, fields = {}) => ipc(profile, op, fields);
    const start = () => call("runpackage", { target, digest: digest(payload) });
    assert.equal((await call("pause")).ok, true);
    assert.equal((await start()).ok, false);
    assert.equal((await call("resume")).ok, true);
    assert.equal((await call("runpackage", { target, digest: "0".repeat(64) })).ok, false);
    // An online reservation can win the last slot between status and
    // admission. Only a definitive rejection permits a second request.
    const admitted = await until(async () => {
        if (!(await call("status")).data.available) return;
        const result = await start();
        if (result.error === "REJECTED") return;
        assert.equal(result.ok, true);
        return result;
    });
    const attempt = admitted.data.execution.startupId;
    assert.equal((await call("uploadpackage", { target })).ok, false);
    await until(async () => (await call("status")).data.local?.state === "running");
    await waitForBrowserWatch(profile, attempt);
    assert.equal((await call("cancelstartup", { target: attempt })).ok, false);
    assert.equal((await call("cancelpackage", { target: randomUUID() })).ok, false);
    assert.equal((await call("cancelpackage", { target })).data.execution.state, "stopping");
    assert.equal((await call("cancelpackage", { target })).ok, false);
    await until(async () => !(await call("status")).data.local);
    assert.equal((await start()).ok, false);
    const upload = await until(async () => {
        const result = await call("uploadpackage", { target });
        if (result.error === "REJECTED") return;
        assert.equal(result.ok, true);
        return result.data.execution;
    });
    assert.ok(["PENDING", "COMPLETE"].includes(upload.uploadState));
    await until(() => report);
    assert.equal(report.packageId, target);
    assert.equal(report.attemptId, attempt);
    assert.equal(report.outcome, "CANCELLED");
    assert.equal(report.proof.drained, true);
    assert.equal(report.proof.gate_closed, true);
});
