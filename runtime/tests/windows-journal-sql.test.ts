import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { canonicalBytes, type PlatformComponents } from "@veriq/contracts";
import { upgradeJournal } from "../src/execution/windows-journal-schema.ts";
import { WindowsAttemptJournal, type WindowsAttemptRecord } from "../src/execution/windows-journal.ts";
import { assertAuditedSqliteTables } from "./sqlite-schema.ts";

const legacyAttemptsDdl = `CREATE TABLE veriq_online_attempts (
    attempt_id TEXT PRIMARY KEY, claim TEXT NOT NULL CHECK(length(claim)<=65536),
    document TEXT NOT NULL CHECK(length(document)<=65536), state TEXT NOT NULL, updated_at TEXT NOT NULL)`;
const legacyRequestsDdl = `CREATE TABLE veriq_claim_requests (
    key TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(length(document)<=65536))`;
const legacyUpdatedAt = "2024-02-03T04:05:06.123Z";

const baseClaim = {
    jobId: randomUUID(),
    jobKind: "VALIDATE",
    leaseToken: "original-test-lease-token",
    fencingToken: 1,
    snapshotUrl: "https://control.invalid/snapshot",
    snapshotSha256: "a".repeat(64),
    serverTime: "2026-11-19T12:00:00Z",
    expiresAt: "2026-11-19T12:01:00Z",
    leaseDurationMs: 60000,
    activationRequired: true,
} as const;
const makeRecord = (root: string, n: number): WindowsAttemptRecord => {
    const attemptId = `11111111-1111-4111-8111-${n.toString(16).padStart(12, "0")}`;
    return { claim: { ...baseClaim, attemptId }, state: "ALLOCATED", work: join(root, "work", attemptId) };
};

