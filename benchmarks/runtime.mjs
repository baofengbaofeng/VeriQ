// Isolated Linux API + compiler, built runtime and Chromium, as for tests/integration/runtime/full-stack.mjs.
// VERIQ_A=http://127.0.0.1:8080 VERIQ_ADMIN_PASSWORD=... VERIQ_BENCH_ISOLATED=1 node benchmarks/runtime.mjs browser
// Use "idle" for P01, "restart" for the P02 idle crash probe. Each invocation creates devices and stores runs.
// For P04/P05 set API_LOG (dedicated server's stderr, LOG_LEVEL=NOTICE), API_PID, MYSQL_PID, MYSQL_DEFAULTS
// (mysql client defaults file), UI_PID, COMPILER_PID, and BENCH_ENV (public DB/browser/network description).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { createConnection } from "node:net";
import { cpus, tmpdir, release, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { database, distribution, latency, readInterval, resourceSummary, sample, writer } from "./measure.mjs";

const env = process.env;
const now = () => performance.now();
export function positive(value, limit = Number.MAX_SAFE_INTEGER) {
    const n = Number(value);
    assert.ok(Number.isSafeInteger(n) && n > 0 && n <= limit, "Expected a positive integer within bounds");
    return n;
}

async function poll(label, read, timeout = 180000, interval = 500) {
    const end = now() + timeout;
    do {
        const result = await read();
        if (result) return result;
        await sleep(interval);
    } while (now() < end);
    throw new Error(`Timed out waiting for ${label}`);
}

export async function control(origin, password, workspaceId) {
    const server = new URL(origin);
    assert.ok(
        ["http:", "https:"].includes(server.protocol) &&
            server.hostname === "127.0.0.1" &&
            !server.username &&
            !server.password &&
            server.pathname === "/" &&
            password &&
            env.VERIQ_BENCH_ISOLATED === "1",
        "Set VERIQ_BENCH_ISOLATED=1 only for a dedicated 127.0.0.1 API and disposable database",
    );
    let actor, expires, workspace;
    async function api(path, body, status = 200, token = actor, extra = {}) {
        const res = await fetch(new URL(`/api/v1/${path}`, server), {
            method: body === undefined ? "GET" : "POST",
            redirect: "error",
            signal: AbortSignal.timeout(15000),
            headers: {
                "content-type": "application/json",
                ...(token ? { authorization: `Bearer ${token}` } : {}),
                ...extra,
            },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, status, `${path} HTTP status`);
        if (res.status === 204) return null;
        if (res.headers.get("content-type") === "application/octet-stream") return Buffer.from(await res.arrayBuffer());
        return res.json();
    }
    async function refresh() {
        if (now() < expires) return;
        const login = await api("login", { email: "admin@example.test", password }, 200, null);
        actor = login.token;
        const id = workspaceId ?? login.workspaces[0].workspaceId;
        assert.ok(
            login.workspaces.some((row) => row.workspaceId === id),
            "Unknown benchmark workspace",
        );
        if (workspace) assert.equal(id, workspace);
        workspace = id;
        expires = now() + 10 * 3600000;
    }
    await refresh();
    const root = `workspaces/${workspace}/`;
    async function enroll(slots) {
        const grant = await api(`${root}devices`, { name: `bench-${randomUUID()}`, quota: slots });
        return api("runtime/enroll", { enrollmentToken: grant.enrollmentToken }, 200, null);
    }
    async function publish() {
        const source = `export default async function test({page,expect,data}){
            await expect(page.locator("p")).toHaveCount(0);
            await page.setContent("<p>"+data.marker+"</p>");
            await page.waitForTimeout(data.delay);
            await expect(page.locator("p")).toHaveText(data.marker);
        }`;
        const compile = await api(`${root}publications`, { title: "slot isolation", source, timeoutMs: 120000 }, 202);
        return poll("compilation", async () => {
            const row = await api(`${root}compilations/${compile.compilationId}`);
            assert.notEqual(row.state, "FAILED", "Benchmark compilation failed");
            return row.state === "PUBLISHED" && row;
        });
    }
    return { origin: server.origin, api, workspace, root, refresh, enroll, publish };
}

async function withAgent(service, slots, run) {
    const device = await service.enroll(slots);
    const directory = await mkdtemp(join(tmpdir(), "veriq-bench-"));
    const profile = join(directory, "profile");
    const token = join(directory, "token");
    const childEnv = {
        VERIQ_SERVER: service.origin,
        VERIQ_PROFILE: profile,
        VERIQ_TOKEN_FILE: token,
        VERIQ_LIMIT: String(slots),
    };
    for (const key of [
        "PATH",
        "HOME",
        "VERIQ_SUPERVISOR",
        "VERIQ_TRUSTED_TESTS",
        "VERIQ_WORKER",
        "PLAYWRIGHT_BROWSERS_PATH",
    ]) {
        if (env[key]) childEnv[key] = env[key];
    }
    const command = env.VERIQ_AGENT ?? resolve(env.CARGO_TARGET_DIR ?? "target", "debug/veriq-agent");
    let agent, exit, previousNonce;
    function alive() {
        assert.ok(agent.pid && agent.exitCode === null && agent.signalCode === null, "Unexpected Agent exit");
        return agent.pid;
    }
    async function status() {
        alive();
        try {
            const nonce = await readFile(join(profile, "nonce"), "utf8");
            if (nonce === previousNonce) return;
            const socket = createConnection(join(profile, "agent.sock"));
            socket.setTimeout(1500, () => socket.destroy(new Error("IPC timeout")));
            const id = randomUUID();
            socket.write(
                `${JSON.stringify({
                    v: 1,
                    op: "status",
                    nonce,
                    id,
                    user: "local",
                    device: device.runtimeId,
                    workspace: service.workspace,
                })}\n`,
            );
            let reply = "";
            for await (const chunk of socket) reply += chunk;
            const data = JSON.parse(reply);
            assert.ok(data.ok && data.id === id, "Unexpected IPC response");
            return data.data;
        } catch (error) {
            if (!["ENOENT", "ECONNREFUSED", "ECONNRESET"].includes(error.code)) throw error;
        }
    }
    async function start() {
        agent = spawn(command, [], { env: childEnv, stdio: "ignore" });
        exit = new Promise((resolve) => agent.once("close", (code, signal) => resolve([code, signal])));
        await once(agent, "spawn");
        return poll("queryable Agent IPC", status, 45000, 100);
    }
    try {
        await writeFile(token, device.token, { mode: 0o600 });
        const started = now();
        await start();
        return await run({
            profile,
            device,
            alive,
            coldMs: now() - started,
            async restart() {
                alive();
                previousNonce = await readFile(join(profile, "nonce"), "utf8");
                const began = now();
                agent.kill("SIGKILL");
                const [, signal] = await exit;
                assert.equal(signal, "SIGKILL");
                const state = await start();
                assert.equal(state.running, 0);
                const ms = now() - began;
                if (state.reason === "recovering") {
                    assert.equal(state.readOnly, true);
                    assert.equal(state.online, false);
                    assert.equal(state.available, 0);
                    await poll("restored server session", async () => (await status())?.online, 45000, 200);
                }
                return ms;
            },
        });
    } finally {
        try {
            if (agent?.pid && agent.exitCode === null && agent.signalCode === null) {
                agent.kill("SIGTERM");
                const [code] = await exit;
                assert.equal(code, 0, "Agent shutdown failed");
            }
        } finally {
            await rm(directory, { force: true, recursive: true });
        }
    }
}

export function checkRows(result, count) {
    const rows = result.items;
    assert.equal(result.total, count, "Unexpected attempt count");
    assert.equal(rows.length, count);
    assert.equal(new Set(rows.map((row) => row.jobId)).size, count, "Duplicate job");
    const grants = rows.map((row) => row.attemptId).filter(Boolean);
    assert.equal(grants.length, new Set(grants).size, "Duplicate grant");
    return rows;
}

// Re-read every acknowledged receipt and object at the end of the soak. Stream the
// append-only evidence index from disk so browser evidence never accumulates in RAM.
async function auditEvidence(service, output) {
    const records = createInterface({ input: createReadStream(output), crlfDelay: Infinity });
    let checked = 0;
    for await (const line of records) {
        const record = JSON.parse(line);
        if (record.event !== "verified") continue;
        await service.refresh();
        const path = `reports/${record.attempt}`;
        const report = await service.api(path);
        assert.equal(createHash("sha256").update(report.receipt).digest("hex"), record.receiptHash);
        assert.equal(report.capacity, "RELEASED");
        assert.equal(report.evidence, "ACKNOWLEDGED");
        assert.deepEqual(report.manifest.artifacts, record.artifacts);
        for (const digest of record.artifacts) {
            const bytes = await service.api(`${path}/artifacts/${digest}`);
            assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
        }
        checked++;
    }
    assert.ok(checked, "No verified receipts in soak");
    return checked;
}

async function verify(service, agent, row, runId, publicationId, receipts, write) {
    const path = `reports/${row.attemptId}`;
    const report = await service.api(path);
    assert.equal(report.runId, runId);
    assert.equal(report.publicationId, publicationId);
    assert.equal(report.capacity, "RELEASED");
    assert.equal(report.evidence, "ACKNOWLEDGED");
    assert.ok(report.receipt && !receipts.has(report.receipt), "Receipt missing or reused");
    receipts.add(report.receipt);
    assert.equal(report.proof.device_id, agent.device.runtimeId);
    assert.equal(report.proof.attempt_id, row.attemptId);
    assert.equal(report.proof.fence, Number(row.fencingToken));
    assert.ok(report.proof.gate_closed && report.proof.drained);
    assert.equal(report.outcome, row.outcome);
    const local = JSON.parse(
        await readFile(join(agent.profile, "execution", "attempts", row.attemptId, "stopped.json"), "utf8"),
    );
    assert.deepEqual(local.proof, report.proof);
    assert.deepEqual(
        local.artifacts.map((a) => a.sha256),
        report.manifest.artifacts,
    );
    assert.equal(local.artifacts.length, 2);
    let evidenceBytes = 0;
    for (const artifact of local.artifacts) {
        const data = await service.api(`${path}/artifacts/${artifact.sha256}`);
        assert.equal(createHash("sha256").update(data).digest("hex"), artifact.sha256);
        evidenceBytes += data.length;
    }
    write("verified", {
        runId,
        attempt: row.attemptId,
        fence: row.fencingToken,
        outcome: row.outcome,
        evidenceBytes,
        receiptHash: createHash("sha256").update(report.receipt).digest("hex"),
        artifacts: report.manifest.artifacts,
    });
    return evidenceBytes;
}

const pids = { api: env.API_PID, compiler: env.COMPILER_PID, mysql: env.MYSQL_PID, ui: env.UI_PID };
async function measure({ service, publication, agent, config, write, idle }) {
    const { tasks, delay, seconds, slots } = config;
    const samples = [];
    const observe = () => {
        const point = sample(agent.alive(), pids);
        samples.push(point);
        write("process", point);
    };
    const dbStart = database(env.MYSQL_DEFAULTS);
    const finishLog = readInterval(env.API_LOG);
    const begin = now();
    observe();
    let peak = 0,
        rows = [],
        runId;
    if (idle) {
        while (now() - begin < seconds * 1000) {
            await sleep(1000);
            observe();
        }
    } else {
        const matrix = Array.from({ length: tasks }, () => ({ marker: randomUUID(), delay }));
        const publicationId = publication.publicationId;
        const run = await service.api(`${service.root}runs`, { publicationId, requestId: randomUUID(), matrix });
        runId = run.runId;
        write("submitted", { runId, tasks, slots });
        rows = await poll(
            "receipts",
            async () => {
                const result = await service.api(`${service.root}runs/${runId}?page=1&size=100`);
                const current = checkRows(result, tasks);
                const active = current.filter((row) => ["ACTIVATED", "RUNNING"].includes(row.phase)).length;
                peak = Math.max(peak, active);
                assert.ok(peak <= slots, "Exceeded device limit");
                observe();
                return current.every((row) => row.phase === "CLOSED") && current;
            },
            180000 + tasks * (delay + 30000),
        );
    }
    const elapsedMs = now() - begin;
    const logs = finishLog();
    const dbEnd = database(env.MYSQL_DEFAULTS);
    if (logs) write("server", { records: logs });
    const resources = resourceSummary(samples, elapsedMs, logs?.length, rows.length);
    const result = {
        runId,
        elapsedMs,
        slots,
        peak,
        resources,
        dbStart,
        dbEnd,
        requests: logs?.length ?? null,
        server: logs ? latency(logs) : null,
    };
    if (logs) {
        const threshold = (route, field, limit) => {
            const metric = result.server[route].successMs?.[field];
            return metric === undefined ? null : metric <= limit;
        };
        result.withinTargets = {
            claimP95: threshold("claim", "p95", 200),
            heartbeatP99: threshold("heartbeat", "p99", 500),
            queryP95: threshold("query", "p95", 200),
        };
    }
    if (idle) {
        result.cpuWithinTarget = resources.agentOneCorePercent <= 1;
        result.memoryWithinTarget = resources.rssMiB.agent.max <= 80;
        result.supervisorWithinTarget = resources.supervisorMaxMiB === null ? null : resources.supervisorMaxMiB <= 20;
        return result;
    }
    const successes = rows.filter((row) => row.outcome === "PASSED").length;
    let bytes = 0;
    const receipts = new Set();
    for (const row of rows)
        bytes += await verify(service, agent, row, runId, publication.publicationId, receipts, write);
    return {
        ...result,
        successes,
        successPerMinute: (successes * 60000) / elapsedMs,
        failureRate: 1 - successes / tasks,
        evidenceBytesPerTask: bytes / tasks,
        observedRequestedSlots: peak === slots,
    };
}

export function sustainedGrowth(windows) {
    return windows.length >= 3 && windows.slice(1).every((value, i) => value > windows[i]);
}

export async function run(mode) {
    assert.ok(["idle", "restart", "browser", "soak"].includes(mode), "Use idle, restart, browser or soak");
    const slotsList = (env.SLOTS ?? (mode === "browser" ? "1,2,4,8" : "1")).split(",").map((n) => positive(n, 8));
    if (mode === "soak") assert.equal(slotsList.length, 1, "Select one slot count per soak");
    const rounds = positive(env.ROUNDS ?? 3);
    const tasks = positive(env.TASKS ?? 16, 100);
    const delay = positive(env.DELAY_MS ?? 12000, 90000);
    const seconds = positive(env.SECONDS_TO_RUN ?? (mode === "soak" ? 604800 : 1800));
    const windowSize = positive(env.WINDOW_BATCHES ?? 10);
    const output = env.RESULTS ?? `veriq-${mode}-${Date.now()}.ndjson`;
    const write = writer(output);
    console.log("Raw results", output);
    write("environment", {
        mode,
        slotsList,
        rounds,
        tasks,
        delay,
        seconds,
        windowSize,
        platform: process.platform,
        arch: process.arch,
        os: release(),
        node: process.version,
        cpu: cpus()[0]?.model,
        ram: totalmem(),
        environment: env.BENCH_ENV ?? null,
    });
    try {
        const service = await control(env.VERIQ_A, env.VERIQ_ADMIN_PASSWORD);
        const idle = mode === "idle",
            soak = mode === "soak",
            restart = mode === "restart";
        const publication = idle || restart ? null : await service.publish();
        if (publication) write("publication", { inventory: publication.inventory, sha256: publication.sha256 });
        for (const slots of slotsList) {
            const values = [];
            const config = { slots, tasks, delay, seconds };
            await withAgent(service, slots, async (agent) => {
                write("startup", { slots, ms: agent.coldMs });
                const started = now();
                const windows = [],
                    batch = [];
                for (let i = 0; soak ? now() - started < seconds * 1000 : i < rounds + (publication ? 1 : 0); i++) {
                    await service.refresh();
                    if (restart) {
                        const ms = await agent.restart();
                        values.push(ms);
                        write("restart", { i, ms, withinTarget: ms <= 10000 });
                        continue;
                    }
                    const cold = Boolean(publication && i === 0);
                    write("start", { i, slots, cold });
                    const result = await measure({ service, publication, agent, config, write, idle });
                    write("summary", { i, cold, ...result });
                    if (!idle) assert.equal(result.failureRate, 0, "Browser case failure");
                    if (cold) continue;
                    if (!soak) values.push(idle ? result.resources.agentOneCorePercent : result.successPerMinute);
                    else {
                        batch.push(result.resources.rssMiB.agent.p50);
                        if (batch.length === windowSize) {
                            windows.push(distribution(batch).p50);
                            batch.length = 0;
                            const last = windows.slice(-3);
                            write("rssWindow", {
                                slots,
                                tasksPerWindow: tasks * windowSize,
                                agentMedianMiB: last.at(-1),
                                reviewGrowth: sustainedGrowth(last),
                            });
                        }
                    }
                    agent.alive();
                }
                if (soak)
                    write("soak", {
                        elapsedMs: now() - started,
                        windows: windows.length,
                        fullDuration: seconds >= 604800,
                    });
            });
            if (!soak) {
                const metric = restart ? "restartMs" : idle ? "agentOneCorePercent" : "successPerMinute";
                const summary = { slots, metric, distribution: distribution(values) };
                write("rounds", summary);
                console.log(summary);
            }
        }
        if (soak) write("evidenceAudit", { receipts: await auditEvidence(service, output) });
        write("finished", { mode });
    } catch (error) {
        write("aborted", { mode, code: error.code ?? error.name });
        throw error;
    }
}

if (import.meta.main) await run(process.argv[2]);
