import { rm } from "node:fs/promises";

/**
 * Temporary export of raw evidence exists only during a single host action, and the caller must first verify that the
 * path belongs to the current private exports directory; native save cancellation, view failure, or normal completion
 * all use the same cleanup boundary, deleting the copy without touching the original file in the persistent report.
 */
export async function withArtifactExport<T>(path: string, work: () => Promise<T>): Promise<T> {
    try {
        return await work();
    } finally {
        await rm(path, { force: true });
    }
}
