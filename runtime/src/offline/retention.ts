/**
 * Local retention maintenance reuses desktop profile ownership, the online Agent cooperation lock, and the offline
 * SQLite write lock; only objects that have been uploaded, are known stopped, and exceed the trusted local observation
 * period can be retired; cleanup keeps the minimal idempotent tombstone and stop facts, does not scan arbitrary disk
 * directories, guess old mtimes, or delete the engine or credentials.
 */
import { requirePresent } from "@veriq/contracts/required";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import lockfile from "proper-lockfile";
import { validateSchema, type OfflineResultV1 } from "@veriq/contracts";
import { acquireDesktopProfileOwner, ownsDesktopProfile, type DesktopProfileOwner } from "../credentials/ownership.ts";
import { VaultFiles } from "../credentials/files.ts";
import { requireStoppedHistory } from "../execution/stopped-history.ts";
import { ProcessRecords } from "../execution/records.ts";
import { ProcessSupervisor } from "../execution/processes.ts";
import { LocalStore } from "./store.ts";
import { readPrivate, updatePrivate, readBoundedFile } from "../host/private-files.ts";
import { reverifyInstalled, safePath } from "./verify.ts";
import { TrustStore } from "./trust.ts";
import { retireEvidence, retireInventory, type RetentionFile } from "./offline-retention-files.ts";

/**
 * Maintenance parameters allow only a workspace, bounded days, and batch quotas, and do not accept arbitrary paths or
 * renderer file capability; the desktop may reuse the opaque ownership object actually held by the current process, the
 * CLI acquires an independent real lock by default, and a forged or cross-profile capability is rejected directly.
 */
export interface LocalRetentionOptions {
    workspaceId: string;
    metadataDays?: number;
    bundleDays?: number;
    rawSuccessDays?: number;
    rawFailureDays?: number;
    batchSize?: number;
    desktopOwner?: DesktopProfileOwner;
}
/**
 * The result exposes only bounded counts and whether more batches remain, and contains no paths, credentials, or
 * unbounded error array; retained counts candidates not yet expired, lacking a trusted age, with unknown stop, or with
 * uncertain file verification, and cannot be interpreted as all caches having been deleted.
 */
export interface LocalRetentionResult {
    examinedRuns: number;
    rawRetiredRuns: number;
    metadataRetiredRuns: number;
    bundlesRetired: number;
    retained: number;
    hasMore: boolean;
}
type CachedBundle = {
    id: string;
    workspaceId: string;
    engineVersion: string;
    createdAt: string;
    debug: boolean;
};
const DAY = 86400000,
    MAX_FILES = 4098,
    MAX_BYTES = 128 * 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Input bounds accept only one to three thousand six hundred fifty days and one to one hundred items, preventing a
 * mistaken zero, negative number, NaN, or infinity from triggering mass deletion; the defaults come from the initial
 * retention policy, and the real age is always computed from the SQLite actual first-observation and access times.
 */
function budget(value: number | undefined, fallback: number, maximum: number): number {
    const selected = value ?? fallback;
    if (!Number.isSafeInteger(selected) || selected < 1 || selected > maximum)
        throw new Error("LOCAL_RETENTION_POLICY_INVALID");
    return selected;
}

/**
 * Offline process history must pair item by item with the local raw stop receipts, and any orphaned or unknown process
 * member blocks the whole maintenance window; the existing native confirmer reads only real stop proof and sends no
 * signal, Windows/Linux still require all descendants to drain, and Darwin keeps the controlled scope.
 */
async function requireOfflineStopped(root: string, store: LocalStore): Promise<void> {
    const records = await ProcessRecords.open(join(root, "processes"));
    if (!records) return;
    try {
        const names = await records.names(8192),
            ids = new Set<string>();
        for (const name of names) {
            const match = /^([a-zA-Z0-9_-]{1,100})\.(?:process|drained|controlled)\.json$/.exec(name);
            if (!match) throw new Error("LOCAL_RETENTION_UNKNOWN_PROCESS");
            ids.add(requirePresent(match[1]));
        }
        const processes = new ProcessSupervisor(join(root, "processes"));
        for (const id of ids) {
            if (!store.knownStoppedAttempt(id) || !(await processes.confirmStopped(id)))
                throw new Error("LOCAL_RETENTION_UNKNOWN_PROCESS");
        }
    } finally {
        await records.close();
    }
}

