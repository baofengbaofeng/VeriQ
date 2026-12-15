// Recompute the published slot table from bounded, gzip-compressed Linux NDJSON recordings.
// The benchmark emits receipt hashes and request categories, never tokens or HTTP bodies.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { distribution, latency, resourceSummary } from "../../../benchmarks/measure.mjs";

function load(mode) {
    const raw = gunzipSync(readFileSync(new URL("./samples/" + mode + ".ndjson.gz", import.meta.url)), {
        maxOutputLength: 32 * 1024 ** 2,
    });
    const rows = raw
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
    assert.equal(rows[0].event, "environment");
    assert.equal(rows[0].mode, mode);
    assert.equal(rows.at(-1).event, "finished");
    assert.equal(rows.at(-1).mode, mode);
    assert.equal(rows[0].rounds, 3);
    assert.ok(!rows.some((r) => r.event === "aborted"));
    return { rows, digest: createHash("sha256").update(raw).digest("hex") };
}
const round = (n) => Math.round(n * 1000) / 1000;
export function slots() {
    const browser = load("browser"),
        restart = load("restart");
    const config = browser.rows[0];
    assert.deepEqual(config.slotsList, [1, 2, 4, 8]);
    const attempts = new Set(),
        receipts = new Set(),
        runs = new Set(),
        groups = [];
    let active = null,
        files = 0;
    for (const event of browser.rows) {
        switch (event.event) {
            case "start":
                assert.equal(active, null);
                active = { slots: event.slots, i: event.i, samples: [], verified: [] };
                break;
            case "submitted":
                assert.equal(event.slots, active.slots);
                assert.equal(event.tasks, config.tasks);
                assert.ok(!runs.has(event.runId));
                runs.add(event.runId);
                active.id = event.runId;
                break;
            case "process":
                active.samples.push(event);
                break;
            case "server":
                active.requests = event.records;
                break;
            case "verified":
                assert.equal(event.runId, active.id);
                assert.equal(event.outcome, "PASSED");
                assert.ok(!attempts.has(event.attempt) && !receipts.has(event.receiptHash));
                attempts.add(event.attempt);
                receipts.add(event.receiptHash);
                assert.equal(event.artifacts.length, 2);
                for (const hash of [...event.artifacts, event.receiptHash]) assert.match(hash, /^[0-9a-f]{64}$/);
                files += event.artifacts.length;
                active.verified.push(event);
                break;
            case "summary": {
                const { slots, i, samples, requests, id, verified } = active;
                assert.equal(event.runId, id);
                assert.equal(event.slots, slots);
                assert.equal(event.i, i);
                assert.equal(event.cold, i === 0);
                assert.ok(event.peak > 0 && event.peak <= slots);
                assert.equal(event.observedRequestedSlots, event.peak === slots);
                assert.equal(verified.length, config.tasks);
                assert.equal(event.successes, config.tasks);
                assert.equal(event.failureRate, 0);
                assert.equal(
                    event.evidenceBytesPerTask,
                    verified.reduce((a, r) => a + r.evidenceBytes, 0) / config.tasks,
                );
                assert.equal(event.requests, requests.length);
                assert.deepEqual(event.server, latency(requests));
                assert.deepEqual(
                    event.resources,
                    resourceSummary(samples, event.elapsedMs, requests.length, config.tasks),
                );
                assert.ok(Math.abs(event.successPerMinute - (config.tasks * 60000) / event.elapsedMs) < 1e-6);
                groups.push(event);
                active = null;
                break;
            }
        }
    }
    assert.equal(active, null);
    assert.equal(runs.size, config.slotsList.length * (config.rounds + 1));
    const restartMs = restart.rows.filter((r) => r.event === "restart").map((r) => round(r.ms));
    assert.equal(restartMs.length, 3);
    return {
        rawSha256: { browser: browser.digest, restart: restart.digest },
        tasksPerRound: config.tasks,
        waitMs: config.delay,
        attempts: attempts.size,
        receipts: receipts.size,
        files,
        restartMs,
        table: config.slotsList.map((slots) => {
            const rows = groups.filter((g) => g.slots === slots);
            assert.deepEqual(
                rows.map((r) => r.i),
                [0, 1, 2, 3],
            );
            const steady = rows.slice(1);
            const median = (read) => round(distribution(steady.map(read)).p50);
            const max = (read) => round(Math.max(...steady.map(read)));
            return {
                slots,
                peaks: rows.map((g) => g.peak),
                observedInAllRounds: rows.every((g) => g.observedRequestedSlots),
                coldPerMinute: round(rows[0].successPerMinute),
                steadyMedianPerMinute: median((g) => g.successPerMinute),
                steadyMedianCpuSecondsPerTask: median((g) => g.resources.cpuSecondsPerTask),
                steadyPeakTreeMiB: max((g) => g.resources.treePeakMiB),
                steadyMedianReadBytes: median((g) => g.resources.readBytes),
                steadyMedianWriteBytes: median((g) => g.resources.writeBytes),
                steadyMedianApiCpuPer1000: median((g) => g.resources.apiCpuSecondsPer1000),
                steadyMedianEvidenceBytesPerTask: median((g) => g.evidenceBytesPerTask),
                steadyWorstClaimP95Ms: max((g) => g.server.claim.successMs.p95),
                steadyWorstQueryP95Ms: max((g) => g.server.query.successMs.p95),
                heartbeatSamples: rows.reduce((a, g) => a + (g.server.heartbeat.successMs?.count ?? 0), 0),
            };
        }),
    };
}
if (import.meta.main) console.log(JSON.stringify(slots(), null, 2));
