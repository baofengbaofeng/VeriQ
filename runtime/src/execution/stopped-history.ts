/**
 * Credential migration performs only bounded read-only verification of online history and runs no network
 * reconciliation
 * or process recovery; a non-derived record must satisfy the formal Claim contract and have no process member, a
 * derived
 * record must have the complete persistent identity of the same Attempt and real drain proof, and an orphaned file
 * always
 * blocks migration.
 */
import { requirePresent } from "@veriq/contracts/required";
import { join } from "node:path";
import { validateSchema } from "@veriq/contracts";
import { isPreSpawnState } from "./pre-spawn.ts";
import { ProcessRecords, sameSettledAttempt } from "./records.ts";
import { ProcessSupervisor } from "./processes.ts";
import { matchesControlledClaim } from "./darwin-proof.ts";
import type { WindowsAttemptJournal, WindowsAttemptRecord } from "./windows-journal.ts";

/**
 * An optional receipt is accepted only as a saved client fact with strict structural validation and cannot replace the
 * actual process members and kernel proof below; an old receipt does not backfill scope, a non-derived scope can pair
 * only with allowlisted states, and a controlled declaration not applicable to the platform does not become migration
 * authorization.
 */
function validStop(value: unknown, id: string, state: string): boolean {
    if (value === undefined) return true;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const stop = value as Record<string, unknown>;
    if (
        Object.keys(stop).some(
            (key) => !["attemptId", "processStopped", "processStopScope", "reason", "stoppedAt"].includes(key),
        ) ||
        stop.attemptId !== id ||
        typeof stop.processStopped !== "boolean" ||
        typeof stop.reason !== "string" ||
        !stop.reason ||
        validateSchema("Timestamp", stop.stoppedAt).length
    )
        return false;
    if (stop.processStopScope === undefined) return true;
    if (validateSchema("ProcessStopScope", stop.processStopScope).length) return false;
    const unspawned = isPreSpawnState(state, "ONLINE");
    if (stop.processStopScope === "NO_PROCESS_SPAWNED") return unspawned;
    if (unspawned) return false;
    return stop.processStopScope === "FULL_DESCENDANT_TREE"
        ? ["linux", "win32"].includes(process.platform)
        : process.platform === "darwin";
}

/**
 * While the caller holds profile ownership, check the active and archived Attempts and their process proof together. An
 * orphaned member and an unproven stop still block maintenance.
 */
