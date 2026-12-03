import type { DatabaseSync } from "node:sqlite";

/**
 * SQLite audit time is stored by the database in UTC. The original system uses an explicit historical marker when there
 * is no trusted operator.
 */
export const legacySqliteActor = "SYSTEM:UNKNOWN_LEGACY";
const format = "%Y-%m-%dT%H:%M:%fZ";

export function sqliteAuditTimestamp(value: string): string {
    return `strftime('${format}',${value})`;
}

// CURRENT_TIMESTAMP continues to provide database time, formatted as UTC text directly sortable with the old ISO
// millisecond time.
export const sqliteAuditNow = sqliteAuditTimestamp("CURRENT_TIMESTAMP");
export const sqliteAuditColumns = `
    created_at TEXT NOT NULL DEFAULT (${sqliteAuditNow}),
    created_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED',
    updated_at TEXT NOT NULL DEFAULT (${sqliteAuditNow}),
    updated_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED'`;

/**
 * The persistent table and the run-marker table use the same trailing audit column order, the delete marker allows only
 * zero or one, and creation and update times share the default expression.
 */
export function sqliteAuditedColumns(now = `(${sqliteAuditNow})`): string {
    return `/* Whether the row is logically deleted. */
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    /* Trusted actor that created the row. */
    created_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED',
    /* UTC time when the row was created. */
    created_at TEXT NOT NULL DEFAULT ${now},
    /* Trusted actor that last changed the row. */
    updated_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED',
    /* UTC time when the row was last changed. */
    updated_at TEXT NOT NULL DEFAULT ${now}`;
}

function sqliteIdentifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Within the caller's migration transaction, copy the rows of the verified table by the old column names, preserve the
 * original row numbers and existing autoincrement watermark, then drop the old table in reverse order.
 */
export function rebuildAuditedSqliteTables(db: DatabaseSync, tables: readonly string[], ddl: string): void {
    const sequence = db.prepare("SELECT seq FROM sqlite_sequence WHERE name=?");
    sequence.setReadBigInts(true);
    const schemaObjects = db.prepare(
        "SELECT type,name FROM sqlite_schema WHERE type IN ('index','trigger') AND tbl_name=? AND sql IS NOT NULL",
    );
    const sequences = tables.map((table) => sequence.get(table)?.seq);
    const legacyName = (table: string) => sqliteIdentifier(table + "_previous_layout");
    for (const table of tables) {
        for (const object of schemaObjects.all(table)) {
            const type = object.type === "trigger" ? "TRIGGER" : "INDEX";
            db.exec(`DROP ${type} ${sqliteIdentifier(String(object.name))}`);
        }
        db.exec(`ALTER TABLE ${sqliteIdentifier(table)} RENAME TO ${legacyName(table)}`);
    }
    db.exec(ddl);
    for (const table of tables) {
        const columns = db
            .prepare(`PRAGMA table_info(${legacyName(table)})`)
            .all()
            .map(({ name }) => sqliteIdentifier(String(name)))
            .join(",");
        db.exec(`INSERT INTO ${sqliteIdentifier(table)} (${columns}) SELECT ${columns} FROM ${legacyName(table)}`);
    }
    for (const table of [...tables].reverse()) db.exec(`DROP TABLE ${legacyName(table)}`);
    const removeSequence = db.prepare("DELETE FROM sqlite_sequence WHERE name=?");
    const restoreSequence = db.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES(?,?)");
    for (const [index, table] of tables.entries()) {
        const highWater = sequences[index];
        const current = sequence.get(table)?.seq;
        if (typeof highWater === "bigint" && (typeof current !== "bigint" || highWater > current)) {
            removeSequence.run(table);
            restoreSequence.run(table, highWater);
        }
    }
}

/**
 * Raise a missing or low sequence watermark to 9999 so new project row numbers start at 10000, while preserving a
 * higher existing watermark.
 */
export function ensureSqliteSequenceFloors(
    db: DatabaseSync,
    tables: readonly string[],
    schema: "main" | "temp" = "main",
): void {
    const sequence = `${schema}.sqlite_sequence`;
    const seed = db.prepare(`INSERT INTO ${sequence}(name,seq) SELECT ?,9999 WHERE NOT EXISTS
        (SELECT 1 FROM ${sequence} WHERE name=?)`);
    const raiseFloor = db.prepare(`UPDATE ${sequence} SET seq=9999 WHERE name=? AND seq<9999`);
    for (const table of tables) {
        seed.run(table, table);
        raiseFloor.run(table);
    }
}

/**
 * The caller supplies the fixed table name; the trigger backfills by the original row number only when the audit time
 * was not explicitly modified and still differs from the database's current time.
 */
export function sqliteAuditTrigger(table: string): string {
    return `CREATE TRIGGER trg_${table}_updated_at AFTER UPDATE ON ${table}
        WHEN NEW.updated_at = OLD.updated_at AND NEW.updated_at <> ${sqliteAuditNow}
        BEGIN
            UPDATE ${table} SET updated_at=${sqliteAuditNow} WHERE id=NEW.id;
        END`;
}
