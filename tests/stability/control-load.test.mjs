import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { concurrent, summary, tiers } from "../../benchmarks/control-load.mjs";

test("control load scales slots per device and preserves results under bounded concurrency", async () => {
    assert.deepEqual(
        [...tiers],
        [
            [20, 20],
            [200, 400],
            [1000, 2000],
            [5000, 10000],
        ],
    );
    let running = 0,
        max = 0;
    const result = await concurrent([3, 2, 1, 0], 2, async (n) => {
        running++;
        max = Math.max(max, running);
        await sleep(n);
        running--;
        return n;
    });
    assert.equal(max, 2);
    assert.deepEqual(result, [3, 2, 1, 0]);
    const seen = [];
    await assert.rejects(
        concurrent([1, 2, 3], 1, async (n) => {
            seen.push(n);
            throw new Error("aborted");
        }),
        /aborted/,
    );
    assert.deepEqual(seen, [1]);
});

test("server cost and lock waits come from deltas and empty claims stay separate", () => {
    const metric = (cpu, waits, ms) => ({
        roles: { api: { rssMiB: 52, cpuSeconds: cpu } },
        db: {
            Threads_connected: 7,
            Innodb_row_lock_waits: waits,
            Innodb_row_lock_time: ms,
        },
    });
    const s = summary(
        [metric(14, 3, 100), metric(15, 5, 112)],
        [
            { route: "claim", status: 200, ms: 100 },
            { route: "emptyClaim", status: 204, ms: 300 },
            { route: "heartbeat", status: 200, ms: 5 },
            { route: "heartbeat", status: 503, ms: 2 },
        ],
        1,
    );
    assert.equal(s.resources.api.cpuSecondsPer1000, 250);
    assert.equal(s.request.claim.successMs.p95, 100);
    assert.equal(s.request.heartbeat.failureRate, 0.5);
    assert.equal(s.lockWaits, 2);
    assert.equal(s.lockMs, 12);
});
