/**
 * Local retention regressions use real cooperative locks and databases inside independent private
 * temporary archives, observing rejection, trusted ageing, and the public state after retirement.
 * An unspawned receipt can come only from an actual persisted allocation state; the date double only
 * advances age and does not replace the file system, locks, or stop confirmation. Tombstones for runs
 * with empty evidence and actual single-file deletion are verified separately; these source
 * regressions do not constitute native platform or power-loss durability acceptance.
 */
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lockfile from "proper-lockfile";
import { validateSchema, type OfflineResultV1 } from "@veriq/contracts";
import { acquireDesktopProfileOwner } from "../src/credentials/ownership.ts";
import { VaultFiles } from "../src/credentials/files.ts";
import { updatePrivate } from "../src/host/private-files.ts";
import { retireEvidence } from "../src/offline/offline-retention-files.ts";
import { pruneLocalProfile, type LocalRetentionOptions } from "../src/offline/retention.ts";
import { LocalStore } from "../src/offline/store.ts";

const DAY = 86400000;
const empty = {
    examinedRuns: 0,
    rawRetiredRuns: 0,
    metadataRetiredRuns: 0,
    bundlesRetired: 0,
    retained: 0,
    hasMore: false,
};

/**
 * Each scenario receives an independent private root in the system temporary directory and also
 * reclaims it after an assertion failure, so lock directories or synthetic user data cannot pollute
 * later scenarios. The database connection must be closed inside the callback; Linux can delete a
 * database that is still open, so directory cleanup cannot replace connection cleanup.
 */
async function profile(run: (root: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "veriq-retention-"));
    try {
        await run(root);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

/**
 * The entire lifecycle of the preparation and assertion callbacks is contained within the close
 * boundary of the real database connection, so an exception during allocation or report validation
 * does not leak the connection. Wait for the asynchronous callback to finish before closing, letting
 * the caller commit and close the preparation connection first and then independently verify the
 * persistent capacity barrier.
 */
async function withStore<T>(directory: string, run: (store: LocalStore) => T | Promise<T>): Promise<T> {
    const store = await LocalStore.open(directory);
    try {
        return await run(store);
    } finally {
        store.close();
    }
}

/**
 * Persistent-state checks read already existing tables through a read-only SQLite connection and do
 * not call product observation interfaces that might create lifecycle rows or refresh access time.
 * Missing databases and records must surface as failures and cannot be created by the assertion
 * phase; no table creation, writes, or journal-mode changes happen here.
 */
function persisted(root: string, query: string, ...ids: string[]) {
    const db = new DatabaseSync(join(root, "offline", "veriq.sqlite"), { readOnly: true });
    try {
        return db.prepare(query).get(...ids);
    } finally {
        db.close();
    }
}

/**
 * Synthetic reports use environments and identifiers permitted by the contract, but their initial
 * state is still incomplete with no stop scope, so they cannot be handed directly to the maintenance
 * entry as deletable results. Validate the contract immediately on creation so an invalid fixture
 * being conservatively retained cannot mask a genuine age or upload policy error.
 */
function initial(workspaceId: string): OfflineResultV1 {
    const result: OfflineResultV1 = {
        schemaVersion: "1.0",
        workspaceId,
        bundleId: randomUUID(),
        localRunId: randomUUID(),
        deviceId: randomUUID(),
        source: "OFFLINE_IMPORT",
        trustStatus: "USER_REGISTERED",
        dirty: false,
        revocationStatus: "UNKNOWN",
        manifestSha256: "a".repeat(64),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        outcome: "INCOMPLETE",
        actualEnvironment: {
            schemaVersion: "1.0",
            baseURL: "https://synthetic.test",
            apiBaseURL: "https://synthetic.test",
            allowedOrigins: ["https://synthetic.test"],
            locale: "en",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: randomUUID(),
                    secretRef: "reader",
                    secretVersionId: randomUUID(),
                },
            ],
        },
        attempts: [
            {
                attemptId: randomUUID(),
                caseVersionId: randomUUID(),
                attemptNo: 1,
                outcome: "INCOMPLETE",
                cleanupStatus: "PENDING",
                lastSequence: 0,
                events: [],
                artifacts: [],
            },
        ],
    };
    assert.deepEqual(validateSchema("OfflineResultV1", result), []);
    return result;
}

