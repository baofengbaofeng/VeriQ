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
// 发布版仍可能打开同名表，改用 owner_key 让它的查询立即失败，避免把内部行号作为草稿标识返回。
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
// 触发器允许维护时指定时间，并在更新时间与当前值相同的情况下退出，避免连接开启递归触发器时循环更新。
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
    // 由同一个 SQLite 引擎生成基准，精确比较持久定义，也覆盖自动索引与 AUTOINCREMENT 的内部序列表。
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
    // 旧初始化逐条建表，允许空库和已知表的子集，每个存在的表仍须匹配其发布定义和自动索引。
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
        // 取得写锁后重新读取版本，避免另一进程已经提交升级后，再次把当前表中的自增主键当成旧业务标识。
        const version = versionQuery.get()?.user_version;
        if (version === 0) {
            const copies = requireLegacySchema(db);
            for (const { table } of copies) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_legacy`);
            db.exec(currentTables);
            ensureSqliteSequenceFloors(db, recordingTables);
            // 旧目录没有审计主体和时间，保留原正文并记录历史主体未知，时间取本次升级时的数据库默认值。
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
    // 所有者由主进程从已登录用户和工作区构造，IPC 请求的 owner 字段只用于核对当前作用域。
    try {
        const scope: unknown = JSON.parse(owner);
        if (Array.isArray(scope) && scope.length === 3 && !validateSchema("Id", scope[1]).length)
            return `USER:${scope[1]}`;
    } catch {
        // 内部使用不含员工标识的目录作用域时，标记为桌面系统操作，以免把不透明的所有者键误记成用户身份。
    }
    return "SYSTEM:DESKTOP_RECORDING";
}

/**
 * 录制草稿目录只读写本机私有数据库，正文按所有者和标识定位。迁移冲突时保留用户最近明确编辑的版本。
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
            const row = this.db
                .prepare(
                    "SELECT COALESCE((SELECT version FROM recording_migrations WHERE owner_key=?),0) AS version," +
                        "(SELECT count(*) FROM recording_migration_issues WHERE owner_key=?) AS unreadable",
                )
                .get(owner, owner)!;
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
