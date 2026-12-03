import { DatabaseSync } from "node:sqlite";

/**
 * The legacy release definition only allows different SQL whitespace layout. Literals inside quotes and type,
 * constraint, and operator tokens are preserved completely.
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
 * Generates a reference manifest from the fixed release DDL of the calling module, including implicit indexes SQLite
 * creates for business primary keys.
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
