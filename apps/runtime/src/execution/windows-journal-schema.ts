import type { DatabaseSync } from "node:sqlite";
import { legacySqliteActor, sqliteAuditColumns, sqliteAuditTimestamp, sqliteAuditTrigger } from "../sqlite-audit.ts";
import { legacySqliteObjects, releasedSqliteObjects } from "../sqlite-legacy-schema.ts";

export const windowsJournalVersion = 3;
const attempts = "veriq_online_attempts";
const requests = "veriq_claim_requests";
const releasedJournalDdl = [
    `CREATE TABLE ${attempts} (
        attempt_id TEXT PRIMARY KEY, claim TEXT NOT NULL CHECK(length(claim)<=65536),
        document TEXT NOT NULL CHECK(length(document)<=65536), state TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE ${requests} (key TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(length(document)<=65536))`,
];
let releasedJournalSchema: ReturnType<typeof releasedSqliteObjects> | undefined;
const schema = {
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

function unsupported(): never {
    throw new Error("WINDOWS_JOURNAL_SCHEMA_UNSUPPORTED");
}

/**
 * 旧版按已发布的表和完整约束检查。当前版只接收固定表、索引和审计触发器。
 */
export function requireJournalSchema(db: DatabaseSync, version: number): void {
    if (version === windowsJournalVersion) {
        const entries = db
            .prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' LIMIT 7")
            .all();
        if (entries.length !== Object.keys(schema).length) unsupported();
        for (const entry of entries) {
            const expected = schema[entry.name as keyof typeof schema];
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
 * 迁移继承原 Claim、停机事实、时间和请求正文。未标记版本只允许初始化空日志。
 */
export function upgradeJournal(db: DatabaseSync, directory: { validate(): void }): void {
    db.exec("BEGIN IMMEDIATE");
    try {
        const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
        if (version !== 0 && version !== 1 && version !== 2 && version !== windowsJournalVersion)
            throw new Error("WINDOWS_JOURNAL_VERSION_UNSUPPORTED");
        requireJournalSchema(db, version);
        if (version !== windowsJournalVersion) {
            const hasAttempts = version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(attempts);
            if (hasAttempts) db.exec(`ALTER TABLE ${attempts} RENAME TO ${attempts}_legacy`);
            if (version === 2) db.exec(`ALTER TABLE ${requests} RENAME TO ${requests}_legacy`);
            db.exec(
                Object.values(schema)
                    .map(({ sql }) => sql)
                    .join(";\n"),
            );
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
