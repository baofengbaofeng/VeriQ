// P04/P05. Run only on a fresh loopback MySQL test schema and a dedicated local API.
// No browsers or real processes are controlled. Stop proofs and artifact bytes are synthetic.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { control, positive } from "./runtime.mjs";
import { writer, sample, database, readInterval, latency, distribution } from "./measure.mjs";

export const tiers = new Map([
    [20, 20],
    [200, 400],
    [1000, 2000],
    [5000, 10000],
]);
const env = process.env;
const now = () => performance.now();
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
const count = (n) => Array.from({ length: n }, (_, i) => i);

export async function concurrent(items, limit, fn) {
    const output = new Array(items.length);
    let next = 0,
        error;
    await Promise.all(
        count(Math.min(items.length, limit)).map(async () => {
            while (!error && next < items.length) {
                const i = next++;
                try {
                    output[i] = await fn(items[i], i);
                } catch (e) {
                    error ??= e;
                }
            }
        }),
    );
    if (error) throw error;
    return output;
}

function isolatedDatabase() {
    const url = new URL(env.VERIQ_DATABASE_URL);
    const schema = url.pathname.slice(1);
    assert.ok(
        env.VERIQ_BENCH_ISOLATED === "1" &&
            /^veriq_bench_[a-z0-9_]+_test$/.test(schema) &&
            url.hostname === "127.0.0.1" &&
            url.protocol === "mysql:" &&
            env.MYSQL_DEFAULTS,
    );
    return (sql) =>
        execFileSync(
            "mysql",
            [
                `--defaults-extra-file=${env.MYSQL_DEFAULTS}`,
                "--protocol=TCP",
                "--host=127.0.0.1",
                "--port=" + positive(url.port || 3306, 65535),
                "--database=" + schema,
                "--batch",
                "--skip-column-names",
                "--execute",
                sql,
            ],
            { encoding: "utf8" },
        ).trim();
}

async function prepare(devices, active, sql) {
    const admin = await control(env.VERIQ_A, env.VERIQ_ADMIN_PASSWORD);
    // Reconcile the API's freshly bootstrapped workspace with the explicitly selected test schema.
    assert.equal(sql("SELECT public_id FROM veriq_workspaces"), admin.workspace);
    assert.equal(
        sql(
            "SELECT (SELECT count(*) FROM veriq_accounts)," +
                "(SELECT count(*) FROM veriq_runtimes),(SELECT count(*) FROM veriq_jobs)," +
                "(SELECT count(*) FROM veriq_capacity_pools)",
        ),
        "1\t0\t0\t0",
    );
    const workspaces = Math.ceil(devices / 50);
    const scopes = [admin.workspace, ...count(workspaces - 1).map(() => randomUUID())];
    const setup = ["START TRANSACTION"];
    for (const id of scopes.slice(1)) {
        setup.push(
            `INSERT INTO veriq_workspaces(public_id,name) VALUES('${id}','Synthetic control load')`,
            "INSERT INTO veriq_memberships(workspace_id,account_id,role) " +
                "SELECT LAST_INSERT_ID(),id,'ADMIN' FROM veriq_accounts",
        );
    }
    setup.push(
        `INSERT INTO veriq_capacity_pools(pool_key,ceiling) VALUES ('0:browser',${active})`,
        "INSERT INTO veriq_capacity_pools(pool_key,ceiling) SELECT CONCAT('1:',id),100 FROM veriq_workspaces",
        "INSERT INTO veriq_capacity_pools(pool_key,ceiling) " +
            "SELECT CONCAT('3:',id,':default'),100 FROM veriq_workspaces",
        "COMMIT",
    );
    sql(setup.join(";"));
    const clients = await concurrent(scopes, 2, async (id, i) => {
        const client = i === 0 ? admin : await control(env.VERIQ_A, env.VERIQ_ADMIN_PASSWORD, id);
        const { publicationId } = await client.publish();
        return { client, publicationId };
    });
    const slots = active / devices;
    const agents = await concurrent(count(devices), 8, async (i) => {
        const group = clients[i % workspaces];
        const { token } = await group.client.enroll(slots);
        const instance = randomUUID();
        const api = (path, body, status = 200) =>
            group.client.api("runtime/" + path, body, status, token, { "x-veriq-instance": instance });
        return { api, token, instance, group, slots, attempts: [] };
    });
    return { clients, agents };
}

async function presence(device) {
    const { runtimeId, sessionEpoch, engineId } = await device.api("presence", {});
    if (device.claim) assert.equal(device.claim.sessionEpoch, sessionEpoch);
    device.claim = {
        runtimeId,
        sessionEpoch,
        availableSlots: device.slots,
        capabilities: { engineId, os: "linux", arch: "x86_64", headless: true, isolation: "L2" },
    };
    device.seen = now();
}

