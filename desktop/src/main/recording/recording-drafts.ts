import { requirePresent } from "@veriq/contracts/required";
import { DatabaseSync } from "node:sqlite";
import { validateSchema } from "@veriq/contracts";
import { object } from "../../shared/ipc-payload.js";
import { openPrivateSqlite } from "../local/private-sqlite";
import {
    ensureSqliteSequenceFloors,
    rebuildAuditedSqliteTables,
    sqliteAuditedColumns,
} from "@veriq/runtime/local-storage";
import { localPageQuery } from "@veriq/runtime/local-storage";
import { recordingDraft, parseRecordingDraft } from "../../shared/recording-draft";

const schemaVersion = 2;
const legacyActor = "SYSTEM:UNKNOWN_LEGACY";
const auditColumns = `
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    created_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_by TEXT NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED'
`;
const legacyCopies = [
    {
        table: "recording_drafts",
        definition: `CREATE TABLE recording_drafts(owner TEXT,id TEXT,title TEXT,body TEXT,PRIMARY KEY(owner,id))`,
        sql: `INSERT INTO recording_drafts(owner_key,business_id,title,body,created_by,updated_by)
            SELECT owner,id,title,body,?,? FROM recording_drafts_legacy`,
    },
    {
        table: "recording_migrations",
        definition: `CREATE TABLE recording_migrations(owner TEXT PRIMARY KEY,version INTEGER)`,
        sql: `INSERT INTO recording_migrations(owner_key,version,created_by,updated_by)
            SELECT owner,COALESCE(version,0),?,? FROM recording_migrations_legacy`,
    },
    {
        table: "recording_migration_issues",
        definition:
            "CREATE TABLE recording_migration_issues(owner TEXT,id TEXT,code TEXT NOT NULL," + "PRIMARY KEY(owner,id))",
        sql: `INSERT INTO recording_migration_issues(owner_key,business_id,code,created_by,updated_by)
            SELECT owner,id,code,?,? FROM recording_migration_issues_legacy`,
    },
];
// A published build may still open a same-named table, so owner_key is used to make its query fail immediately,
// avoiding returning internal row numbers as draft identifiers.
const catalogTables = `
    CREATE TABLE recording_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_key TEXT, business_id TEXT, title TEXT, body TEXT,
        ${auditColumns}
    );
    CREATE UNIQUE INDEX unq_recording_drafts_owner_business_id ON recording_drafts(owner_key,business_id);
    CREATE INDEX idx_recording_drafts_owner_title ON recording_drafts(owner_key,title,business_id);
    CREATE TABLE recording_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_key TEXT, version INTEGER NOT NULL DEFAULT 0,
        ${auditColumns}
    );
    CREATE UNIQUE INDEX unq_recording_migrations_owner ON recording_migrations(owner_key);
    CREATE TABLE recording_migration_issues (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_key TEXT, business_id TEXT, code TEXT NOT NULL,
        ${auditColumns}
    );
    CREATE UNIQUE INDEX unq_recording_migration_issues_owner_business_id
    ON recording_migration_issues(owner_key,business_id);
`;
// The trigger allows specifying a time during maintenance and exits when the update time equals the current value,
// avoiding cyclic updates when the connection enables recursive triggers.
const auditTriggers = legacyCopies
    .map(
        ({ table }) => `
    CREATE TRIGGER trg_${table}_updated_at AFTER UPDATE ON ${table}
    WHEN NEW.updated_at = OLD.updated_at AND NEW.updated_at <> CURRENT_TIMESTAMP
    BEGIN
        UPDATE ${table} SET updated_at=CURRENT_TIMESTAMP WHERE id=NEW.id;
    END;
`,
    )
    .join("");
