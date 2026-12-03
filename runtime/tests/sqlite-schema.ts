import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";

/**
 * Reads primary keys, defaults, and indexes from the actual file, separately observing SQLite internal row numbers
 * and the original business unique keys.
 */
export function assertAuditedSqliteTables(
    db: DatabaseSync,
    expected: string[],
    references: ReadonlySet<string> = new Set(),
): void {
    const tables = db
        .prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'")
        .all();
    assert.deepEqual(tables.map(({ name }) => name).sort(), [...expected].sort());
    for (const { name, sql } of tables) {
        const table = String(name);
        assert.match(String(sql), /\bid INTEGER PRIMARY KEY AUTOINCREMENT\b/, table);
        const links = db.prepare(`PRAGMA foreign_key_list(${table})`).all();
        assert.equal(new Set(links.map(({ id }) => id)).size, references.has(table) ? 1 : 0, table);
        if (links.length) assert.match(String(sql), /CONSTRAINT fk_/);
        const columns = db.prepare(`PRAGMA table_info(${table})`).all();
        const names = columns.map(({ name }) => name);
        assert.equal(names[0], "id", table);
        assert.deepEqual(names.slice(-5), ["deleted", "created_by", "created_at", "updated_by", "updated_at"], table);
        assert.equal(String(sql).match(/\/\* [A-Z][^*]+\. \*\//g)?.length, names.length + 1, table);
        assert.deepEqual(
            columns.filter(({ pk }) => pk !== 0).map(({ name }) => name),
            ["id"],
            table,
        );
        for (const column of columns) {
            if (column.name === "id" || ["TEXT", "JSON"].includes(String(column.type))) continue;
            assert.equal(column.notnull, 1, `${table}.${column.name}`);
            assert.notEqual(column.dflt_value, null, `${table}.${column.name}`);
        }
        const audit = Object.fromEntries(columns.map((column) => [column.name, column]));
        for (const field of ["created_at", "updated_at"]) {
            assert.equal(
                audit[field]?.dflt_value,
                "strftime('%Y-%m-%dT%H:%M:%fZ',CURRENT_TIMESTAMP)",
                `${table}.${field}`,
            );
            assert.equal(audit[field]?.notnull, 1, `${table}.${field}`);
        }
        for (const field of ["created_by", "updated_by"]) assert.equal(audit[field]?.notnull, 1, `${table}.${field}`);
        const indexes = db.prepare(`PRAGMA index_list(${table})`).all();
        assert(
            indexes.some(({ unique }) => unique === 1),
            table,
        );
        for (const { name, unique } of indexes) assert.match(String(name), unique ? /^unq_/ : /^idx_/);
        assert.equal(
            db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='trigger' AND tbl_name=?").get(table)?.n,
            1,
            table,
        );
    }
}