test("SQLite upgrades the old journal, resumes claim IDs and durably rotates settled rows", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vq-sql-archive-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const active = join(root, "journal");
    if (process.platform === "win32") {
        const { windowsNative } = await import("../src/native/windows.ts");
        windowsNative().privatePath(active, true);
    } else {
        await mkdir(active);
        // On other platforms, use a temporary directory in place of the dedicated native access-control handle,
        // still using a real on-disk database to verify platform-independent transaction and recovery logic.
        t.mock.method(WindowsAttemptJournal, "open", async (base: string, prefix?: string) => {
            const path = prefix ? join(base, "settled-journals", prefix) : join(base, "journal");
            await mkdir(path, { recursive: true });
            return Reflect.get(WindowsAttemptJournal, "connect")(base, path, { validate() {}, close() {} });
        });
    }
    const db = new DatabaseSync(join(active, "veriq-online.sqlite"));
    try {
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=1; ${legacyAttemptsDdl}; BEGIN;`);
        const insert = db.prepare("INSERT INTO veriq_online_attempts VALUES(?,?,?,?,?)");
        for (let n = 0; n < 4096; n++) {
            const record = makeRecord(root, n);
            insert.run(
                record.claim.attemptId,
                Buffer.from(canonicalBytes(record.claim)).toString(),
                JSON.stringify(record),
                record.state,
                legacyUpdatedAt,
            );
        }
        db.exec("COMMIT");
    } finally {
        db.close();
    }
    const legacy: PlatformComponents["schemas"]["ClaimRequest"] = {
        runnerId: randomUUID(),
        clientRequestId: randomUUID(),
        capabilities: {
            engineVersion: "1.0.0",
            os: "win32",
            arch: "x64",
            browsers: ["chromium"],
        },
        availableSlots: 1,
    };
    let journal = await WindowsAttemptJournal.open(root);
    try {
        const migrated = new DatabaseSync(join(active, "veriq-online.sqlite"));
        try {
            assert.equal(migrated.prepare("PRAGMA user_version").get()?.user_version, 4);
            assertAuditedSqliteTables(migrated, ["veriq_online_attempts", "veriq_claim_requests"]);
            const original = migrated
                .prepare("SELECT created_by,updated_by,updated_at FROM veriq_online_attempts")
                .get();
            assert.equal(original?.created_by, "SYSTEM:UNKNOWN_LEGACY");
            assert.equal(original?.updated_by, "SYSTEM:UNKNOWN_LEGACY");
            assert.equal(original?.updated_at, legacyUpdatedAt);
            assert.throws(
                () =>
                    migrated.exec(
                        "INSERT INTO veriq_online_attempts(attempt_id,claim,document,state) " +
                            "SELECT attempt_id,claim,document,state FROM veriq_online_attempts LIMIT 1",
                    ),
                /UNIQUE/,
            );
        } finally {
            migrated.close();
        }
        journal.save(makeRecord(root, 4096));
        assert.equal(Array.from(journal.records()).length, 4097);
        journal.publishRequest(legacy, true);
        journal.close();
        journal = await WindowsAttemptJournal.open(root);
        assert.deepEqual(journal.pendingRequest(), legacy);
        journal.clearRequest(legacy);
        journal.publishRequest(legacy, true);
        assert.equal(journal.pendingRequest(), undefined);
        const next = { ...legacy, runnerId: randomUUID(), clientRequestId: randomUUID() };
        journal.publishRequest(next);
        assert.deepEqual(journal.pendingRequest(), next);
        journal.clearRequest();

        const record = makeRecord(root, 1);
        record.stop = {
            attemptId: record.claim.attemptId,
            processStopped: true,
            processStopScope: "NO_PROCESS_SPAWNED",
            stoppedAt: baseClaim.serverTime,
            reason: "NO_PROCESS_SPAWNED",
        };
        journal.save(record);
        const audited = new DatabaseSync(join(active, "veriq-online.sqlite"));
        try {
            const actors = audited
                .prepare("SELECT created_by,updated_by,updated_at FROM veriq_online_attempts " + "WHERE attempt_id=?")
                .get(record.claim.attemptId);
            assert.equal(actors?.created_by, "SYSTEM:UNKNOWN_LEGACY");
            assert.equal(actors?.updated_by, "SYSTEM:RUNTIME_WINDOWS_JOURNAL");
            assert.notEqual(actors?.updated_at, legacyUpdatedAt);
            assert.match(String(actors?.updated_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
            const latest = audited
                .prepare("SELECT created_at FROM veriq_online_attempts WHERE attempt_id=?")
                .get(makeRecord(root, 4096).claim.attemptId);
            assert.match(String(latest?.created_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
            const request = audited
                .prepare("SELECT created_by,updated_by FROM veriq_claim_requests WHERE key=?")
                .get(legacy.clientRequestId);
            assert.equal(request?.created_by, "SYSTEM:RUNTIME_WINDOWS_JOURNAL");
            assert.equal(request?.updated_by, "SYSTEM:RUNTIME_WINDOWS_JOURNAL");
        } finally {
            audited.close();
        }
        await journal.archive(record);
        // Simulate the recovery point when the archive has been committed but the activity record still exists;
        // reprocessing still retains only the same original claim and does not mistakenly delete other activity
        // records.
        const duplicate = makeRecord(root, 1);
        journal.save(duplicate);
        journal.save(record);
        await journal.archive(record);
        assert.equal(Array.from(journal.records()).length, 4096);
        const bucket = await WindowsAttemptJournal.open(root, "11");
        try {
            assert.deepEqual(Array.from(bucket.records()), [record]);
            const archived = new DatabaseSync(join(root, "settled-journals", "11", "veriq-online.sqlite"), {
                readOnly: true,
            });
            try {
                const actors = archived.prepare("SELECT created_by,updated_by FROM veriq_online_attempts").get();
                assert.equal(actors?.created_by, "SYSTEM:UNKNOWN_LEGACY");
                assert.equal(actors?.updated_by, "SYSTEM:RUNTIME_WINDOWS_JOURNAL");
            } finally {
                archived.close();
            }
        } finally {
            bucket.close();
        }
    } finally {
        journal.close();
    }
});

test("SQLite rejects unknown legacy objects, changed inline constraints and modified current triggers", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vq-sql-guard-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "journal");
    let open: () => Promise<WindowsAttemptJournal>;
    if (process.platform === "win32") {
        const { windowsNative } = await import("../src/native/windows.ts");
        windowsNative().privatePath(path, true);
        open = () => WindowsAttemptJournal.open(root);
    } else {
        await mkdir(path);
        open = async () => Reflect.get(WindowsAttemptJournal, "connect")(root, path, { validate() {}, close() {} });
    }
    const db = new DatabaseSync(join(path, "veriq-online.sqlite"));
    try {
        db.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=2;
            ${legacyAttemptsDdl}; ${legacyRequestsDdl};
            CREATE VIEW sqliteXunknown AS SELECT * FROM veriq_online_attempts;`);
        await assert.rejects(async () => (await open()).close(), /WINDOWS_JOURNAL_SCHEMA_UNSUPPORTED/);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        const restricted = legacyRequestsDdl.replace("PRIMARY KEY", "PRIMARY KEY CHECK(key='active')");
        db.exec(`DROP VIEW sqliteXunknown; DROP TABLE veriq_claim_requests; ${restricted};
            INSERT INTO veriq_claim_requests(key,document) VALUES('active','{}');`);
        const before = db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all();
        await assert.rejects(async () => (await open()).close(), /WINDOWS_JOURNAL_SCHEMA_UNSUPPORTED/);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        assert.deepEqual(db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(), before);
        assert.equal(db.prepare("SELECT document FROM veriq_claim_requests WHERE key='active'").get()?.document, "{}");
        db.exec(`DROP TABLE veriq_claim_requests; ${legacyRequestsDdl};`);
        (await open()).close();
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 4);
        const trigger = db
            .prepare("SELECT name FROM sqlite_schema WHERE type='trigger' " + "AND tbl_name='veriq_online_attempts'")
            .get()?.name;
        assert.equal(typeof trigger, "string");
        db.exec(`DROP TRIGGER ${trigger}; CREATE TRIGGER ${trigger} AFTER UPDATE ON veriq_online_attempts
            BEGIN SELECT 1; END;`);
        await assert.rejects(async () => (await open()).close(), /WINDOWS_JOURNAL_SCHEMA_UNSUPPORTED/);
    } finally {
        db.close();
    }
});

