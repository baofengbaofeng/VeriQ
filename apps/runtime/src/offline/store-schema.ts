import type { DatabaseSync } from "node:sqlite";
import {
    legacySqliteActor,
    sqliteAuditColumns,
    sqliteAuditNow,
    sqliteAuditTimestamp,
    sqliteAuditTrigger,
} from "../sqlite-audit.ts";
import { legacySqliteObjects, releasedSqliteObjects, sqliteDdlTokens } from "../sqlite-legacy-schema.ts";

const schemaVersion = 3;
const currentMilliseconds = "CAST(unixepoch('now','subsec') * 1000 AS INTEGER)";
const schema = [
    `CREATE TABLE veriq_local_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        run_created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        state TEXT NOT NULL DEFAULT 'RETIRED', result TEXT, upload_state TEXT NOT NULL DEFAULT 'PENDING',
        upload_receipt TEXT, upload_error TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0,
        ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_runs_run_id ON veriq_local_runs(run_id)`,
    `CREATE INDEX idx_veriq_local_runs_workspace_history
        ON veriq_local_runs(workspace_id,run_created_at DESC,run_id DESC)`,
    `CREATE TABLE veriq_local_owner (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        singleton INTEGER NOT NULL DEFAULT 1 CHECK(singleton=1),
        run_id TEXT NOT NULL REFERENCES veriq_local_runs(run_id),
        workspace_id TEXT NOT NULL, attempt_id TEXT NOT NULL, state TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1, ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_owner_singleton ON veriq_local_owner(singleton)`,
    `CREATE INDEX idx_veriq_local_owner_run_id ON veriq_local_owner(run_id)`,
    `CREATE TABLE veriq_local_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES veriq_local_runs(run_id), attempt_id TEXT NOT NULL,
        sequence INTEGER NOT NULL DEFAULT 0, document TEXT NOT NULL, ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_events_attempt_sequence ON veriq_local_events(attempt_id,sequence)`,
    `CREATE INDEX idx_veriq_local_events_run_attempt_sequence ON veriq_local_events(run_id,attempt_id,sequence)`,
    `CREATE TABLE veriq_local_stops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        attempt_id TEXT NOT NULL, run_id TEXT NOT NULL REFERENCES veriq_local_runs(run_id), receipt TEXT NOT NULL,
        ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_stops_attempt_id ON veriq_local_stops(attempt_id)`,
    `CREATE INDEX idx_veriq_local_stops_run_id ON veriq_local_stops(run_id)`,
    `CREATE TABLE veriq_local_lifecycle (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES veriq_local_runs(run_id),
        first_observed INTEGER NOT NULL DEFAULT (${currentMilliseconds}),
        last_access INTEGER NOT NULL DEFAULT (${currentMilliseconds}),
        raw_retired INTEGER NOT NULL DEFAULT 0, metadata_retired INTEGER NOT NULL DEFAULT 0,
        last_checked INTEGER NOT NULL DEFAULT 0, ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_lifecycle_run_id ON veriq_local_lifecycle(run_id)`,
    `CREATE INDEX idx_veriq_local_lifecycle_checked ON veriq_local_lifecycle(last_checked,run_id)`,
    `CREATE TABLE veriq_local_artifact_retirements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES veriq_local_runs(run_id), attempt_id TEXT NOT NULL, path TEXT NOT NULL,
        sha256 TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0, ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_artifact_retirements_run_attempt_path
        ON veriq_local_artifact_retirements(run_id,attempt_id,path)`,
    `CREATE TABLE veriq_local_cache_lifecycle (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bundle_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        first_observed INTEGER NOT NULL DEFAULT (${currentMilliseconds}),
        last_access INTEGER NOT NULL DEFAULT (${currentMilliseconds}), retirement TEXT,
        has_retired_at INTEGER NOT NULL DEFAULT 0 CHECK(has_retired_at IN (0,1)),
        retired_at INTEGER NOT NULL DEFAULT 0 CHECK(has_retired_at=1 OR retired_at=0), ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_cache_lifecycle_bundle_id ON veriq_local_cache_lifecycle(bundle_id)`,
    `CREATE INDEX idx_veriq_local_cache_lifecycle_workspace_bundle
        ON veriq_local_cache_lifecycle(workspace_id,bundle_id)`,
    `CREATE TABLE veriq_local_retention_clock (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        singleton INTEGER NOT NULL DEFAULT 1 CHECK(singleton=1),
        high_water INTEGER NOT NULL DEFAULT 0, ${sqliteAuditColumns})`,
    `CREATE UNIQUE INDEX unq_veriq_local_retention_clock_singleton ON veriq_local_retention_clock(singleton)`,
];

