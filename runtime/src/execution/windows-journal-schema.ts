import type { DatabaseSync } from "node:sqlite";
import {
    ensureSqliteSequenceFloors,
    legacySqliteActor,
    rebuildAuditedSqliteTables,
    sqliteAuditColumns,
    sqliteAuditedColumns,
    sqliteAuditTimestamp,
    sqliteAuditTrigger,
} from "../sqlite/audit.ts";
import { legacySqliteObjects, releasedSqliteObjects } from "../sqlite/legacy-schema.ts";

export const windowsJournalVersion = 4;
const attempts = "veriq_online_attempts";
const requests = "veriq_claim_requests";
const releasedJournalDdl = [
    `CREATE TABLE ${attempts} (
        attempt_id TEXT PRIMARY KEY, claim TEXT NOT NULL CHECK(length(claim)<=65536),
        document TEXT NOT NULL CHECK(length(document)<=65536), state TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE ${requests} (key TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(length(document)<=65536))`,
];
let releasedJournalSchema: ReturnType<typeof releasedSqliteObjects> | undefined;
const versionThree = {
    [attempts]: {
        type: "table",
        table: attempts,
        sql: `CREATE TABLE ${attempts} (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            attempt_id TEXT NOT NULL, claim TEXT NOT NULL CHECK(length(claim)<=65536),
            document TEXT NOT NULL CHECK(length(document)<=65536), state TEXT NOT NULL,
            ${sqliteAuditColumns})`,
    },
    [requests]: {
        type: "table",
        table: requests,
        sql: `CREATE TABLE ${requests} (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            key TEXT NOT NULL, document TEXT NOT NULL CHECK(length(document)<=65536),
            ${sqliteAuditColumns})`,
    },
    unq_veriq_online_attempts_attempt_id: {
        type: "index",
        table: attempts,
        sql: `CREATE UNIQUE INDEX unq_veriq_online_attempts_attempt_id ON ${attempts}(attempt_id)`,
    },
    unq_veriq_claim_requests_key: {
        type: "index",
        table: requests,
        sql: `CREATE UNIQUE INDEX unq_veriq_claim_requests_key ON ${requests}(key)`,
    },
    trg_veriq_online_attempts_updated_at: { type: "trigger", table: attempts, sql: sqliteAuditTrigger(attempts) },
    trg_veriq_claim_requests_updated_at: { type: "trigger", table: requests, sql: sqliteAuditTrigger(requests) },
};

const schema: Record<string, { type: string; table: string; sql: string }> = {
    [attempts]: {
        ...versionThree[attempts],
        sql: `CREATE TABLE ${attempts} (
            /* Durable attempts and their local execution state. */
            /* Internal row identifier. */
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            /* Stable attempt identifier. */
            attempt_id TEXT NOT NULL,
            /* Validated claim document. */
            claim TEXT NOT NULL CHECK(length(claim)<=65536),
            /* Serialized execution attempt state. */
            document TEXT NOT NULL CHECK(length(document)<=65536),
            /* Current local execution phase. */
            state TEXT NOT NULL,
            ${sqliteAuditedColumns()})`,
    },
    [requests]: {
        ...versionThree[requests],
        sql: `CREATE TABLE ${requests} (
            /* Persisted claim requests awaiting settlement. */
            /* Internal row identifier. */
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            /* Request slot in the local journal. */
            key TEXT NOT NULL,
            /* Serialized claim request and recovery state. */
            document TEXT NOT NULL CHECK(length(document)<=65536),
            ${sqliteAuditedColumns()})`,
    },
    unq_veriq_online_attempts_attempt_id: versionThree.unq_veriq_online_attempts_attempt_id,
    unq_veriq_claim_requests_key: versionThree.unq_veriq_claim_requests_key,
    trg_veriq_online_attempts_updated_at: versionThree.trg_veriq_online_attempts_updated_at,
    trg_veriq_claim_requests_updated_at: versionThree.trg_veriq_claim_requests_updated_at,
};
const currentDdl = Object.values(schema)
    .map(({ sql }) => sql)
    .join(";\n");

function unsupported(): never {
    throw new Error("WINDOWS_JOURNAL_SCHEMA_UNSUPPORTED");
}

/**
 * The old version compares the published object structure item by item, and the current version checks the names and
 * complete definitions of fixed tables, indexes, and audit triggers.
 */
export function requireJournalSchema(db: DatabaseSync, version: number): void {
    if (version === 3 || version === windowsJournalVersion) {
        const expectedSchema = version === 3 ? versionThree : schema;
        const entries = db
            .prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 7")
            .all();
        if (entries.length !== Object.keys(expectedSchema).length) unsupported();
        for (const entry of entries) {
            const expected = expectedSchema[entry.name as keyof typeof expectedSchema];
            if (
                !expected ||
                entry.type !== expected.type ||
                entry.tbl_name !== expected.table ||
                entry.sql !== expected.sql
            )
                unsupported();
        }
        return;
    }
    releasedJournalSchema ??= releasedSqliteObjects(releasedJournalDdl);
    const actual = legacySqliteObjects(db, releasedJournalSchema.length + 1);
    if (version === 0 && actual.length === 0) return;
    const expected =
        version === 2 ? releasedJournalSchema : releasedJournalSchema.filter(({ table }) => table === attempts);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) unsupported();
    if (version === 0 && db.prepare(`SELECT 1 FROM ${attempts} LIMIT 1`).get()) unsupported();
}

/**
 * Migration inherits the original Claim, stop facts, time, and request body. An unmarked version only allows
 * initializing
 * an empty journal.
 */
export function upgradeJournal(db: DatabaseSync, directory: { validate(): void }): void {
    db.exec("BEGIN IMMEDIATE");
    try {
        const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
        if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== windowsJournalVersion)
            throw new Error("WINDOWS_JOURNAL_VERSION_UNSUPPORTED");
        requireJournalSchema(db, version);
        if (version === 3) {
            rebuildAuditedSqliteTables(db, [attempts, requests], currentDdl);
        } else if (version !== windowsJournalVersion) {
            const hasAttempts = version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(attempts);
            if (hasAttempts) db.exec(`ALTER TABLE ${attempts} RENAME TO ${attempts}_legacy`);
            if (version === 2) db.exec(`ALTER TABLE ${requests} RENAME TO ${requests}_legacy`);
            db.exec(currentDdl);
            ensureSqliteSequenceFloors(db, [attempts, requests]);
            if (hasAttempts) {
                db.prepare(
                    `INSERT INTO ${attempts}(attempt_id,claim,document,state,updated_at,created_by,updated_by)
                    SELECT attempt_id,claim,document,state,${sqliteAuditTimestamp("updated_at")},?,?
                    FROM ${attempts}_legacy`,
                ).run(legacySqliteActor, legacySqliteActor);
                db.exec(`DROP TABLE ${attempts}_legacy`);
            }
            if (version === 2) {
                db.prepare(
                    `INSERT INTO ${requests}(key,document,created_by,updated_by)
                    SELECT key,document,?,? FROM ${requests}_legacy`,
                ).run(legacySqliteActor, legacySqliteActor);
                db.exec(`DROP TABLE ${requests}_legacy`);
            }
        }
        if (version !== windowsJournalVersion) {
            ensureSqliteSequenceFloors(db, [attempts, requests]);
            requireJournalSchema(db, windowsJournalVersion);
            db.exec(`PRAGMA user_version=${windowsJournalVersion}`);
        }
        if (db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") throw new Error("WINDOWS_JOURNAL_CORRUPT");
        directory.validate();
        db.exec("COMMIT");
    } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
    }
}
