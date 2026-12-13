/**
 * The Windows online Claim journal uses the same Node24 SQLite technology as the offline host, but the raw claim and
 * fencing are stored in a separate private database; commit authority comes from a FULL/WAL transaction rather than
 * directory flush, the native session continuously holds the ancestor chain and verifies the database and auxiliary
 * files, and a missing capability grants no derivation permission.
 */
import { requirePresent } from "@veriq/contracts/required";
import { readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { canonicalBytes, validateSchema, type PlatformComponents } from "@veriq/contracts";
import type { DataCleanup, TaskAllocation } from "./storage.ts";
import type { Claim } from "../agent/transport.ts";
import type { StopReceipt } from "./processes.ts";
import { windowsNative } from "../native/windows.ts";
import { ProcessRecords, sameSettledAttempt } from "./records.ts";
import { requireJournalSchema, upgradeJournal, windowsJournalVersion } from "./windows-journal-schema.ts";

/**
 * The journal record saves the server's original Claim without rebuilding the lease or extending validity, and work
 * accepts only the fixed path of the same Attempt under the current Agent root; state and stop receipt are saved in the
 * same transaction, and recovery must not infer that no process was produced from a lost in-memory handle.
 */
export interface WindowsAttemptRecord {
    allocation?: TaskAllocation;
    dataCleanup?: DataCleanup;
    runnerId?: string;
    claimRequestId?: string;
    claim: Claim;
    state: "ALLOCATED" | "ACTIVATING" | "ACTIVATED" | "SPAWNING" | "RUNNING" | "STOPPED";
    work: string;
    stop?: StopReceipt;
}
const states = ["ALLOCATED", "ACTIVATING", "ACTIVATED", "SPAWNING", "RUNNING", "STOPPED"];
const LIMIT = 4096;
const journalActor = "SYSTEM:RUNTIME_WINDOWS_JOURNAL";
const insertAttempt =
    "INSERT INTO veriq_online_attempts(attempt_id,claim,document,state,created_by,updated_by) VALUES(?,?,?,?,?,?)";

/**
 * This bounded capability only locks the real ancestor directory containing SQLite and verifies the four fixed database
 * members, providing no arbitrary NT operation or fabricated directory flush; SQLite must be closed before the session
 * closes, and native load, permission, and close errors all directly block starting execution.
 */
interface SqliteDirectory {
    validate(): void;
    close(): void;
}

/**
 * Record parsing checks the shared Claim contract, state, request idempotency identifier, stop scope, and fixed
 * workspace
 * path together; corrupted disk content or unknown fields keep failing, and in particular a preceding state in an old
 * JSON
 * cannot obtain non-derived authorization through this new database parser.
 */
function checked(root: string, value: unknown): WindowsAttemptRecord {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("WINDOWS_JOURNAL_CORRUPT");
    const record = value as WindowsAttemptRecord;
    if (
        Object.keys(record).some(
            (key) =>
                !["claim", "runnerId", "claimRequestId", "state", "work", "stop", "allocation", "dataCleanup"].includes(
                    key,
                ),
        ) ||
        validateSchema("ClaimDTO", record.claim).length ||
        (record.runnerId !== undefined && validateSchema("Id", record.runnerId).length > 0) ||
        !states.includes(record.state) ||
        record.work !== join(root, "work", record.claim.attemptId) ||
        (record.claimRequestId !== undefined && validateSchema("Id", record.claimRequestId).length)
    )
        throw new Error("WINDOWS_JOURNAL_CORRUPT");
    if (
        record.stop !== undefined &&
        (!record.stop ||
            typeof record.stop !== "object" ||
            Array.isArray(record.stop) ||
            Object.keys(record.stop).some(
                (key) => !["attemptId", "processStopped", "processStopScope", "reason", "stoppedAt"].includes(key),
            ) ||
            record.stop.attemptId !== record.claim.attemptId ||
            typeof record.stop.processStopped !== "boolean" ||
            typeof record.stop.reason !== "string" ||
            record.stop.reason.length > 120 ||
            validateSchema("Timestamp", record.stop.stoppedAt).length ||
            (record.stop.processStopScope !== undefined &&
                !["FULL_DESCENDANT_TREE", "NO_PROCESS_SPAWNED"].includes(record.stop.processStopScope)))
    )
        throw new Error("WINDOWS_JOURNAL_CORRUPT");
    return record;
}

function archiveKey(record: WindowsAttemptRecord): string {
    return record.claim.attemptId.replaceAll("-", "").toLowerCase();
}

function journalDirectory(root: string, archivePrefix?: string): string {
    if (archivePrefix === undefined) return join(root, "journal");
    if (!/^[0-9a-f]{2,32}$/.test(archivePrefix)) throw new Error("WINDOWS_ARCHIVE_INVALID");
    return join(root, "settled-journals", archivePrefix);
}

/**
 * The SQLite session holds the native private parent chain on every read and write, all state advances are serialized
 * with
 * BEGIN IMMEDIATE and preserve the exact bytes of the first Claim; the same name with a different fence or request
 * identifier is rejected from overwriting, and a terminal state cannot return to the startup stage.
 */
export class WindowsAttemptJournal {
    private constructor(
        private root: string,
        private db: DatabaseSync,
        private directory: SqliteDirectory,
    ) {}

    /**
     * Opening happens only on real Windows and must obtain a bounded session from an installed or source-fixed native
     * module, and the database structure is initialized only after FULL/WAL verification; an exception closes SQLite
     * first
     * and then the native chain, without swallowing commit or close uncertainty.
     */
    static async open(root: string, archivePrefix?: string): Promise<WindowsAttemptJournal> {
        if (process.platform !== "win32") throw new Error("WINDOWS_NATIVE_PLATFORM_REQUIRED");
        const native = windowsNative();
        if (typeof native.openPrivateSqliteDirectory !== "function")
            throw new Error("WINDOWS_PRIVATE_SQLITE_UNAVAILABLE");
        const path = journalDirectory(root, archivePrefix);
        const directory = native.openPrivateSqliteDirectory(path, "veriq-online.sqlite");
        return WindowsAttemptJournal.connect(root, path, directory);
    }

    private static connect(root: string, path: string, directory: SqliteDirectory): WindowsAttemptJournal {
        let db: DatabaseSync | undefined;
        try {
            directory.validate();
            db = new DatabaseSync(join(path, "veriq-online.sqlite"), { timeout: 3000 });
            db.exec(
                "PRAGMA trusted_schema=OFF; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON",
            );
            if (
                String(requirePresent(db.prepare("PRAGMA journal_mode").get()).journal_mode).toLowerCase() !== "wal" ||
                Number(requirePresent(db.prepare("PRAGMA synchronous").get()).synchronous) !== 2
            )
                throw new Error("WINDOWS_JOURNAL_DURABILITY_UNAVAILABLE");
            upgradeJournal(db, directory);
            directory.validate();
            return new WindowsAttemptJournal(root, db, directory);
        } catch (error) {
            try {
                db?.close();
            } finally {
                directory.close();
            }
            throw error;
        }
    }

    /**
     * Migration and maintenance guards only observe an already existing database; natively no directory or body is
     * created and orphaned auxiliary files are rejected; SQLite uses a readOnly connection and does not execute table
     * creation or change PRAGMA; only a real complete absence returns empty, while format, permission, version, and
     * close
     * uncertainty still block maintenance.
     */
    static async openExisting(root: string, archivePrefix?: string): Promise<WindowsAttemptJournal | undefined> {
        if (process.platform !== "win32") throw new Error("WINDOWS_NATIVE_PLATFORM_REQUIRED");
        const path = journalDirectory(root, archivePrefix);
        let directory: SqliteDirectory;
        try {
            directory = windowsNative().openPrivateSqliteDirectory(path, "veriq-online.sqlite", false);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
        }
        return WindowsAttemptJournal.connectExisting(root, path, directory, archivePrefix !== undefined);
    }

    private static connectExisting(
        root: string,
        path: string,
        directory: SqliteDirectory,
        allowEmptyArchive: boolean,
    ): WindowsAttemptJournal | undefined {
        let db: DatabaseSync | undefined;
        try {
            directory.validate();
            db = new DatabaseSync(join(path, "veriq-online.sqlite"), {
                timeout: 3000,
                readOnly: true,
            });
            const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
            if (!(allowEmptyArchive && version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get())) {
                if (
                    (version !== 1 && version !== 2 && version !== 3 && version !== windowsJournalVersion) ||
                    String(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toLowerCase() !== "wal" ||
                    db.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok"
                )
                    throw new Error("WINDOWS_JOURNAL_CORRUPT");
                requireJournalSchema(db, version);
                directory.validate();
                return new WindowsAttemptJournal(root, db, directory);
            }
        } catch (error) {
            try {
                db?.close();
            } finally {
                directory.close();
            }
            throw error;
        }
        try {
            db.close();
        } finally {
            directory.close();
        }
    }
    /**
     * Recovery reads by Attempt identifier in pages and allows archiving after each page, without skipping remaining
     * records because the previous page member was deleted; the Claim and state duplicated in SQL must match the
     * complete
     * document, preventing local corruption from being parsed into a preceding state that releases capacity.
     */
    *records(): Generator<WindowsAttemptRecord> {
        this.directory.validate();
        const query = this.db.prepare(
            "SELECT attempt_id,claim,document,state FROM veriq_online_attempts " +
                "WHERE (? IS NULL OR attempt_id > ?) ORDER BY attempt_id LIMIT 128",
        );
        let cursor: string | null = null;
        for (;;) {
            const rows: ReturnType<typeof query.all> = query.all(cursor, cursor);
            if (!rows.length) return;
            for (const row of rows) {
                if (Buffer.byteLength(String(row.document)) > 65536 || Buffer.byteLength(String(row.claim)) > 65536)
                    throw new Error("WINDOWS_JOURNAL_LIMIT");
                const record = checked(this.root, JSON.parse(String(row.document)));
                if (
                    record.claim.attemptId !== row.attempt_id ||
                    record.state !== row.state ||
                    Buffer.from(canonicalBytes(record.claim)).toString("utf8") !== row.claim
                )
                    throw new Error("WINDOWS_JOURNAL_CORRUPT");
                cursor = record.claim.attemptId;
                yield record;
            }
        }
    }

    static async *archived(root: string): AsyncGenerator<WindowsAttemptRecord> {
        const path = join(root, "settled-journals");
        try {
            windowsNative().privatePath(path, false);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            throw error;
        }
        for (const entry of await readdir(path, { withFileTypes: true })) {
            if (!entry.isDirectory()) throw new Error("WINDOWS_ARCHIVE_INVALID");
            const bucket = await WindowsAttemptJournal.openExisting(root, entry.name);
            // The first archive may be interrupted after creating the private directory but before committing the first
            // record; the active record still exists then, and the next recovery continues copying.
            if (!bucket) continue;
            try {
                for (const record of bucket.records()) {
                    if (!record.stop?.processStopped || !archiveKey(record).startsWith(entry.name))
                        throw new Error("WINDOWS_ARCHIVE_INVALID");
                    yield record;
                }
            } finally {
                bucket.close();
            }
        }
    }

    // Each archive database holds at most two hundred fifty-six records; when full, the identifier prefix is extended
    // to
    // select a database, and a retry of the same claim can still find the previous commit.
    async archive(record: WindowsAttemptRecord): Promise<void> {
        if (!record.stop?.processStopped) throw new Error("WINDOWS_JOURNAL_CONFLICT");
        const key = archiveKey(record);
        const claim = Buffer.from(canonicalBytes(record.claim)).toString("utf8");
        const document = JSON.stringify(record);
        this.directory.validate();
        const original = this.db
            .prepare(
                "SELECT created_at,created_by FROM veriq_online_attempts " +
                    "WHERE attempt_id=? AND claim=? AND document=?",
            )
            .get(record.claim.attemptId, claim, document);
        if (!original) throw new Error("WINDOWS_JOURNAL_CONFLICT");
        for (let length = 2; length <= key.length; length++) {
            const bucket = await WindowsAttemptJournal.open(this.root, key.slice(0, length));
            let copied = false;
            try {
                const previous = bucket.db
                    .prepare("SELECT claim, document FROM veriq_online_attempts WHERE attempt_id=?")
                    .get(record.claim.attemptId);
                if (previous) {
                    const saved = checked(this.root, JSON.parse(String(previous.document)));
                    if (previous.claim !== claim || !sameSettledAttempt(record, saved))
                        throw new Error("WINDOWS_ARCHIVE_CONFLICT");
                    copied = true;
                } else if (
                    Number(
                        requirePresent(bucket.db.prepare("SELECT count(*) AS n FROM veriq_online_attempts").get()).n,
                    ) < 256
                ) {
                    bucket.db
                        .prepare(
                            `INSERT INTO veriq_online_attempts
                            (attempt_id,claim,document,state,created_at,created_by,updated_by) VALUES(?,?,?,?,?,?,?)`,
                        )
                        .run(
                            record.claim.attemptId,
                            claim,
                            document,
                            record.state,
                            String(original.created_at),
                            String(original.created_by),
                            journalActor,
                        );
                    copied = true;
                }
                bucket.directory.validate();
            } finally {
                bucket.close();
            }
            if (!copied) continue;
            // Active rows are deleted only after the archive database is fully committed and closed, so after an
            // interruption the two records may coexist, and recovery re-checks and completes retirement.
            const result = this.db
                .prepare("DELETE FROM veriq_online_attempts WHERE attempt_id=? AND claim=? AND document=?")
                .run(record.claim.attemptId, claim, document);
            if (result.changes !== 1) throw new Error("WINDOWS_JOURNAL_CONFLICT");
            this.directory.validate();
            return;
        }
        throw new Error("WINDOWS_ARCHIVE_CONFLICT");
    }

    /**
     * Persistence checks the old Claim and state within the same transaction, and commits only a legal state advance of
     * the
     * original claim; a ROLLBACK after failure may also error and stay uncertain, and the caller must not continue
     * deriving or send a non-derived success receipt because the old object is still in memory.
     */
    save(value: WindowsAttemptRecord): void {
        const record = checked(this.root, value),
            document = JSON.stringify(record),
            claim = Buffer.from(canonicalBytes(record.claim)).toString("utf8");
        if (Buffer.byteLength(document) > 65536) throw new Error("WINDOWS_JOURNAL_LIMIT");
        this.directory.validate();
        this.db.exec("BEGIN IMMEDIATE");
        try {
            const previous = this.db
                .prepare("SELECT claim,document,state FROM veriq_online_attempts WHERE attempt_id=?")
                .get(record.claim.attemptId);
            if (previous) {
                const old = checked(this.root, JSON.parse(String(previous.document)));
                if (
                    Buffer.from(canonicalBytes(old.claim)).toString("utf8") !== previous.claim ||
                    old.state !== previous.state ||
                    previous.claim !== claim ||
                    old.claimRequestId !== record.claimRequestId ||
                    (old.runnerId !== undefined && old.runnerId !== record.runnerId) ||
                    (states.indexOf(record.state) < states.indexOf(String(previous.state)) &&
                        !(record.state === "STOPPED"))
                )
                    throw new Error("WINDOWS_JOURNAL_CONFLICT");
            } else if (record.state !== "ALLOCATED") throw new Error("WINDOWS_JOURNAL_CONFLICT");
            this.db
                .prepare(
                    insertAttempt +
                        " ON CONFLICT(attempt_id) DO UPDATE SET " +
                        "document=excluded.document,state=excluded.state,updated_by=excluded.updated_by",
                )
                .run(record.claim.attemptId, claim, document, record.state, journalActor, journalActor);
            this.directory.validate();
            this.db.exec("COMMIT");
            this.directory.validate();
        } catch (error) {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }

    pendingRequest(): PlatformComponents["schemas"]["ClaimRequest"] | undefined {
        const row = this.db.prepare("SELECT document FROM veriq_claim_requests WHERE key='active'").get();
        if (!row) return;
        const request = JSON.parse(String(row.document));
        if (validateSchema("ClaimRequest", request).length) throw new Error("CLAIM_REQUEST_RECOVERY_REQUIRED");
        return request;
    }

    publishRequest(request: PlatformComponents["schemas"]["ClaimRequest"], legacy = false): void {
        const document = JSON.stringify(request);
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (legacy) {
                const imported = this.db.prepare("SELECT document FROM veriq_claim_requests WHERE key='legacy'").get();
                if (imported && imported.document !== document) throw new Error("CLAIM_REQUEST_ARCHIVE_CONFLICT");
                if (imported) {
                    this.db.exec("COMMIT");
                    return;
                }
                this.db
                    .prepare(
                        "INSERT INTO veriq_claim_requests(key,document,created_by,updated_by) VALUES('legacy',?,?,?)",
                    )
                    .run(document, journalActor, journalActor);
            }
            this.db
                .prepare("INSERT INTO veriq_claim_requests(key,document,created_by,updated_by) VALUES('active',?,?,?)")
                .run(document, journalActor, journalActor);
            this.db.exec("COMMIT");
        } catch (error) {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }

    clearRequest(foreign?: PlatformComponents["schemas"]["ClaimRequest"]): void {
        this.db.exec("BEGIN IMMEDIATE");
        try {
            if (foreign) {
                const saved = this.db
                    .prepare(
                        `INSERT INTO veriq_claim_requests(key,document,created_at,created_by,updated_by)
                        SELECT ?,document,created_at,created_by,? FROM veriq_claim_requests
                        WHERE key='active' AND document=?`,
                    )
                    .run(foreign.clientRequestId, journalActor, JSON.stringify(foreign));
                if (saved.changes !== 1) throw new Error("CLAIM_REQUEST_ARCHIVE_CONFLICT");
            }
            const removed = this.db.prepare("DELETE FROM veriq_claim_requests WHERE key='active'").run();
            if (removed.changes !== 1) throw new Error("CLAIM_REQUEST_RECOVERY_REQUIRED");
            this.db.exec("COMMIT");
        } catch (error) {
            if (this.db.isTransaction) this.db.exec("ROLLBACK");
            throw error;
        }
    }

    /**
     * The old JSON and staging never obtained the new SQLite commit proof, so before recovery any leftover member keeps
     * isolation; it does not import an apparently ALLOCATED old body, delete an unknown member, or treat a missing
     * database
     * as the old process never having been produced.
     */
    async requireNoLegacy(): Promise<void> {
        const legacy = await ProcessRecords.open(join(this.root, "attempts"));
        if (!legacy) return;
        try {
            const { names, interrupted } = await legacy.journalNames(LIMIT);
            if (names.length || interrupted.size) throw new Error("WINDOWS_LEGACY_JOURNAL_RECOVERY_REQUIRED");
        } finally {
            await legacy.close();
        }
    }

    /**
     * The close order completes SQLite's own WAL lifecycle before releasing the non-shared-deletion ancestor handle,
     * and
     * any
     * close exception propagates upward; this does not redo Windows directory fsync or treat file visibility as Job
     * drain
     * proof.
     */
    close(): void {
        try {
            this.db.close();
        } finally {
            this.directory.close();
        }
    }
}
