/**
 * This file is the offline host's local SQLite persistence layer; the rendering caller never touches SQL or database
 * paths and is exposed only a controlled Ownership API.
 */

/**
 * The SQLite connection is created only by the standalone host and kept in the restricted profile, and the renderer
 * process can obtain only a scope-filtered status projection; database paths, SQL, and connection capability are not
 * exposed through the desktop protocol, and execution ownership changes must use the transaction interface below.
 */
import { requirePresent } from "@veriq/contracts/required";
import { DatabaseSync } from "node:sqlite";
import { chmod, lstat } from "node:fs/promises";
import { join } from "node:path";
import { validateSchema, type ExecutionEventV1, type OfflineArtifactV1, type OfflineResultV1 } from "@veriq/contracts";
import { isPreSpawnState } from "../execution/pre-spawn.ts";
import type { StopReceipt } from "../execution/processes.ts";
import { privateDirectory } from "../host/private-files.ts";
import { localOrderBy, localPageQuery, type LocalPageQuery } from "../host/page-query.ts";
import { upgradeLocalStore } from "./store-schema.ts";

const storeActor = "SYSTEM:RUNTIME_LOCAL_STORE";

/**
 * The public type Ownership represents the generation token of one offline occupation with workspace, Run/Attempt, and
 * generation; it prevents stale recovery from seizing control (Ownership/UNSAFE_LOCAL_STORE).
 */
export type Ownership = {
    workspaceId: string;
    runId: string;
    attemptId: string;
    state: string;
    generation: number;
};
/**
 * The public class LocalStore manages local Run/event/upload state; every write path validates the Ownership
 * generation, and closing releases the database lock.
 */
