import assert from "node:assert/strict";
import type { BigIntStatsFs } from "node:fs";
import fs, { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { claimLoop } from "../src/agent/claim-loop.ts";
import { ExecutionSupervisor } from "../src/execution/supervisor.ts";

const runnerId = "11111111-1111-4111-8111-111111111111";
const clientRequestId = "22222222-2222-4222-8222-222222222222";
const attemptId = "33333333-3333-4333-8333-333333333333";
const capabilities = {
    engineVersion: "0.1.0",
    os: "linux",
    arch: "x64",
    browsers: ["chromium"],
} satisfies Parameters<typeof claimLoop>[0]["capabilities"];
const pendingBytes = `${JSON.stringify({ runnerId, clientRequestId, capabilities, availableSlots: 1 }, null, 4)}\n`;
const volume = {
    type: 0n,
    bsize: 4096n,
    blocks: 400000n,
    bfree: 300000n,
    bavail: 131072n,
    files: 90000n,
    ffree: 80000n,
} satisfies BigIntStatsFs;

/**
 * Keeps the real supervisor, recovery journal, and claim file, replacing only the OS capacity values and remote
 * transport; paths are accounted separately to cover independent volume queries when the directory exists.
 */
async function fixture(t: TestContext, minimumFreeBytes?: number) {
    const root = await mkdtemp(join(tmpdir(), "vq-disk-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const controller = new AbortController();
    const requests: { path: string; body: unknown }[] = [];
    const client = {
        async request(path: string, _method: string, body: unknown) {
            requests.push({ path, body });
            if (path.endsWith("/claim")) controller.abort();
        },
    } as unknown as Parameters<typeof claimLoop>[0]["client"];
    const supervisor = new ExecutionSupervisor({
        root,
        client,
        releaseDirectory: root,
        browserExecutable: "/unused",
        ...(minimumFreeBytes !== undefined ? { minimumFreeBytes } : {}),
    });
    const states: unknown[] = [];
    return {
        client,
        controller,
        requests,
        root,
        path: join(root, "claim-request.json"),
        work: join(root, "work"),
        supervisor,
        states,
        run: (once = true, observe?: (state: unknown) => void) =>
            claimLoop({
                client,
                supervisor,
                root,
                runnerId,
                capabilities,
                signal: controller.signal,
                once,
                onStateChange: (state: unknown) => {
                    states.push(state);
                    observe?.(state);
                },
            }),
    };
}

for (const target of ["root", "work", "temporary"] as const) {
    test(`an independently full ${target} volume prevents the first claim at the 512 MiB default`, async (t) => {
        const f = await fixture(t);
        await mkdir(f.work);
        const paths = { root: f.root, work: f.work, temporary: tmpdir() };
        t.mock.method(fs, "statfs", async (path: string, options: { bigint: boolean }) => {
            assert.deepEqual(options, { bigint: true });
            return path === paths[target] ? { ...volume, bavail: 131071n } : volume;
        });
        await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_LOW" });
        assert.deepEqual(f.requests, []);
        await assert.rejects(lstat(f.path), { code: "ENOENT" });
    });
}

test("separately observed root, work and temporary volumes admit a claim at the byte threshold", async (t) => {
    const f = await fixture(t);
    await mkdir(f.work);
    const paths: string[] = [];
    t.mock.method(fs, "statfs", async (path: string) => {
        paths.push(path);
        return volume;
    });
    await f.run();
    assert.deepEqual(paths.sort(), [f.root, f.work, tmpdir()].sort());
    assert.equal(f.requests.length, 1);
});

test("a missing work directory uses the existing parent volume without creating work", async (t) => {
    const f = await fixture(t);
    const paths: string[] = [];
    t.mock.method(fs, "statfs", async (path: string) => {
        paths.push(path);
        return volume;
    });
    await f.run();
    assert.deepEqual([...new Set(paths)].sort(), [f.root, tmpdir()].sort());
    assert.equal(f.requests.length, 1);
    await assert.rejects(lstat(f.work), { code: "ENOENT" });
});

test("host minimum is compared as bigint using available blocks at the exact byte boundary", async (t) => {
    const f = await fixture(t, Number.MAX_SAFE_INTEGER);
    const block = 9007199254740990n;
    t.mock.method(fs, "statfs", async () => ({ ...volume, bsize: block, bavail: 1n, bfree: 2n }));
    await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_LOW" });
    assert.deepEqual(f.requests, []);
    t.mock.method(fs, "statfs", async () => ({ ...volume, bsize: block, bavail: 2n }));
    await f.run();
    assert.equal(f.requests.length, 1);
});

for (const minimum of [0, -1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    test(`host minimum rejects an invalid value: ${minimum}`, () => {
        assert.throws(
            () =>
                new ExecutionSupervisor({
                    root: "/unused",
                    minimumFreeBytes: minimum,
                } as ConstructorParameters<typeof ExecutionSupervisor>[0]),
            { message: "INVALID_MINIMUM_FREE_BYTES" },
        );
    });
}

for (const [name, facts] of [
    ["zero block size", { ...volume, bsize: 0n }],
    ["negative available blocks", { ...volume, bavail: -1n }],
    ["number blocks", { ...volume, bavail: 131072 }],
    ["available blocks beyond volume capacity", { ...volume, bavail: volume.blocks + 1n }],
] as const) {
    test(`capacity cannot be confirmed with ${name}`, async (t) => {
        const f = await fixture(t);
        t.mock.method(fs, "statfs", async () => facts);
        await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_UNAVAILABLE" });
        assert.deepEqual(f.requests, []);
    });
}

for (const target of ["root", "work", "temporary"] as const) {
    test(`an unverified ${target} volume uses a fixed reason and leaves pending request bytes intact`, async (t) => {
        const f = await fixture(t);
        await mkdir(f.work);
        await writeFile(f.path, pendingBytes);
        const paths = { root: f.root, work: f.work, temporary: tmpdir() };
        t.mock.method(fs, "statfs", async (path: string) => {
            if (path === paths[target]) throw new Error("private system mount /sensitive");
            return volume;
        });
        await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_UNAVAILABLE" });
        assert.deepEqual(f.requests, []);
        assert.equal(await readFile(f.path, "utf8"), pendingBytes);
    });
}

test("a disk pause takes priority over reading an invalid pending file", async (t) => {
    const f = await fixture(t);
    const unknown = "unparsed pending data\n";
    await writeFile(f.path, unknown);
    t.mock.method(fs, "statfs", async () => ({ ...volume, bavail: 0n }));
    await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_LOW" });
    assert.deepEqual(f.requests, []);
    assert.equal(await readFile(f.path, "utf8"), unknown);
});

test("a non-directory work parent prevents fallback to the Runtime root volume", async (t) => {
    const f = await fixture(t);
    await writeFile(f.work, "not a directory");
    t.mock.method(fs, "statfs", async () => volume);
    await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_UNAVAILABLE" });
    assert.deepEqual(f.requests, []);
});

test("an acknowledged recovery cannot remove a pending request during a disk pause", async (t) => {
    const f = await fixture(t);
    await mkdir(join(f.root, "attempts"), { mode: 0o700 });
    await writeFile(
        join(f.root, "attempts", `${attemptId}.json`),
        JSON.stringify({
            claimRequestId: clientRequestId,
            state: "ALLOCATED",
            work: f.work,
            claim: { attemptId, fencingToken: 1 },
        }),
        { mode: 0o600 },
    );
    await writeFile(f.path, pendingBytes);
    t.mock.method(fs, "statfs", async () => ({ ...volume, bavail: 0n }));
    await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_LOW" });
    assert.deepEqual(
        f.requests.map(({ path }) => path),
        [`/api/v1/runtime/attempts/${attemptId}/reconcile`],
    );
    assert.equal(await readFile(f.path, "utf8"), pendingBytes);
    assert.equal((f.states.at(-1) as { scratchCleanupPending: boolean }).scratchCleanupPending, true);
});

test("a pending identifier kept through low disk remains on a replay rejected as expired", async (t) => {
    const f = await fixture(t);
    await writeFile(f.path, pendingBytes);
    let low = true;
    t.mock.method(fs, "statfs", async () => (low ? { ...volume, bavail: 0n } : volume));
    const claim = t.mock.method(f.client, "request", async (path: string, method: string, body: unknown) => {
        assert.equal(path, "/api/v1/runtime/jobs/claim");
        assert.equal(method, "POST");
        assert.deepEqual(body, JSON.parse(pendingBytes));
        throw new Error("LEASE_EXPIRED");
    });
    await assert.rejects(f.run(), { message: "RUNTIME_STORAGE_LOW" });
    assert.equal(claim.mock.callCount(), 0);
    low = false;
    await assert.rejects(f.run(), { message: "LEASE_EXPIRED" });
    assert.equal(claim.mock.callCount(), 1);
    assert.equal(await readFile(f.path, "utf8"), pendingBytes);
});

test("unknown stop stays quarantined before any disk query or claim", async (t) => {
    const f = await fixture(t);
    await mkdir(join(f.root, "attempts"), { mode: 0o700 });
    await writeFile(
        join(f.root, "attempts", `${attemptId}.json`),
        JSON.stringify({ state: "RUNNING", work: f.work, claim: { attemptId, fencingToken: 1 } }),
        { mode: 0o600 },
    );
    await writeFile(f.path, pendingBytes);
    const inspect = t.mock.method(fs, "statfs", async () => ({ ...volume, bavail: 0n }));
    await assert.rejects(f.run(), { message: "PROCESS_QUARANTINED" });
    assert.deepEqual(
        f.requests.map(({ path }) => path),
        [`/api/v1/runtime/attempts/${attemptId}/reconcile`],
    );
    assert.equal(inspect.mock.callCount(), 0);
    assert.equal(await readFile(f.path, "utf8"), pendingBytes);
    assert.deepEqual(f.states, [{ scratchCleanupPending: true }]);
});

/**
 * The fixture coordinates capacity sampling and business assertions through an explicitly released event, letting
 * virtual time control only the retry interval without also replacing real filesystem scheduling.
 */
function gate() {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
        release = resolve;
    });
    return { promise, resolve: release };
}

/**
 * The virtual clock controls only the existing ten-second polling and blocks the second capacity sample to verify
 * that the same low-disk state is not notified twice; on recovery it sends the previously persisted original
 * request identity.
 */
test("polling publishes pause transitions once and replays the same pending request after recovery", async (t) => {
    const f = await fixture(t);
    await writeFile(f.path, pendingBytes);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const paused = gate();
    const secondSample = gate();
    const allowSecond = gate();
    let samples = 0;
    t.mock.method(fs, "statfs", async (path: string) => {
        if (path === tmpdir() && ++samples === 2) {
            secondSample.resolve();
            await allowSecond.promise;
        }
        return samples < 3 && path === tmpdir() ? { ...volume, bavail: 0n } : volume;
    });
    const worker = f.run(false, (state) => {
        if ((state as { pausedReason?: string }).pausedReason) paused.resolve();
    });
    try {
        await Promise.race([paused.promise, worker]);
        assert.deepEqual(f.states, [{ pausedReason: "RUNTIME_STORAGE_LOW" }]);
        assert.deepEqual(f.requests, []);
        assert.equal(await readFile(f.path, "utf8"), pendingBytes);
        t.mock.timers.tick(9999);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(samples, 1);
        t.mock.timers.tick(1);
        await Promise.race([secondSample.promise, worker]);
        allowSecond.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(f.states, [{ pausedReason: "RUNTIME_STORAGE_LOW" }]);
        assert.deepEqual(f.requests, []);
        t.mock.timers.tick(10000);
        await worker;
        assert.deepEqual(f.states, [{ pausedReason: "RUNTIME_STORAGE_LOW" }, {}]);
        assert.deepEqual(f.requests, [
            {
                path: "/api/v1/runtime/jobs/claim",
                body: JSON.parse(pendingBytes),
            },
        ]);
    } finally {
        allowSecond.resolve();
        f.controller.abort();
        await worker;
    }
});

test("cancelling a paused loop ends immediately without creating a claim", async (t) => {
    const f = await fixture(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(fs, "statfs", async () => ({ ...volume, bavail: 0n }));
    await f.run(false, () => {
        if (!f.controller.signal.aborted) setImmediate(() => f.controller.abort());
    });
    assert.deepEqual(f.requests, []);
    assert.deepEqual(f.states, [{ pausedReason: "RUNTIME_STORAGE_LOW" }, {}]);
    await assert.rejects(lstat(f.path), { code: "ENOENT" });
});

for (const outcome of ["success", "failure"] as const) {
    /**
     * After the first round publishes low disk, leave the second round's last real probe query pending; use the
     * event loop to let the stop converge first, then deliver the late capacity result.
     */
    test(`stopping during a disk recheck ignores a late ${outcome}`, async (t) => {
        const f = await fixture(t);
        await writeFile(f.path, pendingBytes);
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const paused = gate();
        const rechecking = gate();
        const release = gate();
        const settled = gate();
        let samples = 0;
        t.mock.method(fs, "statfs", async (path: string) => {
            if (path !== tmpdir()) return volume;
            if (++samples === 1) return { ...volume, bavail: 0n };
            rechecking.resolve();
            await release.promise;
            try {
                if (outcome === "failure") throw new Error("late operating system read failure");
                return volume;
            } finally {
                settled.resolve();
            }
        });
        const worker = f.run(false, (state) => {
            if ((state as { pausedReason?: string }).pausedReason) paused.resolve();
        });
        try {
            await Promise.race([paused.promise, worker]);
            assert.deepEqual(f.states, [{ pausedReason: "RUNTIME_STORAGE_LOW" }]);
            t.mock.timers.tick(10000);
            await Promise.race([rechecking.promise, worker]);
            assert.equal(samples, 2);
            f.controller.abort();
            const stopped = await Promise.race([
                worker.then(() => true),
                new Promise<boolean>((resolve) => setImmediate(() => resolve(false))),
            ]);
            assert.equal(stopped, true, "claim loop must stop before the pending storage query replies");
            assert.deepEqual(f.states, [{ pausedReason: "RUNTIME_STORAGE_LOW" }, {}]);
            assert.deepEqual(f.requests, []);
            assert.equal(await readFile(f.path, "utf8"), pendingBytes);
            release.resolve();
            await settled.promise;
            await new Promise<void>((resolve) => setImmediate(resolve));
            assert.deepEqual(f.states, [{ pausedReason: "RUNTIME_STORAGE_LOW" }, {}]);
            assert.deepEqual(f.requests, []);
            assert.equal(await readFile(f.path, "utf8"), pendingBytes);
        } finally {
            f.controller.abort();
            release.resolve();
            await worker;
        }
    });
}

/**
 * A content download failure still goes through the real underived proof and staging-journal finalization; the
 * claim failure keeps propagating upward while the independent disposition fact remains in locally visible state.
 */
test("a real failed attempt publishes scratch cleanup pending before propagating its failure", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vq-disk-attempt-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const claim = {
        attemptId,
        expiresAt: "2026-01-01T00:01:00Z",
        serverTime: "2026-01-01T00:00:00Z",
        leaseDurationMs: 60000,
    };
    const client = {
        async request(path: string) {
            if (path.endsWith("/claim")) return claim;
        },
        async download() {
            throw new Error("DOWNLOAD_FAILED");
        },
    } as unknown as Parameters<typeof claimLoop>[0]["client"];
    const supervisor = new ExecutionSupervisor({ root, client, releaseDirectory: root, browserExecutable: "/unused" });
    const states: unknown[] = [];
    t.mock.method(fs, "statfs", async () => volume);
    await assert.rejects(
        claimLoop({
            client,
            supervisor,
            root,
            runnerId,
            capabilities,
            signal: new AbortController().signal,
            once: true,
            onStateChange: (state: unknown) => states.push(state),
        }),
        { message: "DOWNLOAD_FAILED" },
    );
    const record = JSON.parse(await readFile(join(root, "attempts", `${attemptId}.json`), "utf8"));
    assert.equal(record.stop.processStopScope, "NO_PROCESS_SPAWNED");
    assert.equal(record.dataCleanup, "OWNERSHIP_UNCONFIRMED");
    const tmp = join(tmpdir(), record.allocation.temporaryName);
    t.after(() => rm(tmp, { recursive: true, force: true }));
    assert.deepEqual(states, [{ scratchCleanupPending: true }]);
});

test("retained scratch status cannot turn a completed business result into a claim failure", async (t) => {
    const f = await fixture(t);
    t.mock.method(fs, "statfs", async () => volume);
    const stop = { attemptId, processStopped: true, reason: "COMPLETED", stoppedAt: "2026-01-01T00:00:00Z" };
    const completion = { businessOutcome: "PASSED" };
    t.mock.method(f.supervisor, "runAttempt", async () => ({
        stop,
        files: [],
        completion,
        dataCleanup: "OWNERSHIP_UNCONFIRMED",
    }));
    t.mock.method(f.client, "request", async () => ({ attemptId }));
    await f.run();
    assert.deepEqual(f.states, [{ scratchCleanupPending: true }]);
    await assert.rejects(lstat(f.path), { code: "ENOENT" });
});
