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
 * 仅接收本模块消费者的固定表名。允许显式校正时间，并避免递归触发器重复更新。
 */
export function sqliteAuditTrigger(table: string): string {
    return `CREATE TRIGGER trg_${table}_updated_at AFTER UPDATE ON ${table}
        WHEN NEW.updated_at = OLD.updated_at AND NEW.updated_at <> ${sqliteAuditNow}
        BEGIN
            UPDATE ${table} SET updated_at=${sqliteAuditNow} WHERE id=NEW.id;
        END`;
}
