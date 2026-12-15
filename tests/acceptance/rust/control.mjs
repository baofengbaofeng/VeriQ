// Replay the synthetic tiers, including rotation while all slots are occupied.
// The first cycle is reported separately from the three subsequent measurements.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { summary, tiers } from "../../../benchmarks/control-load.mjs";
import { latency } from "../../../benchmarks/measure.mjs";

const rounded = (x) => Math.round(x * 1000) / 1000;
export function replayControl(bytes, { interrupted = false } = {}) {
    const records = bytes
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((s) => JSON.parse(s));
    const { event, devices, tasks, windows, rounds, workspaces } = records.shift();
    assert.equal(event, "environment");
    assert.equal(tiers.get(devices), tasks);
    assert.equal(workspaces, Math.ceil(devices / 50));
    assert.equal(windows, 3);
    assert.equal(rounds, 3);
    const rotated = (windows * devices) / 10;
    const completed = tasks + rotated;
    const perRound = 4096 * (tasks / 10 + rotated);
    const rows = [];
    let abort;
    for (let i = 0; i <= rounds; i++) {
        const start = records.shift();
        assert.ok(start.event === "start" && start.i === i && start.cold === (i === 0));
        const p = [],
            requests = [],
            cycles = [];
        let active,
            reconnected,
            partial = false;
        while (records.length && !["summary", "aborted"].includes(records[0].event)) {
            const r = records.shift();
            switch (r.event) {
                case "process":
                    p.push(r);
                    break;
                case "active":
                    active = r;
                    break;
                case "reconnected":
                    reconnected = r;
                    break;
                case "window":
                    cycles.push(r);
                    break;
                case "partialRequests":
                    assert.ok(interrupted && (partial || requests.length === 0));
                    partial = true;
                    requests.push(...r.items);
                    break;
                case "requests":
                    assert.ok(!partial);
                    requests.push(...r.items);
                    break;
                default:
                    assert.fail("Unfinished control load");
            }
        }
        const result = records.shift();
        assert.equal(result.i, i);
        if (result.event === "aborted") {
            assert.ok(interrupted && partial && requests.length && result.elapsedMs > 0);
            assert.deepEqual(latency(requests), result.request);
            if (active) assert.equal(active.tasks, tasks);
            if (reconnected) assert.equal(reconnected.devices, devices);
            assert.ok(cycles.length <= windows);
            cycles.forEach((cycle, index) => assert.equal(cycle.w, index));
            const errors = requests.filter(({ status }) => status >= 400);
            abort = {
                round: i,
                peakConfirmed: active?.tasks ?? null,
                ...(!active
                    ? {
                          ramp: {
                              claims: result.request.claim.successMs?.count ?? 0,
                              activations: result.request.activate.successMs?.count ?? 0,
                              heartbeatFailures: result.request.heartbeat.errors,
                              claimP95: rounded(result.request.claim.successMs.p95),
                          },
                      }
                    : {}),
                elapsedMs: rounded(result.elapsedMs),
                completedWindows: cycles.map((c) => rounded(c.elapsedMs)),
                reconnectMs: reconnected ? rounded(reconnected.reconnectMs) : null,
                requests: requests.length,
                errors: errors.length,
                statusCounts: Object.fromEntries(
                    Object.entries(Object.groupBy(errors, (r) => r.status)).map(([k, v]) => [k, v.length]),
                ),
                failureRate: errors.length / requests.length,
            };
            break;
        }
        assert.ok(!partial);
        assert.equal(active.tasks, tasks);
        assert.equal(active.ramp, result.ramp);
        assert.equal(reconnected.devices, devices);
        assert.equal(reconnected.reconnectMs, result.reconnectMs);
        assert.deepEqual(
            cycles.map((c) => c.w),
            [0, 1, 2],
        );
        assert.ok(p.length >= 2 && requests.every((r) => r.status === 200 || r.status === 204));
        assert.deepEqual(result.totals, [
            completed * (i + 1),
            completed * (i + 1),
            0,
            0,
            4 * completed * (i + 1),
            perRound * (i + 1),
        ]);
        const calc = summary(p, requests, tasks);
        for (const [key, value] of Object.entries(calc)) assert.deepEqual(result[key], value);
        const steady = latency(requests.slice(result.beforeSteady, result.afterSteady));
        assert.deepEqual(result.steady, steady);
        assert.equal(steady.claim.successMs.count, rotated);
        assert.equal(steady.emptyClaim.successMs.count, (windows * devices) / 20);
        assert.equal(steady.query.successMs.count, rotated);
        assert.ok(steady.heartbeat.successMs.count >= tasks * windows);
        const windowMs = cycles.map(({ elapsedMs }, index) => {
            const length = elapsedMs - (cycles[index - 1]?.elapsedMs ?? 0);
            assert.ok(length > 0 && elapsedMs <= result.steadyMs);
            return rounded(length);
        });
        assert.ok(result.steadyMs - cycles.at(-1).elapsedMs < 1000);
        const claim = steady.claim.successMs.p95,
            heartbeat = steady.heartbeat.successMs.p99,
            query = steady.query.successMs.p95;
        rows.push({
            cold: i === 0,
            requests: requests.length,
            claimP95: rounded(claim),
            heartbeatP99: rounded(heartbeat),
            queryP95: rounded(query),
            heartbeats: steady.heartbeat.successMs.count,
            windowMs,
            steadyMs: rounded(result.steadyMs),
            // Extra lease protection on a lagging generator does not count as scheduled throughput.
            targetRenewalsPerSecond: tasks / 10,
            scheduledRenewalsPerSecond: rounded((tasks * windows * 1000) / result.steadyMs),
            extraHeartbeats: steady.heartbeat.successMs.count - tasks * windows,
            overrunMs: rounded(Math.max(0, result.steadyMs - windows * 10000)),
            reconnectMs: rounded(result.reconnectMs),
            finishMs: rounded(result.finishMs),
            latencyWithinTargets: claim <= 200 && heartbeat <= 500 && query <= 200,
            apiCpuSecondsPer1000: rounded(calc.resources.api.cpuSecondsPer1000),
            apiPeakMiB: rounded(calc.resources.api.rssMiB.max),
            peakConnections: calc.connections.max,
            lockWaits: calc.lockWaits,
            lockMs: calc.lockMs,
        });
    }
    assert.equal(records.length, 0);
    assert.equal(Boolean(abort), interrupted);
    return {
        devices,
        tasks,
        workspaces,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        completed: completed * rows.length,
        artifactBytes: perRound * rows.length,
        bytesPerCompletion: rows.length ? rounded(perRound / completed) : null,
        rows,
        ...(abort ? { abort } : {}),
    };
}

function recording(name, devices, interrupted = false) {
    const file = new URL("./samples/control-" + name + ".ndjson.gz", import.meta.url);
    const result = replayControl(gunzipSync(readFileSync(file), { maxOutputLength: 128 * 1024 ** 2 }), { interrupted });
    assert.equal(result.devices, devices);
    return result;
}

export function controlLoad() {
    return [
        recording("20", 20),
        recording("200", 200),
        recording("1000", 1000, true),
        recording("1000-repeat", 1000),
        recording("5000", 5000, true),
        recording("200-repeat", 200),
        recording("5000-repeat", 5000, true),
    ];
}