export class LocalStore {
    private constructor(
        readonly directory: string,
        private db: DatabaseSync,
        private nativeDirectory?: { validate(): void; close(): void },
    ) {}
    static async open(directory: string): Promise<LocalStore> {
        await privateDirectory(directory);
        const nativeDirectory =
            process.platform === "win32"
                ? (await import("../native/windows.ts"))
                      .windowsNative()
                      .openPrivateSqliteDirectory(directory, "veriq.sqlite")
                : undefined;
        const path = join(directory, "veriq.sqlite");
        try {
            const st = await lstat(path);
            if (!st.isFile() || st.isSymbolicLink()) throw new Error("UNSAFE_LOCAL_STORE");
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
                nativeDirectory?.close();
                throw e;
            }
        }
        /**
         * The first read of the version and the switch of journal mode may also encounter a real database lock held by
         * another process, so the existing three-second busy-wait budget is set when the connection is created; later
         * ownership transactions reuse the same budget and do not add retries or change the upgrade decision.
         */
        let db: DatabaseSync;
        try {
            db = new DatabaseSync(path, { timeout: 3000 });
        } catch (error) {
            nativeDirectory?.close();
            throw error;
        }
        try {
            if (process.platform !== "win32") await chmod(path, 0o600);
            upgradeLocalStore(db, nativeDirectory);
            nativeDirectory?.validate();
            return new LocalStore(directory, db, nativeDirectory);
        } catch (error) {
            try {
                db.close();
            } finally {
                nativeDirectory?.close();
            }
            throw error;
        }
    }
    /**
     * The public method close closes the underlying SQLite connection, after which any query should fail; it avoids
     * leaving a file lock behind after the host exits (close/LOCAL_OWNERSHIP_LOST).
     */
    close() {
        try {
            this.db.close();
        } finally {
            this.nativeDirectory?.close();
        }
    }
    private transaction<T>(fn: () => T): T {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const value = fn();
            this.nativeDirectory?.validate();
            this.db.exec("COMMIT");
            this.nativeDirectory?.validate();
            return value;
        } catch (error) {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }
    /**
     * The public method active returns the Ownership currently occupied, or undefined when there is no active offline
     * execution (active/LOCAL_OWNERSHIP_LOST).
     */
    active(): Ownership | undefined {
        const ownership = this.db
            .prepare(
                `SELECT owner.workspace_id AS workspaceId, owner.run_id AS runId, owner.attempt_id AS attemptId,
                    owner.state, owner.generation, run.id IS NOT NULL AS valid
                FROM veriq_local_owner AS owner
                LEFT JOIN veriq_local_runs AS run ON run.run_id=owner.run_id AND run.workspace_id=owner.workspace_id
                WHERE owner.singleton=1`,
            )
            .get() as (Ownership & { valid: number }) | undefined;
        if (!ownership) return;
        const { valid, ...owner } = ownership;
        // When the occupation record cannot find a run of the same workspace, explicitly refuse startup and takeover;
        // only when no occupation record is found does it mean currently idle.
        if (valid !== 1) throw new Error("LOCAL_STORE_REFERENCE_INVALID");
        return owner;
    }
    /**
     * While credential migration holds a real SQLite write transaction there must be no persistent execution
     * occupation, including unknown stop, preparation, and recovery states; other connections or processes on the same
     * database cannot insert new ownership, the caller releases only after migration completes or fails, and a
     * read-only
     * check cannot be treated as continuous idle proof.
     */
    holdIdle(): () => void {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (this.active()) throw new Error("VAULT_RUNTIME_RECOVERY_REQUIRED");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
        let held = true;
        return () => {
            if (!held) throw new Error("LOCAL_IDLE_GUARD_RELEASED");
            this.db.exec("ROLLBACK");
            held = false;
        };
    }
    private requireOwner(owner: Ownership): Ownership {
        const current = this.active();
        if (
            !current ||
            current.workspaceId !== owner.workspaceId ||
            current.runId !== owner.runId ||
            current.attemptId !== owner.attemptId ||
            current.generation !== owner.generation ||
            current.state !== owner.state
        )
            throw new Error("LOCAL_OWNERSHIP_LOST");
        return current;
    }
    /**
     * The public method ensureOwner verifies that the caller's generation token still owns that Run, preventing a stale
     * generation from writing new state (ensureOwner/LOCAL_CAPACITY_HELD).
     */
    ensureOwner(owner: Ownership): void {
        this.requireOwner(owner);
    }
    /**
     * The public method reserve reserves a local occupation for an offline Run and writes the initial result skeleton,
     * rejecting takeover of another generation on conflict (reserve/LOCAL_CAPACITY_HELD).
     */
    reserve(workspaceId: string, runId: string, attemptId: string, initial?: OfflineResultV1): Ownership {
        return this.transaction(() => {
            if (this.active()) throw new Error("LOCAL_CAPACITY_HELD");
            this.db
                .prepare(
                    "INSERT INTO veriq_local_runs(run_id,workspace_id,run_created_at,state,created_by,updated_by) " +
                        "VALUES(?,?,?,'RUNNING',?,?)",
                )
                .run(runId, workspaceId, new Date().toISOString(), storeActor, storeActor);
            this.db
                .prepare(
                    `INSERT INTO veriq_local_owner
                        (singleton,run_id,workspace_id,attempt_id,state,generation,created_by,updated_by)
                    VALUES(1,?,?,?,'ALLOCATED',1,?,?)`,
                )
                .run(runId, workspaceId, attemptId, storeActor, storeActor);
            const owner = requirePresent(this.active());
            const observed = Date.now();
            this.db
                .prepare(
                    "INSERT INTO veriq_local_lifecycle(run_id,first_observed,last_access,created_by,updated_by) " +
                        "VALUES(?,?,?,?,?)",
                )
                .run(runId, observed, observed, storeActor, storeActor);
            if (initial) this.checkpoint(initial, owner);
            return owner;
        });
    }
    /**
     * The public method spawning advances the occupation state to process launching, for crash recovery to distinguish
     * the stage that has not yet produced drain proof (spawning/LOCAL_OWNERSHIP_LOST).
     */
    spawning(runId: string, attemptId: string, owner: Ownership): Ownership {
        return this.transaction(() => {
            this.requireOwner(owner);
            if (owner.runId !== runId || owner.attemptId !== attemptId || owner.state !== "ALLOCATED")
                throw new Error("LOCAL_OWNERSHIP_LOST");
            this.db
                .prepare("UPDATE veriq_local_owner SET state='SPAWNING',updated_by=? WHERE singleton=1")
                .run(storeActor);
            return { ...owner, state: "SPAWNING" };
        });
    }
    /**
     * Startup admission accepts only the SPAWNING ownership committed by the current SQLite and returns the RUNNING
     * token only after the transaction commits; the generation follows the actual LAUNCH without incrementing, an old
     * state or old generation fails closed, and the caller must update the token before writing events, checking
     * ownership, or saving the stop receipt.
     */
    running(runId: string, attemptId: string, owner: Ownership): Ownership {
        return this.transaction(() => {
            this.requireOwner(owner);
            if (owner.runId !== runId || owner.attemptId !== attemptId || owner.state !== "SPAWNING")
                throw new Error("LOCAL_OWNERSHIP_LOST");
            const changed = this.db
                .prepare(
                    "UPDATE veriq_local_owner SET state='RUNNING',updated_by=? " +
                        "WHERE run_id=? AND attempt_id=? AND generation=? AND state='SPAWNING'",
                )
                .run(storeActor, runId, attemptId, owner.generation);
            if (changed.changes !== 1) throw new Error("LOCAL_OWNERSHIP_LOST");
            return { ...owner, state: "RUNNING" };
        });
    }
    /**
     * The public method claimRecovery declares generation ownership on the recovery path, rejecting an expired or
     * bypassing generation from taking over a live execution (claimRecovery/LOCAL_CAPACITY_HELD).
     */
    claimRecovery(observed: Ownership): Ownership | undefined {
        return this.transaction(() => {
            if (this.active()?.workspaceId !== observed.workspaceId) return;
            const state = isPreSpawnState(observed.state, "OFFLINE") ? "RECOVERING_UNSPAWNED" : "RECOVERING";
            const changed = this.db
                .prepare(
                    "UPDATE veriq_local_owner SET state=?,generation=generation+1,updated_by=? " +
                        "WHERE run_id=? AND attempt_id=? AND generation=? AND state=?",
                )
                .run(state, storeActor, observed.runId, observed.attemptId, observed.generation, observed.state);
            return changed.changes ? { ...observed, state, generation: observed.generation + 1 } : undefined;
        });
    }
    /**
     * The public method nextAttempt registers a new Attempt generation under the same Run and preserves historical
     * results for explicit retries (nextAttempt/LOCAL_CAPACITY_HELD).
     */
    nextAttempt(runId: string, attemptId: string, owner: Ownership, initial: OfflineResultV1): Ownership {
        return this.transaction(() => {
            this.requireOwner(owner);
            if (owner.runId !== runId || owner.state !== "STOPPED") throw new Error("LOCAL_CAPACITY_HELD");
            const next = {
                ...owner,
                attemptId,
                state: "ALLOCATED",
                generation: owner.generation + 1,
            };
            this.db
                .prepare(
                    "UPDATE veriq_local_owner SET state='ALLOCATED',attempt_id=?,generation=?,updated_by=? " +
                        "WHERE singleton=1",
                )
                .run(attemptId, next.generation, storeActor);
            this.checkpoint(initial, next);
            return next;
        });
    }
    /**
     * A non-derived receipt must re-verify the persistent ownership and generation within the transaction, and a state
     * modified in the caller's object cannot change database facts; both launching and general recovery states lack
     * this permission, and when no valid allowlist is present it returns empty and requires a real stop.
     */
    unspawnedStop(owner: Ownership): StopReceipt | undefined {
        return this.transaction(() => {
            const current = this.requireOwner(owner);
            if (!isPreSpawnState(current.state, "OFFLINE")) return;
            return {
                attemptId: current.attemptId,
                processStopped: true,
                processStopScope: "NO_PROCESS_SPAWNED",
                reason: "NO_PROCESS_SPAWNED",
                stoppedAt: new Date().toISOString(),
            };
        });
    }
    /**
     * The public method stopped records the stop receipt and releases or isolates the occupation; processStopped=false
     * keeps the isolation semantics (stopped/LOCAL_OWNERSHIP_LOST).
     */
    stopped(runId: string, receipt: StopReceipt, owner: Ownership): Ownership {
        return this.transaction(() => {
            const current = this.requireOwner(owner);
            if (
                current.runId !== runId ||
                current.attemptId !== receipt.attemptId ||
                ((receipt.processStopScope === "NO_PROCESS_SPAWNED" || receipt.reason === "NO_PROCESS_SPAWNED") &&
                    !isPreSpawnState(current.state, "OFFLINE"))
            )
                throw new Error("LOCAL_OWNERSHIP_LOST");
            this.db
                .prepare(
                    `INSERT INTO veriq_local_stops(attempt_id,run_id,receipt,created_by,updated_by)
                    VALUES(?,?,?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET
                        receipt=excluded.receipt,updated_by=excluded.updated_by`,
                )
                .run(receipt.attemptId, runId, JSON.stringify(receipt), storeActor, storeActor);
            /**
             * The stop receipt and the report checkpoint are committed in the same transaction, avoiding the case where
             * the host crashes right after stopping and only the release state is saved while the scope is lost; an old
             * record without a declaration is not backfilled, and this failed receipt does not reuse the success scope
             * from a previous result.
             */
            const row = this.authorize(current.workspaceId, runId);
            if (row.result) {
                const result = JSON.parse(String(row.result)) as OfflineResultV1;
                const attempt = result.attempts.find((item) => item.attemptId === receipt.attemptId);
                if (!attempt) throw new Error("LOCAL_OWNERSHIP_LOST");
                attempt.processStopped = receipt.processStopped;
                if (receipt.processStopScope !== undefined) attempt.processStopScope = receipt.processStopScope;
                else delete attempt.processStopScope;
                this.checkpoint(result, current);
            }
            const next = { ...current, state: receipt.processStopped ? "STOPPED" : "QUARANTINED" };
            this.db
                .prepare("UPDATE veriq_local_owner SET state=?,updated_by=? WHERE singleton=1")
                .run(next.state, storeActor);
            return next;
        });
    }
    /**
     * The public method append appends execution events after ownership validation, for local reports and later upload
     * (append/LOCAL_OWNERSHIP_LOST).
     */
    append(runId: string, event: ExecutionEventV1, owner: Ownership) {
        this.transaction(() => {
            this.requireOwner(owner);
            if (owner.runId !== runId || owner.attemptId !== event.attemptId) throw new Error("LOCAL_OWNERSHIP_LOST");
            const last = requirePresent(
                this.db
                    .prepare(
                        "SELECT COALESCE(MAX(sequence),0) AS sequence, COUNT(*) AS count FROM veriq_local_events " +
                            "WHERE attempt_id=?",
                    )
                    .get(event.attemptId),
            );
            if (Number(last.sequence) + 1 !== event.sequence || Number(last.count) >= 10000)
                throw new Error("INVALID_LOCAL_EVENT_SEQUENCE");
            if (Buffer.byteLength(JSON.stringify(event)) > 65536) throw new Error("LOCAL_EVENT_LIMIT");
            this.db
                .prepare(
                    "INSERT INTO veriq_local_events(run_id,attempt_id,sequence,document,created_by,updated_by) " +
                        "VALUES(?,?,?,?,?,?)",
                )
                .run(runId, event.attemptId, event.sequence, JSON.stringify(event), storeActor, storeActor);
            if (event.type === "ARTIFACT_CREATED") {
                const descriptor = {
                    ...event.payload.file,
                    artifactId: event.payload.artifactId,
                    kind: event.payload.kind,
                };
                if (
                    validateSchema("OfflineArtifactV1", descriptor).length ||
                    !/^[-a-zA-Z0-9_.]{1,240}$/.test(descriptor.path)
                )
                    throw new Error("INVALID_LOCAL_ARTIFACT");
                const result = this.result(owner.workspaceId, runId),
                    attempt = result.attempts.find((a) => a.attemptId === owner.attemptId);
                if (
                    !attempt ||
                    attempt.artifacts.length >= 100 ||
                    attempt.artifacts.some((a) => a.artifactId === descriptor.artifactId || a.path === descriptor.path)
                )
                    throw new Error("INVALID_LOCAL_ARTIFACT");
                attempt.artifacts.push(descriptor);
                this.checkpoint(result, owner);
            }
        });
    }
    /**
     * The public method events reads persisted execution events in pages under workspace authorization; after/limit
     * prevent loading too much at once (events/INVALID_HISTORY_PAGE).
     */
    events(workspaceId: string, runId: string, attemptId: string, after = 0, limit = 100): ExecutionEventV1[] {
        this.authorize(workspaceId, runId);
        if (!Number.isSafeInteger(after) || after < 0 || limit < 1 || limit > 10000)
            throw new Error("INVALID_HISTORY_PAGE");
        return this.db
            .prepare(
                "SELECT document FROM veriq_local_events WHERE run_id=? AND attempt_id=? AND sequence>? ORDER BY seq" +
                    "uence LIMIT ?",
            )
            .all(runId, attemptId, after, limit)
            .map((row) => JSON.parse(String(row.document)) as ExecutionEventV1);
    }
    /**
     * The public method checkpoint persists an intermediate result snapshot so a report can continue to be projected
     * after a crash; it does not mean formal completion (checkpoint/LOCAL_OWNERSHIP_LOST).
     */
    checkpoint(result: OfflineResultV1, owner: Ownership) {
        this.authorize(result.workspaceId, result.localRunId);
        this.requireOwner(owner);
        if (owner.runId !== result.localRunId || !result.attempts.some((a) => a.attemptId === owner.attemptId))
            throw new Error("LOCAL_OWNERSHIP_LOST");
        this.db
            .prepare("UPDATE veriq_local_runs SET result=?,updated_by=? WHERE run_id=?")
            .run(JSON.stringify(result), storeActor, result.localRunId);
    }
    /**
     * The public method finish writes the terminal offline result and ends the occupation, after which only upload and
     * read-only projection are allowed (finish/LOCAL_OWNERSHIP_LOST).
     */
    finish(result: OfflineResultV1, owner: Ownership) {
        this.transaction(() => {
            this.authorize(result.workspaceId, result.localRunId);
            this.requireOwner(owner);
            if (owner.runId !== result.localRunId || !["STOPPED", "QUARANTINED"].includes(owner.state))
                throw new Error("LOCAL_OWNERSHIP_LOST");
            const state = owner.state === "STOPPED" ? "FINISHED" : "QUARANTINED";
            this.touch(result.workspaceId, result.localRunId);
            this.db
                .prepare("UPDATE veriq_local_runs SET result=?,state=?,updated_by=? WHERE run_id=?")
                .run(JSON.stringify(result), state, storeActor, result.localRunId);
            if (state === "FINISHED")
                this.db.prepare("DELETE FROM veriq_local_owner WHERE run_id=?").run(result.localRunId);
        });
    }
    private authorize(workspaceId: string, runId: string) {
        const row = this.db
            .prepare("SELECT state,result,upload_state FROM veriq_local_runs WHERE run_id=? AND workspace_id=?")
            .get(runId, workspaceId);
        if (!row) throw new Error("LOCAL_RUN_NOT_FOUND");
        return row;
    }
    /**
     * The public method result reads OfflineResultV1 under workspace authorization, failing closed when missing
     * (result/LOCAL_RUN_UNFINISHED).
     */
    result(workspaceId: string, runId: string): OfflineResultV1 {
        return this.reportCheckpoint(workspaceId, runId).result;
    }
    /**
     * Observe the checkpoint and its owner in one SQLite statement. A retry, completion or takeover can
     * replace either between separate reads. A quarantined run retains its owner but has a terminal result.
     */
    reportCheckpoint(workspaceId: string, runId: string) {
        const row = this.db
            .prepare(
                `SELECT r.state, r.result, o.attempt_id, l.raw_retired
                FROM veriq_local_runs r
                LEFT JOIN veriq_local_owner o ON o.run_id=r.run_id AND o.workspace_id=r.workspace_id
                LEFT JOIN veriq_local_lifecycle l ON l.run_id=r.run_id
                WHERE r.run_id=? AND r.workspace_id=?`,
            )
            .get(runId, workspaceId);
        if (!row) throw new Error("LOCAL_RUN_NOT_FOUND");
        if (row.state === "RETIRED") throw new Error("LOCAL_RUN_RETIRED");
        if (!row.result) throw new Error("LOCAL_RUN_UNFINISHED");
        this.touch(workspaceId, runId);
        const result = JSON.parse(String(row.result)) as OfflineResultV1;
        const running = row.state === "RUNNING";
        return {
            result,
            running,
            activeAttemptId: running && typeof row.attempt_id === "string" ? row.attempt_id : undefined,
            rawRetired: row.raw_retired === 1,
        };
    }
    /**
     * Only the selected descriptor crosses the SQLite boundary. Reject duplicate matches and a checkpoint
     * copied from another run or workspace before using any path supplied by the local archive.
     */
    artifact(workspaceId: string, runId: string, attemptId: string, artifactId: string): OfflineArtifactV1 {
        const rows = this.db
            .prepare(
                `SELECT r.state, r.result IS NULL AS missing, f.value AS descriptor
                FROM veriq_local_runs r
                LEFT JOIN json_each(r.result,'$.attempts') a ON json_extract(a.value,'$.attemptId')=?
                LEFT JOIN json_each(a.value,'$.artifacts') f ON json_extract(f.value,'$.artifactId')=?
                WHERE r.run_id=? AND r.workspace_id=? AND (r.result IS NULL OR (
                    json_extract(r.result,'$.workspaceId')=r.workspace_id AND
                    json_extract(r.result,'$.localRunId')=r.run_id))
                LIMIT 2`,
            )
            .all(attemptId, artifactId, runId, workspaceId);
        const row = rows[0];
        if (!row) throw new Error("LOCAL_RUN_NOT_FOUND");
        if (row.state === "RETIRED") throw new Error("LOCAL_RUN_RETIRED");
        if (row.missing) throw new Error("LOCAL_RUN_UNFINISHED");
        if (rows.length !== 1 || !row.descriptor) throw new Error("LOCAL_ARTIFACT_NOT_FOUND");
        const file = JSON.parse(String(row.descriptor)) as OfflineArtifactV1;
        if (validateSchema("OfflineArtifactV1", file).length || file.artifactId !== artifactId)
            throw new Error("INVALID_OFFLINE_ARTIFACT");
        this.touch(workspaceId, runId);
        return file;
    }
    /**
     * The public method history lists recent local Run summaries in the workspace for the host history page
     * (history/INVALID_HISTORY_PAGE).
     */
    history(workspaceId: string, limit = 100) {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("INVALID_HISTORY_PAGE");
        return this.db
            .prepare(
                `SELECT run_id AS id,run_created_at AS createdAt,state,
                    upload_state AS uploadState,upload_error AS uploadError
                FROM veriq_local_runs WHERE workspace_id=? AND state<>'RETIRED'
                ORDER BY run_created_at DESC,run_id DESC LIMIT ?`,
            )
            .all(workspaceId, limit);
    }
    /**
     * Fetch only the requested attempts from this workspace and run, without reading event bodies.
     */
    lastSequences(workspaceId: string, runId: string, attemptIds: string[]) {
        const sequences = new Map<string, number>();
        if (!attemptIds.length) return sequences;
        const rows = this.db
            .prepare(
                "SELECT e.attempt_id, max(e.sequence) AS n FROM veriq_local_events e " +
                    "JOIN veriq_local_runs r ON r.run_id=e.run_id " +
                    "WHERE r.workspace_id=? AND r.run_id=? AND e.attempt_id IN (SELECT value FROM json_each(?)) " +
                    "GROUP BY e.attempt_id",
            )
            .all(workspaceId, runId, JSON.stringify(attemptIds));
        for (const row of rows) sequences.set(String(row.attempt_id), Number(row.n));
        return sequences;
    }
    /**
     * The history of the selected workspace and the report header share a SQLite read transaction, and a run without a
     * written checkpoint can still be located directly in the history page.
     */
    historyPage(
        workspaceId: string,
        query: LocalPageQuery & { state?: string; uploadState?: string },
        reports = false,
    ) {
        const { page, size, q } = localPageQuery(query, reports ? ["sort"] : ["state", "uploadState", "sort"]);
        const where = ["workspace_id=?", "state<>'RETIRED'"];
        const params = [workspaceId];
        for (const [field, value, options] of [
            ["state", query.state, ["RUNNING", "FINISHED", "QUARANTINED"]],
            ["upload_state", query.uploadState, ["PENDING", "COMPLETE"]],
        ] as const) {
            if (value === undefined) continue;
            if (!(options as readonly string[]).includes(value)) throw new Error("INVALID_FILTER");
            where.push(field + "=?");
            params.push(value);
        }
        const outcome = "CASE WHEN state<>'RUNNING' THEN json_extract(result,'$.outcome') END";
        const ordering = localOrderBy(
            query.sort,
            reports
                ? {
                      createdAt: "json_extract(result,'$.startedAt')",
                      state: "state",
                      source: "'OFFLINE_IMPORT'",
                      outcome,
                  }
                : { createdAt: "run_created_at", state: "state", uploadState: "upload_state" },
            "run_created_at DESC,run_id DESC",
        );
        const reportState = "CASE state WHEN 'RUNNING' THEN 'RUNNING' ELSE 'FINISHED' END";
        if (reports) where.push("result IS NOT NULL");
        if (q) {
            const outcomeLabel =
                "CASE " +
                outcome +
                " WHEN 'PASSED' THEN '通过' WHEN 'FAILED' THEN '失败' WHEN 'ERROR' THEN '错误'" +
                " WHEN 'UNSTABLE' THEN '不稳定' WHEN 'CANCELLED' THEN '已取消' WHEN 'INCOMPLETE' THEN '未完成'" +
                " WHEN 'SKIPPED' THEN '已跳过' ELSE '待定 Pending' END";
            const fields = reports
                ? [
                      "run_id",
                      reportState,
                      outcome,
                      outcomeLabel,
                      "'OFFLINE_IMPORT 离线导入 Offline import'",
                      "CASE state WHEN 'RUNNING' THEN '运行中' ELSE '已结束' END",
                  ]
                : ["run_id", "run_created_at", "state", "upload_state", "upload_error"];
            where.push("(" + fields.map((field) => "instr(lower(" + field + "),?)>0").join(" OR ") + ")");
            params.push(...fields.map(() => q));
        }
        const from = " FROM veriq_local_runs WHERE " + where.join(" AND ");
        const columns = reports
            ? "run_id AS id, workspace_id AS workspaceId, " +
              reportState +
              " AS state," +
              "json_extract(result,'$.startedAt') AS createdAt," +
              outcome +
              " AS outcome,json_extract(result,'$.manifestSha256') AS snapshotHash"
            : "run_id AS id,run_created_at AS createdAt,state,upload_state AS uploadState,upload_error AS uploadError";
        this.db.exec("BEGIN");
        try {
            const total = Number(this.db.prepare("SELECT count(*) AS n" + from).get(...params)?.n);
            const totalPages = Math.ceil(total / size);
            const select = this.db.prepare("SELECT " + columns + from + " ORDER BY " + ordering + " LIMIT ? OFFSET ?");
            const items = page > totalPages ? [] : select.all(...params, size, (page - 1) * size);
            if (reports) {
                for (const item of items) if (item.outcome === null) delete item.outcome;
            }
            this.db.exec("COMMIT");
            return { items, total, page, size, totalPages };
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
    }
    /**
     * The public method cancel marks a Run cancellation request; the execution loop must read this flag at checkpoints
     * and stop (cancel), describing cancel's dedicated behavior in store.
     */
    cancel(workspaceId: string, runId: string) {
        this.authorize(workspaceId, runId);
        this.db
            .prepare("UPDATE veriq_local_runs SET cancel_requested=1,updated_by=? WHERE run_id=?")
            .run(storeActor, runId);
    }
    /**
     * The public method cancelled queries whether the Run has been marked cancelled, for the execution loop to poll
     * between actions; the exported symbol cancelled is labeled.
     */
    cancelled(runId: string) {
        return (
            this.db.prepare("SELECT cancel_requested FROM veriq_local_runs WHERE run_id=?").get(runId)
                ?.cancel_requested === 1
        );
    }
    /**
     * The access time is updated only when the current host actually reads the record, and historical first observation
     * never infers from file mtime or import time; the retired flag stays monotonic and does not re-grant availability
     * of deleted raw evidence because of a query, a repeated upload, or a restart.
     */
    private touch(workspaceId: string, runId: string): void {
        const now = Date.now();
        const changed = this.db
            .prepare(
                `INSERT INTO veriq_local_lifecycle(run_id,first_observed,last_access,created_by,updated_by)
                SELECT run_id,?,?,?,? FROM veriq_local_runs WHERE run_id=? AND workspace_id=?
                ON CONFLICT(run_id) DO UPDATE SET
                    last_access=MAX(last_access,excluded.last_access),updated_by=excluded.updated_by`,
            )
            .run(now, now, storeActor, storeActor, runId, workspaceId);
        if (changed.changes !== 1) throw new Error("LOCAL_RUN_NOT_FOUND");
    }
    /**
     * The raw evidence retirement fact is stored per Run in the same SQLite, and both reporting and reading query this
     * bounded boolean projection; an unknown old record is still considered not retired, and a missing disk file cannot
     * be forged as successful cleanup just because there is no lifecycle row.
     */
    rawRetired(workspaceId: string, runId: string): boolean {
        this.authorize(workspaceId, runId);
        return (
            this.db.prepare("SELECT raw_retired FROM veriq_local_lifecycle WHERE run_id=?").get(runId)?.raw_retired ===
            1
        );
    }
    /**
     * The retention transaction holds the real SQLite write lock and rejects any offline ownership until the caller
     * completes the bounded file retirement and then commits; the online and desktop cooperation locks are still held
     * by the outer layer, and a crash rollback only leaves a deletion that can be idempotently redone next time and
     * does not release an unknown execution occupation.
     */
    beginRetention(): (commit: boolean) => void {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (this.active()) throw new Error("LOCAL_RETENTION_ACTIVE");
        } catch (error) {
            this.db.exec("ROLLBACK");
            throw error;
        }
        let held = true;
        return (commit) => {
            if (!held) throw new Error("LOCAL_RETENTION_GUARD_RELEASED");
            try {
                this.nativeDirectory?.validate();
                this.db.exec(commit ? "COMMIT" : "ROLLBACK");
                held = false;
                this.nativeDirectory?.validate();
            } catch (error) {
                if (this.db.isTransaction) this.db.exec("ROLLBACK");
                held = false;
                throw error;
            }
        };
    }
    /**
     * The maintenance clock uses the persistent maximum watermark to reject age derivation after a rollback, and an old
     * result of first observation starts aging from the current time; each run registers only bounded old records, and
     * unfinished, pending-upload, unknown-stop, or oversized unverified documents are always retained, and SQL never
     * guesses history from file mtime.
     */
    retentionRuns(workspaceId: string, now: number, batch: number) {
        if (
            !this.db.isTransaction ||
            !Number.isSafeInteger(now) ||
            !Number.isSafeInteger(batch) ||
            batch < 1 ||
            batch > 100
        )
            throw new Error("LOCAL_RETENTION_GUARD_REQUIRED");
        const previous = Number(
            this.db.prepare("SELECT high_water FROM veriq_local_retention_clock WHERE singleton=1").get()?.high_water ??
                now,
        );
        if (now < previous) throw new Error("LOCAL_RETENTION_CLOCK_ROLLBACK");
        this.db
            .prepare(
                `INSERT INTO veriq_local_retention_clock(singleton,high_water,created_by,updated_by)
                VALUES(1,?,?,?) ON CONFLICT(singleton) DO UPDATE SET
                    high_water=excluded.high_water,updated_by=excluded.updated_by`,
            )
            .run(now, storeActor, storeActor);
        this.db
            .prepare(
                `INSERT OR IGNORE INTO veriq_local_lifecycle(run_id,first_observed,last_access,created_by,updated_by)
            SELECT run_id,?,?,?,? FROM veriq_local_runs WHERE workspace_id=?
            AND run_id NOT IN (SELECT run_id FROM veriq_local_lifecycle) ORDER BY run_id LIMIT ?`,
            )
            .run(now, now, storeActor, storeActor, workspaceId, batch);
        const rows = this.db
            .prepare(
                `SELECT r.run_id AS id,r.result,l.first_observed AS firstObserved,l.last_access AS lastAccess,
            l.raw_retired AS rawRetired,l.metadata_retired AS metadataRetired FROM veriq_local_runs r
            JOIN veriq_local_lifecycle l ON l.run_id=r.run_id WHERE r.workspace_id=? AND r.state='FINISHED'
            AND r.upload_state='COMPLETE' AND r.result IS NOT NULL AND length(r.result)<=8388608
            ORDER BY l.last_checked,r.run_id LIMIT ?`,
            )
            .all(workspaceId, batch);
        for (const row of rows)
            this.db
                .prepare("UPDATE veriq_local_lifecycle SET last_checked=?,updated_by=? WHERE run_id=?")
                .run(now, storeActor, requirePresent(row.id));
        return rows;
    }
    /**
     * Process history members may enter read-only physical confirmation only when the same database has a strongly
     * scoped stop receipt matching the Run, and a non-derived receipt cannot authorize any existing process member; the
     * result, once retired, still keeps this minimal fact, and an orphaned, corrupted, or old-scope-unknown record is
     * always rejected.
     */
    knownStoppedAttempt(attemptId: string): boolean {
        const row = this.db
            .prepare(
                "SELECT s.receipt FROM veriq_local_stops s JOIN veriq_local_runs r ON r.run_id=s.run_id " +
                    "WHERE s.attempt_id=? AND r.state IN ('FINISHED','RETIRED')",
            )
            .get(attemptId);
        try {
            if (!row) return false;
            const stop = JSON.parse(String(row.receipt)) as StopReceipt;
            return (
                stop.attemptId === attemptId &&
                stop.processStopped === true &&
                stop.processStopScope ===
                    (process.platform === "darwin" ? "CONTROLLED_WORKER_BROWSER" : "FULL_DESCENDANT_TREE") &&
                validateSchema("Timestamp", stop.stoppedAt).length === 0
            );
        } catch {
            return false;
        }
    }
    /**
     * The report must own the raw stop receipt of every Attempt and the scope must match the current platform; an old
     * result missing fields or a receipt is retained; this only verifies local SQL facts, the outer layer still uses
     * the existing process-proof reader to verify a real stop, and the result outcome cannot be treated as process exit
     * evidence.
     */
    retentionStops(result: OfflineResultV1): StopReceipt[] | undefined {
        const receipts: StopReceipt[] = [];
        for (const attempt of result.attempts) {
            const row = this.db
                .prepare("SELECT receipt FROM veriq_local_stops WHERE attempt_id=? AND run_id=?")
                .get(attempt.attemptId, result.localRunId);
            try {
                if (!row) return;
                const stop = JSON.parse(String(row.receipt)) as StopReceipt;
                if (
                    stop.attemptId !== attempt.attemptId ||
                    stop.processStopped !== true ||
                    attempt.processStopped !== true ||
                    !stop.processStopScope ||
                    stop.processStopScope !== attempt.processStopScope ||
                    validateSchema("Timestamp", stop.stoppedAt).length ||
                    (stop.processStopScope !== "NO_PROCESS_SPAWNED" &&
                        stop.processStopScope !==
                            (process.platform === "darwin" ? "CONTROLLED_WORKER_BROWSER" : "FULL_DESCENDANT_TREE"))
                )
                    return;
                receipts.push(stop);
            } catch {
                return;
            }
        }
        return receipts;
    }
    /**
     * A large report advances in bounded evidence batches, and each retirement tombstone binds the Run, Attempt,
     * relative name, original digest, and length; the next run redoes only unfinished members; the run-level raw
     * evidence flag is set only when the whole manifest is complete, and remaining files cannot be marked deleted
     * because this run's quota was exhausted.
     */
    artifactRetired(
        workspaceId: string,
        runId: string,
        attemptId: string,
        file: { path: string; sha256: string; sizeBytes: number },
    ): boolean {
        const row = this.db
            .prepare(
                `SELECT r.state,l.raw_retired,t.sha256,t.size_bytes FROM veriq_local_runs r
                LEFT JOIN veriq_local_lifecycle l ON l.run_id=r.run_id
                LEFT JOIN veriq_local_artifact_retirements t ON t.run_id=r.run_id AND t.attempt_id=? AND t.path=?
                WHERE r.run_id=? AND r.workspace_id=?`,
            )
            .get(attemptId, file.path, runId, workspaceId);
        if (!row) throw new Error("LOCAL_RUN_NOT_FOUND");
        return (
            row.state === "RETIRED" ||
            row.raw_retired === 1 ||
            (row.sha256 === file.sha256 && row.size_bytes === file.sizeBytes)
        );
    }
    /**
     * Single-item retirement is registered only in a continuously idle SQLite write transaction, and a digest conflict
     * must not overwrite an old tombstone; a file already deleted but uncommitted before a crash is idempotently redone
     * via true absence next time, and a successful registration does not change the business outcome, upload
     * idempotency key, or stop proof.
     */
    retireArtifact(
        workspaceId: string,
        runId: string,
        attemptId: string,
        file: { path: string; sha256: string; sizeBytes: number },
    ): void {
        if (!this.db.isTransaction || this.active()) throw new Error("LOCAL_RETENTION_GUARD_REQUIRED");
        const row = this.authorize(workspaceId, runId);
        if (row.state !== "FINISHED" || row.upload_state !== "COMPLETE") throw new Error("LOCAL_RETENTION_ACTIVE");
        const previous = this.db
            .prepare(
                "SELECT sha256,size_bytes FROM veriq_local_artifact_retirements WHERE run_id=? AND attempt_id=? AND " +
                    "path=?",
            )
            .get(runId, attemptId, file.path);
        if (previous && (previous.sha256 !== file.sha256 || previous.size_bytes !== file.sizeBytes))
            throw new Error("LOCAL_RETENTION_ARTIFACT_CONFLICT");
        this.db
            .prepare(
                "INSERT OR IGNORE INTO veriq_local_artifact_retirements " +
                    "(run_id,attempt_id,path,sha256,size_bytes,created_by,updated_by) VALUES(?,?,?,?,?,?,?)",
            )
            .run(runId, attemptId, file.path, file.sha256, file.sizeBytes, storeActor, storeActor);
    }
    /**
     * Only results that have passed stop, upload, and age verification in the same maintenance transaction can enter
     * retirement, and event bodies and complete results are removed after the metadata period; the Run identifier,
     * Workspace, upload idempotency receipt, and each Attempt stop proof are kept, and repeated maintenance does not
     * reuse an old Run or fence.
     */
    retireRun(workspaceId: string, runId: string, metadata: boolean): void {
        if (!this.db.isTransaction) throw new Error("LOCAL_RETENTION_GUARD_REQUIRED");
        const row = this.authorize(workspaceId, runId);
        if (row.state !== "FINISHED" || row.upload_state !== "COMPLETE" || this.active())
            throw new Error("LOCAL_RETENTION_ACTIVE");
        this.db
            .prepare("UPDATE veriq_local_lifecycle SET raw_retired=1,metadata_retired=?,updated_by=? WHERE run_id=?")
            .run(metadata ? 1 : 0, storeActor, runId);
        this.db.prepare("DELETE FROM veriq_local_artifact_retirements WHERE run_id=?").run(runId);
        if (metadata) {
            this.db.prepare("DELETE FROM veriq_local_events WHERE run_id=?").run(runId);
            this.db
                .prepare(
                    "UPDATE veriq_local_runs SET state='RETIRED',result=NULL,upload_error=NULL,updated_by=? " +
                        "WHERE run_id=?",
                )
                .run(storeActor, runId);
        }
    }
    /**
     * The cache lifecycle registers only bundle identifiers listed by the trusted host and does not accept directory
     * paths or ages self-reported by downloaded files; a bundle still referenced by any unretired result cannot be
     * retired, a bundle lacking a historical lifecycle only starts aging this run, and an expiry fact is not fabricated
     * from bundle creation time or disk modification time.
     */
    observeCache(workspaceId: string, bundleId: string, now: number, access = false) {
        this.db
            .prepare(
                `INSERT INTO veriq_local_cache_lifecycle
                    (bundle_id,workspace_id,first_observed,last_access,created_by,updated_by)
                VALUES(?,?,?,?,?,?) ON CONFLICT(bundle_id) DO NOTHING`,
            )
            .run(bundleId, workspaceId, now, now, storeActor, storeActor);
        if (access)
            this.db
                .prepare(
                    "UPDATE veriq_local_cache_lifecycle SET last_access=MAX(last_access,?),updated_by=? " +
                        "WHERE bundle_id=? AND workspace_id=?",
                )
                .run(now, storeActor, bundleId, workspaceId);
        return this.db
            .prepare(
                "SELECT first_observed AS firstObserved,last_access AS lastAccess,retirement FROM veriq_local_cache_" +
                    "lifecycle WHERE bundle_id=? AND workspace_id=?",
            )
            .get(bundleId, workspaceId);
    }
    /**
     * The cache reference check uses the existing shared result contract item by item while holding the maintenance
     * write lock, and a corrupted record or a record with no result blocks deletion; it does not rely only on the
     * current GUI selection, does not delete the engine, source, or credentials, and an uploaded but retained report
     * also continues to hold the bundle reference.
     */
    cacheReferenced(bundleId: string): boolean {
        const rows = this.db
            .prepare("SELECT result,state FROM veriq_local_runs WHERE state<>'RETIRED' LIMIT 4097")
            .all();
        if (rows.length > 4096) return true;
        return rows.some((row) => {
            if (!row.result || String(row.result).length > 8388608) return true;
            try {
                const value = JSON.parse(String(row.result)) as OfflineResultV1;
                return validateSchema("OfflineResultV1", value).length > 0 || value.bundleId === bundleId;
            } catch {
                return true;
            }
        });
    }
    /**
     * Each access to a trusted bundle refreshes the actual access time in the local SQLite rather than rewriting the
     * signed read-only manifest; operations and maintenance share the database write lock, so a host reading a bundle
     * or preparing execution should first hold the existing desktop and Agent ownership latches.
     */
    touchCache(workspaceId: string, bundleId: string): void {
        if (validateSchema("Id", workspaceId).length || validateSchema("Id", bundleId).length)
            throw new Error("INVALID_BUNDLE_ID");
        const now = Date.now(),
            observed = this.observeCache(workspaceId, bundleId, now);
        if (observed?.retirement && observed.retirement !== "COMPLETE")
            throw new Error("LOCAL_BUNDLE_RETIREMENT_PENDING");
        if (observed?.retirement === "COMPLETE")
            this.db
                .prepare(
                    `UPDATE veriq_local_cache_lifecycle
                    SET first_observed=?,last_access=?,retirement=NULL,updated_by=?
                    WHERE bundle_id=? AND workspace_id=?`,
                )
                .run(now, now, storeActor, bundleId, workspaceId);
        else this.observeCache(workspaceId, bundleId, now, true);
    }
    /**
     * The retirement name is saved in SQLite to support retrying only the same isolation directory after a mid-way
     * crash, and the name is determined by the bundle UUID and keeps a fixed bounded syntax; recovery does not
     * re-select an object by a new directory path on retry and does not treat file absence as a verified age.
     */
    cacheRetirement(workspaceId: string, bundleId: string, inventory: string): void {
        if (!this.db.isTransaction || Buffer.byteLength(inventory) > 2 * 1024 * 1024)
            throw new Error("LOCAL_RETENTION_GUARD_REQUIRED");
        this.db
            .prepare(
                "UPDATE veriq_local_cache_lifecycle SET retirement=?,updated_by=? WHERE bundle_id=? AND workspace_id=?",
            )
            .run(inventory, storeActor, bundleId, workspaceId);
    }
    /**
     * An unfinished cache retirement intent remains enumerable even when the directory has been isolated or the UI
     * index has been updated, and the next run redoes only the original manifest without re-selecting an arbitrary
     * directory; the completion flag keeps the minimal bundle idempotency tombstone, and the caller must successfully
     * retire the actual bounded inventory before writing COMPLETE.
     */
    pendingCacheRetirements(workspaceId: string, batch: number) {
        return this.db
            .prepare(
                "SELECT bundle_id AS bundleId,retirement FROM veriq_local_cache_lifecycle WHERE workspace_id=? AND r" +
                    "etirement IS NOT NULL AND retirement<>'COMPLETE' ORDER BY bundle_id LIMIT ?",
            )
            .all(workspaceId, batch);
    }
    /**
     * Cache completion accepts only an already existing retirement intent and saves the idempotent completion tombstone
     * within the same maintenance write lock; it does not delete the historical firstObserved or allow the same bundle
     * name to be automatically reused as another manifest, and GUI index removal is still completed by the outer atomic
     * private configuration update.
     */
    completeCacheRetirement(workspaceId: string, bundleId: string): void {
        if (!this.db.isTransaction) throw new Error("LOCAL_RETENTION_GUARD_REQUIRED");
        this.db
            .prepare(
                `UPDATE veriq_local_cache_lifecycle
                SET retirement='COMPLETE',retired_at=?,has_retired_at=1,updated_by=?
                WHERE bundle_id=? AND workspace_id=? AND retirement IS NOT NULL`,
            )
            .run(Date.now(), storeActor, bundleId, workspaceId);
    }
    /**
     * The public method uploaded records the upload success receipt and sets upload_state to COMPLETE (uploaded).
     */
    uploaded(workspaceId: string, runId: string, receipt: unknown) {
        this.authorize(workspaceId, runId);
        this.db
            .prepare(
                "UPDATE veriq_local_runs SET upload_state='COMPLETE',upload_receipt=?,upload_error=NULL,updated_by=? " +
                    "WHERE run_id=?",
            )
            .run(JSON.stringify(receipt), storeActor, runId);
    }
    /**
     * The public method uploadFailed records the upload error code and keeps PENDING for an explicit upload retry
     * (uploadFailed).
     */
    uploadFailed(workspaceId: string, runId: string, code: string) {
        this.authorize(workspaceId, runId);
        this.db
            .prepare("UPDATE veriq_local_runs SET upload_state='PENDING',upload_error=?,updated_by=? WHERE run_id=?")
            .run(/^[A-Z_]{1,80}$/.test(code) ? code : "UPLOAD_FAILED", storeActor, runId);
    }
}
