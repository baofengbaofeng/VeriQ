import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PlatformComponents } from "@veriq/contracts";
import { localPageQuery, type LocalPageQuery } from "../../../runtime/src/offline/page-query.ts";
import { sqliteAuditColumns, sqliteAuditTrigger } from "../../../runtime/src/sqlite-audit.ts";
import { legacySqliteObjects, releasedSqliteObjects } from "../../../runtime/src/sqlite-legacy-schema.ts";
import { openPrivateSqlite } from "./private-sqlite";

type Event = PlatformComponents["schemas"]["DesktopAuditEvent"];
type Action = Event["action"];
export type AuditScope = { origin: string; userId: string };
type EventRow = Event & { delivered: number };

const table = "desktop_audit_events";
const running = "desktop_audit_running";
const completed = `business_id NOT IN (SELECT id FROM ${running})`;
const schema = [
    `CREATE TABLE ${table} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        business_id TEXT NOT NULL DEFAULT '',
        owner_key TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL DEFAULT '',
        outcome TEXT NOT NULL DEFAULT 'failure' CHECK (outcome IN ('success','failure','denied','aborted')),
        occurred_at TEXT NOT NULL DEFAULT '',
        delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0,1)),
        ${sqliteAuditColumns}
    )`,
    `CREATE UNIQUE INDEX unq_desktop_audit_business_id ON ${table}(business_id)`,
    `CREATE INDEX idx_desktop_audit_owner_delivery ON ${table}(owner_key,delivered,id)`,
    `CREATE INDEX idx_desktop_audit_owner_time ON ${table}(owner_key,occurred_at,id)`,
    sqliteAuditTrigger(table),
];
const draftActions = {
    page: "recordingDraftList",
    get: "recordingDraftGet",
    put: "recordingDraftSave",
    import: "recordingDraftImport",
    migration: "recordingDraftMaintenance",
    legacyHandled: "recordingDraftMaintenance",
    legacyIssue: "recordingDraftMaintenance",
    complete: "recordingDraftMaintenance",
} satisfies Record<string, Action>;
const direct = new Set<Action>([
    "recordingOpen",
    "recordingClose",
    "recordingMode",
    "recordingNavigate",
    "recordingPreview",
    "recordingCapture",
    "recordingAnnotationAction",
    "saveDownload",
    "installUpdate",
    "directory",
    "lifecycle",
    "configure",
    "select",
]);
const agentReads = new Set([
    "readResource",
    "operationAuditPage",
    "bundlePage",
    "historyPage",
    "runPage",
    "auditPage",
    "reportHeader",
    "casesPage",
    "reportDisplay",
    "artifactPage",
    "reportEvents",
    "doctor",
    "device",
    "credentials",
]);

/**
 * 录制、查询和本地 Agent 请求只投影固定动作名，参数内容和任意错误信息均不能进入审计。
 */
export function auditAction(operation: unknown, input: unknown): Action | undefined {
    if (direct.has(operation as Action)) return operation as Action;
    const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    if (operation === "recordingDraft") {
        if (typeof raw.action === "string" && Object.hasOwn(draftActions, raw.action))
            return draftActions[raw.action as keyof typeof draftActions];
        return "recordingDraftMaintenance";
    }
    if (operation === "localTable") {
        return typeof raw.action === "string" && ["query", "choices", "choice", "preflight"].includes(raw.action)
            ? "localTableRead"
            : "localTableWrite";
    }
    if (operation === "local" && raw.operation !== "status" && raw.operation !== "pollEnrollment")
        return typeof raw.operation === "string" && agentReads.has(raw.operation)
            ? "localAgentRead"
            : "localAgentWrite";
}

function principal(scope: AuditScope): string {
    return createHash("sha256")
        .update(JSON.stringify([scope.origin, scope.userId]))
        .digest("hex");
}

let expectedSchema: ReturnType<typeof releasedSqliteObjects> | undefined;