const versionOneDdl = catalogTables + auditTriggers;
const currentTables = `
    CREATE TABLE recording_drafts (
        /* Local recording drafts for an authenticated owner. */
        /* Internal row identifier. */
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        /* Owner scope of the recording draft. */
        owner_key TEXT,
        /* Stable draft identifier used by the editor. */
        business_id TEXT,
        /* Display title of the recording draft. */
        title TEXT,
        /* Serialized recording draft. */
        body TEXT,
        /* Unicode lowercase title used for SQLite search. */
        title_search TEXT NOT NULL DEFAULT '',
        ${sqliteAuditedColumns("CURRENT_TIMESTAMP")}
    );
    CREATE UNIQUE INDEX unq_recording_drafts_owner_business_id ON recording_drafts(owner_key,business_id);
    CREATE INDEX idx_recording_drafts_owner_title ON recording_drafts(owner_key,title,business_id);
    CREATE TABLE recording_migrations (
        /* Completion checkpoints for legacy draft imports. */
        /* Internal row identifier. */
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        /* Owner scope of the checkpoint. */
        owner_key TEXT,
        /* Most recent completed import version. */
        version INTEGER NOT NULL DEFAULT 0,
        ${sqliteAuditedColumns("CURRENT_TIMESTAMP")}
    );
    CREATE UNIQUE INDEX unq_recording_migrations_owner ON recording_migrations(owner_key);
    CREATE TABLE recording_migration_issues (
        /* Unreadable legacy drafts found during import. */
        /* Internal row identifier. */
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        /* Owner scope of the unresolved issue. */
        owner_key TEXT,
        /* Stable identifier of the unreadable draft. */
        business_id TEXT,
        /* Categorized import error. */
        code TEXT NOT NULL,
        ${sqliteAuditedColumns("CURRENT_TIMESTAMP")}
    );
    CREATE UNIQUE INDEX unq_recording_migration_issues_owner_business_id
    ON recording_migration_issues(owner_key,business_id);
`;
const currentDdl = currentTables + auditTriggers;
const recordingTables = legacyCopies.map(({ table }) => table);

function schemaObjects(db: DatabaseSync, limit: number) {
    return db.prepare("SELECT name,type,tbl_name,sql FROM sqlite_schema ORDER BY name LIMIT ?").all(limit);
}

function expectedSchema(ddl: string) {
    // The baseline is generated by the same SQLite engine, precisely comparing persistent definitions and also
    // covering autoindexes and the AUTOINCREMENT internal sequence table.
    const reference = new DatabaseSync(":memory:");
    try {
        reference.exec(ddl);
        return schemaObjects(reference, -1);
    } finally {
        reference.close();
    }
}

let legacySchema: ReturnType<typeof expectedSchema> | undefined;
let currentSchema: ReturnType<typeof expectedSchema> | undefined;
let versionOneSchema: ReturnType<typeof expectedSchema> | undefined;

function requireCurrentSchema(db: DatabaseSync) {
    currentSchema ??= expectedSchema(currentDdl);
    const actual = schemaObjects(db, currentSchema.length + 1);
    if (JSON.stringify(actual) !== JSON.stringify(currentSchema)) throw new Error("UNSUPPORTED_RECORDING_SCHEMA");
}

function requireLegacySchema(db: DatabaseSync) {
    legacySchema ??= expectedSchema(legacyCopies.map(({ definition }) => definition).join(";"));
    const actual = schemaObjects(db, legacySchema.length + 1);
    const tables = new Set(actual.filter(({ type }) => type === "table").map(({ name }) => name));
    // Legacy initialization created tables one by one, allowing an empty database and a subset of known tables; each
    // existing table must still match its published definition and autoindexes.
    const expected = legacySchema.filter(({ tbl_name }) => tables.has(tbl_name));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("UNSUPPORTED_RECORDING_SCHEMA");
    return legacyCopies.filter(({ table }) => tables.has(table));
}