// A global reconnect sweep can itself exceed the 15 s presence lifetime. Do not
// rely on the sweep or the background scan reaching this device before settlement.
// Refresh before sending, never replay a rejected operation or override a lost lease.
async function refresh(device) {
    if (now() - device.seen >= 6000) await presence(device);
}

async function claim(device, empty = false) {
    await refresh(device);
    const sent = now();
    const a = await device.api("claims", { ...device.claim, requestId: randomUUID() }, empty ? 204 : 200);
    if (empty) return;
    const { attemptId, fencingToken, leaseToken, nonce } = a;
    const { runtimeId, sessionEpoch } = device.claim;
    const act = async (op, extra = {}) => {
        await refresh(device);
        return device.api(`attempts/${attemptId}/${op}`, { sessionEpoch, fencingToken, leaseToken, ...extra });
    };
    await act("activate");
    const attempt = { act, attemptId, fencingToken, leaseToken, nonce, runtimeId, device, sequence: 0, renewed: sent };
    device.attempts.push(attempt);
    return attempt;
}

async function event(a) {
    const sequence = ++a.sequence;
    await a.act("events", { sequence, event: { seq: sequence, type: "STEP_FINISHED", outcome: "PASSED" } });
}
async function finish(a, withUpload) {
    await a.protecting;
    const { nonce, attemptId, runtimeId, fencingToken, leaseToken, device } = a;
    const sequence = ++a.sequence;
    await a.act("events", { sequence, event: { seq: sequence, type: "COMPLETED", outcome: "PASSED" } });
    const proof = {
        attempt_id: attemptId,
        device_id: runtimeId,
        fence: Number(fencingToken),
        nonce,
        sequence: sequence + 1,
        supervisor_pid: 123,
        worker_pid: 124,
        supervisor_start: 10,
        worker_start: 12,
        boot_id: randomUUID(),
        scope: "linux_subreaper",
        gate_closed: true,
        drained: true,
    };
    const bytes = Buffer.alloc(4096, attemptId);
    const hash = sha(bytes);
    const uploads = withUpload ? [{ sha256: hash, size: bytes.length }] : [];
    const stopped = await a.act("stop", { proof, uploads });
    assert.equal(stopped.capacity, "RELEASED");
    if (withUpload) {
        const path = `${device.group.client.origin}/api/v1/uploads/${attemptId}/${hash}`;
        const auth = {
            "x-veriq-instance": device.instance,
            authorization: "Bearer " + device.token,
            "x-lease-token": leaseToken,
            "x-fencing-token": fencingToken,
        };
        for (const method of ["PUT", "POST"]) {
            await refresh(device);
            const response = await fetch(path, {
                method,
                signal: AbortSignal.timeout(15000),
                redirect: "error",
                ...(method === "PUT"
                    ? {
                          body: bytes,
                          headers: {
                              ...auth,
                              "x-upload-offset": "0",
                              "x-chunk-sha256": hash,
                              "content-type": "application/octet-stream",
                          },
                      }
                    : { headers: auth }),
            });
            await response.arrayBuffer();
            assert.equal(response.status, 200, "upload " + method);
        }
    }
    const done = await a.act("complete", {
        outcome: "PASSED",
        manifest: { artifacts: uploads.map((u) => u.sha256), eventCount: sequence },
    });
    assert.ok(done.receipt);
    a.done = true;
    return done.receipt;
}

function sampleRoles() {
    const result = sample(process.pid, {
        api: env.API_PID,
        mysql: env.MYSQL_PID,
        compiler: env.COMPILER_PID,
        worker: env.WORKER_PID,
        scheduler: env.SCHEDULER_PID,
    });
    const { agent, ...roles } = result.roles;
    return { roles, loadGenerator: agent, db: database(env.MYSQL_DEFAULTS) };
}

export function summary(processes, requests, tasks) {
    const first = processes[0],
        last = processes.at(-1);
    const request = latency(requests);
    const resources = Object.fromEntries(
        Object.keys(first.roles).map((role) => [
            role,
            {
                rssMiB: distribution(processes.map((p) => p.roles[role].rssMiB)),
                cpuSecondsPer1000:
                    ((last.roles[role].cpuSeconds - first.roles[role].cpuSeconds) * 1000) / requests.length,
            },
        ]),
    );
    return {
        tasks,
        requests: requests.length,
        request,
        resources,
        connections: distribution(processes.map((p) => p.db.Threads_connected)),
        lockWaits: last.db.Innodb_row_lock_waits - first.db.Innodb_row_lock_waits,
        lockMs: last.db.Innodb_row_lock_time - first.db.Innodb_row_lock_time,
    };
}

