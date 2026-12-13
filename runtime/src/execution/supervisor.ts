/**
 * This file orchestrates activation, compilation, child derivation, and evidence collection for a Claimed Attempt:
 * after
 * crash recovery it reconciles stops, and when the lease is exhausted it must drain the process tree.
 */

import { requirePresent } from "@veriq/contracts/required";
import { diagnosticFetch } from "../diagnostics/log.ts";
import {
    mkdtemp,
    access,
    mkdir,
    readFile,
    writeFile,
    copyFile,
    readdir,
    rename,
    open,
    lstat,
    unlink,
    type FileHandle,
} from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
    canonicalBytes,
    validateSchema,
    type JobManifestV1,
    type CompletionManifestV1,
    type CompiledAssetBundle,
    type AssetSnapshotV1,
    type ConnectedSourceSnapshotV2,
    type ExecutionSnapshotV1,
    type ConnectedExecutionSnapshotV2,
    type StaticDatasetSelection,
    type EvidenceFileEntryV1,
    type CleanupStatus,
    type PlatformComponents,
} from "@veriq/contracts";
import type { CaseResult } from "@veriq/runner-sdk";
import { RuntimeError } from "../agent/enrollment.ts";
import { leaseDeadline } from "../agent/lease.ts";
import type { AgentClient, Claim } from "../agent/transport.ts";
import { readPending } from "../agent/pending-claim.ts";
import { Heartbeat } from "../agent/heartbeat.ts";
import { isPreSpawnState } from "./pre-spawn.ts";
import { ProcessRecords } from "./records.ts";
import { ProcessSupervisor, type StopReceipt, type OwnedProcess } from "./processes.ts";
import { EventBuffer } from "./events.ts";
import { HttpDatasetTransfers, AttemptBroker, createDarwinBrokerDirectory } from "./broker.ts";
import { requireDarwinSource, type DarwinSourceCapability, type DarwinSourceState } from "./darwin-source.ts";
import { matchesControlledClaim } from "./darwin-proof.ts";
import { WindowsAttemptJournal } from "./windows-journal.ts";
import { allocateScratch, monitorStorage, retireScratch, type DataCleanup } from "./storage.ts";
import { storagePauseReason } from "./storage-admission.ts";
import { loadRelease, sha256 } from "./release.ts";
import { developmentExecutionPaths, containedPath, type ExecutionPaths } from "./paths.ts";
import { browserMode, requireBrowserExecutableMode, type BrowserMode } from "../browser/policy.ts";
import { workerEnvironment } from "./worker-environment.ts";
import { privateDirectory, readBoundedFile } from "../host/private-files.ts";
/**
 * The public interface ClaimedAttempt binds one claim result with the monotonic send and receive times for
 * leaseDeadline
 * conversion and runAttempt.
 */
export interface ClaimedAttempt {
    runnerId?: string;
    claimRequestId?: string;
    claim: Claim;
    requestStarted: number;
    responseReceived: number;
}
/**
 * The public interface LocalEvidence describes a local evidence file entry with the contract FileEntry, evidence kind,
 * and local path; it does not leave the Attempt work directory before upload.
 */
export interface LocalEvidence {
    file: EvidenceFileEntryV1;
    kind: "TRACE" | "DOWNLOAD" | "LOG" | "SOURCE" | "MANIFEST" | "HTML" | "JUNIT" | "SCREENSHOT";
    localPath: string;
}
/**
 * The public interface AttemptResult summarizes an Attempt's completion manifest, stop receipt, and local evidence file
 * list (AttemptResult).
 */
export interface AttemptResult {
    completion?: CompletionManifestV1;
    stop: StopReceipt;
    files: LocalEvidence[];
    dataCleanup?: DataCleanup;
}
/**
 * The public interface SupervisorOptions configures the supervisor root directory, AgentClient, release directory,
 * browser executable, and storage limit.
 */
export interface SupervisorOptions {
    root: string;
    client: AgentClient;
    releaseDirectory: string;
    browserExecutable: string;
    browserMode?: BrowserMode;
    /**
     * Online Runtime reads the actual browser version that passed the sandbox interaction self-check and passes it to
     * the
     * running process only when starting test-type jobs.
     */
    browserVersion?: string;
    storageLimit?: number;
    /**
     * The local trusted caller may set a positive safe-integer lower bound; when unset, each volume keeps five hundred
     * twelve MiB; task content cannot change this admission.
     */
    minimumFreeBytes?: number;
    /**
     * The source-host capability accepts only the current object issued by the factory, and the constructor actually
     * verifies the brand and platform before allowing Darwin business; a task, profile, and renderer JSON have no path
     * to
     * construct this non-serializable capability, and installation readiness is still handled by the standalone release
     * entry.
     */
    darwinSource?: DarwinSourceCapability;
    /**
     * The standalone installation entry provides the verified physical paths of the role and auxiliary modules, and the
     * default applies only to existing source development calls; a business Job cannot override this host setting, and
     * the
     * Runner child process continues to inherit its own fixed Node execPath.
     */
    execution?: ExecutionPaths;
}
type AttemptJournal = import("./windows-journal.ts").WindowsAttemptRecord;
type RecoveredAttempt = StopReceipt & { claimRequestId?: string };
const json = async <T>(path: string): Promise<T> => JSON.parse(await readFile(path, "utf8")) as T;
/**
 * The public class ExecutionSupervisor drives the full lifecycle of a single Attempt, including activation, compilation
 * assembly, process supervision, event reporting, and recovery reconciliation.
 */
