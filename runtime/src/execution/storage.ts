/**
 * This file monitors the Attempt workspace disk and file count: together with Chromium's unfinished staging it counts
 * toward the budget; exceeding it triggers a deterministic stop (storage/INVALID_STORAGE_LIMIT).
 */

import { lstat, readdir, realpath, mkdir, writeFile } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import type { StopReceipt } from "./processes.ts";
import { basename, dirname, join } from "node:path";
/**
 * The public function monitorStorage scans the Attempt root every one hundred milliseconds for accumulated bytes and
 * file count, calls stop when over the limit, and stops further probing. It does not follow symbolic links and so does
 * not scan outside the tree.
 */
export function monitorStorage(
    root: string,
    maxBytes: number,
    stop: (reason: string) => Promise<void>,
): {
    close(): void;
} {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("INVALID_STORAGE_LIMIT");
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scan = async () => {
        let bytes = 0,
            files = 0;
        const visit = async (path: string): Promise<void> => {
            const info = await lstat(path);
            if (info.isSymbolicLink()) return; // Do not follow out-of-tree symlinks, keeping Singleton in the Attempt.
            if (++files > 10000) throw new Error("ATTEMPT_STORAGE_LIMIT");
            if (info.isFile()) bytes += info.size;
            if (bytes > maxBytes) throw new Error("ATTEMPT_STORAGE_LIMIT");
            if (info.isDirectory())
                for (const entry of await readdir(path)) {
                    try {
                        await visit(join(path, entry));
                    } catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                    }
                }
        };
        try {
            await visit(root);
        } catch (error) {
            if (closed) return;
            closed = true;
            const reason =
                error instanceof Error && /^ATTEMPT_STORAGE_/.test(error.message)
                    ? error.message
                    : "ATTEMPT_STORAGE_UNAVAILABLE";
            await stop(reason);
            return;
        }
        if (!closed) timer = setTimeout(() => void scan(), 100);
    };
    void scan();
    return {
        close() {
            closed = true;
            clearTimeout(timer);
        },
    };
}

interface PhysicalIdentity {
    dev: string;
    ino: string;
    birth: string;
}

/**
 * The directory identity and owner marker in the journal identify the allocation scene, and historical
 * retirement-permission fields remain readable and stored with the journal.
 */
export interface TaskAllocation {
    temporaryName: string;
    owner: string;
    work: PhysicalIdentity;
    temporaryParent: PhysicalIdentity;
    temporary: PhysicalIdentity;
    modules: PhysicalIdentity;
    retirementPermit?: PhysicalIdentity;
}
/**
 * The staging disposition status and the business result are recorded separately; a historical journal may contain a
 * cleared status written by an earlier version, and the current version preserves the scene.
 */
export type DataCleanup = "CLEANED" | "OWNERSHIP_UNCONFIRMED" | "STOP_UNCONFIRMED" | "REPORT_RETAINED";

/**
 * The journal records the actual directory by device number, physical number, and creation time, and when the number or
 * time is invalid its generation cannot be reliably identified.
 */
function physicalIdentity(st: BigIntStats): PhysicalIdentity {
    if (st.ino === 0n || st.birthtimeNs <= 0n) throw new Error("TASK_IDENTITY_UNCONFIRMED");
    return { dev: String(st.dev), ino: String(st.ino), birth: String(st.birthtimeNs) };
}

async function directoryIdentity(path: string): Promise<PhysicalIdentity> {
    const st = await lstat(path, { bigint: true });
    if (!st.isDirectory()) throw new Error("TASK_DIRECTORY_UNCONFIRMED");
    return physicalIdentity(st);
}

/**
 * New tasks keep the allocation identity of the work directory, dependency directory, and temporary directory, making
 * it
 * easier to identify the scene this task left behind.
 */
export async function allocateScratch(_root: string, work: string, tmp: string): Promise<TaskAllocation> {
    const owner = randomUUID();
    const modules = join(work, "node_modules");
    await mkdir(modules, { mode: 0o700 });
    for (const dir of [work, tmp]) await writeFile(join(dir, ".veriq-owner"), owner, { mode: 0o600, flag: "wx" });
    return {
        temporaryName: basename(tmp),
        owner,
        work: await directoryIdentity(work),
        temporaryParent: await directoryIdentity(await realpath(dirname(tmp))),
        temporary: await directoryIdentity(tmp),
        modules: await directoryIdentity(modules),
    };
}

/**
 * First verify the actual stop scope, then record the staging disposition status. A mutable task tree lacks exclusive
 * ownership proof, so automatic disposition keeps the original.
 */
export async function retireScratch(
    _root: string,
    _temporaryRoot: string,
    record: { work: string; allocation?: TaskAllocation; dataCleanup?: DataCleanup },
    stop: StopReceipt,
): Promise<DataCleanup> {
    if (
        !["linux", "win32", "darwin"].includes(process.platform) ||
        !stop.processStopped ||
        ![
            "NO_PROCESS_SPAWNED",
            process.platform === "darwin" ? "CONTROLLED_WORKER_BROWSER" : "FULL_DESCENDANT_TREE",
        ].includes(stop.processStopScope ?? "")
    )
        return "STOP_UNCONFIRMED";
    if (record.dataCleanup === "REPORT_RETAINED") return record.dataCleanup;
    return "OWNERSHIP_UNCONFIRMED";
}