// A complete, fixed-order presence sweep can take longer than the remaining
// lease when the API is saturated. Re-evaluate deadlines between small batches.
// Only protective traffic is prioritized; the scheduled ten-second windows and
// their measured overruns remain independent.
const protectAfter = 25000;
export function renewalBatch(agents, at, limit) {
    const due = [];
    for (const d of agents) {
        let oldest = Infinity;
        for (const a of d.attempts) {
            if (!a.done && !a.finishing) oldest = Math.min(oldest, a.renewed);
        }
        if (!Number.isFinite(oldest)) continue;
        const lease = at - oldest >= protectAfter;
        if (lease || at - d.seen >= 6000) due.push({ device: d, lease, since: lease ? oldest : d.seen });
    }
    return due
        .sort((a, b) => Number(b.lease) - Number(a.lease) || a.since - b.since)
        .slice(0, limit)
        .map((item) => item.device);
}

async function round(state, write, sql, i, tasks, windows, parallelism) {
    const { clients, agents } = state;
    for (const d of agents) d.attempts = [];
    const created = await concurrent(clients, 4, async ({ client, publicationId }) =>
        client.api(client.root + "runs", {
            publicationId,
            requestId: randomUUID(),
            matrix: count(tasks / clients.length).map((n) => ({ marker: n })),
        }),
    );
    const query = async (index) => {
        const k = index % clients.length;
        const { client } = clients[k];
        const report = await client.api(client.root + "runs/" + created[k].runId + "?page=1&size=25");
        assert.equal(report.total, tasks / clients.length);
    };
    write("start", { i, cold: i === 0 });
    const interval = readInterval(env.API_LOG);
    const processes = [];
    const record = () => {
        const info = sampleRoles();
        processes.push(info);
        write("process", info);
    };
    record();
    let failure;
    const timer = setInterval(() => {
        try {
            record();
        } catch (e) {
            failure = e;
        }
    }, 2000);
    const start = now();
    let keepAlive;
    const pending = new Set();
    const ensure = async (d) => {
        if (!d.attempts.some((a) => !a.done && !a.finishing)) return;
        await refresh(d);
        for (const a of d.attempts) {
            if (!a.done && !a.finishing && now() - a.renewed >= protectAfter) {
                const sent = now();
                a.protecting = a.act("heartbeat");
                await a.protecting;
                a.renewed = Math.max(a.renewed, sent);
                a.protecting = undefined;
            }
        }
    };
    try {
        keepAlive = setInterval(() => {
            if (pending.size || failure) return;
            const batch = renewalBatch(agents, now(), 8 * parallelism);
            if (!batch.length) return;
            const op = concurrent(batch, parallelism, ensure)
                .catch((e) => {
                    failure = e;
                })
                .finally(() => pending.delete(op));
            pending.add(op);
        }, 250);
        // Only one concurrent claimer per workspace. The final candidate can otherwise be skipped while locked.
        await concurrent(clients, parallelism, async (group) => {
            for (const device of agents.filter((d) => d.group === group)) {
                if (failure) throw failure;
                await presence(device);
                for (let n = 0; n < device.slots; n++) await claim(device);
            }
        });
        const all = agents.flatMap((d) => d.attempts);
        assert.equal(new Set(all.map((a) => a.attemptId)).size, tasks);
        assert.equal(
            Number(
                sql("SELECT count(*) FROM veriq_attempts WHERE phase IN ('ACTIVATED','RUNNING') AND capacity='HELD'"),
            ),
            tasks,
        );
        const ramp = now() - start;
        write("active", { tasks, ramp });
        const beforeSteady = interval().length;
        const rollingReceipts = [];
        const steadyStart = now();
        for (let w = 0; w < windows; w++) {
            // Spread each 10-second renewal window over the complete device set.
            await concurrent(agents, parallelism, async (d, j) => {
                const due = steadyStart + 10000 * (w + j / agents.length);
                if (due > now()) await sleep(due - now());
                if (failure) throw failure;
                await presence(d);
                for (const a of d.attempts) {
                    const sent = now();
                    await a.act("heartbeat");
                    a.renewed = Math.max(a.renewed, sent);
                }
                if (j % 10 === 0) await query(j / 10 + w);
                if (j % 5 === 0) await event(d.attempts[w % d.slots]);
                const rotate = Math.floor(j / clients.length) % 10 === w % 10;
                if (rotate || j % 20 === 0) {
                    // Serialize per-workspace queue mutations, leaving heartbeats on other devices independent.
                    const group = d.group;
                    group.lane = (group.lane ?? Promise.resolve()).then(async () => {
                        if (j % 20 === 0) await claim(d, true);
                        if (!rotate) return;
                        const old = d.attempts.shift();
                        old.finishing = true;
                        rollingReceipts.push(await finish(old, true));
                        await group.client.api(group.client.root + "runs", {
                            requestId: randomUUID(),
                            publicationId: group.publicationId,
                            matrix: [{ marker: j }],
                        });
                        await claim(d);
                    });
                    await group.lane;
                }
            });
            write("window", { w, elapsedMs: now() - steadyStart });
        }
        const steadyMs = now() - steadyStart;
        const afterSteady = interval().length;
        const completed = tasks + rollingReceipts.length;
        assert.equal(rollingReceipts.length, (windows * agents.length) / 10);
        const reconnectStart = now();
        await concurrent(agents, parallelism, presence);
        const reconnectMs = now() - reconnectStart;
        write("reconnected", { devices: agents.length, reconnectMs });
        const endStart = now();
        const receipts = await concurrent(
            agents.flatMap((d) => d.attempts),
            parallelism,
            async (a, j) => {
                a.finishing = true;
                return finish(a, j % 10 === 0);
            },
        );
        const finishMs = now() - endStart;
        assert.equal(new Set([...receipts, ...rollingReceipts]).size, completed);
        clearInterval(keepAlive);
        await Promise.all([...pending]);
        if (failure) throw failure;
        record();
        const elapsedMs = now() - start;
        const requests = interval();
        const steady = latency(requests.slice(beforeSteady, afterSteady));
        assert.equal(steady.claim.successMs?.count, rollingReceipts.length);
        assert.ok(steady.heartbeat.successMs?.count >= windows * tasks);
        const stats = summary(processes, requests, tasks);
        assert.equal(stats.request.claim.successMs?.count, completed);
        assert.ok(stats.request.heartbeat.successMs?.count >= tasks * windows);
        assert.ok(stats.request.query.successMs?.count >= windows);
        assert.ok(requests.every((r) => r.status < 400));
        const totals = sql(
            "SELECT (SELECT COUNT(*) FROM veriq_completion_receipts)," +
                "(SELECT COUNT(*) FROM veriq_attempts WHERE phase='CLOSED' " +
                "AND capacity='RELEASED' AND outcome='PASSED')," +
                "(SELECT COALESCE(SUM(occupied),0) FROM veriq_capacity_pools)," +
                "(SELECT SUM(frozen) FROM veriq_capacity_pools)," +
                "(SELECT COUNT(*) FROM veriq_capacity_reservations WHERE state='RELEASED')," +
                "(SELECT COALESCE(SUM(size_bytes),0) FROM veriq_artifacts)",
        )
            .split("\t")
            .map(Number);
        assert.deepEqual(totals, [
            (i + 1) * completed,
            (i + 1) * completed,
            0,
            0,
            4 * (i + 1) * completed,
            4096 * (i + 1) * (tasks / 10 + rollingReceipts.length),
        ]);
        for (let j = 0; j < requests.length; j += 500) write("requests", { items: requests.slice(j, j + 500) });
        write("summary", {
            i,
            elapsedMs,
            ramp,
            steadyMs,
            reconnectMs,
            finishMs,
            totals,
            beforeSteady,
            afterSteady,
            steady,
            ...stats,
        });
        console.log(
            JSON.stringify({
                i,
                tasks,
                ramp,
                steadyMs,
                reconnectMs,
                finishMs,
                claim: steady.claim.successMs,
                heartbeat: steady.heartbeat.successMs,
                query: steady.query.successMs,
                api: stats.resources.api,
                totals,
            }),
        );
    } catch (error) {
        clearInterval(keepAlive);
        await Promise.all([...pending]);
        // Keep measurements on overload, without recording device identifiers, tokens or server payloads.
        const requests = interval();
        for (let j = 0; j < requests.length; j += 500) write("partialRequests", { items: requests.slice(j, j + 500) });
        write("aborted", { i, elapsedMs: now() - start, request: latency(requests) });
        throw error;
    } finally {
        clearInterval(keepAlive);
        clearInterval(timer);
        await Promise.all([...pending]);
    }
}

export async function run() {
    assert.ok(env.RESULTS && env.API_LOG && env.API_PID && env.MYSQL_PID);
    const devices = positive(env.DEVICES, 5000);
    const tasks = tiers.get(devices);
    assert.ok(tasks, "Use 20, 200, 1000 or 5000 devices");
    const windows = positive(env.WINDOWS ?? 3, 60);
    const rounds = positive(env.ROUNDS ?? 3, 12);
    const parallelism = positive(env.PARALLELISM ?? 12, 48);
    const sql = isolatedDatabase(),
        write = writer(env.RESULTS);
    write("environment", {
        devices,
        tasks,
        windows,
        rounds,
        parallelism,
        workspaces: Math.ceil(devices / 50),
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        system: env.BENCH_ENV,
    });
    const state = await prepare(devices, tasks, sql);
    for (let i = 0; i <= rounds; i++) await round(state, write, sql, i, tasks, windows, parallelism);
}
if (import.meta.main) await run();
