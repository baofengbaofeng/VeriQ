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

/** 每个持久表及运行标记表共享相同的删除标记和末尾审计列顺序。 */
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

/** 在调用方的迁移事务中重建已经校验过的表，保留命名字段、物理行号和自增上界。 */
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

/** 新项目行号从 10000 开始，迁移时保留历史行号与已经超过起点的序列。 */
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
 * 仅接收本模块消费者的固定表名。允许显式校正时间，并避免递归触发器重复更新。
 */
export function sqliteAuditTrigger(table: string): string {
    return `CREATE TRIGGER trg_${table}_updated_at AFTER UPDATE ON ${table}
        WHEN NEW.updated_at = OLD.updated_at AND NEW.updated_at <> ${sqliteAuditNow}
        BEGIN
            UPDATE ${table} SET updated_at=${sqliteAuditNow} WHERE id=NEW.id;
        END`;
}