test("v3 journal upgrade preserves rows, audit and a higher sequence", async () => {
    using db = new DatabaseSync(":memory:");
    const fixture = new URL("./fixtures/windows-journal-v3.json", import.meta.url);
    const release: string[] = JSON.parse(await readFile(fixture, "utf8"));
    db.exec(release.join("\n"));
    db.prepare(
        `INSERT INTO veriq_online_attempts(id,attempt_id,claim,document,state,created_by,updated_at,updated_by)
        VALUES(47,'recorded','{}','{}','STOPPED','SYSTEM:HISTORY',?,'SYSTEM:REVIEW')`,
    ).run(legacyUpdatedAt);
    db.exec("UPDATE sqlite_sequence SET seq=12500 WHERE name='veriq_online_attempts'");

    upgradeJournal(db, { validate() {} });

    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 4);
    assertAuditedSqliteTables(db, ["veriq_online_attempts", "veriq_claim_requests"]);
    const saved = db.prepare("SELECT id,created_by,updated_by,updated_at FROM veriq_online_attempts").get();
    assert.deepEqual(Object.values(saved ?? {}), [47, "SYSTEM:HISTORY", "SYSTEM:REVIEW", legacyUpdatedAt]);
    const insert = db.prepare(
        "INSERT INTO veriq_online_attempts(attempt_id,claim,document,state) VALUES('next','{}','{}','STOPPED')",
    );
    assert.equal(insert.run().lastInsertRowid, 12501);
    assert.equal(
        db.prepare("INSERT INTO veriq_claim_requests(key,document) VALUES('next','{}')").run().lastInsertRowid,
        10000,
    );
});

test("read-only observation accepts a legacy archive without migrating it", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "vq-sql-archive-v2-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const prefix = "11";
    const path = join(root, "settled-journals", prefix);
    const directory = { validate() {}, close() {} };
    let observe: () => Promise<WindowsAttemptJournal | undefined>;
    let openForWrite: () => Promise<WindowsAttemptJournal>;
    if (process.platform === "win32") {
        const { windowsNative } = await import("../src/native/windows.ts");
        windowsNative().privatePath(path, true);
        observe = () => WindowsAttemptJournal.openExisting(root, prefix);
        openForWrite = () => WindowsAttemptJournal.open(root, prefix);
    } else {
        await mkdir(path, { recursive: true });
        observe = async () => Reflect.get(WindowsAttemptJournal, "connectExisting")(root, path, directory, true);
        openForWrite = async () => Reflect.get(WindowsAttemptJournal, "connect")(root, path, directory);
    }
    const record = makeRecord(root, 1);
    record.state = "STOPPED";
    record.stop = {
        attemptId: record.claim.attemptId,
        processStopped: true,
        processStopScope: "NO_PROCESS_SPAWNED",
        stoppedAt: baseClaim.serverTime,
        reason: "NO_PROCESS_SPAWNED",
    };
    const request: PlatformComponents["schemas"]["ClaimRequest"] = {
        runnerId: randomUUID(),
        clientRequestId: randomUUID(),
        capabilities: { engineVersion: "1.0.0", os: "win32", arch: "x64", browsers: ["chromium"] },
        availableSlots: 1,
    };
    const legacy = new DatabaseSync(join(path, "veriq-online.sqlite"));
    try {
        assert.equal(await observe(), undefined);
        legacy.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=2; ${legacyAttemptsDdl}; ${legacyRequestsDdl};`);
        legacy
            .prepare("INSERT INTO veriq_online_attempts VALUES(?,?,?,?,?)")
            .run(
                record.claim.attemptId,
                Buffer.from(canonicalBytes(record.claim)).toString(),
                JSON.stringify(record),
                record.state,
                legacyUpdatedAt,
            );
        legacy.prepare("INSERT INTO veriq_claim_requests VALUES('active',?)").run(JSON.stringify(request));
        const oldArchive = await observe();
        assert(oldArchive);
        try {
            assert.deepEqual([...oldArchive.records()], [record]);
            assert.equal(legacy.prepare("PRAGMA user_version").get()?.user_version, 2);
        } finally {
            oldArchive.close();
        }
        const writer = await openForWrite();
        try {
            assert.deepEqual(writer.pendingRequest(), request);
            assert.equal(legacy.prepare("PRAGMA user_version").get()?.user_version, 4);
            writer.clearRequest(request);
            const receipt = legacy
                .prepare("SELECT created_by,updated_by FROM veriq_claim_requests WHERE key=?")
                .get(request.clientRequestId);
            assert.equal(receipt?.created_by, "SYSTEM:UNKNOWN_LEGACY");
            assert.equal(receipt?.updated_by, "SYSTEM:RUNTIME_WINDOWS_JOURNAL");
        } finally {
            writer.close();
        }
        const currentArchive = await observe();
        assert(currentArchive);
        try {
            assert.deepEqual([...currentArchive.records()], [record]);
        } finally {
            currentArchive.close();
        }
    } finally {
        legacy.close();
    }
});
