import { constants, closeSync, fchmodSync, fstatSync, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { validateSchema } from "@veriq/contracts";
import { object } from "./policy";
import { localPageQuery } from "../../../runtime/src/offline/page-query.ts";
import { recordingDraft, parseRecordingDraft } from "../shared/recording-draft";

/**
 * 录制草稿目录只读写本机私有数据库，正文按所有者和标识定位。迁移冲突时保留用户最近明确编辑的版本。
 */
export class RecordingDrafts {
    private readonly db: DatabaseSync;
    constructor(file: string) {
        if (file !== ":memory:") {
            for (const suffix of ["", "-journal", "-shm", "-wal"]) {
                const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
                if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1))
                    throw new Error("UNSAFE_LOCAL_STORE");
            }
            const descriptor = openSync(
                file,
                constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
                0o600,
            );
            try {
                const stat = fstatSync(descriptor);
                if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))
                    throw new Error("UNSAFE_LOCAL_STORE");
                if (process.platform !== "win32") fchmodSync(descriptor, 0o600);
            } finally {
                closeSync(descriptor);
            }
        }
        this.db = new DatabaseSync(file, { timeout: 3000 });
        this.db.function("fold", { deterministic: true }, (value) => String(value ?? "").toLowerCase());
        this.db.exec(
            "CREATE TABLE IF NOT EXISTS recording_drafts(owner TEXT,id TEXT,title TEXT,body TEXT," +
                "PRIMARY KEY(owner,id)); CREATE TABLE IF NOT EXISTS recording_migrations(" +
                "owner TEXT PRIMARY KEY,version INTEGER); CREATE TABLE IF NOT EXISTS recording_migration_issues(" +
                "owner TEXT,id TEXT,code TEXT NOT NULL,PRIMARY KEY(owner,id))",
        );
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
                this.db
                    .prepare("INSERT OR IGNORE INTO recording_migration_issues VALUES(?,?,'INVALID_RECORDING_DRAFT')")
                    .run(owner, id);
                return;
            }
            return !!this.db
                .prepare(
                    "SELECT 1 FROM recording_drafts WHERE owner=? AND id=? " +
                        "UNION ALL SELECT 1 FROM recording_migration_issues WHERE owner=? AND id=? LIMIT 1",
                )
                .get(owner, id, owner, id);
        }
        if (action === "complete") {
            if (raw.version !== 1) throw new Error("INVALID_REVISION");
            this.db.prepare("INSERT OR REPLACE INTO recording_migrations VALUES(?,1)").run(owner);
        }
        if (action === "migration" || action === "complete") {
            const row = this.db
                .prepare(
                    "SELECT COALESCE((SELECT version FROM recording_migrations WHERE owner=?),0) AS version," +
                        "(SELECT count(*) FROM recording_migration_issues WHERE owner=?) AS unreadable",
                )
                .get(owner, owner)!;
            return { version: Number(row.version), unreadable: Number(row.unreadable) };
        }
        if (action === "get") {
            if (validateSchema("Id", raw.id).length) throw new Error("IPC_PAYLOAD_INVALID");
            const row = this.db
                .prepare("SELECT body FROM recording_drafts WHERE owner=? AND id=?")
                .get(owner, String(raw.id));
            if (!row) throw new Error("DRAFT_NOT_FOUND");
            return parseRecordingDraft(String(row.body), String(raw.id));
        }
        if (action === "put" || action === "import") {
            const draft = recordingDraft(raw.draft);
            const json = JSON.stringify(draft);
            if (Buffer.byteLength(json) > 10 * 1024 * 1024) throw new Error("INVALID_RECORDING_DRAFT");
            const onConflict =
                action === "put" ? " DO UPDATE SET title=excluded.title,body=excluded.body" : " DO NOTHING";
            this.db
                .prepare("INSERT INTO recording_drafts VALUES(?,?,?,?) ON CONFLICT(owner,id)" + onConflict)
                .run(owner, String(draft.id), draft.title, json);
            return;
        }
        const { page, size, q } = localPageQuery(object(raw.query));
        const where = " FROM recording_drafts WHERE owner=? AND (instr(fold(title),?)>0 OR instr(lower(id),?)>0)";
        this.db.exec("BEGIN");
        try {
            const total = Number(this.db.prepare("SELECT count(*) AS n" + where).get(owner, q, q)?.n ?? 0);
            const totalPages = Math.ceil(total / size);
            const items =
                page > totalPages
                    ? []
                    : this.db
                          .prepare("SELECT id,title AS label" + where + " ORDER BY title,id LIMIT ? OFFSET ?")
                          .all(owner, q, q, size, (page - 1) * size);
            this.db.exec("COMMIT");
            return { items, page, size, total, totalPages };
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }
}
