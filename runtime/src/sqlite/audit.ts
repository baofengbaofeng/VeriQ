import type { DatabaseSync } from "node:sqlite";

/**
 * SQLite 审计时间由数据库以 UTC 保存。原有系统在没有可信操作者时使用明确的历史标记。
 */
export const legacySqliteActor = "SYSTEM:UNKNOWN_LEGACY";
const format = "%Y-%m-%dT%H:%M:%fZ";

export function sqliteAuditTimestamp(value: string): string {
    return `strftime('${format}',${value})`;
}

// CURRENT_TIMESTAMP 继续提供数据库时间，格式化为与旧 ISO 毫秒时间可直接排序的 UTC 文本。
export const sqliteAuditNow = sqliteAuditTimestamp("CURRENT_TIMESTAMP");
export const sqliteAuditColumns = `
    created_at TEXT NOT NULL DEFAULT (${sqliteAuditNow}),
    created_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED',
    updated_at TEXT NOT NULL DEFAULT (${sqliteAuditNow}),
    updated_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED'`;

/**
 * 持久表和运行标记表使用相同的末尾审计列顺序，删除标记只允许零或一，创建与更新时间共用默认表达式。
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
 * 在调用方的迁移事务中按旧列名复制已校验表的行，保留原始行号与已有自增水位，再逆序删除旧表。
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
 * 将缺失或偏低的序列水位补到 9999，使新项目行号从 10000 开始，并保留更高的已有序列水位。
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
 * 调用方传入固定表名，审计时间未被显式修改且仍异于数据库当前时间时，触发器才按原行号补写。
 */
export function sqliteAuditTrigger(table: string): string {
    return `CREATE TRIGGER trg_${table}_updated_at AFTER UPDATE ON ${table}
        WHEN NEW.updated_at = OLD.updated_at AND NEW.updated_at <> ${sqliteAuditNow}
        BEGIN
            UPDATE ${table} SET updated_at=${sqliteAuditNow} WHERE id=NEW.id;
        END`;
}