function initialize(db: DatabaseSync) {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    try {
        const version = db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 0 && legacySqliteObjects(db, 1).length === 0)
            db.exec(schema.join(";\n") + "; PRAGMA user_version=1");
        else if (version !== 1) throw new Error("UNSUPPORTED_DESKTOP_AUDIT_SCHEMA");
        expectedSchema ??= releasedSqliteObjects(schema);
        if (JSON.stringify(legacySqliteObjects(db, expectedSchema.length + 1)) !== JSON.stringify(expectedSchema))
            throw new Error("UNSUPPORTED_DESKTOP_AUDIT_SCHEMA");
        db.exec("COMMIT");
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

/**
 * 写入主进程可信作用域，随时断开网络仍保留待送达元数据。
 */
export class AuditOutbox {
    private readonly db: DatabaseSync;

    constructor(file: string) {
        this.db = openPrivateSqlite(file);
        try {
            initialize(this.db);
            this.db.exec(`CREATE TEMP TABLE ${running} (id TEXT PRIMARY KEY) WITHOUT ROWID`);
        } catch (error) {
            this.db.close();
            throw error;
        }
    }

    close() {
        this.db.close();
    }

    /**
     * 在执行前持久化尝试。连接私有标记随宿主退出消失，未结算的尝试会在重启后以 aborted 补传。
     */
    begin(scope: AuditScope | undefined, action: Action): string {
        const id = randomUUID();
        const actor = scope ? `USER:${scope.userId}` : "SYSTEM:DESKTOP";
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.db.prepare(`INSERT INTO ${running}(id) VALUES (?)`).run(id);
            this.db
                .prepare(
                    `INSERT INTO ${table}(business_id,owner_key,action,outcome,occurred_at,created_by,updated_by)
                     VALUES (?,?,?,'aborted',?,?,?)`,
                )
                .run(id, scope ? principal(scope) : "", action, new Date().toISOString(), actor, actor);
            this.db.exec("COMMIT");
            return id;
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    finish(id: string, outcome: Event["outcome"]) {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const removed = this.db.prepare(`DELETE FROM ${running} WHERE id=?`).run(id);
            if (removed.changes !== 1) throw new Error("DESKTOP_AUDIT_ATTEMPT_NOT_RUNNING");
            this.db.prepare(`UPDATE ${table} SET outcome=? WHERE business_id=?`).run(outcome, id);
            this.db.exec("COMMIT");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }

    pending(scope: AuditScope): Event[] {
        return this.db
            .prepare(
                `SELECT business_id AS id,action,outcome,occurred_at AS occurredAt FROM ${table}
                 WHERE owner_key=? AND delivered=0 AND ${completed} ORDER BY id LIMIT 50`,
            )
            .all(principal(scope)) as Event[];
    }

    confirm(scope: AuditScope, ids: string[]): void {
        if (!ids.length || ids.length > 50) throw new Error("INVALID_DESKTOP_AUDIT_RECEIPT");
        this.db
            .prepare(
                `UPDATE ${table} SET delivered=1,updated_by=?
                 WHERE owner_key=? AND delivered=0 AND business_id IN (${ids.map(() => "?").join(",")})`,
            )
            .run(`USER:${scope.userId}`, principal(scope), ...ids);
    }

    page(scope: AuditScope, input: LocalPageQuery) {
        const { page, size, q } = localPageQuery(input);
        const where = `WHERE owner_key=? AND ${completed} AND (instr(lower(action),?)>0 OR instr(outcome,?)>0)`;
        const params = [principal(scope), q, q];
        this.db.exec("BEGIN");
        try {
            const total = Number(
                this.db.prepare(`SELECT count(*) AS total FROM ${table} ${where}`).get(...params)?.total,
            );
            const offset = (page - 1) * size;
            const rows =
                offset >= total
                    ? []
                    : (this.db
                          .prepare(
                              `SELECT business_id AS id,action,outcome,occurred_at AS occurredAt,delivered
                               FROM ${table} ${where} ORDER BY occurred_at DESC,id DESC LIMIT ? OFFSET ?`,
                          )
                          .all(...params, size, offset) as EventRow[]);
            this.db.exec("COMMIT");
            return {
                items: rows.map(({ delivered, ...event }) => ({
                    ...event,
                    delivery: delivered ? "delivered" : "pending",
                })),
                page,
                size,
                total,
                totalPages: Math.ceil(total / size),
            };
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }
}