export class ExecutionSupervisor {
    readonly processes: ProcessSupervisor;
    private readonly source: DarwinSourceState | undefined;
    private readonly minimumFreeBytes: bigint;
    private completed: AttemptJournal | undefined;
    constructor(private options: SupervisorOptions) {
        browserMode(options.browserMode);
        const minimumFreeBytes = options.minimumFreeBytes === undefined ? 512 * 1024 ** 2 : options.minimumFreeBytes;
        if (!Number.isSafeInteger(minimumFreeBytes) || minimumFreeBytes < 1) {
            throw new Error("INVALID_MINIMUM_FREE_BYTES");
        }
        this.minimumFreeBytes = BigInt(minimumFreeBytes);
        if (options.darwinSource !== undefined) this.source = requireDarwinSource(options.darwinSource);
        this.processes = new ProcessSupervisor(
            join(options.root, "processes"),
            500,
            options.execution?.guardianExecutable,
            options.darwinSource,
        );
    }
    /**
     * Claim admission and formal allocation share the same work parent directory and staging root, observing volume
     * capacity along the actually selected path, avoiding each host entry deriving it separately.
     */
    checkStorageAdmission() {
        return storagePauseReason(
            this.options.root,
            this.workDirectory(),
            this.temporaryDirectory(),
            this.minimumFreeBytes,
        );
    }
    private workDirectory() {
        return join(this.options.root, "work");
    }
    private temporaryDirectory() {
        return this.source?.temporaryDirectory ?? tmpdir();
    }
    private async journal(value: AttemptJournal) {
        /**
         * The online journal accepts only an implementation whose file and parent directory are verifiable for commit,
         * and
         * Darwin holds the real B directory to complete publication while Linux keeps the original proc descriptor
         * path;
         * the original Windows path still lacks a parent-directory durability promise and is rejected, and any flush or
         * close uncertainty blocks derivation without falling back to ordinary string writes.
         */
        if (process.platform === "darwin" && this.source) {
            const parent = this.source.native.openPrivateDirectory(join(this.options.root, "attempts"), true);
            try {
                const bytes = Buffer.from(JSON.stringify(value));
                if (bytes.length > 65536) throw new Error("ATTEMPT_JOURNAL_LIMIT");
                /**
                 * The B internal temporary name is fixed to a UUID, and the same Attempt's startup intent is first
                 * published
                 * under the original A2 name; commit counts only after the final journal and intent retirement are both
                 * confirmed, any uncertain step keeps an identifiable staging or native orphan, and an unknown
                 * publication
                 * is not deleted by an erroneous rollback.
                 */
                const staging = `${value.claim.attemptId}.json.${randomUUID()}`;
                parent.createExclusive(staging).close();
                parent.replace(staging, `.${randomUUID()}.tmp`, bytes, 65536);
                parent.replace(`${value.claim.attemptId}.json`, `.${randomUUID()}.tmp`, bytes, 65536);
                parent.remove(staging, 65536);
            } finally {
                parent.close();
            }
            return;
        }
        /**
         * Windows uses a real private SQLite FULL/WAL commit to carry the Claim and fencing, and the ancestor chain is
         * kept
         * until the database closes; this platform branch does not call directory fsync or change the native Job's
         * all-descendant drain requirement, and a close or commit failure still directly blocks derivation.
         */
        if (process.platform === "win32") {
            const journal = await WindowsAttemptJournal.open(this.options.root);
            try {
                await journal.requireNoLegacy();
                journal.save(value);
            } finally {
                journal.close();
            }
            return;
        }
        if (process.platform !== "linux") throw new Error("ONLINE_JOURNAL_DURABILITY_UNSUPPORTED");
        const directory = join(this.options.root, "attempts");
        await privateDirectory(directory);
        const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const path = join(`/proc/self/fd/${parent.fd}`, `${value.claim.attemptId}.json`);
        const temporary = `${path}.${randomUUID()}`;
        let staged: FileHandle | undefined,
            published = false;
        try {
            const info = await parent.stat();
            if (info.uid !== requirePresent(process.getuid)() || (info.mode & 0o777) !== 0o700)
                throw new Error("UNSAFE_CONFIGURATION");
            staged = await open(temporary, "wx", 0o600);
            await staged.writeFile(JSON.stringify(value));
            await staged.sync();
            await rename(temporary, path);
            published = true;
            /**
             * File flush guarantees only the temporary object's content, while directory flush confirms the atomically
             * published name; any failure propagates upward, and the derivation gate does not open early because memory
             * state has been rewritten or new content is incidentally visible on disk.
             */
            await parent.sync();
        } catch (error) {
            /**
             * It retires only the original temporary inode created this run with wx and not yet published, and old
             * staging
             * and replaced names are kept for explicit recovery; a write, flush, or rename failure cannot leave its own
             * cleanable garbage, nor use cleanup to mask an unknown commit or delete another record.
             */
            if (staged && !published) {
                const owned = await staged.stat();
                const current = await lstat(temporary).catch((missing) => {
                    if ((missing as NodeJS.ErrnoException).code !== "ENOENT") throw missing;
                });
                if (current?.isFile() && current.dev === owned.dev && current.ino === owned.ino) {
                    await unlink(temporary);
                    await parent.sync();
                }
            }
            throw error;
        } finally {
            try {
                await staged?.close();
            } finally {
                await parent.close();
            }
        }
    }
    /**
     * The non-derived decision accepts only a preceding state explicitly committed as complete, and depends neither on
     * a
     * missing in-memory child handle nor on interpreting an error reason; recovery must also exclude startup intents in
     * private native records, so an inconsistency in the old publication window is not treated as capacity-release
     * authorization.
     */
    private async unspawned(record: AttemptJournal, committed: boolean): Promise<StopReceipt | undefined> {
        if (
            !committed ||
            (process.platform !== "linux" && process.platform !== "win32" && !this.source) ||
            !isPreSpawnState(record.state, "ONLINE")
        )
            return;
        /**
         * The old journal publication once lacked a parent-directory flush, so the allowlist alone is insufficient to
         * exclude a residual native startup intent; the existing private record session checks the process and proof
         * members of the same Attempt, and either presence or read uncertainty hands over to a real stop rather than
         * inferring the root process vanished.
         */
        try {
            const records = await ProcessRecords.open(join(this.options.root, "processes"));
            if (records) {
                try {
                    for (const suffix of [
                        "process.json",
                        "drained.json",
                        ...(this.source ? ["controlled.json"] : []),
                    ]) {
                        try {
                            await records.read(`${record.claim.attemptId}.${suffix}`, 65536);
                            return;
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
                        }
                    }
                } finally {
                    await records.close();
                }
            }
        } catch {
            return;
        }
        return {
            attemptId: record.claim.attemptId,
            processStopped: true,
            processStopScope: "NO_PROCESS_SPAWNED",
            reason: "NO_PROCESS_SPAWNED",
            stoppedAt: new Date().toISOString(),
        };
    }
    /**
     * The public method terminateAttempt delegates the stop to the actual platform owner, and the Darwin call chain may
     * pass
     * the absolute deadline of the same process's monotonic clock; online execution clamps the remaining lease at first
     * stop, recovery reading borrows no new business authorization, and an unknown receipt cannot release capacity or
     * be
     * replaced by an ACK.
     */
    terminateAttempt(id: string, reason: string, deadlineMonotonicMs?: number) {
        return this.processes.terminateAttempt(id, reason, deadlineMonotonicMs);
    }
    /**
     * Recovery attempts to terminate the residual process recorded in the journal and returns the original stop receipt
     * after reconciling with the control plane; staging disposition is delivered to local state through an independent
     * notification.
     */
    async recover(onCleanup?: (value: DataCleanup) => void, runnerId?: string): Promise<RecoveredAttempt[]> {
        if (process.platform === "win32") return this.recoverWindows(onCleanup, runnerId);
        const directory = join(this.options.root, "attempts");
        const receipts: RecoveredAttempt[] = [];
        /**
         * The allowlist during recovery is the basis for capacity release and must be read using the actual private
         * record
         * capability, not by following a path link or accepting a wide-permission file; the same read-only session
         * keeps
         * the directory identity, and old history is not tightened or rewritten before verification.
         */
        const records = await ProcessRecords.open(directory);
        if (!records) return receipts;
        try {
            const { names, interrupted } = await records.journalNames();
            const recovered = new Set<string>();
            for (const name of names) {
                if (!name.endsWith(".json")) continue;
                const record = (await records.read(name, 65536)) as AttemptJournal;
                if (name !== record.claim.attemptId + ".json") throw new Error("ATTEMPT_JOURNAL_ID_MISMATCH");
                /**
                 * A temporary object may contain an unsettled SPAWNING, and even if the old formal journal is still in
                 * a
                 * preceding state it cannot take the non-derived fast path; only the affected Attempt is isolated, and
                 * the
                 * other formal journals continue the original kernel stop verification and reconciliation.
                 */
                let stop =
                    (await this.unspawned(record, !interrupted.has(record.claim.attemptId))) ??
                    (await this.terminateAttempt(record.claim.attemptId, "AGENT_RECOVERY"));
                if (
                    process.platform === "darwin" &&
                    stop.processStopped &&
                    stop.processStopScope === "CONTROLLED_WORKER_BROWSER" &&
                    !(await this.controlledClaim(record.claim))
                )
                    stop = {
                        attemptId: record.claim.attemptId,
                        processStopped: false,
                        reason: "CONTROLLED_OWNER_MISMATCH",
                        stoppedAt: new Date().toISOString(),
                    };
                recovered.add(record.claim.attemptId);
                if (
                    interrupted.has(record.claim.attemptId) &&
                    !stop.processStopped &&
                    stop.reason === "UNKNOWN_PROCESS"
                )
                    stop.reason = "JOURNAL_STAGING_UNCONFIRMED";
                receipts.push(
                    await this.recoverRecord(
                        record,
                        stop,
                        runnerId,
                        onCleanup,
                        () => this.journal(record),
                        () => records.archiveAttempt(record),
                        !interrupted.has(record.claim.attemptId),
                    ),
                );
            }
            /**
             * When only a temporary member exists there is no committed Claim or fence usable for network
             * reconciliation,
             * so
             * it still returns an explicit unknown to stop claimLoop from re-claiming; it does not delete the old file,
             * signal from temporary JSON content, or fabricate non-derived success, and reconciliation of other
             * committed
             * Attempts is already complete.
             */
            for (const id of interrupted) {
                if (!recovered.has(id))
                    receipts.push({
                        attemptId: id,
                        processStopped: false,
                        reason: "JOURNAL_STAGING_UNCONFIRMED",
                        stoppedAt: new Date().toISOString(),
                    });
            }
        } finally {
            await records.close();
        }
        return receipts;
    }
    /**
     * Windows recovery obtains fencing only from the original Claim already committed to SQLite, and an old JSON or
     * staging always requires explicit manual recovery; an orphaned process member is not ignored, a persistent
     * preceding
     * state must still have no native startup intent, and an Attempt that truly derived always uses the Job drain
     * proof.
     */
    private async recoverWindows(
        onCleanup?: (value: DataCleanup) => void,
        runnerId?: string,
    ): Promise<RecoveredAttempt[]> {
        const journal = await WindowsAttemptJournal.open(this.options.root);
        const receipts: RecoveredAttempt[] = [];
        let processes: ProcessRecords | undefined;
        try {
            await journal.requireNoLegacy();
            const ids = new Set<string>();
            for (const record of journal.records()) ids.add(record.claim.attemptId);
            processes = await ProcessRecords.open(join(this.options.root, "processes"));
            const processNames = (await processes?.names()) ?? [];
            if (processNames.length) {
                for await (const record of WindowsAttemptJournal.archived(this.options.root))
                    ids.add(record.claim.attemptId);
            }
            for (const name of processNames) {
                const match = /^([a-zA-Z0-9_-]{1,100})\.(?:process|drained)\.json$/.exec(name);
                if (!match || !ids.has(requirePresent(match[1])))
                    throw new Error("WINDOWS_ORPHAN_PROCESS_RECOVERY_REQUIRED");
            }
            for (const record of journal.records()) {
                const stop =
                    (await this.unspawned(record, true)) ??
                    (await this.terminateAttempt(record.claim.attemptId, "AGENT_RECOVERY"));
                receipts.push(
                    await this.recoverRecord(
                        record,
                        stop,
                        runnerId,
                        onCleanup,
                        () => journal.save(record),
                        () => journal.archive(record),
                        true,
                    ),
                );
            }
            return receipts;
        } finally {
            try {
                await processes?.close();
            } finally {
                journal.close();
            }
        }
    }
    private async recoverRecord(
        record: AttemptJournal,
        stop: StopReceipt,
        runnerId: string | undefined,
        onCleanup: ((value: DataCleanup) => void) | undefined,
        save: () => Promise<void> | void,
        archive: () => Promise<void> | void,
        canArchive: boolean,
    ): Promise<RecoveredAttempt> {
        // After rebinding, the local side must still verify the original process has stopped before continuing to
        // claim;
        // the server's original capacity and archive must be settled by the authorized old subject.
        if (record.runnerId !== undefined && validateSchema("Id", record.runnerId).length)
            throw new Error("ATTEMPT_JOURNAL_PRINCIPAL_INVALID");
        if (record.runnerId && runnerId && record.runnerId !== runnerId) return stop;
        if (stop.processStopped && stop.processStopScope !== "NO_PROCESS_SPAWNED") record.state = "STOPPED";
        record.dataCleanup = await retireScratch(this.options.root, this.temporaryDirectory(), record, stop);
        record.stop = stop;
        onCleanup?.(record.dataCleanup);
        try {
            await save();
        } catch (error) {
            if (process.platform === "win32") throw error;
            canArchive = false;
            if (stop.processStopScope === "NO_PROCESS_SPAWNED")
                stop = {
                    attemptId: record.claim.attemptId,
                    processStopped: false,
                    reason: "JOURNAL_COMMIT_UNCONFIRMED",
                    stoppedAt: new Date().toISOString(),
                };
        }
        let acknowledgement: PlatformComponents["schemas"]["ReconcileDTO"];
        try {
            acknowledgement = await this.reconcile(record.claim, stop, "PENDING");
        } catch (error) {
            // The old journal lacks a device identifier, so only when the server explicitly rejects the current subject
            // is
            // the original kept for the old subject, and other errors continue to wait for retry.
            if (
                runnerId &&
                !record.runnerId &&
                error instanceof RuntimeError &&
                error.status === 403 &&
                error.code === "ATTEMPT_FORBIDDEN"
            )
                return stop;
            throw error;
        }
        if (
            canArchive &&
            stop.processStopped &&
            acknowledgement?.capacityReleased === true &&
            acknowledgement.attemptId === record.claim.attemptId
        ) {
            if (runnerId && !record.runnerId) {
                record.runnerId = runnerId;
                await save();
            }
            // Before the pending file is cleared, a restart must still match the original request, so the active
            // journal
            // that matches or failed to be read is kept until later recovery confirms it can be archived.
            if (!record.claimRequestId || !(await this.mayHavePending(record.claimRequestId))) await archive();
        }
        return { ...stop, ...(record.claimRequestId ? { claimRequestId: record.claimRequestId } : {}) };
    }