const legacyOwnerColumns = `singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    run_id TEXT NOT NULL REFERENCES veriq_local_runs(id), workspace_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    state TEXT NOT NULL`;
const legacyOwnerWithoutGeneration = sqliteDdlTokens(`CREATE TABLE veriq_local_owner (${legacyOwnerColumns})`);
const legacyTables = [
    {
        table: "veriq_local_runs",
        definition: `id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, created_at TEXT NOT NULL,
            state TEXT NOT NULL, result TEXT, upload_state TEXT NOT NULL DEFAULT 'PENDING',
            upload_receipt TEXT, upload_error TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0`,
        columns: "id,workspace_id,created_at,state,result,upload_state,upload_receipt,upload_error,cancel_requested",
        target:
            "run_id,workspace_id,run_created_at,state,result,upload_state,upload_receipt,upload_error," +
            "cancel_requested,created_at",
        values: `id,workspace_id,created_at,state,result,upload_state,upload_receipt,upload_error,cancel_requested,
            COALESCE(CASE WHEN created_at GLOB '????-??-??T??:??:??*Z' THEN ${sqliteAuditTimestamp("created_at")} END,
                ${sqliteAuditNow})`,
    },
    {
        table: "veriq_local_owner",
        definition: `${legacyOwnerColumns}, generation INTEGER NOT NULL DEFAULT 1`,
        columns: "singleton,run_id,workspace_id,attempt_id,state,generation",
    },
    {
        table: "veriq_local_events",
        definition: `run_id TEXT NOT NULL REFERENCES veriq_local_runs(id), attempt_id TEXT NOT NULL,
            sequence INTEGER NOT NULL, document TEXT NOT NULL, PRIMARY KEY(attempt_id,sequence)`,
        columns: "run_id,attempt_id,sequence,document",
    },
    {
        table: "veriq_local_stops",
        definition: `attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES veriq_local_runs(id),
            receipt TEXT NOT NULL`,
        columns: "attempt_id,run_id,receipt",
    },
    {
        table: "veriq_local_lifecycle",
        definition: `run_id TEXT PRIMARY KEY REFERENCES veriq_local_runs(id), first_observed INTEGER NOT NULL,
            last_access INTEGER NOT NULL, raw_retired INTEGER NOT NULL DEFAULT 0,
            metadata_retired INTEGER NOT NULL DEFAULT 0, last_checked INTEGER NOT NULL DEFAULT 0`,
        columns: "run_id,first_observed,last_access,raw_retired,metadata_retired,last_checked",
    },
    {
        table: "veriq_local_artifact_retirements",
        definition: `run_id TEXT NOT NULL REFERENCES veriq_local_runs(id),attempt_id TEXT NOT NULL,path TEXT NOT NULL,
            sha256 TEXT NOT NULL,size_bytes INTEGER NOT NULL,PRIMARY KEY(run_id,attempt_id,path)`,
        columns: "run_id,attempt_id,path,sha256,size_bytes",
    },
    {
        table: "veriq_local_cache_lifecycle",
        definition: `bundle_id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL, first_observed INTEGER NOT NULL,
            last_access INTEGER NOT NULL, retirement TEXT, retired_at INTEGER`,
        columns: "bundle_id,workspace_id,first_observed,last_access,retirement,retired_at",
        target: "bundle_id,workspace_id,first_observed,last_access,retirement,retired_at,has_retired_at",
        values:
            "bundle_id,workspace_id,first_observed,last_access,retirement," +
            "COALESCE(retired_at,0),retired_at IS NOT NULL",
    },
    {
        table: "veriq_local_retention_clock",
        definition: "singleton INTEGER PRIMARY KEY CHECK(singleton=1), high_water INTEGER NOT NULL",
        columns: "singleton,high_water",
    },
];