/**
 * The cancellation fixture first writes a real initial reservation, then lets the database issue a
 * receipt based on the unstarted state; no test code constructs a successful stop fact on its own.
 * The stop commit writes a scope to the checkpoint, so the completion report must be read again;
 * reusing the initial object directly would lose the persisted stop projection. Upload success
 * registers a synthetic receipt only through the local public interface, which does not mean real
 * service import or server-side deduplication has been verified.
 */
function cancelUnspawned(store: LocalStore, workspaceId: string, uploaded = true) {
    const report = initial(workspaceId),
        attemptId = report.attempts[0].attemptId;
    const owner = store.reserve(workspaceId, report.localRunId, attemptId, report);
    store.cancel(workspaceId, report.localRunId);
    assert.equal(store.cancelled(report.localRunId), true);
    const receipt = store.unspawnedStop(owner);
    assert.equal(receipt?.processStopScope, "NO_PROCESS_SPAWNED");
    assert.ok(receipt);
    const stopped = store.stopped(report.localRunId, receipt, owner);
    const final = store.result(workspaceId, report.localRunId);
    final.outcome = final.attempts[0].outcome = "CANCELLED";
    store.finish(final, stopped);
    if (uploaded) store.uploaded(workspaceId, report.localRunId, { importId: randomUUID() });
    assert.deepEqual(validateSchema("OfflineResultV1", final), []);
    return final;
}

/**
 * Parameter validation must precede any archive creation, so every invalid input points at a
 * subdirectory that does not yet exist, and the parent directory is then checked to have no new
 * members at all. The five configurable fields individually cover non-finite values, fractions, and
 * out-of-range values; legal inputs are covered by the subsequent idle maintenance scenario.
 */
test("invalid workspace and policies leave the filesystem untouched", async () =>
    profile(async (root) => {
        const target = join(root, "missing"),
            workspaceId = randomUUID();
        await assert.rejects(pruneLocalProfile(target, { workspaceId: "invalid" }), /WORKSPACE_INVALID/);
        for (const key of ["metadataDays", "bundleDays", "rawSuccessDays", "rawFailureDays", "batchSize"] as const) {
            for (const value of [0, -1, 1.5, NaN, Infinity, key === "batchSize" ? 101 : 3651]) {
                await assert.rejects(pruneLocalProfile(target, { workspaceId, [key]: value }), /POLICY_INVALID/);
            }
        }
        assert.deepEqual(await readdir(root), []);
    }));

/**
 * An idle archive allows repeated maintenance and returns exact zero counts; the second success
 * also proves the previous run left no desktop or online cooperative lock behind. An independent
 * connection then actually acquires and commits an idle write transaction; a successful read-only
 * query cannot prove the maintenance write lock has been released.
 */
test("empty maintenance releases every owner and accepts legal policy bounds", async () =>
    profile(async (root) => {
        const workspaceId = randomUUID();
        for (const days of [1, 3650]) {
            assert.deepEqual(
                await pruneLocalProfile(root, {
                    workspaceId,
                    metadataDays: days,
                    bundleDays: days,
                    rawSuccessDays: days,
                    rawFailureDays: days,
                    batchSize: days === 1 ? 1 : 100,
                }),
                empty,
            );
        }
        const store = await LocalStore.open(join(root, "offline"));
        try {
            store.beginRetention()(true);
        } finally {
            store.close();
        }
    }));

/**
 * When an external desktop or online owner holds a real cooperative lock, maintenance must reject
 * and preserve pre-existing synthetic user data bytes unchanged. An online conflict may occur after
 * maintenance has already acquired the desktop lock; a subsequent successful maintenance verifies
 * this intermediate ownership was also released. ELOCKED is required explicitly; directory admission
 * or a database exception must not be mistaken for a correct busy-state rejection.
 */
for (const kind of ["desktop", "online"] as const) {
    test(`held ${kind} owner blocks maintenance without losing data`, async () =>
        profile(async (root) => {
            const workspaceId = randomUUID(),
                sentinel = join(root, "synthetic-user-data");
            await writeFile(sentinel, "preserved", { mode: 0o600 });
            let release: () => Promise<void>;
            if (kind === "desktop") release = (await acquireDesktopProfileOwner(root)).release;
            else {
                const files = await VaultFiles.acquire(join(root, "agent-owner"));
                await files.close();
                release = await lockfile.lock(join(root, "agent-owner"), { realpath: false, retries: 0 });
            }
            try {
                await assert.rejects(pruneLocalProfile(root, { workspaceId }), { code: "ELOCKED" });
            } finally {
                await release();
            }
            assert.equal(await readFile(sentinel, "utf8"), "preserved");
            assert.deepEqual(await pruneLocalProfile(root, { workspaceId }), empty);
        }));
}

