import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PlatformComponents } from "@veriq/contracts";
import { localOrderBy, localPageQuery, type LocalPageQuery } from "@veriq/runtime/local-storage";
import {
    ensureSqliteSequenceFloors,
    rebuildAuditedSqliteTables,
    sqliteAuditColumns,
    sqliteAuditedColumns,
    sqliteAuditTrigger,
} from "@veriq/runtime/local-storage";
import { legacySqliteObjects, releasedSqliteObjects } from "@veriq/runtime/local-storage";
import { openPrivateSqlite } from "./private-sqlite";

type Event = PlatformComponents["schemas"]["DesktopAuditEvent"];
type Action = Event["action"];
export type AuditScope = { origin: string; userId: string };
type EventRow = Event & { delivered: number };

const table = "desktop_audit_events";
const running = "desktop_audit_running";
const completed = `business_id NOT IN (SELECT event_id FROM ${running})`;
const versionOne = [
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
const schema = [
    `CREATE TABLE ${table} (
        /* Local operation outcomes awaiting server delivery. */
        /* Internal row identifier. */
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        /* Stable audit event identifier. */
        business_id TEXT NOT NULL DEFAULT '',
        /* Digest of the authorized event owner. */
        owner_key TEXT NOT NULL DEFAULT '',
        /* Public operation code. */
        action TEXT NOT NULL DEFAULT '',
        /* Observable result of the operation. */
        outcome TEXT NOT NULL DEFAULT 'failure' CHECK (outcome IN ('success','failure','denied','aborted')),
        /* UTC event time recorded by the host. */
        occurred_at TEXT NOT NULL DEFAULT '',
        /* Whether the server accepted the event. */
        delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0,1)),
        ${sqliteAuditedColumns()}
    )`,
    ...versionOne.slice(1),
];
const ddl = schema.join(";\n");
const activeDdl = `CREATE TEMP TABLE ${running} (
    /* Connection-local markers for unfinished operations. */
    /* Internal row identifier. */
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    /* Stable identifier of the unfinished event. */
    event_id TEXT NOT NULL,
    ${sqliteAuditedColumns()}
);
CREATE UNIQUE INDEX temp.unq_desktop_audit_running_event_id ON ${running}(event_id)`;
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
 * Recording, query, and local Agent requests project only fixed action names; parameter content and arbitrary error
 * information can never enter the audit.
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
let versionOneSchema: ReturnType<typeof releasedSqliteObjects> | undefined;

function initialize(db: DatabaseSync) {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
    try {
        const version = db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 0 && legacySqliteObjects(db, 1).length === 0) db.exec(ddl);
        else if (version === 1) {
            versionOneSchema ??= releasedSqliteObjects(versionOne);
            if (
                JSON.stringify(legacySqliteObjects(db, versionOneSchema.length + 1)) !==
                JSON.stringify(versionOneSchema)
            )
                throw new Error("UNSUPPORTED_DESKTOP_AUDIT_SCHEMA");
            rebuildAuditedSqliteTables(db, [table], ddl);
        } else if (version !== 2) throw new Error("UNSUPPORTED_DESKTOP_AUDIT_SCHEMA");
        if (version !== 2) {
            ensureSqliteSequenceFloors(db, [table]);
            db.exec("PRAGMA user_version=2");
        }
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
 * The main process stores audit results under the trusted platform and account, and only the same scope can query and
 * confirm delivery; pending backfill records are retained even when the network disconnects.
 */
export class AuditOutbox {
    private readonly db: DatabaseSync;

    constructor(file: string) {
        this.db = openPrivateSqlite(file);
        try {
            initialize(this.db);
            this.db.exec(activeDdl);
            ensureSqliteSequenceFloors(this.db, [running], "temp");
        } catch (error) {
            this.db.close();
            throw error;
        }
    }

    close() {
        this.db.close();
    }

    /**
     * Persist the attempt before execution. The private connection marker disappears when the host exits, and an
     * unsettled attempt is backfilled as aborted after restart.
     */
    begin(scope: AuditScope | undefined, action: Action): string {
        const id = randomUUID();
        const actor = scope ? `USER:${scope.userId}` : "SYSTEM:DESKTOP";
        this.db.exec("BEGIN IMMEDIATE");
        try {
            this.db
                .prepare(`INSERT INTO ${running}(event_id,created_by,updated_by) VALUES (?,?,?)`)
                .run(id, actor, actor);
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
            const removed = this.db.prepare(`DELETE FROM ${running} WHERE event_id=?`).run(id);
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
        const { page, size, q } = localPageQuery(input, ["sort"]);
        const ordering = localOrderBy(
            input.sort,
            { createdAt: "occurred_at", outcome: "outcome", delivered: "delivered" },
            "occurred_at DESC,id DESC",
        );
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
                               FROM ${table} ${where} ORDER BY ${ordering} LIMIT ? OFFSET ?`,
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
