// node benchmarks/review.mjs previous.ndjson current.ndjson
// P05 screening only. A missing observer is an unknown result. A >10% increase requires review.
import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { distribution } from "./measure.mjs";

async function read(path) {
    const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    const metrics = new Map();
    let config,
        finished = false;
    for await (const line of lines) {
        const { event, at, ...row } = JSON.parse(line);
        if (event === "environment") config = row;
        if (event === "finished") finished = true;
        if (event !== "summary" || row.cold) continue;
        assert.ok(row.failureRate === 0 && row.observedRequestedSlots, "Failed or under-capacity sample");
        const record = (name, value) => {
            const key = `${row.slots} slots / ${name}`;
            if (!metrics.has(key)) metrics.set(key, []);
            if (Number.isFinite(value)) metrics.get(key).push(value);
        };
        record("apiCpuSecondsPer1000", row.resources.apiCpuSecondsPer1000);
        record("apiPeakMiB", row.resources.rssMiB.api?.max);
        record("evidenceBytesPerTask", row.evidenceBytesPerTask);
        record("mysqlConnections", row.dbEnd?.Threads_connected);
        for (const key of ["Innodb_row_lock_time", "Innodb_row_lock_waits"])
            record(key, row.dbEnd?.[key] - row.dbStart?.[key]);
        for (const [role, stat] of Object.entries(row.resources.rssMiB)) {
            if (role !== "api") record(`${role}PeakMiB`, stat.max);
        }
    }
    assert.ok(
        finished && config.mode === "browser" && config.environment && metrics.size,
        "Need a finished browser run with BENCH_ENV",
    );
    return { config, metrics };
}

export async function review(previous, current) {
    const a = await read(previous),
        b = await read(current);
    assert.deepEqual(a.config, b.config, "Benchmark environment or workload changed");
    const rows = [];
    for (const key of new Set([...a.metrics.keys(), ...b.metrics.keys()])) {
        const baseline = a.metrics.get(key) ?? [],
            candidate = b.metrics.get(key) ?? [];
        const before = distribution(baseline)?.p50,
            after = distribution(candidate)?.p50;
        const verdict =
            baseline.length < 3 || candidate.length < 3 ? "unknown" : after > 1.1 * before ? "review" : "within";
        rows.push({ key, before, after, verdict });
    }
    return rows;
}
if (import.meta.main) {
    const rows = await review(process.argv[2], process.argv[3]);
    console.table(rows);
    if (rows.some((row) => row.verdict !== "within")) process.exitCode = 1;
}