/**
 * Active allocations, existing spawn intents, and unknown-stop quarantine all continue to occupy
 * local capacity; even with no retirable result they must block the entire maintenance window. The
 * preparation connection is closed first to rule out an SQLite busy error masking the persistent-state
 * barrier; after reopening, the original generation and report are checked. The quarantine fixture
 * records only processStopped=false, neither spawning a process nor fabricating a successful drain
 * fact.
 */
for (const state of ["ALLOCATED", "SPAWNING", "QUARANTINED"] as const) {
    test(`offline ${state} ownership blocks retirement`, async () =>
        profile(async (root) => {
            const workspaceId = randomUUID(),
                report = initial(workspaceId),
                directory = join(root, "offline");
            const owner = await withStore(directory, (store) => {
                let owner = store.reserve(workspaceId, report.localRunId, report.attempts[0].attemptId, report);
                if (state !== "ALLOCATED") owner = store.spawning(owner.runId, owner.attemptId, owner);
                if (state === "QUARANTINED")
                    owner = store.stopped(
                        owner.runId,
                        {
                            attemptId: owner.attemptId,
                            processStopped: false,
                            reason: "UNKNOWN_PROCESS",
                            stoppedAt: new Date().toISOString(),
                        },
                        owner,
                    );
                return owner;
            });
            await assert.rejects(pruneLocalProfile(root, { workspaceId }), /LOCAL_RETENTION_ACTIVE/);
            const store = await LocalStore.open(directory);
            try {
                assert.deepEqual({ ...store.active() }, { ...owner });
                assert.equal(store.result(workspaceId, report.localRunId).localRunId, report.localRunId);
            } finally {
                store.close();
            }
        }));
}

/**
 * When the process directory contains an orphaned member, an idle database alone cannot justify
 * claiming all offline executions have stopped; maintenance must reject and preserve the scene for
 * manual recovery. The file name uses valid syntax and enters the ownership pairing check; its
 * content is explicitly unknown and carries no fabricated PID or successful stop fields. After
 * removing the test-created member, maintenance runs again to verify this error branch also reclaims
 * the transaction and cooperative lock on exit.
 */
test("unknown offline process member blocks maintenance and remains intact", async () =>
    profile(async (root) => {
        const directory = join(root, "offline", "processes"),
            workspaceId = randomUUID();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const unknown = join(directory, `${randomUUID()}.process.json`);
        await writeFile(unknown, "unknown", { mode: 0o600 });
        await assert.rejects(pruneLocalProfile(root, { workspaceId }), /LOCAL_RETENTION_UNKNOWN_PROCESS/);
        assert.equal(await readFile(unknown, "utf8"), "unknown");
        await rm(unknown);
        assert.deepEqual(await pruneLocalProfile(root, { workspaceId }), empty);
    }));

/**
 * Even if the cached creation time and on-disk modification time are old, they cannot replace the
 * local first trusted observation; the first maintenance only records age and retains the actual file.
 * The synthetic directory has no signature inventory, and it may also be retained when signature
 * verification fails, so merely checking that the directory exists does not prove trusted ageing is
 * correct. The committed time must be checked read-only, and the index and original member bytes
 * preserved; this scenario does not prove retirement of a formally signed cache.
 */
test("old cache mtime starts ageing at first observation", async () =>
    profile(async (root) => {
        const workspaceId = randomUUID(),
            id = randomUUID(),
            directory = join(root, "bundles", id);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const member = join(directory, "synthetic-member"),
            old = new Date("2000-01-01T00:00:00Z");
        await writeFile(member, "old cache", { mode: 0o600 });
        await utimes(member, old, old);
        await utimes(directory, old, old);
        await updatePrivate(root, "desktop-bundles.json", () => [
            {
                id,
                workspaceId,
                engineVersion: "synthetic",
                createdAt: old.toISOString(),
                debug: false,
            },
        ]);
        const catalog = await readFile(join(root, "desktop-bundles.json")),
            before = Date.now();
        assert.deepEqual(await pruneLocalProfile(root, { workspaceId, bundleDays: 1 }), { ...empty, retained: 1 });
        /**
         * The read-only query must first confirm that maintenance actually committed the lifecycle row;
         * the query itself cannot create a missing row, or an unsaved observation start would be misjudged
         * as success. The lower and upper bounds are sampled tightly around the maintenance call, so later
         * query time cannot widen the permitted first-observation window.
         */
        const after = Date.now();
        const observed = persisted(
            root,
            "SELECT first_observed AS firstObserved,last_access AS lastAccess " +
                "FROM veriq_local_cache_lifecycle WHERE workspace_id=? AND bundle_id=?",
            workspaceId,
            id,
        );
        assert.ok(observed);
        assert.ok(Number(observed.firstObserved) >= before);
        assert.ok(Number(observed.firstObserved) <= after);
        assert.equal(observed.lastAccess, observed.firstObserved);
        assert.equal(await readFile(member, "utf8"), "old cache");
        assert.deepEqual(await readFile(join(root, "desktop-bundles.json")), catalog);
    }));

