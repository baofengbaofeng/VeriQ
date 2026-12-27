import assert from "node:assert/strict";
import test from "node:test";
import { cancelTarget, newerSnapshot, visibility } from "../src/renderer/ipc/concurrency";
import type { Slot, Snapshot } from "../src/shared/concurrency";

test("cancellation stays bound to the confirmed attempt, fence, state and slot", () => {
    const selected: Slot = { slot: 2, state: "running", attempt: "A", generation: 7 };
    assert.deepEqual(cancelTarget(selected, { ...selected }), { op: "cancel", ...selected });
    for (const changes of [{ generation: 8 }, { slot: 1 }, { state: "preparing" as const }, { attempt: "B" }])
        assert.equal(cancelTarget(selected, { ...selected, ...changes }), undefined);
    assert.equal(cancelTarget(selected, undefined), undefined);
    for (const state of ["idle", "quarantined", "reconciling", "stopping", "draining"] as const) {
        const blocked = { ...selected, state };
        assert.equal(cancelTarget(blocked, blocked), undefined);
    }
});

test("missing, offline, expired and live readings cannot be confused", () => {
    const now = Date.now();
    const reading = { online: true, updatedAt: new Date(now).toISOString() } as Snapshot;
    assert.equal(visibility(undefined, now), "empty");
    assert.equal(visibility({ ...reading, online: false }, now), "offline");
    assert.equal(visibility(reading, now + 10000), "stale");
    assert.equal(visibility({ ...reading, updatedAt: "bad" }, now), "stale");
    assert.equal(visibility(reading, now + 1000), "live");
});

test("reject old snapshots across a reconnect even when the wall clock regresses", () => {
    const first = {
        snapshotVersion: "0000000000000001ffffffffffffffff",
        device: "A",
        updatedAt: "2030-01-01",
    } as Snapshot;
    const restart = { ...first, snapshotVersion: "00000000000000020000000000000001", updatedAt: "2029-01-01" };
    assert.ok(newerSnapshot(undefined, first));
    assert.ok(newerSnapshot(first, restart));
    assert.ok(!newerSnapshot(restart, first));
    assert.ok(!newerSnapshot(restart, restart));
    assert.ok(!newerSnapshot(restart, { ...restart, snapshotVersion: "3" }));
    assert.ok(newerSnapshot(restart, { ...first, device: "B" }));
});
