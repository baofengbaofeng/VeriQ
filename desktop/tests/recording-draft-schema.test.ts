import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { RecordingDrafts } from "../src/main/recording/recording-drafts.ts";
import { newRecordingDraft } from "../src/renderer/features/recording/draft-model";

const userId = "11111111-1111-4111-8111-111111111111";
const otherUserId = "22222222-2222-4222-8222-222222222222";
const workspaceId = "33333333-3333-4333-8333-333333333333";
const draftId = "44444444-4444-4444-8444-444444444444";
const owner = JSON.stringify(["https://veriq.example", userId, workspaceId]);
const otherOwner = JSON.stringify(["https://veriq.example", otherUserId, workspaceId]);
const tables = ["recording_drafts", "recording_migrations", "recording_migration_issues"];
const oldTime = "2000-01-01 00:00:00";

function databaseFile(t: TestContext) {
    const directory = mkdtempSync(join(tmpdir(), "veriq-draft-schema-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    return join(directory, "drafts.sqlite");
}

function oldSchema(db: DatabaseSync) {
    db.exec(
        "CREATE TABLE IF NOT EXISTS recording_drafts(owner TEXT,id TEXT,title TEXT,body TEXT," +
            "PRIMARY KEY(owner,id)); CREATE TABLE IF NOT EXISTS recording_migrations(" +
            "owner TEXT PRIMARY KEY,version INTEGER); CREATE TABLE IF NOT EXISTS recording_migration_issues(" +
            "owner TEXT,id TEXT,code TEXT NOT NULL,PRIMARY KEY(owner,id))",
    );
}

function schemaObjects(db: DatabaseSync) {
    return db.prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema ORDER BY name").all();
}

test("recording tables use generated physical IDs, named indexes and database audit defaults", (t) => {
    const file = databaseFile(t);
    new RecordingDrafts(file).close();
    using db = new DatabaseSync(file);
    for (const table of tables) {
        assert.deepEqual(db.prepare(`PRAGMA foreign_key_list(${table})`).all(), [], table);
        const columns = db.prepare(`PRAGMA table_info(${table})`).all();
        const names = columns.map(({ name }) => name);
        assert.equal(names[0], "id", table);
        assert.deepEqual(names.slice(-5), ["deleted", "created_by", "created_at", "updated_by", "updated_at"], table);
        const primary = columns.filter((column) => column.pk);
        assert.deepEqual(
            primary.map((column) => [column.name, column.type]),
            [["id", "INTEGER"]],
            table,
        );
        const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(table);
        assert.match(String(schema?.sql), /INTEGER PRIMARY KEY AUTOINCREMENT/i);
        assert.equal(String(schema?.sql).match(/\/\* [A-Z][^*]+\. \*\//g)?.length, names.length + 1, table);
        const indexes = db.prepare(`PRAGMA index_list(${table})`).all();
        assert.equal(indexes.filter((index) => index.unique).length, 1);
        for (const index of indexes) assert.match(String(index.name), index.unique ? /^unq_/ : /^idx_/);
        for (const column of columns) {
            if (!column.pk && !["TEXT", "JSON"].includes(String(column.type))) {
                assert.equal(column.notnull, 1);
                assert.notEqual(column.dflt_value, null);
            }
        }
        for (const name of ["created_at", "updated_at"]) {
            const column = columns.find((candidate) => candidate.name === name);
            assert.equal(column?.notnull, 1);
            assert.equal(column.dflt_value, "CURRENT_TIMESTAMP");
        }
        for (const name of ["created_by", "updated_by"]) {
            const column = columns.find((candidate) => candidate.name === name);
            assert.equal(column?.notnull, 1);
            assert.equal(column.dflt_value, "'SYSTEM:UNATTRIBUTED'");
        }
    }
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
});

test("database ownership keys prevent duplicates and allow the same draft ID under another owner", (t) => {
    const file = databaseFile(t);
    new RecordingDrafts(file).close();
    using db = new DatabaseSync(file);
    const draft = db.prepare("INSERT INTO recording_drafts(owner_key,business_id) VALUES(?,?)");
    const issue = db.prepare(
        "INSERT INTO recording_migration_issues(owner_key,business_id,code) VALUES(?,?,'damaged')",
    );
    const migration = db.prepare("INSERT INTO recording_migrations(owner_key) VALUES(?)");
    for (const statement of [draft, issue]) {
        statement.run(owner, draftId);
        assert.throws(() => statement.run(owner, draftId), /UNIQUE constraint failed/);
        statement.run(otherOwner, draftId);
    }
    migration.run(owner);
    assert.throws(() => migration.run(owner), /UNIQUE constraint failed/);
    const rows = db.prepare("SELECT id,business_id FROM recording_drafts ORDER BY id").all();
    assert.deepEqual(
        rows.map((row) => [row.id, row.business_id]),
        [
            [10000, draftId],
            [10001, draftId],
        ],
    );
    db.prepare("DELETE FROM recording_drafts WHERE owner_key=?").run(otherOwner);
    assert.equal(draft.run(otherOwner, draftId).lastInsertRowid, 10002);
});

test("version one drafts retain historical audits and search Unicode without a connection function", (t) => {
    const file = databaseFile(t);
    const fixture = new URL("./fixtures/recording-catalog-v1.json", import.meta.url);
    const release: string[] = JSON.parse(readFileSync(fixture, "utf8"));
    const draft = { ...newRecordingDraft(), id: draftId, title: "ÉCOLE" };
    {
        using old = new DatabaseSync(file);
        old.exec(release.join("\n"));
        old.prepare(
            `INSERT INTO recording_drafts(id,owner_key,business_id,title,body,created_by,updated_at,updated_by)
            VALUES(42,?,?,?,?,'SYSTEM:HISTORY',?,'SYSTEM:REVIEW')`,
        ).run(owner, draftId, draft.title, JSON.stringify(draft), oldTime);
        old.exec("UPDATE sqlite_sequence SET seq=12000 WHERE name='recording_drafts'");
    }
    const catalog = new RecordingDrafts(file);
    try {
        const page = catalog.dispatch(owner, { action: "page", query: { q: "école" } }) as { total: number };
        assert.equal(page.total, 1);
        const connection: DatabaseSync = Reflect.get(catalog, "db");
        assert.equal(connection.prepare("SELECT 1 FROM pragma_function_list WHERE name='fold'").get(), undefined);
        const newDraft = { ...newRecordingDraft(), title: "ÜBER" };
        catalog.dispatch(owner, { action: "put", draft: newDraft });
        const latest = catalog.dispatch(owner, { action: "page", query: { q: "über" } }) as { total: number };
        assert.equal(latest.total, 1);
        const saved = connection
            .prepare("SELECT id,created_by,updated_by,updated_at FROM recording_drafts WHERE business_id=?")
            .get(draftId);
        assert.deepEqual(Object.values(saved ?? {}), [42, "SYSTEM:HISTORY", "SYSTEM:REVIEW", oldTime]);
        assert.equal(
            connection.prepare("SELECT id FROM recording_drafts WHERE business_id=?").get(newDraft.id)?.id,
            12001,
        );
    } finally {
        catalog.close();
    }
});

test("version zero upgrades preserve stored drafts and migration status across reopens", (t) => {
    const file = databaseFile(t);
    const draft = { ...newRecordingDraft(), id: draftId, title: "旧录制 ÉCOLE" };
    const originalBody = JSON.stringify(draft, null, 2);
    {
        using db = new DatabaseSync(file);
        oldSchema(db);
        db.prepare("INSERT INTO recording_drafts(owner,id,title,body) VALUES(?,?,?,?)").run(
            owner,
            draftId,
            draft.title,
            originalBody,
        );
        db.prepare("INSERT INTO recording_migrations(owner,version) VALUES(?,1),(?,NULL)").run(owner, otherOwner);
        db.prepare("INSERT INTO recording_migration_issues(owner,id,code) VALUES(?,?,'INVALID_RECORDING_DRAFT')").run(
            otherOwner,
            draftId,
        );
    }
    for (let reopen = 0; reopen < 2; reopen++) {
        const catalog = new RecordingDrafts(file);
        try {
            assert.deepEqual(catalog.dispatch(owner, { action: "get", id: draftId }), draft);
            const page = catalog.dispatch(owner, { action: "page", query: { q: "école" } });
            assert.deepEqual(structuredClone(page), {
                items: [{ id: draftId, label: draft.title }],
                page: 1,
                size: 25,
                total: 1,
                totalPages: 1,
            });
            assert.throws(() => catalog.dispatch(otherOwner, { action: "get", id: draftId }), /DRAFT_NOT_FOUND/);
            assert.deepEqual(catalog.dispatch(owner, { action: "migration" }), { version: 1, unreadable: 0 });
            assert.deepEqual(catalog.dispatch(otherOwner, { action: "migration" }), { version: 0, unreadable: 1 });
            assert.equal(catalog.dispatch(otherOwner, { action: "legacyHandled", id: draftId }), true);
        } finally {
            catalog.close();
        }
    }
    using db = new DatabaseSync(file);
    assert.equal(db.prepare("SELECT body FROM recording_drafts WHERE business_id=?").get(draftId)?.body, originalBody);
    assert.equal(
        db.prepare("SELECT code FROM recording_migration_issues WHERE business_id=?").get(draftId)?.code,
        "INVALID_RECORDING_DRAFT",
    );
    for (const table of tables) {
        const row = db.prepare(`SELECT created_by,updated_by,created_at,updated_at FROM ${table} LIMIT 1`).get();
        assert.equal(row?.created_by, "SYSTEM:UNKNOWN_LEGACY");
        assert.equal(row.updated_by, "SYSTEM:UNKNOWN_LEGACY");
        assert.match(String(row.created_at), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
        assert.equal(row.updated_at, row.created_at);
    }
});

test("a missing column prevents migration until the released legacy shape is restored", (t) => {
    const file = databaseFile(t);
    using db = new DatabaseSync(file);
    oldSchema(db);
    db.exec("ALTER TABLE recording_migrations DROP COLUMN version");
    db.prepare("INSERT INTO recording_drafts(owner,id,title) VALUES(?,?,?)").run(owner, draftId, "旧录制");
    assert.throws(() => new RecordingDrafts(file), /UNSUPPORTED_RECORDING_SCHEMA/);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 0);
    assert.equal(db.prepare("SELECT id FROM recording_drafts WHERE owner=?").get(owner)?.id, draftId);
    db.exec("DROP TABLE recording_migrations");
    oldSchema(db);
    new RecordingDrafts(file).close();
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
    assert.equal(
        db.prepare("SELECT business_id FROM recording_drafts WHERE owner_key=?").get(owner)?.business_id,
        draftId,
    );
});

for (const [label, change] of [
    ["extra column", "ALTER TABLE recording_drafts ADD COLUMN metadata TEXT DEFAULT 'keep'"],
    ["extra index", "CREATE INDEX historical_title ON recording_drafts(title)"],
    ["extra trigger", "CREATE TRIGGER old_title AFTER UPDATE ON recording_drafts BEGIN SELECT 1; END"],
    ["extra table", "CREATE TABLE historical_metadata(content TEXT)"],
    ["extra view", "CREATE VIEW historical_titles AS SELECT title FROM recording_drafts"],
    [
        "changed constraint",
        `
        CREATE TEMP TABLE saved_drafts AS SELECT * FROM recording_drafts;
        DROP TABLE recording_drafts;
        CREATE TABLE recording_drafts(owner TEXT,id TEXT,title TEXT,body TEXT,
            PRIMARY KEY(owner,id),CHECK(length(id) <= 36));
        INSERT INTO recording_drafts SELECT * FROM saved_drafts;
        DROP TABLE saved_drafts;
    `,
    ],
]) {
    test(`version zero refuses ${label} before modifying legacy data`, (t) => {
        const file = databaseFile(t);
        using db = new DatabaseSync(file);
        oldSchema(db);
        db.prepare("INSERT INTO recording_drafts(owner,id,title,body) VALUES(?,?,?,?)").run(
            owner,
            draftId,
            "old",
            "{}",
        );
        db.exec(change);
        const objects = schemaObjects(db);
        const record = db.prepare("SELECT * FROM recording_drafts").get();
        assert.throws(() => new RecordingDrafts(file).close(), /UNSUPPORTED_RECORDING_SCHEMA/);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 0);
        assert.deepEqual(schemaObjects(db), objects);
        assert.deepEqual(db.prepare("SELECT * FROM recording_drafts").get(), record);
    });
}

for (const [label, change] of [
    ["missing business uniqueness", "DROP INDEX unq_recording_drafts_owner_business_id"],
    ["missing audit trigger", "DROP TRIGGER trg_recording_drafts_updated_at"],
    ["extra column", "ALTER TABLE recording_drafts ADD COLUMN extra_metadata TEXT"],
    ["extra index", "CREATE INDEX unexpected_title ON recording_drafts(title)"],
    ["extra trigger", "CREATE TRIGGER unexpected_title AFTER UPDATE ON recording_drafts BEGIN SELECT 1; END"],
    [
        "wrong sort index definition",
        `
        DROP INDEX idx_recording_drafts_owner_title;
        CREATE INDEX idx_recording_drafts_owner_title ON recording_drafts(title);
    `,
    ],
]) {
    test(`current catalog refuses to open with ${label}`, (t) => {
        const file = databaseFile(t);
        const catalog = new RecordingDrafts(file);
        catalog.dispatch(owner, { action: "put", draft: { ...newRecordingDraft(), id: draftId } });
        catalog.close();
        using db = new DatabaseSync(file);
        db.exec(change);
        const objects = schemaObjects(db);
        const record = db.prepare("SELECT * FROM recording_drafts").get();
        assert.throws(() => new RecordingDrafts(file).close(), /UNSUPPORTED_RECORDING_SCHEMA/);
        assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
        assert.deepEqual(schemaObjects(db), objects);
        assert.deepEqual(db.prepare("SELECT * FROM recording_drafts").get(), record);
    });
}

test("an interrupted first-run database accepts only its known legacy tables", (t) => {
    const file = databaseFile(t);
    using db = new DatabaseSync(file);
    db.exec("CREATE TABLE recording_drafts(owner TEXT,id TEXT,title TEXT,body TEXT,PRIMARY KEY(owner,id))");
    db.prepare("INSERT INTO recording_drafts(owner,id,title,body) VALUES(?,?,?,?)").run(owner, draftId, "old", "{}");
    const catalog = new RecordingDrafts(file);
    try {
        assert.equal(catalog.dispatch(owner, { action: "legacyHandled", id: draftId }), true);
        assert.deepEqual(catalog.dispatch(owner, { action: "migration" }), { version: 0, unreadable: 0 });
    } finally {
        catalog.close();
    }
});

test("released catalog SQL cannot read a surrogate ID as a draft UUID after upgrade", (t) => {
    const file = databaseFile(t);
    const draft = { ...newRecordingDraft(), id: draftId, title: "saved" };
    using db = new DatabaseSync(file);
    oldSchema(db);
    db.prepare("INSERT INTO recording_drafts(owner,id,title,body) VALUES(?,?,?,?)").run(
        owner,
        draft.id,
        draft.title,
        JSON.stringify(draft),
    );
    new RecordingDrafts(file).close();
    const upgradedObjects = schemaObjects(db);
    db.function("fold", { deterministic: true }, (value) => String(value ?? "").toLowerCase());
    oldSchema(db);
    const oldWhere = " FROM recording_drafts WHERE owner=? AND (instr(fold(title),?)>0 OR instr(lower(id),?)>0)";
    assert.throws(() => db.prepare(`SELECT count(*) AS n${oldWhere}`).get(owner, "", ""), /no such column: owner/);
    assert.throws(
        () =>
            db
                .prepare(`SELECT id,title AS label${oldWhere} ORDER BY title,id LIMIT ? OFFSET ?`)
                .all(owner, "", "", 25, 0),
        /no such column: owner/,
    );
    assert.throws(
        () => db.prepare("SELECT body FROM recording_drafts WHERE owner=? AND id=?").get(owner, draftId),
        /no such column: owner/,
    );
    assert.deepEqual(schemaObjects(db), upgradedObjects);
    const catalog = new RecordingDrafts(file);
    try {
        assert.deepEqual(catalog.dispatch(owner, { action: "get", id: draftId }), draft);
        const page = catalog.dispatch(owner, { action: "page", query: { q: draftId } });
        assert.deepEqual(structuredClone(page), {
            items: [{ id: draftId, label: draft.title }],
            page: 1,
            size: 25,
            total: 1,
            totalPages: 1,
        });
    } finally {
        catalog.close();
    }
});

test("recording catalog refuses to open a newer schema version", (t) => {
    const file = databaseFile(t);
    using db = new DatabaseSync(file);
    db.exec("PRAGMA user_version=99");
    assert.throws(() => new RecordingDrafts(file), /UNSUPPORTED_RECORDING_SCHEMA/);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 99);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all(), []);
});

test("all IPC writes stamp the authenticated owner and reject caller-supplied audit fields", (t) => {
    const file = databaseFile(t);
    const catalog = new RecordingDrafts(file);
    const draft = { ...newRecordingDraft(), id: draftId };
    try {
        catalog.dispatch(owner, { action: "import", draft });
        catalog.dispatch(owner, { action: "legacyIssue", id: draftId });
        catalog.dispatch(owner, { action: "complete", version: 1 });
        assert.throws(
            () => catalog.dispatch(owner, { action: "put", draft, updated_by: `USER:${otherUserId}` }),
            /IPC_PAYLOAD_INVALID/,
        );
        using db = new DatabaseSync(file);
        for (const table of tables) {
            const row = db.prepare(`SELECT created_by,updated_by FROM ${table} WHERE owner_key=?`).get(owner);
            assert.deepEqual([row?.created_by, row?.updated_by], [`USER:${userId}`, `USER:${userId}`]);
        }

        db.prepare("UPDATE recording_drafts SET created_by=?,updated_by=?,updated_at=? WHERE owner_key=?").run(
            "SYSTEM:UNKNOWN_LEGACY",
            "SYSTEM:UNKNOWN_LEGACY",
            oldTime,
            owner,
        );
        db.prepare("UPDATE recording_migrations SET created_by=?,updated_by=? WHERE owner_key=?").run(
            "SYSTEM:UNKNOWN_LEGACY",
            "SYSTEM:UNKNOWN_LEGACY",
            owner,
        );
        const migrationId = db.prepare("SELECT id FROM recording_migrations WHERE owner_key=?").get(owner)?.id;
        catalog.dispatch(owner, { action: "put", owner: otherOwner, draft: { ...draft, title: "updated" } });
        catalog.dispatch(owner, { action: "import", draft: { ...draft, title: "discarded" } });
        catalog.dispatch(owner, { action: "complete", version: 1 });
        const row = db
            .prepare("SELECT title,created_by,updated_by,updated_at FROM recording_drafts WHERE owner_key=?")
            .get(owner);
        assert.equal(row?.title, "updated");
        assert.equal(row.created_by, "SYSTEM:UNKNOWN_LEGACY");
        assert.equal(row.updated_by, `USER:${userId}`);
        assert.notEqual(row.updated_at, oldTime);
        const migration = db
            .prepare("SELECT id,created_by,updated_by FROM recording_migrations WHERE owner_key=?")
            .get(owner);
        assert.deepEqual(
            [migration?.id, migration?.created_by, migration?.updated_by],
            [migrationId, "SYSTEM:UNKNOWN_LEGACY", `USER:${userId}`],
        );
        assert.equal(
            db.prepare("SELECT count(*) AS count FROM recording_drafts WHERE owner_key=?").get(otherOwner)?.count,
            0,
        );
    } finally {
        catalog.close();
    }
});

test("raw SQL inserts and updates get database-owned UTC timestamps with recursive triggers enabled", (t) => {
    const file = databaseFile(t);
    new RecordingDrafts(file).close();
    using db = new DatabaseSync(file);
    db.exec("PRAGMA recursive_triggers=ON");
    db.prepare("INSERT INTO recording_drafts(owner_key,business_id) VALUES(?,?)").run(owner, draftId);
    db.prepare("INSERT INTO recording_migrations(owner_key) VALUES(?)").run(owner);
    db.prepare("INSERT INTO recording_migration_issues(owner_key,business_id,code) VALUES(?,?,'damaged')").run(
        owner,
        draftId,
    );
    for (const table of tables) {
        const readTimestamps = db.prepare(`
            SELECT created_at,updated_at,
                ABS(unixepoch(updated_at)-unixepoch('now')) AS seconds_ago FROM ${table}
        `);
        const original = readTimestamps.get();
        assert.equal(original?.created_at, original?.updated_at);
        assert.equal(typeof original?.seconds_ago, "number");
        assert.ok(Number(original?.seconds_ago) <= 2);
        db.prepare(`UPDATE ${table} SET updated_at=?`).run(oldTime);
        assert.equal(readTimestamps.get()?.updated_at, oldTime);
        db.prepare(`UPDATE ${table} SET updated_by='SYSTEM:MAINTENANCE'`).run();
        const updated = readTimestamps.get();
        assert.equal(updated?.created_at, original?.created_at);
        assert.equal(typeof updated?.seconds_ago, "number");
        assert.ok(Number(updated?.seconds_ago) <= 2);
    }
});