/**
 * A real unspawned cancellation whose upload completed retires by trusted age; the batch limit
 * caps the candidates per pass, and the upload idempotency identifier must still be retained after
 * metadata retirement. Metadata phase one comes before the original three-day limit, so the run is
 * still retained at two days; at four days both limits are satisfied, and batch one must advance
 * run by run. Same-age runs whose upload is pending or failed provide a control, and reports, retry
 * state, and error codes must not be lost due to cancellation or expiry. The date double enables
 * only Date, and the test framework restores it at the end; before each advance, maintenance has
 * fully acquired and released the real lock.
 */
test("uploaded unspawned cancellations retire in batches while pending uploads survive", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
    await profile(async (root) => {
        const workspaceId = randomUUID(),
            directory = join(root, "offline");
        const { uploaded, pending, failed } = await withStore(directory, (store) => {
            const uploaded = [cancelUnspawned(store, workspaceId), cancelUnspawned(store, workspaceId)];
            const pending = cancelUnspawned(store, workspaceId, false),
                failed = cancelUnspawned(store, workspaceId, false);
            store.uploadFailed(workspaceId, failed.localRunId, "UPLOAD_FAILED");
            return { uploaded, pending, failed };
        });
        const options: LocalRetentionOptions = { workspaceId, metadataDays: 1, rawFailureDays: 3, batchSize: 1 };
        t.mock.timers.tick(2 * DAY);
        const young = await pruneLocalProfile(root, options);
        assert.deepEqual(young, { ...empty, examinedRuns: 1, retained: 1, hasMore: true });
        t.mock.timers.tick(2 * DAY);
        for (let index = 0; index < uploaded.length; index++) {
            assert.deepEqual(await pruneLocalProfile(root, options), {
                ...empty,
                examinedRuns: 1,
                rawRetiredRuns: 1,
                metadataRetiredRuns: 1,
                hasMore: true,
            });
        }
        assert.deepEqual(await pruneLocalProfile(root, options), empty);
        const store = await LocalStore.open(directory);
        try {
            /**
             * Full report reads should be explicitly rejected after metadata retirement, run-level raw
             * retirement facts remain queryable, and a repeated upload must not revive the deleted report body.
             * The raw stop table must still be paired with the scope in the report; a stop declaration carried
             * only by the result object is not enough to prove minimal fact retention.
             */
            for (const report of uploaded) {
                assert.throws(() => store.result(workspaceId, report.localRunId), /LOCAL_RUN_RETIRED/);
                assert.equal(store.rawRetired(workspaceId, report.localRunId), true);
                assert.equal(store.retentionStops(report)?.[0]?.processStopScope, "NO_PROCESS_SPAWNED");
                store.uploaded(workspaceId, report.localRunId, { importId: "synthetic-repeat" });
                assert.throws(() => store.result(workspaceId, report.localRunId), /LOCAL_RUN_RETIRED/);
            }
            for (const report of [pending, failed]) {
                assert.equal(store.result(workspaceId, report.localRunId).outcome, "CANCELLED");
                assert.equal(store.rawRetired(workspaceId, report.localRunId), false);
            }
            const history = store.history(workspaceId);
            assert.equal(history.length, 2);
            assert.ok(history.every((row) => row.uploadState === "PENDING"));
            assert.equal(history.find((row) => row.id === failed.localRunId)?.uploadError, "UPLOAD_FAILED");
        } finally {
            store.close();
        }
    });
});

