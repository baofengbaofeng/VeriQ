import { DatabaseSync } from "node:sqlite";

/**
 * 旧发布定义只允许不同的 SQL 空白排版。完整保留引号内的字面值以及类型、约束和运算符标记。
 */
export function sqliteDdlTokens(sql: string): string[] {
    return sql.match(/'(?:[^']|'')*'|[A-Za-z0-9_]+|<=|[^ \t\r\n\f]/g) ?? [];
}

export function legacySqliteObjects(db: DatabaseSync, limit: number) {
    return db
        .prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema ORDER BY name LIMIT ?")
        .all(limit)
        .map(({ name, type, tbl_name, sql }) => ({
            name,
            type,
            table: tbl_name,
            sql: typeof sql === "string" ? sqliteDdlTokens(sql) : sql,
        }));
}

/**
 * 用调用模块的固定发布 DDL 生成参考清单，包括由 SQLite 为业务主键建立的隐式索引。
 */
export function releasedSqliteObjects(ddl: string[]) {
    const reference = new DatabaseSync(":memory:");
    try {
        reference.exec(ddl.join(";\n"));
        return legacySqliteObjects(reference, -1);
    } finally {
        reference.close();
    }
}
