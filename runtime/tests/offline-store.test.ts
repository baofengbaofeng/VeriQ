import { requirePresent } from "@veriq/contracts/required";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { assertAuditedSqliteTables } from "./sqlite-schema.ts";

const legacyRunsDdl = `CREATE TABLE veriq_local_runs (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, created_at TEXT NOT NULL,
    state TEXT NOT NULL, result TEXT, upload_state TEXT NOT NULL DEFAULT 'PENDING',
    upload_receipt TEXT, upload_error TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0)`;

test("old local SQLite history, indexes and ownership migrate atomically", async (t) => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const root = await mkdtemp(join(tmpdir(), "veriq-local-upgrade-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "veriq.sqlite");
    const runId = randomUUID(),
        workspaceId = randomUUID(),
        attemptId = randomUUID();
    const createdAt = "2024-02-03T04:05:06.123Z";
    const legacy = new DatabaseSync(path);
    try {
        legacy.exec(`PRAGMA user_version=2;
            ${legacyRunsDdl};
            CREATE TABLE veriq_local_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                run_id TEXT NOT NULL REFERENCES veriq_local_runs(id), workspace_id TEXT NOT NULL,
                attempt_id TEXT NOT NULL, state TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1);
            CREATE TABLE veriq_local_events(run_id TEXT NOT NULL REFERENCES veriq_local_runs(id),
                attempt_id TEXT NOT NULL, sequence INTEGER NOT NULL, document TEXT NOT NULL,
                PRIMARY KEY(attempt_id,sequence));
            CREATE TABLE veriq_local_stops(attempt_id TEXT PRIMARY KEY,
                run_id TEXT NOT NULL REFERENCES veriq_local_runs(id), receipt TEXT NOT NULL);
            CREATE TABLE veriq_local_lifecycle(run_id TEXT PRIMARY KEY REFERENCES veriq_local_runs(id),
                first_observed INTEGER NOT NULL, last_access INTEGER NOT NULL, raw_retired INTEGER NOT NULL DEFAULT 0,
                metadata_retired INTEGER NOT NULL DEFAULT 0, last_checked INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE veriq_local_artifact_retirements(run_id TEXT NOT NULL REFERENCES veriq_local_runs(id),
                attempt_id TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL,
                PRIMARY KEY(run_id,attempt_id,path));
            CREATE TABLE veriq_local_cache_lifecycle(bundle_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL,
                first_observed INTEGER NOT NULL, last_access INTEGER NOT NULL, retirement TEXT, retired_at INTEGER);
            CREATE TABLE veriq_local_retention_clock(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                high_water INTEGER NOT NULL);`);
        legacy
            .prepare("INSERT INTO veriq_local_runs VALUES(?,?,?,'RUNNING',NULL,'PENDING',NULL,'ERROR',1)")
            .run(runId, workspaceId, createdAt);
        legacy.prepare("INSERT INTO veriq_local_owner VALUES(1,?,?,?,'RUNNING',7)").run(runId, workspaceId, attemptId);
        legacy.prepare("INSERT INTO veriq_local_events VALUES(?,?,1,'{}')").run(runId, attemptId);
        legacy.prepare("INSERT INTO veriq_local_stops VALUES(?,?,'{}')").run(attemptId, runId);
        legacy.prepare("INSERT INTO veriq_local_lifecycle VALUES(?,10,20,1,0,30)").run(runId);
        legacy
            .prepare("INSERT INTO veriq_local_artifact_retirements VALUES(?,?,?, ?,40)")
            .run(runId, attemptId, "artifact.zip", "a".repeat(64));
        legacy
            .prepare("INSERT INTO veriq_local_cache_lifecycle VALUES(?,?,10,20,NULL,0)")
            .run(randomUUID(), workspaceId);
        legacy
            .prepare("INSERT INTO veriq_local_cache_lifecycle VALUES(?,?,10,20,NULL,NULL)")
            .run(randomUUID(), workspaceId);
        legacy.exec("INSERT INTO veriq_local_retention_clock VALUES(1,1234)");
    } finally {
        legacy.close();
    }
    const store = await LocalStore.open(root);
    const db = new DatabaseSync(path);
    try {
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 5);
        assertAuditedSqliteTables(
            db,
            [
                "veriq_local_runs",
                "veriq_local_owner",
                "veriq_local_events",
                "veriq_local_stops",
                "veriq_local_lifecycle",
                "veriq_local_artifact_retirements",
                "veriq_local_cache_lifecycle",
                "veriq_local_retention_clock",
            ],
            new Set([
                "veriq_local_owner",
                "veriq_local_events",
                "veriq_local_stops",
                "veriq_local_lifecycle",
                "veriq_local_artifact_retirements",
            ]),
        );
        assert.equal(db.prepare("SELECT id FROM veriq_local_runs").get()?.id, 10000);
        assert.equal(db.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
        assert.equal(store.historyPage(workspaceId, { q: runId.toUpperCase() }).items[0]?.id, runId);
        assert.equal(store.historyPage(workspaceId, { page: 2 }).total, 1);
        assert.equal(store.historyPage(workspaceId, {}).items[0]?.createdAt, createdAt);
        assert.equal(
            db.prepare("SELECT created_at FROM veriq_local_runs WHERE run_id=?").get(runId)?.created_at,
            createdAt,
        );
        assert.deepEqual(store.historyPage(randomUUID(), {}).items, []);
        assert.equal(store.cancelled(runId), true);
        assert.deepEqual(store.lastSequences(workspaceId, runId, [attemptId]), new Map([[attemptId, 1]]));
        assert.equal(store.lastSequences(randomUUID(), runId, [attemptId]).size, 0);
        assert.equal(store.lastSequences(workspaceId, randomUUID(), [attemptId]).size, 0);
        assert.equal(store.lastSequences(workspaceId, runId, []).size, 0);
        assert.equal(store.rawRetired(workspaceId, runId), true);
        assert.equal(
            store.artifactRetired(workspaceId, runId, attemptId, {
                path: "artifact.zip",
                sha256: "a".repeat(64),
                sizeBytes: 40,
            }),
            true,
        );
        assert.equal(db.prepare("SELECT count(*) AS n FROM veriq_local_stops").get()?.n, 1);
        assert.equal(db.prepare("SELECT high_water FROM veriq_local_retention_clock").get()?.high_water, 1234);
        assert.deepEqual(
            db
                .prepare("SELECT has_retired_at FROM veriq_local_cache_lifecycle ORDER BY id")
                .all()
                .map((row) => row.has_retired_at),
            [1, 0],
        );
        assert.throws(
            () => db.prepare("INSERT INTO veriq_local_runs(run_id,workspace_id) VALUES(?,?)").run(runId, workspaceId),
            /UNIQUE/,
        );
        const owner = store.active();
        assert(owner);
        assert.equal(owner.generation, 7);
        assert.equal(store.claimRecovery(owner)?.generation, 8);
        assert.equal(store.claimRecovery(owner), undefined);
        const earlier = "2000-01-01T00:00:00.000Z";
        db.prepare("UPDATE veriq_local_runs SET updated_at=? WHERE run_id=?").run(earlier, runId);
        store.uploadFailed(workspaceId, runId, "FAILED");
        const row = db
            .prepare("SELECT created_by,updated_by,updated_at FROM veriq_local_runs WHERE run_id=?")
            .get(runId);
        assert.equal(row?.created_by, "SYSTEM:UNKNOWN_LEGACY");
        assert.equal(row?.updated_by, "SYSTEM:RUNTIME_LOCAL_STORE");
        assert.notEqual(row?.updated_at, earlier);
        assert.match(String(row?.updated_at), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
        db.prepare("UPDATE veriq_local_owner SET updated_at=? WHERE singleton=1").run(earlier);
        assert.equal(db.prepare("SELECT updated_at FROM veriq_local_owner").get()?.updated_at, earlier);
        db.exec("UPDATE veriq_local_owner SET state=state WHERE singleton=1");
        assert.notEqual(db.prepare("SELECT updated_at FROM veriq_local_owner").get()?.updated_at, earlier);
    } finally {
        db.close();
        store.close();
    }
});

test("a v1 local store rolls back an invalid legacy reference and retries with generation one", async (t) => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const root = await mkdtemp(join(tmpdir(), "veriq-local-v1-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const path = join(root, "veriq.sqlite");
    const runId = randomUUID(),
        workspaceId = randomUUID(),
        attemptId = randomUUID();
    const legacy = new DatabaseSync(path, { enableForeignKeyConstraints: false });
    try {
        legacy.exec(`PRAGMA user_version=1;
            ${legacyRunsDdl};
            CREATE TABLE veriq_local_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
                run_id TEXT NOT NULL REFERENCES veriq_local_runs(id), workspace_id TEXT NOT NULL,
                attempt_id TEXT NOT NULL, state TEXT NOT NULL);`);
        legacy.prepare("INSERT INTO veriq_local_owner VALUES(1,?,?,?,'ALLOCATED')").run(runId, workspaceId, attemptId);
        legacy.exec("ALTER TABLE veriq_local_owner RENAME COLUMN workspace_id TO damaged_workspace_id");
        await assert.rejects(() => LocalStore.open(root), /LOCAL_STORE_SCHEMA_UNSUPPORTED/);
        assert.equal(legacy.prepare("PRAGMA user_version").get()?.user_version, 1);
        legacy.exec("ALTER TABLE veriq_local_owner RENAME COLUMN damaged_workspace_id TO workspace_id");
        await assert.rejects(() => LocalStore.open(root), /LOCAL_STORE_REFERENCE_INVALID/);
        assert.equal(legacy.prepare("PRAGMA user_version").get()?.user_version, 1);
        assert.equal(legacy.prepare("SELECT run_id FROM veriq_local_owner").get()?.run_id, runId);
        assert.equal(legacy.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB '*_legacy'").get(), undefined);
        legacy
            .prepare("INSERT INTO veriq_local_runs(id,workspace_id,created_at,state) VALUES(?,?,?,'RUNNING')")
            .run(runId, randomUUID(), "2024-02-03T04:05:06.123Z");
        await assert.rejects(() => LocalStore.open(root), /LOCAL_STORE_REFERENCE_INVALID/);
        legacy.prepare("UPDATE veriq_local_runs SET workspace_id=? WHERE id=?").run(workspaceId, runId);
        const store = await LocalStore.open(root);
        try {
            const owner = store.active();
            assert.equal(owner?.generation, 1);
            assert.equal(owner?.attemptId, attemptId);
            const links = legacy.prepare("PRAGMA foreign_key_list(veriq_local_owner)").all();
            assert.deepEqual(
                links.map(({ from, table, to }) => [from, table, to]),
                [
                    ["run_id", "veriq_local_runs", "run_id"],
                    ["workspace_id", "veriq_local_runs", "workspace_id"],
                ],
            );
        } finally {
            store.close();
        }
    } finally {
        legacy.close();
    }
});

test("v3 and v4 retain rows, audit and high sequences when adding foreign keys", async (t) => {
    for (const legacyVersion of [3, 4])
        await t.test(`version ${legacyVersion}`, async (t) => {
            const { LocalStore } = await import("../src/offline/store.ts");
            const root = await mkdtemp(join(tmpdir(), "veriq-local-v3-"));
            t.after(() => rm(root, { recursive: true, force: true }));
            const file = join(root, "veriq.sqlite");
            const tables = [
                "veriq_local_owner",
                "veriq_local_events",
                "veriq_local_stops",
                "veriq_local_lifecycle",
                "veriq_local_artifact_retirements",
            ];
            const runId = randomUUID();
            const workspaceId = randomUUID();
            const attemptId = randomUUID();
            const owner = { workspaceId, runId, attemptId, state: "ALLOCATED", generation: 1 };
            let prior: ReturnType<StatementSync["all"]>[];
            {
                using old = new DatabaseSync(file);
                const fixture = new URL("./fixtures/offline-store-v4.json", import.meta.url);
                const release: string[] = JSON.parse(await readFile(fixture, "utf8"));
                old.exec(release.join("\n"));
                old.prepare("INSERT INTO veriq_local_runs(run_id,workspace_id,state) VALUES(?,?,'RUNNING')").run(
                    runId,
                    workspaceId,
                );
                old.prepare(
                    "INSERT INTO veriq_local_owner(run_id,workspace_id,attempt_id,state) VALUES(?,?,?,'ALLOCATED')",
                ).run(runId, workspaceId, attemptId);
                old.prepare("INSERT INTO veriq_local_lifecycle(run_id) VALUES(?)").run(runId);
                // The v3 and v4 samples share columns and indexes; when constructing v3, restore the inline foreign
                // key in the historical table definition and preserve the sample rows.
                for (const table of legacyVersion === 3 ? tables : []) {
                    const ddl = old
                        .prepare("SELECT type,sql FROM sqlite_schema WHERE tbl_name=? ORDER BY type='table' DESC, name")
                        .all(table);
                    old.exec(`CREATE TEMP TABLE previous AS SELECT * FROM ${table}; DROP TABLE ${table}`);
                    for (const { type, sql } of ddl) {
                        assert.equal(typeof sql, "string");
                        old.exec(
                            type === "table"
                                ? String(sql).replace(
                                      "run_id TEXT NOT NULL",
                                      "run_id TEXT NOT NULL REFERENCES veriq_local_runs(run_id)",
                                  )
                                : String(sql),
                        );
                    }
                    old.exec(`INSERT INTO ${table} SELECT * FROM previous; DROP TABLE previous`);
                    assert.equal(old.prepare(`PRAGMA foreign_key_list(${table})`).all().length, 1);
                }
                old.exec(`PRAGMA user_version=${legacyVersion}`);
                old.prepare(
                    "INSERT INTO veriq_local_events(id,run_id,attempt_id,sequence,document) VALUES(20,?,?,1,'{}')",
                ).run(runId, attemptId);
                old.prepare("INSERT INTO veriq_local_stops(attempt_id,run_id,receipt) VALUES(?,?,'{}')").run(
                    attemptId,
                    runId,
                );
                old.prepare(
                    `INSERT INTO veriq_local_artifact_retirements(run_id,attempt_id,path,sha256,size_bytes)
                    VALUES(?,?,?,?,4)`,
                ).run(runId, attemptId, "result", "a".repeat(64));
                old.prepare("UPDATE sqlite_sequence SET seq=12000 WHERE name='veriq_local_events'").run();
                prior = tables.map((table) => old.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
            }

            const migrated = await LocalStore.open(root);
            try {
                using db = new DatabaseSync(file);
                assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 5);
                for (const [index, table] of tables.entries()) {
                    const links = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
                    assert.equal(new Set(links.map(({ id }) => id)).size, 1, table);
                    assert.match(
                        String(db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(table)?.sql),
                        /CONSTRAINT fk_/,
                    );
                    const previousRows = prior[index];
                    const firstRow = previousRows?.[0];
                    assert(firstRow);
                    const fields = Object.keys(firstRow).join(",");
                    assert.deepEqual(db.prepare(`SELECT ${fields} FROM ${table} ORDER BY id`).all(), previousRows);
                }
                assert.equal(
                    db.prepare("SELECT seq FROM sqlite_sequence WHERE name='veriq_local_events'").get()?.seq,
                    12000,
                );
                assert.deepEqual(migrated.active(), owner);
                assert.equal(migrated.claimRecovery({ ...owner, workspaceId: randomUUID() }), undefined);

                const remove = db.prepare("DELETE FROM veriq_local_runs WHERE run_id=?");
                assert.throws(() => remove.run(runId), /FOREIGN KEY/);
                assert.throws(
                    () => db.prepare("UPDATE veriq_local_owner SET workspace_id=?").run(randomUUID()),
                    /FOREIGN KEY/,
                );
                // Disable foreign-key checks to simulate an orphaned occupancy left by an external delete; reads,
                // claim recovery, and registration of a new occupancy must then all refuse to continue.
                db.exec("PRAGMA foreign_keys=OFF");
                remove.run(runId);
                assert.throws(() => migrated.active(), /LOCAL_STORE_REFERENCE_INVALID/);
                assert.throws(() => migrated.claimRecovery(owner), /LOCAL_STORE_REFERENCE_INVALID/);
                assert.throws(
                    () => migrated.reserve(workspaceId, randomUUID(), randomUUID()),
                    /LOCAL_STORE_REFERENCE_INVALID/,
                );
                assert.equal(db.prepare("SELECT COUNT(*) AS count FROM veriq_local_runs").get()?.count, 0);
            } finally {
                migrated.close();
            }
        });
});

test("legacy SQLite rejects changed Run affinity before replacing the historical table", async (t) => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const root = await mkdtemp(join(tmpdir(), "veriq-local-drift-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const db = new DatabaseSync(join(root, "veriq.sqlite"));
    try {
        db.exec(`PRAGMA user_version=2; ${legacyRunsDdl.replace("id TEXT PRIMARY KEY", "id INTEGER PRIMARY KEY")};`);
        db.exec(`INSERT INTO veriq_local_runs(id,workspace_id,created_at,state)
            VALUES(7,'workspace','2024-02-03T04:05:06.123Z','FINISHED')`);
        const schema = db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all();
        await assert.rejects(async () => (await LocalStore.open(root)).close(), /LOCAL_STORE_SCHEMA_UNSUPPORTED/);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        assert.deepEqual(db.prepare("SELECT * FROM sqlite_schema ORDER BY name").all(), schema);
        assert.equal(db.prepare("SELECT id FROM veriq_local_runs").get()?.id, 7);
    } finally {
        db.close();
    }
});

test("LocalStore refuses a damaged current schema even before an authorized row is requested", async (t) => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const root = await mkdtemp(join(tmpdir(), "veriq-local-schema-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const store = await LocalStore.open(root);
    store.close();
    const db = new DatabaseSync(join(root, "veriq.sqlite"));
    try {
        db.exec("ALTER TABLE veriq_local_runs RENAME COLUMN created_at TO damaged_created_at");
        await assert.rejects(() => LocalStore.open(root), /LOCAL_STORE_SCHEMA_UNSUPPORTED/);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 5);
    } finally {
        db.close();
    }
});

test("local execution ownership survives reopen and unknown stop never frees the single context", async () => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const directory = await mkdtemp(join(tmpdir(), "veriq-local-store-"));
    try {
        const first = await LocalStore.open(directory);
        const workspaceId = randomUUID(),
            runId = randomUUID(),
            attemptId = randomUUID();
        first.reserve(workspaceId, runId, attemptId);
        first.spawning(runId, attemptId, requirePresent(first.active()));
        first.close();
        const reopened = await LocalStore.open(directory);
        assert.equal(reopened.active()?.attemptId, attemptId);
        assert.throws(() => reopened.reserve(workspaceId, randomUUID(), randomUUID()), /LOCAL_CAPACITY_HELD/);
        reopened.stopped(
            runId,
            {
                attemptId,
                processStopped: false,
                reason: "UNKNOWN_PROCESS",
                stoppedAt: new Date().toISOString(),
            },
            requirePresent(reopened.active()),
        );
        assert.equal(reopened.active()?.state, "QUARANTINED");
        assert.throws(() => reopened.reserve(workspaceId, randomUUID(), randomUUID()), /LOCAL_CAPACITY_HELD/);
        reopened.close();
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
test("local event mapping uses canonical attempt sequence without cloud transport", async () => {
    const { sdkFact, executionEvent } = await import("../src/execution/events.ts");
    const fact = sdkFact({ type: "STEP_STARTED", stepId: "open" });
    assert.deepEqual(fact, { type: "STEP_STARTED", stepId: "open", payload: {} });
    const attemptId = randomUUID();
    assert.equal(executionEvent(attemptId, 2, fact).sequence, 2);
    assert.throws(() => executionEvent(attemptId, 0, fact), /INVALID_EXECUTION_EVENT/);
});

test("browser SSO result survives SDK event translation into a bounded Attempt fact", async () => {
    const { sdkFact, executionEvent } = await import("../src/execution/events.ts");
    const authentication = {
        stage: "IDP",
        outcome: "FAILED",
        durationMs: 110,
        errorCode: "SSO_CHALLENGE_REQUIRED",
    } as const;
    const fact = sdkFact({
        type: "CASE_FINISHED",
        result: {
            outcome: "ERROR",
            businessOutcome: "ERROR",
            cleanupStatus: "NOT_REQUIRED",
            steps: [],
            authentication,
        },
    });
    assert.deepEqual(executionEvent(randomUUID(), 3, fact).payload, {
        outcome: "ERROR",
        cleanupStatus: "NOT_REQUIRED",
        authentication,
    });
});
test("initial local report commits atomically with ownership before any child is spawned", async () => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const dir = await mkdtemp(join(tmpdir(), "veriq-local-checkpoint-"));
    try {
        const store = await LocalStore.open(dir),
            runId = randomUUID(),
            ws = randomUUID(),
            attemptId = randomUUID();
        const checkpoint: import("@veriq/contracts").OfflineResultV1 = {
            schemaVersion: "1.0",
            workspaceId: ws,
            bundleId: randomUUID(),
            localRunId: runId,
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
                baseURL: "https://business.test",
                apiBaseURL: "https://business.test",
                allowedOrigins: ["https://business.test"],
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
                    attemptId,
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
        store.reserve(ws, runId, attemptId, checkpoint);
        store.close();
        const reopened = await LocalStore.open(dir);
        assert.equal(reopened.result(ws, runId).outcome, "INCOMPLETE");
        reopened.close();
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
test("two OS processes compete for one durable local context", async () => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const { spawn } = await import("node:child_process");
    const dir = await mkdtemp(join(tmpdir(), "veriq-local-race-"));
    try {
        const initialized = await LocalStore.open(dir);
        initialized.close();
        const script =
            `import {LocalStore} from './src/offline/store.ts';import {randomUUID} from 'node:crypto';co` +
            `nst store=await LocalStore.open(process.argv[1]);try{store.reserve(randomUUID(),randomUUID(` +
            `),randomUUID());console.log('ACQUIRED');}catch(e){console.log(e.message);}finally{store.clo` +
            `se();}`;
        /**
         * Two independent child processes still contend concurrently for the same owned SQLite file, retaining
         * limited output and the real exit status on failure to locate the cause; this only adds diagnostics and
         * does not change the contention timing, assertions, or retry count, nor treat a child-process failure as
         * capacity released.
         */
        const compete = () =>
            new Promise<string>((resolve, reject) => {
                const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, dir], {
                    stdio: ["ignore", "pipe", "pipe"],
                });
                let output = "",
                    errors = "";
                child.stdout.on("data", (b) => (output = (output + b).slice(0, 8192)));
                child.stderr.on("data", (b) => (errors = (errors + b).slice(0, 8192)));
                child.once("error", reject);
                child.once("exit", (code, signal) =>
                    code === 0
                        ? resolve(output.trim())
                        : reject(
                              new Error(
                                  "STORE_CHILD_FAILED " +
                                      JSON.stringify({
                                          code,
                                          signal,
                                          stdout: output,
                                          stderr: errors,
                                      }),
                              ),
                          ),
                );
            });
        assert.deepEqual((await Promise.all([compete(), compete()])).sort(), ["ACQUIRED", "LOCAL_CAPACITY_HELD"]);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

/**
 * Startup completion advances only the state of the same persisted generation without re-tagging a new
 * generation; the old SPAWNING token and duplicate submissions must be rejected. After reopening, RUNNING still
 * holds capacity, so it can neither be released through in-memory state nor serve as a stop basis without a
 * derivation.
 */
test("running admission commits the launch generation and rejects stale state after reopen", async () => {
    const { LocalStore } = await import("../src/offline/store.ts");
    const directory = await mkdtemp(join(tmpdir(), "veriq-local-running-"));
    let store = await LocalStore.open(directory);
    try {
        const runId = randomUUID(),
            attemptId = randomUUID();
        const allocated = store.reserve(randomUUID(), runId, attemptId);
        const spawning = store.spawning(runId, attemptId, allocated);
        const running = store.running(runId, attemptId, spawning);
        assert.equal(running.generation, spawning.generation);
        assert.equal(running.state, "RUNNING");
        assert.throws(() => store.running(runId, attemptId, spawning), /LOCAL_OWNERSHIP_LOST/);
        assert.throws(() => store.running(runId, attemptId, running), /LOCAL_OWNERSHIP_LOST/);
        store.close();
        store = await LocalStore.open(directory);
        assert.deepEqual({ ...store.active() }, running);
        assert.equal(store.unspawnedStop(running), undefined);
        const recovery = requirePresent(store.claimRecovery(running));
        assert.equal(recovery.state, "RECOVERING");
        assert.equal(recovery.generation, running.generation + 1);
        assert.throws(() => store.ensureOwner(running), /LOCAL_OWNERSHIP_LOST/);
    } finally {
        store.close();
        await rm(directory, { recursive: true, force: true });
    }
});