/**
 * The cache index is only a restricted host directory allowlist, not age or signature proof, so its bounded structure
 * is strictly validated first and then processed by the selected workspace; the real bundle signature and inventory are
 * still checked by reverifyInstalled, and an unknown old index, extra field, or over-quota member keeps failing instead
 * of rebuilding an empty directory list.
 */
async function catalog(profile: string): Promise<CachedBundle[]> {
    let value: unknown;
    try {
        value = await readPrivate<unknown>(profile, "desktop-bundles.json");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
    if (!Array.isArray(value) || value.length > 1000) throw new Error("LOCAL_RETENTION_CATALOG_INVALID");
    const ids = new Set<string>();
    for (const item of value as CachedBundle[]) {
        if (
            !item ||
            typeof item !== "object" ||
            Object.keys(item).some(
                (key) => !["id", "workspaceId", "engineVersion", "createdAt", "debug"].includes(key),
            ) ||
            validateSchema("Id", item.id).length ||
            validateSchema("Id", item.workspaceId).length ||
            ids.has(item.id) ||
            typeof item.engineVersion !== "string" ||
            item.engineVersion.length > 80 ||
            validateSchema("Timestamp", item.createdAt).length ||
            typeof item.debug !== "boolean"
        )
            throw new Error("LOCAL_RETENTION_CATALOG_INVALID");
        ids.add(item.id);
    }
    return value as CachedBundle[];
}

/**
 * The retirement intent contains the complete verified bounded inventory; a restart accepts only the definite
 * retirement name of the same Bundle UUID and re-verifies the digest of each actual file; a manifest after partial
 * deletion allows true absence, an unrecognized JSON or other path keeps rejecting, and an unknown temporary directory
 * is not treated as its own cleanup target.
 */
function inventory(value: string, bundleId: string): RetentionFile[] {
    const parsed = JSON.parse(value) as { bundleId: string; files: RetentionFile[] };
    if (
        parsed.bundleId !== bundleId ||
        !Array.isArray(parsed.files) ||
        parsed.files.length > MAX_FILES ||
        parsed.files.some(
            (file) =>
                !file ||
                !safePath(file.path) ||
                file.path.split("/").length > 16 ||
                !Number.isSafeInteger(file.sizeBytes) ||
                file.sizeBytes < 0 ||
                file.sizeBytes > 32 * 1024 * 1024 ||
                !/^[0-9a-f]{64}$/.test(file.sha256),
        )
    )
        throw new Error("LOCAL_RETENTION_INTENT_INVALID");
    return parsed.files;
}

/**
 * A maintenance window first seals the real desktop and online owner, then continuously holds a SQLite idle
 * transaction, and only the intent commit before cache isolation needs to briefly reopen the same write lock; if a new
 * offline occupation is found after re-locking, stop immediately before any file deletion, and a read-only idle query
 * cannot be treated as long-term execution permission.
 */
export async function pruneLocalProfile(
    profileRoot: string,
    options: LocalRetentionOptions,
): Promise<LocalRetentionResult> {
    const profile = resolve(profileRoot),
        workspace = options.workspaceId;
    if (validateSchema("Id", workspace).length) throw new Error("LOCAL_RETENTION_WORKSPACE_INVALID");
    const policy = {
        metadata: budget(options.metadataDays, 90, 3650),
        bundle: budget(options.bundleDays, 14, 3650),
        success: budget(options.rawSuccessDays, 14, 3650),
        failure: budget(options.rawFailureDays, 30, 3650),
        batch: budget(options.batchSize, 50, 100),
    };
    const result: LocalRetentionResult = {
        examinedRuns: 0,
        rawRetiredRuns: 0,
        metadataRetiredRuns: 0,
        bundlesRetired: 0,
        retained: 0,
        hasMore: false,
    };
    let desktopRelease: (() => Promise<void>) | undefined, onlineRelease: (() => Promise<void>) | undefined;
    let owner: VaultFiles | undefined, store: LocalStore | undefined, end: ((commit: boolean) => void) | undefined;
    let usedFiles = 0,
        usedBytes = 0;
    const fits = (files: RetentionFile[]) =>
        usedFiles + files.length <= MAX_FILES &&
        usedBytes + files.reduce((sum, file) => sum + file.sizeBytes, 0) <= MAX_BYTES;
    const charge = (files: RetentionFile[]) => {
        usedFiles += files.length;
        usedBytes += files.reduce((sum, file) => sum + file.sizeBytes, 0);
    };
    try {
        if (options.desktopOwner) {
            if (!ownsDesktopProfile(options.desktopOwner, profile)) throw new Error("LOCAL_RETENTION_OWNER_INVALID");
        } else desktopRelease = (await acquireDesktopProfileOwner(profile)).release;
        owner = await VaultFiles.acquire(join(profile, "agent-owner"));
        onlineRelease = await lockfile.lock(join(profile, "agent-owner"), {
            realpath: false,
            retries: 0,
        });
        await requireStoppedHistory(join(profile, "agent"));
        store = await LocalStore.open(join(profile, "offline"));
        end = store.beginRetention();
        await requireOfflineStopped(join(profile, "offline"), store);
        const now = Date.now(),
            rows = store.retentionRuns(workspace, now, policy.batch);
        result.hasMore = rows.length === policy.batch;
        const processes = new ProcessSupervisor(join(profile, "offline", "processes"));
        for (const row of rows) {
            result.examinedRuns++;
            let document: OfflineResultV1;
            try {
                document = JSON.parse(String(row.result)) as OfflineResultV1;
            } catch {
                result.retained++;
                continue;
            }
            const receipts = validateSchema("OfflineResultV1", document).length
                ? undefined
                : store.retentionStops(document);
            const age = now - Math.max(Number(row.firstObserved), Number(row.lastAccess));
            if (
                !receipts ||
                document.workspaceId !== workspace ||
                document.localRunId !== row.id ||
                !Number.isFinite(age) ||
                age < 0 ||
                !Number.isFinite(Date.parse(document.finishedAt)) ||
                Date.parse(document.finishedAt) > now
            ) {
                result.retained++;
                continue;
            }
            let stopped = true;
            for (const receipt of receipts) {
                if (
                    receipt.processStopScope !== "NO_PROCESS_SPAWNED" &&
                    !(await processes.confirmStopped(receipt.attemptId))
                )
                    stopped = false;
            }
            if (!stopped) {
                result.retained++;
                continue;
            }
            const rawDays = document.outcome === "PASSED" ? policy.success : policy.failure;
            const metadata = age >= policy.metadata * DAY;
            if (age < rawDays * DAY) {
                result.retained++;
                continue;
            }
            if (row.rawRetired !== 1) {
                let complete = true;
                artifacts: for (const attempt of document.attempts)
                    for (const file of attempt.artifacts) {
                        if (store.artifactRetired(workspace, document.localRunId, attempt.attemptId, file)) continue;
                        if (!fits([file])) {
                            complete = false;
                            result.hasMore = true;
                            break artifacts;
                        }
                        charge([file]);
                        try {
                            await retireEvidence(profile, attempt.attemptId, file);
                        } catch {
                            complete = false;
                            break artifacts;
                        }
                        store.retireArtifact(workspace, document.localRunId, attempt.attemptId, file);
                    }
                if (!complete) {
                    result.retained++;
                    continue;
                }
                store.retireRun(workspace, String(row.id), false);
                result.rawRetiredRuns++;
            } else if (!metadata) {
                result.retained++;
                continue;
            }
            if (metadata) {
                try {
                    for (const attempt of document.attempts) {
                        let bytes: Buffer;
                        try {
                            bytes = await readBoundedFile(
                                join(profile, "offline", "work", attempt.attemptId, "metadata", "report-display.json"),
                                1024 * 1024,
                                true,
                            );
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
                            throw error;
                        }
                        if (validateSchema("ReportDisplayV1", JSON.parse(bytes.toString("utf8"))).length)
                            throw new Error("INVALID_REPORT_DISPLAY");
                        const file = {
                            path: "report-display.json",
                            sizeBytes: bytes.length,
                            sha256: digest(bytes),
                        };
                        if (!fits([file])) {
                            result.hasMore = true;
                            throw new Error("LOCAL_RETENTION_BATCH_LIMIT");
                        }
                        charge([file]);
                        await retireEvidence(profile, attempt.attemptId, file, true);
                    }
                } catch {
                    result.retained++;
                    continue;
                }
                store.retireRun(workspace, String(row.id), true);
                result.metadataRetiredRuns++;
            }
        }
        const bundles = await catalog(profile),
            candidates = new Map<string, RetentionFile[]>();
        for (const pending of store.pendingCacheRetirements(workspace, policy.batch)) {
            candidates.set(String(pending.bundleId), inventory(String(pending.retirement), String(pending.bundleId)));
        }
        for (const item of bundles.filter((item) => item.workspaceId === workspace)) {
            const lifecycle = store.observeCache(workspace, item.id, now);
            if (!lifecycle || lifecycle.retirement === "COMPLETE" || candidates.has(item.id)) continue;
            const age = now - Math.max(Number(lifecycle.firstObserved), Number(lifecycle.lastAccess));
            if (age < policy.bundle * DAY || age < 0 || !Number.isFinite(age) || store.cacheReferenced(item.id)) {
                result.retained++;
                continue;
            }
            if (candidates.size >= policy.batch) {
                result.hasMore = true;
                break;
            }
            try {
                const checked = await reverifyInstalled(join(profile, "bundles", item.id), {
                    trust: new TrustStore(profile),
                    workspaceId: workspace,
                    debug: true,
                });
                if (checked.manifest.bundleId !== item.id) throw new Error("BUNDLE_WORKSPACE_MISMATCH");
                const files: RetentionFile[] = [
                    ...checked.manifest.files,
                    {
                        path: "manifest.json",
                        sizeBytes: checked.manifestRaw.length,
                        sha256: digest(checked.manifestRaw),
                    },
                    {
                        path: "manifest.sig",
                        sizeBytes: 64,
                        sha256: digest(await readBoundedFile(join(profile, "bundles", item.id, "manifest.sig"), 64)),
                    },
                ];
                if (!fits(files)) {
                    result.retained++;
                    result.hasMore = true;
                    continue;
                }
                store.cacheRetirement(workspace, item.id, JSON.stringify({ bundleId: item.id, files }));
                candidates.set(item.id, files);
            } catch {
                result.retained++;
            }
        }
        /**
         * The manifest intent must first be actually FULL committed before the cache can be isolated; after commit,
         * acquire the write lock and re-check all offline occupations; this window never deletes files, and an
         * exception keeps the persistent intent so the next run redoes it under the same ownership boundary.
         */
        if (candidates.size) {
            const release = end;
            end = undefined;
            release(true);
            end = store.beginRetention();
            await requireOfflineStopped(join(profile, "offline"), store);
            for (const [bundleId, files] of candidates) {
                if (store.cacheReferenced(bundleId) || !fits(files)) {
                    result.retained++;
                    result.hasMore = true;
                    continue;
                }
                charge(files);
                try {
                    await retireInventory(profile, bundleId, files);
                } catch {
                    result.retained++;
                    continue;
                }
                await updatePrivate<CachedBundle[]>(profile, "desktop-bundles.json", (old) =>
                    (old ?? []).filter((item) => item.id !== bundleId || item.workspaceId !== workspace),
                );
                store.completeCacheRetirement(workspace, bundleId);
                result.bundlesRetired++;
            }
        }
        const release = end;
        end = undefined;
        release(true);
        return result;
    } finally {
        try {
            end?.(false);
        } finally {
            try {
                store?.close();
            } finally {
                try {
                    await onlineRelease?.();
                } finally {
                    try {
                        await owner?.close();
                    } finally {
                        await desktopRelease?.();
                    }
                }
            }
        }
    }
}
