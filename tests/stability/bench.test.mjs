import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { distribution, latency, readInterval, resourceSummary, sample, writer } from "../../benchmarks/measure.mjs";
import { checkRows, control, sustainedGrowth } from "../../benchmarks/runtime.mjs";

test(
    "dedicated API stderr counts only the measured interval, excluding empty claims and failures from " +
        "granted latency",
    (t) => {
        const dir = mkdtempSync(join(tmpdir(), "veriq-bench-test-"));
        t.after(() => rmSync(dir, { force: true, recursive: true }));
        const log = join(dir, "api");
        const emit = (route, status, sec) =>
            appendFileSync(
                log,
                `[NOTICE] _com_request_out||uri=/api/v1/${route}||errno=${status}||proc_time=${sec}\n`,
            );
        emit("runtime/claims", 200, 20);
        const end = readInterval(log);
        emit("runtime/claims", 200, 0.02);
        emit("runtime/claims", 204, 30);
        emit("runtime/claims", 503, 2);
        emit("runtime/attempts/{id}/heartbeat", 200, 0.4);
        emit("workspaces/{id}/runs/{id}", 200, 0.12);
        const rows = end();
        const result = latency(rows);
        assert.equal(result.emptyClaim.successMs.max, 30000);
        assert.equal(result.claim.successMs.p95, 20);
        assert.equal(result.claim.failureRate, 0.5);
        assert.equal(result.query.successMs.p95, 120);
        assert.equal(result.heartbeat.successMs.p99, 400);
        const out = join(dir, "results");
        writer(out)("server", { rows });
        assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).rows, rows);
        assert.throws(() => writer(out), { code: "EEXIST" });
    },
);

test("rank statistics and sustained growth warnings", () => {
    assert.deepEqual(distribution(Array.from({ length: 100 }, (_, i) => 100 - i)), {
        count: 100,
        p50: 50,
        p95: 95,
        p99: 99,
        max: 100,
    });
    assert.equal(distribution([]), null);
    assert.equal(sustainedGrowth([1, 1, 3]), false);
    assert.equal(sustainedGrowth([1, 2]), false);
    assert.equal(sustainedGrowth([1, 2, 3]), true);
});

test("Linux sampler reads live RSS and summarizes CPU per core", { skip: process.platform !== "linux" }, () => {
    const first = sample(process.pid);
    assert.ok(first.roles.agent.rssMiB > 0);
    const last = structuredClone(first);
    last.roles.agent.cpuSeconds += 0.5;
    last.treeSeconds += 1;
    const stats = resourceSummary([first, last], 1000, 0, 2);
    assert.equal(Math.round(stats.agentOneCorePercent), 50);
    assert.ok(Math.abs(stats.cpuSecondsPerTask - 0.5) < 1e-9);
    assert.equal(stats.apiCpuSecondsPer1000, null);
});

test("attempt and job uniqueness, disposable API restriction", async () => {
    const a = { jobId: "job", attemptId: "attempt" };
    assert.throws(() => checkRows({ total: 2, items: [a, a] }, 2), /Duplicate job/);
    assert.throws(() => checkRows({ total: 2, items: [a, { ...a, jobId: "other" }] }, 2), /Duplicate grant/);
    assert.throws(() => checkRows({ total: 3, items: [a, a] }, 2), /Unexpected attempt count/);
    await assert.rejects(control("https://example.test", "placeholder"), /disposable/);
});

test("P05 comparison requires matched configurations and flags a >10% increase", async (t) => {
    const { review } = await import("../../benchmarks/review.mjs");
    const dir = mkdtempSync(join(tmpdir(), "veriq-bench-compare-"));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    function fixture(name, storage, environment) {
        const path = join(dir, name);
        const log = writer(path);
        log("environment", { mode: "browser", environment });
        for (let i = 0; i < 3; i++)
            log("summary", {
                slots: 1,
                failureRate: 0,
                observedRequestedSlots: true,
                resources: { rssMiB: {} },
                evidenceBytesPerTask: storage,
            });
        log("finished", {});
        return path;
    }
    const first = fixture("before", 100, "A");
    const rows = await review(first, fixture("after", 111, "A"));
    assert.equal(rows.find((row) => row.key.endsWith("evidenceBytesPerTask")).verdict, "review");
    assert.equal(rows.find((row) => row.key.endsWith("apiPeakMiB")).verdict, "unknown");
    await assert.rejects(review(first, fixture("wrong", 110, "B")), /workload changed/);
});

test(
    "Linux sampler includes live descendants when task children files are unavailable",
    { skip: process.platform !== "linux" },
    async (t) => {
        const { fork } = await import("node:child_process");
        const { once } = await import("node:events");
        const child = fork("-e", ["process.send('ready'); setInterval(() => {}, 1000)"], {
            execArgv: [],
            silent: true,
        });
        t.after(() => child.kill());
        await once(child, "message");
        const { roles, treeMiB } = sample(process.pid);
        assert.ok(roles.node?.count > 0);
        assert.ok(treeMiB > roles.agent.rssMiB);
    },
);