function backfillSearchTitles(db: DatabaseSync): void {
    const first = db.prepare("SELECT id,title FROM recording_drafts ORDER BY id LIMIT 256");
    const find = db.prepare("SELECT id,title FROM recording_drafts WHERE id>? ORDER BY id LIMIT 256");
    first.setReadBigInts(true);
    find.setReadBigInts(true);
    const save = db.prepare("UPDATE recording_drafts SET title_search=? WHERE id=?");
    let after = 0n;
    for (let rows = first.all(); rows.length; rows = find.all(after)) {
        for (const row of rows) {
            after = row.id as bigint;
            save.run(String(row.title ?? "").toLowerCase(), after);
        }
    }
}

function upgradeRecordingSchema(db: DatabaseSync) {
    const versionQuery = db.prepare("PRAGMA user_version");
    if (versionQuery.get()?.user_version === schemaVersion) {
        requireCurrentSchema(db);
        return;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
        // Re-read the version after acquiring the write lock, so that when another process has already committed an
        // upgrade, the current table's autoincrement primary key is not again treated as a legacy business identifier.
        const version = versionQuery.get()?.user_version;
        if (version === 0) {
            const copies = requireLegacySchema(db);
            for (const { table } of copies) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_legacy`);
            db.exec(currentTables);
            ensureSqliteSequenceFloors(db, recordingTables);
            // Legacy catalogs have no audit subject or time, so the original payload is retained, the historical
            // subject is recorded as unknown, and the time uses the database default at this upgrade.
            for (const { table, sql } of copies) {
                db.prepare(sql).run(legacyActor, legacyActor);
                db.exec(`DROP TABLE ${table}_legacy`);
            }
        } else if (version === 1) {
            versionOneSchema ??= expectedSchema(versionOneDdl);
            if (JSON.stringify(schemaObjects(db, versionOneSchema.length + 1)) !== JSON.stringify(versionOneSchema))
                throw new Error("UNSUPPORTED_RECORDING_SCHEMA");
            rebuildAuditedSqliteTables(db, recordingTables, currentTables);
        } else if (version !== schemaVersion) {
            throw new Error("UNSUPPORTED_RECORDING_SCHEMA");
        }
        if (version !== schemaVersion) {
            backfillSearchTitles(db);
            db.exec(auditTriggers);
            ensureSqliteSequenceFloors(db, recordingTables);
            db.exec(`PRAGMA user_version=${schemaVersion}`);
        }
        requireCurrentSchema(db);
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

function recordingActor(owner: string): string {
    // The owner is constructed by the main process from the signed-in user and workspace, and the IPC request's owner
    // field is used only to verify the current scope.
    try {
        const scope: unknown = JSON.parse(owner);
        if (Array.isArray(scope) && scope.length === 3 && !validateSchema("Id", scope[1]).length)
            return `USER:${scope[1]}`;
    } catch {
        // Internal directory scopes without an employee identifier are marked as desktop system operations, so an
        // opaque owner key is not mistakenly recorded as a user identity.
    }
    return "SYSTEM:DESKTOP_RECORDING";
}

/**
 * The recording draft directory reads and writes only the local private database, locating payloads by owner and
 * identifier. On migration conflict, the version the user most recently edited explicitly is retained.
 */
export class RecordingDrafts {
    private readonly db: DatabaseSync;
    constructor(file: string) {
        this.db = openPrivateSqlite(file);
        try {
            upgradeRecordingSchema(this.db);
        } catch (error) {
            this.db.close();
            throw error;
        }
    }
    close() {
        this.db.close();
    }
    dispatch(owner: string, input: unknown): unknown {
        const raw = object(input);
        const fields = {
            page: ["query"],
            get: ["id"],
            put: ["draft"],
            import: ["draft"],
            migration: [],
            legacyHandled: ["id"],
            legacyIssue: ["id"],
            complete: ["version"],
        };
        if (typeof raw.action !== "string" || !Object.hasOwn(fields, raw.action))
            throw new Error("IPC_OPERATION_DENIED");
        const action = raw.action as keyof typeof fields;
        object(raw, ["action", "owner", "workspaceId", ...fields[action]]);
        if (action === "legacyHandled" || action === "legacyIssue") {
            if (validateSchema("Id", raw.id).length) throw new Error("IPC_PAYLOAD_INVALID");
            const id = String(raw.id);
            if (action === "legacyIssue") {
                const actor = recordingActor(owner);
                this.db
                    .prepare(
                        `INSERT INTO recording_migration_issues(owner_key,business_id,code,created_by,updated_by)
                        VALUES(?,?,'INVALID_RECORDING_DRAFT',?,?) ON CONFLICT(owner_key,business_id) DO NOTHING`,
                    )
                    .run(owner, id, actor, actor);
                return;
            }
            return !!this.db
                .prepare(
                    "SELECT 1 FROM recording_drafts WHERE owner_key=? AND business_id=? " +
                        "UNION ALL SELECT 1 FROM recording_migration_issues " +
                        "WHERE owner_key=? AND business_id=? LIMIT 1",
                )
                .get(owner, id, owner, id);
        }
        if (action === "complete") {
            if (raw.version !== 1) throw new Error("INVALID_REVISION");
            const actor = recordingActor(owner);
            this.db
                .prepare(
                    `INSERT INTO recording_migrations(owner_key,version,created_by,updated_by)
                    VALUES(?,1,?,?) ON CONFLICT(owner_key) DO UPDATE
                        SET version=excluded.version,updated_by=excluded.updated_by`,
                )
                .run(owner, actor, actor);
        }
        if (action === "migration" || action === "complete") {
            const row = requirePresent(
                this.db
                    .prepare(
                        "SELECT COALESCE((SELECT version FROM recording_migrations WHERE owner_key=?),0) AS version," +
                            "(SELECT count(*) FROM recording_migration_issues WHERE owner_key=?) AS unreadable",
                    )
                    .get(owner, owner),
            );
            return { version: Number(row.version), unreadable: Number(row.unreadable) };
        }
        if (action === "get") {
            if (validateSchema("Id", raw.id).length) throw new Error("IPC_PAYLOAD_INVALID");
            const row = this.db
                .prepare("SELECT body FROM recording_drafts WHERE owner_key=? AND business_id=?")
                .get(owner, String(raw.id));
            if (!row) throw new Error("DRAFT_NOT_FOUND");
            return parseRecordingDraft(String(row.body), String(raw.id));
        }
        if (action === "put" || action === "import") {
            const draft = recordingDraft(raw.draft);
            const json = JSON.stringify(draft);
            if (Buffer.byteLength(json) > 10 * 1024 * 1024) throw new Error("INVALID_RECORDING_DRAFT");
            const actor = recordingActor(owner);
            const onConflict =
                action === "put"
                    ? `DO UPDATE SET title=excluded.title,body=excluded.body,
                    updated_by=excluded.updated_by,title_search=excluded.title_search`
                    : "DO NOTHING";
            this.db
                .prepare(
                    `INSERT INTO recording_drafts(owner_key,business_id,title,body,title_search,created_by,updated_by)
                    VALUES(?,?,?,?,?,?,?) ON CONFLICT(owner_key,business_id) ${onConflict}`,
                )
                .run(owner, draft.id, draft.title, json, draft.title.toLowerCase(), actor, actor);
            return;
        }
        const { page, size, q } = localPageQuery(object(raw.query));
        const where =
            " FROM recording_drafts WHERE owner_key=? AND " +
            "(instr(title_search,?)>0 OR instr(lower(business_id),?)>0)";
        this.db.exec("BEGIN");
        try {
            const total = Number(this.db.prepare(`SELECT count(*) AS n${where}`).get(owner, q, q)?.n ?? 0);
            const totalPages = Math.ceil(total / size);
            const items =
                page > totalPages
                    ? []
                    : this.db
                          .prepare(
                              `SELECT business_id AS id,title AS label${where}
                              ORDER BY title,business_id LIMIT ? OFFSET ?`,
                          )
                          .all(owner, q, q, size, (page - 1) * size);
            this.db.exec("COMMIT");
            return { items, page, size, total, totalPages };
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }
}
