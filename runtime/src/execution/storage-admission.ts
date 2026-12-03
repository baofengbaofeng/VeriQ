import fs from "node:fs/promises";

/**
 * Admission failure delivers only two fixed reasons to the local state, keeping paths and system errors inside the host
 * boundary, so the caller can choose to re-check or exit.
 */
export type StoragePauseReason = "RUNTIME_STORAGE_LOW" | "RUNTIME_STORAGE_UNAVAILABLE";

/**
 * An independently mounted work directory needs separate observation; only an explicit absence reuses the verified
 * Runtime root volume, and other failures keep the unknown state.
 */
async function workDirectory(path: string) {
    try {
        return await fs.lstat(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return undefined;
    }
}

/**
 * Before claiming, measure the free blocks available to ordinary users on the actual write parent directory; this only
 * reads directory metadata, and the observation reserves no bytes and authorizes no reclamation.
 */
export async function storagePauseReason(
    root: string,
    work: string,
    temporary: string,
    minimumBytes: bigint,
): Promise<StoragePauseReason | undefined> {
    try {
        const currentWork = await workDirectory(work);
        if (currentWork && !currentWork.isDirectory()) return "RUNTIME_STORAGE_UNAVAILABLE";
        if (!(await fs.stat(root)).isDirectory() || !(await fs.stat(temporary)).isDirectory()) {
            return "RUNTIME_STORAGE_UNAVAILABLE";
        }

        let low = false;
        /**
         * Even if the root volume is already below the bound, verify the remaining volumes; when any probe cannot
         * confirm, report the capacity as unknown first, otherwise report the measured insufficient space.
         */
        for (const path of new Set(currentWork ? [root, work, temporary] : [root, temporary])) {
            const { blocks, bsize, bavail } = await fs.statfs(path, { bigint: true });
            if (
                typeof blocks !== "bigint" ||
                typeof bsize !== "bigint" ||
                typeof bavail !== "bigint" ||
                blocks <= 0n ||
                bsize <= 0n ||
                bavail < 0n ||
                bavail > blocks
            ) {
                return "RUNTIME_STORAGE_UNAVAILABLE";
            }
            if (bsize * bavail < minimumBytes) low = true;
        }
        return low ? "RUNTIME_STORAGE_LOW" : undefined;
    } catch {
        return "RUNTIME_STORAGE_UNAVAILABLE";
    }
}