export async function requireStoppedHistory(root: string): Promise<void> {
    let archived: ProcessRecords | undefined, attempts: ProcessRecords | undefined, records: ProcessRecords | undefined;
    let windowsJournal: WindowsAttemptJournal | undefined;
    try {
        attempts = await ProcessRecords.open(join(root, "attempts"));
        records = await ProcessRecords.open(join(root, "processes"));
        const attemptNames = (await attempts?.names()) ?? [];
        const processNames = new Set((await records?.names()) ?? []);
        const processes = new ProcessSupervisor(join(root, "processes"));
        const requireAttempt = async (id: string, value: unknown): Promise<void> => {
            const record = value as Record<string, unknown>;
            if (
                !record ||
                typeof record !== "object" ||
                Array.isArray(record) ||
                typeof record.state !== "string" ||
                Object.keys(record).some(
                    (key) =>
                        ![
                            "claim",
                            "runnerId",
                            "claimRequestId",
                            "state",
                            "work",
                            "stop",
                            "allocation",
                            "dataCleanup",
                        ].includes(key),
                ) ||
                (record.runnerId !== undefined && validateSchema("Id", record.runnerId).length) ||
                !validStop(record.stop, id, record.state) ||
                validateSchema("ClaimDTO", record.claim).length ||
                (record.claim as { attemptId: string }).attemptId !== id ||
                record.work !== join(root, "work", id) ||
                (record.claimRequestId !== undefined && validateSchema("Id", record.claimRequestId).length)
            )
                throw new Error("INVALID_ATTEMPT_HISTORY");
            if (isPreSpawnState(record.state, "ONLINE")) {
                if (
                    processNames.has(`${id}.process.json`) ||
                    processNames.has(`${id}.drained.json`) ||
                    processNames.has(`${id}.controlled.json`)
                )
                    throw new Error("UNEXPECTED_PROCESS_HISTORY");
            } else {
                if (
                    !["SPAWNING", "RUNNING", "STOPPED"].includes(String(record.state)) ||
                    !processNames.delete(`${id}.process.json`) ||
                    !processNames.delete(`${id}.${process.platform === "darwin" ? "controlled" : "drained"}.json`) ||
                    !(await processes.confirmStopped(id))
                )
                    throw new Error("UNPROVED_PROCESS_HISTORY");
                /**
                 * Darwin online history must continue to bind the server's original fencingToken and cannot let another
                 * legitimate private process proof substitute for this Claim's generation; here only already committed
                 * source records are observed, and no nonce is fabricated or old-generation record modified before
                 * integrating with the business write flow.
                 */
                if (process.platform === "darwin") {
                    const processRecord = await requirePresent(records).read(`${id}.process.json`, 65536);
                    if (!matchesControlledClaim(processRecord, record.claim))
                        throw new Error("UNPROVED_PROCESS_HISTORY");
                }
            }
        };
        if (process.platform === "win32") {
            // A legacy Windows JSON never obtained the new SQLite commit authority, so even if the content claims
            // ALLOCATED or already has a stop receipt, migration guards cannot fabricate trusted history; any legacy,
            // staging, or orphaned process member keeps recovery rejected and is not automatically imported or deleted.
            if (attemptNames.length) throw new Error("WINDOWS_LEGACY_JOURNAL_RECOVERY_REQUIRED");
            const { WindowsAttemptJournal } = await import("./windows-journal.ts");
            windowsJournal = await WindowsAttemptJournal.openExisting(root);
            if (windowsJournal) {
                await windowsJournal.requireNoLegacy();
                const active = new Map<string, WindowsAttemptRecord>();
                for (const record of windowsJournal.records()) {
                    await requireAttempt(record.claim.attemptId, record);
                    active.set(record.claim.attemptId, record);
                }
                for await (const record of WindowsAttemptJournal.archived(root)) {
                    const duplicate = active.get(record.claim.attemptId);
                    if (!duplicate) await requireAttempt(record.claim.attemptId, record);
                    else if (!sameSettledAttempt(duplicate, record)) throw new Error("ATTEMPT_ARCHIVE_CONFLICT");
                }
            }
        } else {
            // Linux and Darwin continue to read-only verify the original JSON and the real process proof of the same
            // Attempt, without migrating to the Windows database, changing old sources, or expanding the stop scope;
            // the
            // public verifier reuses only the original Claim, work path, state, and confirmed drain conditions.
            archived = await ProcessRecords.open(join(root, "settled-attempts"));
            const active = new Set(attemptNames);
            for (const [directory, names] of [
                [attempts, attemptNames],
                [archived, (await archived?.names()) ?? []],
            ] as const) {
                for (const name of names) {
                    if (!/^[a-zA-Z0-9_-]{1,100}\.json$/.test(name)) throw new Error("INVALID_ATTEMPT_HISTORY");
                    const value = (await requirePresent(directory).read(name, 65536)) as WindowsAttemptRecord;
                    if (directory === archived && active.has(name)) {
                        const original = (await requirePresent(attempts).read(name, 65536)) as WindowsAttemptRecord;
                        if (!sameSettledAttempt(original, value)) throw new Error("ATTEMPT_ARCHIVE_CONFLICT");
                    } else await requireAttempt(name.slice(0, -5), value);
                }
            }
        }
        if (processNames.size) throw new Error("ORPHAN_PROCESS_HISTORY");
    } catch {
        throw new Error("VAULT_RUNTIME_RECOVERY_REQUIRED");
    } finally {
        try {
            windowsJournal?.close();
        } finally {
            try {
                await records?.close();
            } finally {
                try {
                    await attempts?.close();
                } finally {
                    await archived?.close();
                }
            }
        }
    }
}