const currentSchema = [...schema, ...legacyTables.map(({ table }) => sqliteAuditTrigger(table))];
const expectedSql = new Set(currentSchema);
let releasedLocalSchema: ReturnType<typeof releasedSqliteObjects> | undefined;

function requireLegacyLocalSchema(db: DatabaseSync) {
    releasedLocalSchema ??= releasedSqliteObjects(
        legacyTables.map(({ table, definition }) => `CREATE TABLE ${table} (${definition})`),
    );
    const actual = legacySqliteObjects(db, releasedLocalSchema.length + 1);
    const tables = new Set(actual.filter(({ type }) => type === "table").map(({ name }) => name));
    const owner = actual.find(({ name }) => name === "veriq_local_owner");
    const hasGeneration = JSON.stringify(owner?.sql) !== JSON.stringify(legacyOwnerWithoutGeneration);
    // 旧初始化可能停在中间，只接受已发布表的子集，以及旧 owner 缺少 generation 的布局。
    const expected = releasedLocalSchema
        .filter(({ table }) => tables.has(table))
        .map((object) =>
            object.name === "veriq_local_owner" && !hasGeneration
                ? { ...object, sql: legacyOwnerWithoutGeneration }
                : object,
        );
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("LOCAL_STORE_SCHEMA_UNSUPPORTED");
    return { copies: legacyTables.filter(({ table }) => tables.has(table)), hasGeneration };
}

function requireLocalSchema(db: DatabaseSync): void {
    const entries = db
        .prepare(`SELECT sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT ${currentSchema.length + 1}`)
        .all();
    if (
        entries.length !== currentSchema.length ||
        entries.some(({ sql }) => typeof sql !== "string" || !expectedSql.has(sql))
    )
        throw new Error("LOCAL_STORE_SCHEMA_UNSUPPORTED");
}

/**
 * 锁内重读版本，复制已存在的旧表。业务键及外键在新表上验证后，才删除旧表和提交版本。
 */
export function upgradeLocalStore(db: DatabaseSync, nativeDirectory?: { validate(): void }): void {
    const versionQuery = db.prepare("PRAGMA user_version");
    const version = versionQuery.get()?.user_version;
    if (typeof version !== "number" || version < 0 || version > schemaVersion)
        throw new Error("LOCAL_STORE_VERSION_UNSUPPORTED");
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON");
    if (version === schemaVersion) {
        requireLocalSchema(db);
        return;
    }

    db.exec("BEGIN IMMEDIATE");
    try {
        const current = versionQuery.get()?.user_version;
        if (current !== schemaVersion) {
            if (current !== 0 && current !== 1 && current !== 2) throw new Error("LOCAL_STORE_VERSION_UNSUPPORTED");
            const { copies, hasGeneration } = requireLegacyLocalSchema(db);
            for (const { table } of copies) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_legacy`);
            db.exec(currentSchema.join(";\n"));
            for (const { table, columns, target, values } of copies) {
                let source = values ?? columns;
                if (table === "veriq_local_owner" && !hasGeneration)
                    source = "singleton,run_id,workspace_id,attempt_id,state,1";
                db.prepare(
                    `INSERT INTO ${table}(${target ?? columns},created_by,updated_by)
                    SELECT ${source},?,? FROM ${table}_legacy`,
                ).run(legacySqliteActor, legacySqliteActor);
            }
            for (const { table } of copies.reverse()) db.exec(`DROP TABLE ${table}_legacy`);
            if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("LOCAL_STORE_SCHEMA_UNSUPPORTED");
            db.exec(`PRAGMA user_version=${schemaVersion}`);
        }
        requireLocalSchema(db);
        nativeDirectory?.validate();
        db.exec("COMMIT");
    } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
    }
}