/**
 * Two workspaces hold same-age, already uploaded cancelled runs in the same archive; maintaining
 * one workspace must not touch the other candidate that fully meets the age criterion. Identical
 * upload, stop, and age rule out other retention conditions masking an authorization bug; only
 * actual retirement in the selected workspace constitutes a valid control. First compare the other
 * workspace's lifecycle, upload state, and raw stop receipt read-only, then read the report, so access
 * refreshes cannot hide cross-workspace modifications. This covers run retirement authorization
 * and does not mean cross-workspace references of the signed cache have passed acceptance.
 */
test("pruning one workspace preserves another eligible uploaded run", async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
    await profile(async (root) => {
        const workspaceId = randomUUID(),
            otherWorkspace = randomUUID(),
            directory = join(root, "offline");
        const { selected, other } = await withStore(directory, (store) => ({
            selected: cancelUnspawned(store, workspaceId),
            other: cancelUnspawned(store, otherWorkspace),
        }));
        const query =
            "SELECT l.*,r.state,r.upload_state,s.receipt FROM veriq_local_lifecycle l " +
            "JOIN veriq_local_runs r ON r.run_id=l.run_id JOIN veriq_local_stops s ON s.run_id=r.run_id " +
            "WHERE r.workspace_id=? AND r.run_id=?";
        const before = persisted(root, query, otherWorkspace, other.localRunId);
        assert.ok(before);
        t.mock.timers.tick(4 * DAY);
        assert.deepEqual(
            await pruneLocalProfile(root, {
                workspaceId,
                metadataDays: 1,
                rawFailureDays: 1,
            }),
            { ...empty, examinedRuns: 1, rawRetiredRuns: 1, metadataRetiredRuns: 1 },
        );
        const after = persisted(root, query, otherWorkspace, other.localRunId);
        assert.deepEqual(after, before);
        assert.equal(after?.raw_retired, 0);
        assert.equal(after?.metadata_retired, 0);
        assert.equal(after?.upload_state, "COMPLETE");
        await withStore(directory, (store) => {
            assert.throws(() => store.result(workspaceId, selected.localRunId), /LOCAL_RUN_RETIRED/);
            assert.throws(() => store.result(workspaceId, other.localRunId), /LOCAL_RUN_NOT_FOUND/);
            assert.deepEqual(store.result(otherWorkspace, other.localRunId), other);
            assert.equal(store.rawRetired(otherWorkspace, other.localRunId), false);
            assert.equal(store.retentionStops(other)?.[0]?.processStopScope, "NO_PROCESS_SPAWNED");
        });
    });
});

/**
 * Single-evidence retirement must check the actual bytes and single-link identity; a digest mismatch
 * or hard link should both preserve the original file, and content must not be deleted before
 * returning a failure. The wrong digest keeps the same size and the hard link keeps the same content,
 * isolating the two rejection reasons of content verification and object sharing identity. Only
 * after removing the test-created link is deletion allowed; the genuine absence of the original path
 * and a repeated call together observe single-file retirement and idempotent redo. This directly
 * verifies the restricted adapter and does not fabricate an unspawned report with evidence, nor
 * replace the multi-file tombstone recovery test.
 */
test("evidence retirement rejects changed identity and deletes only verified bytes", async () =>
    profile(async (root) => {
        const attemptId = randomUUID(),
            directory = join(root, "offline", "work", attemptId, "evidence");
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const path = join(directory, "synthetic.txt"),
            bytes = Buffer.from("synthetic evidence");
        await writeFile(path, bytes, { mode: 0o600 });
        const file = {
            path: "synthetic.txt",
            sizeBytes: bytes.length,
            sha256: createHash("sha256").update(bytes).digest("hex"),
        };
        await assert.rejects(
            retireEvidence(root, attemptId, { ...file, sha256: "0".repeat(64) }),
            process.platform === "darwin"
                ? { code: "DARWIN_PRIVATE_INVALID", phase: "retention.file-changed" }
                : /FILE_CHANGED/,
        );
        assert.deepEqual(await readFile(path), bytes);
        const alias = join(root, "synthetic-link");
        await link(path, alias);
        await assert.rejects(
            retireEvidence(root, attemptId, file),
            process.platform === "darwin"
                ? { code: "DARWIN_PRIVATE_INVALID", phase: "retention.file-private" }
                : /FILE_UNSAFE/,
        );
        assert.deepEqual(await readFile(path), bytes);
        assert.equal((await stat(alias)).nlink, 2);
        await rm(alias);
        await retireEvidence(root, attemptId, file);
        await assert.rejects(stat(path), { code: "ENOENT" });
        await retireEvidence(root, attemptId, file);
    }));