    private async mayHavePending(id: string) {
        try {
            return (await readPending(this.options.root, true))?.clientRequestId === id;
        } catch {
            return true;
        }
    }

    async archiveCompleted(claim: Claim): Promise<void> {
        const record = this.completed;
        this.completed = undefined;
        if (!record || record.claim !== claim) return;
        if (process.platform === "win32") {
            const journal = await WindowsAttemptJournal.open(this.options.root);
            try {
                await journal.archive(record);
            } finally {
                journal.close();
            }
        } else {
            const records = await ProcessRecords.open(join(this.options.root, "attempts"));
            if (!records) throw new Error("ATTEMPT_JOURNAL_MISSING");
            try {
                await records.archiveAttempt(record);
            } finally {
                await records.close();
            }
        }
    }

    /**
     * Historical stop proof must, besides the internal process and proof pairing, match the original fence and task
     * kind of
     * the currently committed Claim; recovery cannot borrow another generation or another browser plan under the same
     * Attempt name, and read or close uncertainty keeps unknown capacity without rebuilding any live process ownership.
     */
    private async controlledClaim(claim: Claim): Promise<boolean> {
        let records: ProcessRecords | undefined;
        let closeError: unknown;
        let outcome = false;
        try {
            records = await ProcessRecords.open(join(this.options.root, "processes"));
            outcome =
                !!records &&
                matchesControlledClaim(await records.read(`${claim.attemptId}.process.json`, 65536), claim);
        } catch {
            outcome = false;
        } finally {
            try {
                await records?.close();
            } catch (error) {
                closeError = error;
            }
        }
        if (closeError !== undefined) return false;
        return outcome;
    }
    private reconcile(claim: Claim, stop: StopReceipt, cleanupStatus: CleanupStatus) {
        return this.options.client.request<PlatformComponents["schemas"]["ReconcileDTO"]>(
            `/api/v1/runtime/attempts/${claim.attemptId}/reconcile`,
            "POST",
            {
                fencingToken: claim.fencingToken,
                processStopped: stop.processStopped,
                ...(stop.processStopScope !== undefined ? { processStopScope: stop.processStopScope } : {}),
                cleanupStatus,
                stoppedAt: stop.stoppedAt,
            },
        );
    }
    /**
     * The public method runAttempt activates and executes one Claim within the lease budget, with heartbeat, storage
     * monitoring, and fencing throughout; after completion it uploads evidence and submits the CompletionManifest.
     */
    async runAttempt(assignment: ClaimedAttempt, signal: AbortSignal): Promise<AttemptResult> {
        this.completed = undefined;
        const { claim } = assignment;
        leaseDeadline(
            { ...claim, leaseExpiresAt: claim.expiresAt },
            assignment.requestStarted,
            assignment.responseReceived,
        );
        if (process.platform !== "linux" && process.platform !== "win32" && !this.source)
            throw new Error("UNSUPPORTED_PROCESS_PLATFORM");
        const executionPaths = this.options.execution ?? developmentExecutionPaths();
        const workParent = this.workDirectory();
        const work = join(workParent, claim.attemptId);
        const record: AttemptJournal = {
            claim,
            state: "ALLOCATED",
            work,
            ...(assignment.runnerId ? { runnerId: assignment.runnerId } : {}),
            ...(assignment.claimRequestId ? { claimRequestId: assignment.claimRequestId } : {}),
        };
        let journalCommitted = false;
        const commit = async () => {
            /**
             * Each commit first revokes the in-memory persistent decision and does not restore the old allowlist on an
             * exception; in particular, an ACTIVATING or ACTIVATED write error cannot be treated by catch as a
             * persisted
             * non-derived proof, and actual derivation is allowed only after the SPAWNING commit succeeds.
             */
            journalCommitted = false;
            await this.journal(record);
            journalCommitted = true;
        };
        // The first commit first saves the original claim and pending identifier used for recovery; work directory
        // creation
        // and this attempt's staging are allowed only after a successful commit.
        await commit();
        await privateDirectory(workParent);
        await mkdir(work, { mode: 0o700 });
        await privateDirectory(work);
        const brokerDirectory = this.source ? await createDarwinBrokerDirectory() : undefined;
        let tmp: string;
        try {
            tmp = await mkdtemp(join(this.temporaryDirectory(), "veriq-a-"));
            if (this.source) this.source.native.openPrivateDirectory(tmp, false).close();
        } catch (error) {
            await brokerDirectory?.close();
            throw error;
        }
        record.allocation = await allocateScratch(this.options.root, work, tmp);
        try {
            await commit();
        } catch (error) {
            // When writing back the allocation identity fails, the created work directory and staging are kept for
            // recovery
            // reconciliation, avoiding deleting the scene by a path that may already have been replaced.
            await brokerDirectory?.close();
            throw error;
        }
        const client = this.options.client,
            events = new EventBuffer(claim, client),
            controller = new AbortController();
        const cleanupAuthority = new AbortController();
        let declaredCancelCleanup = false,
            startedBusiness = false,
            pageCleanupDeadline: number | undefined;
        let reason: string | undefined,
            child: OwnedProcess | undefined,
            liveTransfers: HttpDatasetTransfers | undefined,
            broker: AttemptBroker | undefined,
            monitor: ReturnType<typeof monitorStorage> | undefined;
        let stop: StopReceipt | undefined, caseResult: CaseResult | undefined, manifest: JobManifestV1 | undefined;
        const files: LocalEvidence[] = [];
        let startIssued = false,
            stopOperation: Promise<StopReceipt> | undefined;
        let privateEndpoint: string | undefined,
            retainPrivateReports = false;
        const pendingDownloads: string[] = [];
        const privacyReporter = join(work, "node_modules/@veriq/runner-sdk/src/endpoint-json-reporter.js");
        let heartbeat!: Heartbeat;
        /**
         * The first stop synchronously saves the single operation, and a call already awaiting start also has a backend
         * registration and must close admission; the Darwin budget here clamps to the remaining lease minus one second,
         * after which catch and normal finish reuse the same promise and do not wait for a business ACK or exit before
         * sending cancellation.
         */
        const stopOnce = (why: string) =>
            (stopOperation ??= this.terminateAttempt(
                claim.attemptId,
                why,
                this.source ? performance.now() + Math.max(0, heartbeat.remaining() - 1000) : undefined,
            ));
        const stopRequest = (why: string) => {
            const authorizedCancel = why === "USER_CANCELLED_WITH_CLEANUP";
            const stopReason = authorizedCancel ? "USER_CANCELLED" : why;
            reason ??= stopReason;
            const available = heartbeat ? heartbeat.remaining() - 4000 : 0;
            if (
                authorizedCancel &&
                startedBusiness &&
                declaredCancelCleanup &&
                reason === "USER_CANCELLED" &&
                !cleanupAuthority.signal.aborted &&
                available > 1000
            ) {
                pageCleanupDeadline ??= performance.now() + Math.min(12000, available);
                controller.abort();
                return;
            }
            cleanupAuthority.abort();
            controller.abort();
            if (this.source && startIssued) void stopOnce(reason).catch(() => {});
        };
        const aborted = () => stopRequest("USER_CANCELLED");
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) aborted();
        heartbeat = new Heartbeat(client, claim, assignment.requestStarted, assignment.responseReceived, stopRequest);
        heartbeat.start();
        let flushTimer: ReturnType<typeof setInterval> | undefined;
        const content = (hash: string) =>
            `/api/v1/runtime/workspaces/${requirePresent(manifest).workspaceId}/attempts/` +
            `${claim.attemptId}/content/${hash}`;
        const write = async (path: string, bytes: Uint8Array) => {
            if (
                path.startsWith("/") ||
                path.split("/").some((p) => !p || p === "." || p === "..") ||
                path.includes("\\")
            )
                throw new Error("UNSAFE_FILE_PATH");
            await mkdir(dirname(join(work, path)), { recursive: true, mode: 0o700 });
            await writeFile(join(work, path), bytes, { mode: 0o600, flag: "wx" });
        };
        let total = 0;
        const download = async (hash: string) => {
            const bytes = await client.download(content(hash), hash, claim, controller.signal);
            total += bytes.length;
            if (total > 128 * 1024 * 1024) throw new Error("CLOSURE_LIMIT");
            return bytes;
        };
        let result: AttemptResult;
        let dataCleanup: DataCleanup | undefined;
        try {
            const raw = await client.download(claim.snapshotUrl, claim.snapshotSha256, claim, controller.signal);
            manifest = JSON.parse(Buffer.from(raw).toString()) as JobManifestV1;
            if (
                validateSchema("JobManifestV1", manifest).length ||
                manifest.jobId !== claim.jobId ||
                manifest.kind !== claim.jobKind
            )
                throw new Error("ASSIGNMENT_MISMATCH");
            const release = await loadRelease(this.options.releaseDirectory, manifest.engineVersion);
            const subject = await download(manifest.snapshotSha256);
            const incoming = JSON.parse(Buffer.from(subject).toString());
            if (incoming.workspaceId !== manifest.workspaceId) throw new Error("WORKSPACE_MISMATCH");
            if (
                manifest.kind === "VALIDATE" &&
                (incoming.schemaVersion === "2.0"
                    ? validateSchema("ConnectedSourceSnapshotV2", incoming).length
                    : validateSchema("AssetSnapshotV1", incoming).length ||
                      incoming.assets.some((asset: { kind: string }) => asset.kind === "DATASET"))
            )
                throw new Error("CONNECTED_SOURCE_REQUIRED");
            let execution: ExecutionSnapshotV1 | ConnectedExecutionSnapshotV2 | undefined,
                bundle: CompiledAssetBundle | undefined;
            if (manifest.kind === "TEST") {
                if (manifest.executionSnapshotSha256 !== manifest.snapshotSha256)
                    throw new Error("EXECUTION_BINDING_MISMATCH");
                execution = incoming as ExecutionSnapshotV1 | ConnectedExecutionSnapshotV2;
                if (
                    (execution.schemaVersion === "2.0"
                        ? validateSchema("ConnectedExecutionSnapshotV2", execution).length
                        : validateSchema("ExecutionSnapshotV1", execution).length ||
                          execution.dataRow ||
                          execution.datasetVersionId ||
                          execution.datasetBindings) ||
                    execution.workspaceId !== manifest.workspaceId ||
                    execution.caseExecutionId !== manifest.caseExecutionId ||
                    execution.caseVersionId !== manifest.caseVersionId
                )
                    throw new Error("EXECUTION_BINDING_MISMATCH");

                const descriptor = await download(manifest.compiledBundleSha256);
                bundle = JSON.parse(Buffer.from(descriptor).toString()) as CompiledAssetBundle;
                if (validateSchema("CompiledAssetBundle", bundle).length) throw new Error("INVALID_COMPILED_BUNDLE");
                const member = bundle.files.find((file) => file.path === "source/asset-snapshot.json");
                if (!member) throw new Error("SOURCE_CONTEXT_REQUIRED");
                const sourceBytes = await download(member.sha256);
                const source = JSON.parse(Buffer.from(sourceBytes).toString());
                if (
                    sourceBytes.length !== member.sizeBytes ||
                    source.workspaceId !== manifest.workspaceId ||
                    source.sourceHash !== execution.assetSourceHash ||
                    bundle.sourceHash !== source.sourceHash ||
                    (execution.schemaVersion === "2.0"
                        ? validateSchema("ConnectedSourceSnapshotV2", source).length
                        : validateSchema("AssetSnapshotV1", source).length ||
                          source.assets.some((asset: { kind: string }) => asset.kind === "DATASET"))
                )
                    throw new Error("CONNECTED_SOURCE_REQUIRED");
                const selectedCaseVersionId = execution.caseVersionId;
                const selected = (source as AssetSnapshotV1 | ConnectedSourceSnapshotV2).assets.find(
                    (asset) => asset.kind === "CASE" && asset.versionId === selectedCaseVersionId,
                );
                declaredCancelCleanup =
                    selected?.kind === "CASE" &&
                    selected.document.lifecycle?.cleanup?.some(({ on }) => on === "CANCELLED") === true;
                await write("source/asset-snapshot.json", sourceBytes);
                await write("execution.json", subject);
                await write("bundle.json", descriptor);
            } else if (manifest.kind === "VALIDATE") await write("source/asset-snapshot.json", subject);
            // The locally generated case file may only come from recompilation of an approved release, and the context
            // and
            // extra files in a remote old bundle are not written directly into the task directory.
            for (const [path, bytes] of Object.entries(release.files)) await write(path, bytes);
            await write("subject.json", subject);
            const frozen = execution ?? JSON.parse(Buffer.from(subject).toString());
            if (frozen.workspaceId !== manifest.workspaceId) throw new Error("WORKSPACE_MISMATCH");
            if (manifest.kind === "CLEANUP") {
                const identity = frozen.environment?.fixtureIdentity;
                if (
                    frozen.namespace !== manifest.namespace ||
                    frozen.fixtureVersionId !== manifest.fixtureVersionId ||
                    !identity ||
                    !frozen.caseExecutionId ||
                    ![1, 2].includes(frozen.attemptNo) ||
                    frozen.secretVersions?.length !== 1 ||
                    frozen.secretVersions[0].secretRef !== identity.secretRef ||
                    frozen.secretVersions[0].versionId !== identity.secretVersionId
                )
                    throw new Error("INVALID_CLEANUP_SUBJECT");
            }
            const datasetProtected = !!(
                execution?.datasetVersionId || Object.keys(execution?.datasetBindings ?? {}).length
            );
            let browserExecutable = this.options.browserExecutable;
            if (manifest.kind === "TEST")
                browserExecutable = await requireBrowserExecutableMode(browserExecutable, this.options.browserMode);
            const environment = workerEnvironment(
                tmp,
                join(work, "provider.mjs"),
                manifest.kind !== "TEST" || browserMode(this.options.browserMode) === "headless",
                process.env,
                { runnerExecutable: executionPaths.runnerExecutable },
            );
            if (manifest.kind === "TEST") {
                try {
                    await access(browserExecutable, constants.X_OK);
                } catch {
                    throw new Error("BROWSER_PREFLIGHT_FAILED");
                }
            }
            const selectedRole = execution?.environment.roles.find((role) => role.roleKey === execution?.roleKey);
            const browserSso = execution?.authAdapters?.some(
                (adapter) =>
                    adapter.versionId === selectedRole?.authAdapterVersionId &&
                    adapter.configuration.kind === "BROWSER_SSO",
            );
            if (browserSso && execution?.browser !== "chromium") throw new Error("SSO_SCOPE_UNAVAILABLE");
            // The login page and redirect address may enter browser evidence before a failure, and when the locked role
            // uses
            // browser authentication, raw artifacts are closed from process start.
            // Only authentication protection must not grant permission to read datasets, and transport authorization
            // still
            // uses the original frozen data binding decision.
            const evidenceProtected = datasetProtected || browserSso === true;
            let loading = false,
                compiled = false;
            let transfer: { bytes: Uint8Array; id: string; next: number } | undefined;
            liveTransfers = new HttpDatasetTransfers(async (selection, signal) => {
                if (
                    !compiled ||
                    manifest?.kind !== "TEST" ||
                    !datasetProtected ||
                    !Object.values(execution?.datasetBindings ?? {}).includes(selection.versionId)
                )
                    throw new Error("DATASET_NOT_ASSIGNED");
                return client.binary(
                    `/api/v1/runtime/attempts/${claim.attemptId}/datasets/http`,
                    claim,
                    signal,
                    undefined,
                    selection,
                );
            }, controller.signal);
            broker = new AttemptBroker(join(brokerDirectory?.path ?? tmp, "control.sock"), async (message) => {
                if (message.type === "compiled" && requirePresent(manifest).kind === "TEST") {
                    compiled = true;
                    return {};
                }
                if (message.type === "httpDataset") return requirePresent(liveTransfers).receive(message);
                if (message.type === "dataset") {
                    if (controller.signal.aborted || frozen.schemaVersion !== "2.0")
                        throw new Error("ATTEMPT_STOPPING");
                    if (message.selection) {
                        if (loading || transfer || validateSchema("StaticDatasetSelection", message.selection).length)
                            throw new Error("INVALID_DATASET_TRANSFER");
                        const selection = message.selection as StaticDatasetSelection;
                        if (
                            (requirePresent(manifest).kind === "VALIDATE") !==
                            (selection.selection === "VALIDATION_SOURCE")
                        )
                            throw new Error("DATASET_NOT_ASSIGNED");
                        if (
                            compiled &&
                            selection.selection === "DATASET" &&
                            !Object.values(execution?.datasetBindings ?? {}).includes(selection.versionId)
                        )
                            throw new Error("DATASET_NOT_ASSIGNED");
                        loading = true;
                        let bytes: Uint8Array;
                        try {
                            bytes = await client.binary(
                                `/api/v1/runtime/attempts/${claim.attemptId}/datasets/static`,
                                claim,
                                controller.signal,
                                undefined,
                                selection,
                            );
                        } finally {
                            loading = false;
                        }
                        if (controller.signal.aborted || !bytes.length || bytes.length > 16 * 1024 * 1024)
                            throw new Error("DATASET_TRANSFER_LIMIT");
                        transfer = { bytes, id: randomUUID(), next: 0 };
                    } else if (!transfer || message.id !== transfer.id || message.offset !== transfer.next)
                        throw new Error("INVALID_DATASET_TRANSFER");
                    const { bytes, id, next } = transfer;
                    const part = Buffer.from(bytes.subarray(next, next + 32768)).toString("base64");
                    transfer.next = Math.min(next + 32768, bytes.length);
                    if (transfer.next === bytes.length) transfer = undefined;
                    return { id, size: bytes.length, offset: next, part };
                }
                if (message.type === "credential") {
                    if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
                    const reference = message.reference as {
                        workspaceId: string;
                        secretRef: string;
                        versionId: string;
                    };
                    if (
                        reference.workspaceId !== requirePresent(manifest).workspaceId ||
                        !frozen.secretVersions?.some(
                            (s: { secretRef: string; versionId: string }) =>
                                s.secretRef === reference.secretRef && s.versionId === reference.versionId,
                        )
                    )
                        throw new Error("SECRET_NOT_FROZEN");
                    // Only when the reference matches the workspace and the frozen credential version is the device
                    // authorization and this attempt's lease proof sent to the control-plane credential interface.
                    // That request forbids redirects, and the device authorization header is not used for business site
                    // requests.
                    return this.resolveCredential(claim, reference, controller.signal);
                }
                if (message.type === "status")
                    return {
                        cancelled: controller.signal.aborted,
                        cleanupAllowed:
                            !cleanupAuthority.signal.aborted &&
                            (pageCleanupDeadline === undefined || performance.now() < pageCleanupDeadline - 1000) &&
                            heartbeat.remaining() > 1000,
                    };
                if (message.type === "event") {
                    const event = message.event as Parameters<EventBuffer["sdk"]>[0];
                    await events.sdk(event);
                    if (event.type === "CASE_FINISHED") caseResult = event.result;
                    return {};
                }
                if (message.type === "restricted") {
                    const evidence = message.evidence as {
                        kind: "DOWNLOAD";
                        path: string;
                        sensitivity: "CREDENTIAL_RESTRICTED";
                    };
                    if (
                        evidenceProtected ||
                        evidence.kind !== "DOWNLOAD" ||
                        evidence.sensitivity !== "CREDENTIAL_RESTRICTED" ||
                        !containedPath(this.source ? join(work, "downloads") : tmp, resolve(evidence.path))
                    )
                        throw new Error("UNSAFE_EVIDENCE");
                    if (this.source) {
                        pendingDownloads.push(evidence.path);
                        return {};
                    }
                    const bytes = await readFile(evidence.path);
                    const name = `download-${files.length}.bin`;
                    await writeFile(join(work, name), bytes, { mode: 0o600, flag: "wx" });
                    files.push({
                        kind: "DOWNLOAD",
                        localPath: join(work, name),
                        file: {
                            path: name,
                            sha256: sha256(bytes),
                            sizeBytes: bytes.length,
                            sensitivity: "CREDENTIAL_RESTRICTED",
                        },
                    });
                    return {};
                }
                throw new Error("INVALID_IPC_OPERATION");
            });
            await broker.open();
            const invocation = {
                online: true,
                datasetProtected: evidenceProtected,
                kind: manifest.kind,
                work,
                tmp,
                socket: broker.path,
                nonce: broker.nonce,
                downloads: join(this.source ? work : tmp, "downloads"),
                downloadLimit: 16 * 1024 * 1024,
                npmCli: executionPaths.npmCli,
                tsx: executionPaths.tsx,
            };
            await mkdir(invocation.downloads, { mode: 0o700 });
            if (!this.source) await write("invocation.json", canonicalBytes(invocation));
            await write("release.json", canonicalBytes(release.entry));
            for (const file of ["provider.mjs", "compile-entry.mjs"])
                await copyFile(
                    file === "provider.mjs" ? executionPaths.providerEntry : executionPaths.compileEntry,
                    join(work, file),
                );
            let playwrightConfig: Record<string, unknown> | undefined;
            if (bundle && execution) {
                const entry = bundle.entrypoints.find((e) => e.caseVersionId === execution.caseVersionId);
                if (!entry) throw new Error("MISSING_CASE_ENTRYPOINT");
                const config = {
                    testDir: "./cases",
                    testMatch: entry.path.split("/").pop(),
                    workers: 1,
                    retries: 0,
                    reporter: evidenceProtected
                        ? [["null"]]
                        : [
                              ["json", { outputFile: join(tmp, "playwright.json") }],
                              ["junit", { outputFile: join(tmp, "junit.xml") }],
                              ["html", { outputFolder: join(tmp, "html"), open: "never" }],
                          ],
                    outputDir: join(tmp, "test-results"),
                    use: {
                        browserName: execution.browser,
                        headless: browserMode(this.options.browserMode) === "headless",
                        locale: execution.environment.locale,
                        timezoneId: execution.environment.timezone,
                        serviceWorkers: "block",
                        trace: evidenceProtected ? "off" : "on",
                        acceptDownloads: !evidenceProtected,
                        launchOptions: {
                            executablePath: browserExecutable,
                            chromiumSandbox: true,
                            downloadsPath: invocation.downloads,
                        },
                    },
                };
                playwrightConfig = config;
                if (!this.source)
                    await write("playwright.config.mjs", Buffer.from(`export default ${JSON.stringify(config)};`));
            }
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            record.state = "ACTIVATING";
            await commit();
            await client.request(
                `/api/v1/runtime/attempts/${claim.attemptId}/activate`,
                "POST",
                { leaseToken: claim.leaseToken, fencingToken: claim.fencingToken },
                controller.signal,
            );
            record.state = "ACTIVATED";
            await commit();
            heartbeat.activated();
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            events.append({
                type: "ATTEMPT_STARTED",
                payload: {
                    engineVersion: manifest.engineVersion,
                    ...(manifest.kind === "TEST" && this.options.browserVersion
                        ? { browserVersion: this.options.browserVersion }
                        : {}),
                    sourceHash:
                        manifest.kind === "VALIDATE"
                            ? manifest.sourceHash
                            : (execution?.assetSourceHash ?? manifest.snapshotSha256),
                },
            });
            flushTimer = setInterval(() => void events.flush().catch(() => stopRequest("EVENT_UPLOAD_FAILED")), 250);
            monitor = monitorStorage(tmp, this.options.storageLimit ?? 64 * 1024 * 1024, async (why) => {
                stopRequest(why);
                if (startIssued) await stopOnce(why);
            });
            record.state = "SPAWNING";
            await commit();
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            startIssued = true;
            const starting = this.processes.start(
                claim.attemptId,
                {
                    executable: executionPaths.runnerExecutable,
                    args: [executionPaths.workerEntry, join(work, "invocation.json")],
                    cwd: work,
                    env: {
                        ...environment,
                        ...(evidenceProtected ? { VERIQ_DATASET_PROTECTED: "1", PLAYWRIGHT_NO_COPY_PROMPT: "1" } : {}),
                    },
                },
                this.source
                    ? {
                          kind: manifest.kind,
                          headless: browserMode(this.options.browserMode) === "headless",
                          ownerGeneration: claim.fencingToken,
                          downloadsPath: invocation.downloads,
                          ...(evidenceProtected ? { protectedTemporaryName: basename(tmp) } : {}),
                          prepare: (context) => {
                              if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
                              context.publish(
                                  "invocation.json",
                                  Buffer.from(
                                      canonicalBytes({
                                          ...invocation,
                                          controlled: context.controlled,
                                      }),
                                  ),
                              );
                              if (playwrightConfig) {
                                  if (!context.wsEndpoint) throw new Error("DARWIN_BROWSER_ENDPOINT_REQUIRED");
                                  privateEndpoint = context.wsEndpoint;
                                  const use = {
                                      ...(playwrightConfig.use as Record<string, unknown>),
                                      connectOptions: { wsEndpoint: context.wsEndpoint },
                                  };
                                  delete (use as Record<string, unknown>).launchOptions;
                                  context.publish(
                                      "playwright.config.mjs",
                                      Buffer.from(
                                          `export default ${JSON.stringify({
                                              ...playwrightConfig,
                                              reporter: evidenceProtected
                                                  ? playwrightConfig.reporter
                                                  : [
                                                        ...(playwrightConfig.reporter as unknown[]),
                                                        [
                                                            privacyReporter,
                                                            {
                                                                outputFile: join(tmp, "playwright.json"),
                                                            },
                                                        ],
                                                    ],
                                              use,
                                          })};`,
                                      ),
                                  );
                              }
                          },
                      }
                    : undefined,
            );
            if (controller.signal.aborted && this.source) void stopOnce(reason ?? "ATTEMPT_STOPPING").catch(() => {});
            child = await starting;
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            record.state = "RUNNING";
            await commit();
            if (controller.signal.aborted) throw new Error("ATTEMPT_STOPPING");
            startedBusiness = true;
            child.send({ type: "START" });
            const cancelled = new Promise<void>((resolve) => {
                if (controller.signal.aborted) resolve();
                else controller.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            await Promise.race([child.exited, cancelled]);
            if (controller.signal.aborted && pageCleanupDeadline !== undefined) {
                const authorityRevoked = new Promise<void>((resolve) => {
                    if (cleanupAuthority.signal.aborted) resolve();
                    else cleanupAuthority.signal.addEventListener("abort", () => resolve(), { once: true });
                });
                await Promise.race([
                    child.exited,
                    authorityRevoked,
                    delay(Math.max(0, pageCleanupDeadline - performance.now()), undefined, { ref: false }),
                ]);
            } else if (controller.signal.aborted && !this.source)
                await Promise.race([
                    child.exited,
                    delay(Math.max(0, Math.min(30000, heartbeat.remaining() - 1000)), undefined, {
                        ref: false,
                    }),
                ]);
            stop = await stopOnce(reason ?? "COMPLETED");
            if (!stop.processStopped) throw new Error("PROCESS_STOP_UNCONFIRMED");
            record.state = "STOPPED";
            record.stop = stop;
            await commit();
            monitor.close();
            /**
             * The source browser endpoint is kept only in this host closure; after the real CLI and stop proof
             * complete,
             * the
             * final JSON is independently re-verified first from the frozen SDK's pure-standard-library module, and
             * only
             * then are evidence download reads, attachment copies, hashes, metadata, or completion submission allowed,
             * with
             * any unknown state keeping the private raw report and failing closed.
             */
            if (this.source && manifest.kind === "TEST" && !evidenceProtected) {
                if (
                    controller.signal.aborted &&
                    (pageCleanupDeadline === undefined || cleanupAuthority.signal.aborted || !caseResult)
                )
                    throw new Error(reason ?? "ATTEMPT_STOPPING");
                try {
                    this.source.native.openPrivateDirectory(tmp, false).close();
                    if (!privateEndpoint) throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                    const gate = (await import(pathToFileURL(privacyReporter).href)) as {
                        verifyEndpointJsonFile?: (path: string, endpoints: readonly string[]) => Promise<void>;
                    };
                    if (typeof gate.verifyEndpointJsonFile !== "function")
                        throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                    await gate.verifyEndpointJsonFile(join(tmp, "playwright.json"), [privateEndpoint]);
                    this.source.native.openPrivateDirectory(tmp, false).close();
                } catch {
                    retainPrivateReports = true;
                    throw new Error("REPORT_PRIVACY_UNCONFIRMED");
                }
                for (const path of pendingDownloads) {
                    const bytes = await readBoundedFile(path, 16 * 1024 * 1024),
                        name = `download-${files.length}.bin`;
                    await writeFile(join(work, name), bytes, { mode: 0o600, flag: "wx" });
                    files.push({
                        kind: "DOWNLOAD",
                        localPath: join(work, name),
                        file: {
                            path: name,
                            sha256: sha256(bytes),
                            sizeBytes: bytes.length,
                            sensitivity: "CREDENTIAL_RESTRICTED",
                        },
                    });
                }
            }
            const workerResult = await json<{
                kind: string;
                businessOutcome: "PASSED" | "ERROR";
                cleanupStatus: CleanupStatus;
                failureCode?: string;
                diagnostics?: {
                    code: string;
                    path: string;
                    pathStatus: "EXACT" | "REDACTED";
                    message: string;
                }[];
            }>(join(work, "worker-result.json"));
            const cleanupStatus =
                manifest.kind === "TEST" ? (caseResult?.cleanupStatus ?? "PENDING") : workerResult.cleanupStatus;
            if (manifest.kind === "TEST" && !caseResult) throw new Error("MISSING_CASE_RESULT");
            if (manifest.kind !== "TEST") {
                events.append({ type: "CLEANUP_RESULT", payload: { cleanupStatus } });
                events.append({
                    type: "ATTEMPT_FINISHED",
                    payload: { outcome: workerResult.businessOutcome, cleanupStatus },
                });
            }
            const add = async (
                path: string,
                kind: LocalEvidence["kind"],
                name = path,
                sensitivity: EvidenceFileEntryV1["sensitivity"] = "REDACTED",
            ) => {
                const bytes = await readFile(join(work, path));
                files.push({
                    kind,
                    localPath: join(work, path),
                    file: {
                        path: name,
                        sha256: sha256(bytes),
                        sizeBytes: bytes.length,
                        sensitivity,
                    },
                });
            };
            if (manifest.kind === "TEST" && !evidenceProtected) {
                for (const [relative, name, kind] of [
                    ["junit.xml", "junit.xml", "JUNIT"],
                    ["html/index.html", "report.html", "HTML"],
                    ["screenshot.png", "screenshot.png", "SCREENSHOT"],
                ] as const) {
                    try {
                        await copyFile(join(tmp, relative), join(work, name));
                    } catch (error) {
                        // Cancellation may close the page before an optional screenshot is written, so only the
                        // missing-file
                        // error when copying a screenshot is ignored, and other copy errors are reported. The required
                        // Trace is settled by the subsequent evidence check.
                        if (kind === "SCREENSHOT" && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
                        throw error;
                    }
                    await add(name, kind, name, "CREDENTIAL_RESTRICTED");
                }
                const traces: string[] = [];
                const visit = async (path: string): Promise<void> => {
                    for (const entry of await readdir(path, { withFileTypes: true })) {
                        const full = join(path, entry.name);
                        if (entry.isDirectory()) await visit(full);
                        else if (entry.name === "trace.zip") traces.push(full);
                    }
                };
                await visit(tmp);
                for (const path of traces) {
                    const name = `trace-${files.length}.zip`;
                    await copyFile(path, join(work, name));
                    await add(name, "TRACE", name, "CREDENTIAL_RESTRICTED");
                }
            }
            if (manifest.kind === "VALIDATE") {
                const output =
                    workerResult.businessOutcome === "PASSED"
                        ? await json<CompiledAssetBundle>(join(work, "bundle.json"))
                        : undefined;
                for (const file of output?.files ?? release.entry.files) await add(file.path, "SOURCE");
                if (output) {
                    if (!files.some((f) => f.file.path === "engine/compiler.tgz"))
                        await add("engine/compiler.tgz", "SOURCE");
                    await add("bundle.json", "MANIFEST");
                } else await add("compiler.log", "LOG");
            }
            for (const file of files) {
                const artifactId = await this.upload(claim, file);
                events.append({
                    type: "ARTIFACT_CREATED",
                    payload: { artifactId, file: file.file, kind: file.kind },
                });
            }
            dataCleanup = await retireScratch(this.options.root, this.temporaryDirectory(), record, stop);
            if (dataCleanup === "STOP_UNCONFIRMED") throw new Error("TASK_DATA_CLEANUP_UNCONFIRMED");
            const evidence = files.map((f) => f.file),
                requiredEvidence = files.filter((f) => ["TRACE", "LOG"].includes(f.kind)).map((f) => f.file.sha256);
            const common = {
                schemaVersion: "1.0" as const,
                attemptId: claim.attemptId,
                jobManifestSha256: claim.snapshotSha256,
                cleanupStatus,
                evidence,
                requiredEvidence,
                processStopped: true as const,
                ...(stop.processStopScope !== undefined ? { processStopScope: stop.processStopScope } : {}),
            };
            let completion: CompletionManifestV1;
            if (manifest.kind === "TEST")
                completion = {
                    ...common,
                    kind: "TEST",
                    retrySafety: requirePresent(caseResult).retrySafety ?? "UNKNOWN",
                    businessOutcome: requirePresent(caseResult).businessOutcome,
                    caseVersionId: manifest.caseVersionId,
                    expectedPlansSha256: sha256(await readFile(join(work, "metadata/expected-plans.json"))),
                };
            else if (manifest.kind === "CLEANUP")
                completion = {
                    ...common,
                    kind: "CLEANUP",
                    businessOutcome: workerResult.businessOutcome,
                    fixtureVersionId: manifest.fixtureVersionId,
                    namespace: manifest.namespace,
                };
            else if (workerResult.businessOutcome === "PASSED")
                completion = {
                    ...common,
                    kind: "VALIDATE",
                    businessOutcome: "PASSED",
                    compiledBundleSha256: sha256(await readFile(join(work, "bundle.json"))),
                    engineInventorySha256: release.inventoryHash,
                };
            else
                completion = {
                    ...common,
                    kind: "VALIDATE",
                    businessOutcome: "ERROR",
                    engineInventorySha256: release.inventoryHash,
                    failureCode: workerResult.failureCode ?? "COMPILATION_FAILED",
                    ...(workerResult.diagnostics ? { diagnostics: workerResult.diagnostics } : {}),
                    evidence: evidence as [EvidenceFileEntryV1, ...EvidenceFileEntryV1[]],
                    requiredEvidence: requiredEvidence as [string, ...string[]],
                };
            if (validateSchema("CompletionManifestV1", completion).length) throw new Error("INVALID_COMPLETION");
            const completionBytes = canonicalBytes(completion);
            await writeFile(join(work, "completion.json"), completionBytes, { mode: 0o600 });
            await this.upload(claim, {
                kind: "MANIFEST",
                localPath: join(work, "completion.json"),
                file: {
                    path: "completion.json",
                    sha256: sha256(completionBytes),
                    sizeBytes: completionBytes.length,
                    sensitivity: "REDACTED",
                },
            });
            await events.flush();
            const receipt = await client.request<PlatformComponents["schemas"]["FinishDTO"]>(
                `/api/v1/runtime/attempts/${claim.attemptId}/finish`,
                "POST",
                {
                    leaseToken: claim.leaseToken,
                    fencingToken: claim.fencingToken,
                    kind: manifest.kind,
                    outcome:
                        manifest.kind === "TEST" ? requirePresent(caseResult).outcome : workerResult.businessOutcome,
                    manifestSha256: sha256(completionBytes),
                    lastSequence: events.lastSequence,
                    cleanupStatus,
                },
            );
            if (
                receipt?.accepted === true &&
                receipt.attemptId === claim.attemptId &&
                receipt.manifestSha256 === sha256(completionBytes)
            )
                this.completed = record;
            result = { completion, stop, files };
        } catch (error) {
            const failure =
                error instanceof RuntimeError
                    ? error.code
                    : error instanceof Error && /^[A-Z][A-Z_]{1,79}$/.test(error.message)
                      ? error.message
                      : "EXECUTION_ERROR";
            if (stop) stop.reason = failure;
            reason ??= failure;
            stop ??= stopOperation
                ? await stopOperation
                : ((!startIssued ? await this.unspawned(record, journalCommitted) : undefined) ??
                  (await stopOnce(reason ?? "EXECUTION_ERROR")));
            if (stop.processStopScope === "NO_PROCESS_SPAWNED") stop.reason = failure;
            record.stop = stop;
            try {
                await commit();
            } catch {
                /**
                 * Normal process stop is still supported by an independent kernel proof, but a non-derived conclusion
                 * cannot
                 * continue releasing capacity across a current journal commit failure; the failed return value is kept
                 * and
                 * the possibly old-generation content on disk is not overwritten, for the next explicit recovery to
                 * re-verify.
                 */
                if (stop.processStopScope === "NO_PROCESS_SPAWNED")
                    stop = {
                        attemptId: claim.attemptId,
                        processStopped: false,
                        reason: "JOURNAL_COMMIT_UNCONFIRMED",
                        stoppedAt: new Date().toISOString(),
                    };
            }
            await this.reconcile(claim, stop, caseResult?.cleanupStatus ?? (child ? "PENDING" : "NOT_REQUIRED")).catch(
                () => {},
            );
            result = { stop, files };
        } finally {
            heartbeat.close();
            clearInterval(flushTimer);
            monitor?.close();
            signal.removeEventListener("abort", aborted);
            try {
                liveTransfers?.close();
                await broker?.close();
            } finally {
                await brokerDirectory?.close();
            }
            if (stop) {
                dataCleanup ??= retainPrivateReports
                    ? "REPORT_RETAINED"
                    : await retireScratch(this.options.root, this.temporaryDirectory(), record, stop);
                // Local disposition is recorded only after the previous necessary commit is confirmed, avoiding
                // finishing
                // that publishes an unconfirmed stop state together with optional fields.
                if (journalCommitted) {
                    record.dataCleanup = dataCleanup;
                    try {
                        await this.journal(record);
                    } catch {
                        this.completed = undefined;
                        // When the optional backfill fails, the local prompt still uses the computed retention state,
                        // and
                        // the business completion or failure result has already been settled by its own path.
                    }
                }
            }
        }
        return { ...result, ...(dataCleanup ? { dataCleanup } : {}) };
    }
    private async resolveCredential(
        claim: Claim,
        reference: {
            secretRef: string;
            versionId: string;
        },
        signal: AbortSignal,
    ) {
        return this.options.client.session.withCredential(async (config) => {
            const response = await diagnosticFetch(
                fetch,
                "runtime.credential_resolve",
                `${config.server}/api/v1/runtime/attempts/${claim.attemptId}/credentials/resolve`,
                {
                    method: "POST",
                    redirect: "error",
                    credentials: "omit",
                    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
                    headers: {
                        Authorization: `Bearer ${config.deviceToken}`,
                        "Content-Type": "application/json",
                        "X-VeriQ-Lease-Token": claim.leaseToken,
                        "X-VeriQ-Fencing-Token": String(claim.fencingToken),
                    },
                    body: JSON.stringify({
                        secretRef: reference.secretRef,
                        versionId: reference.versionId,
                    }),
                },
            );
            if (!response.ok) throw new Error("CREDENTIAL_RESOLUTION_FAILED");
            const reader = requirePresent(response.body).getReader();
            let size = 0;
            const chunks: Uint8Array[] = [];
            while (true) {
                const item = await reader.read();
                if (item.done) break;
                size += item.value.length;
                if (size > 65536) {
                    await reader.cancel();
                    throw new Error("CREDENTIAL_RESPONSE_LIMIT");
                }
                chunks.push(item.value);
            }
            return JSON.parse(Buffer.concat(chunks).toString()).data.value;
        });
    }
    private async upload(claim: Claim, evidence: LocalEvidence): Promise<string> {
        const bytes = await readFile(evidence.localPath);
        if (bytes.length > 32 * 1024 * 1024 || sha256(bytes) !== evidence.file.sha256)
            throw new Error("EVIDENCE_CHANGED");
        const reply = await this.options.client.request<{
            artifactId: string;
            uploadUrl: string;
        }>(`/api/v1/runtime/attempts/${claim.attemptId}/artifact-uploads`, "POST", {
            leaseToken: claim.leaseToken,
            fencingToken: claim.fencingToken,
            kind: evidence.kind,
            filename: evidence.file.path,
            contentType: "application/octet-stream",
            sha256: evidence.file.sha256,
            sizeBytes: bytes.length,
            sensitivity: evidence.file.sensitivity,
        });
        for (let offset = 0; offset < Math.max(1, bytes.length); offset += 1024 * 1024)
            await this.options.client.binary(
                `${reply.uploadUrl}?offset=${offset}`,
                claim,
                AbortSignal.timeout(15000),
                bytes.subarray(offset, offset + 1024 * 1024),
            );
        return reply.artifactId;
    }
}
