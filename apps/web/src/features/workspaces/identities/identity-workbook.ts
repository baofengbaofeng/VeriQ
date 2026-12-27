import { exportBatches, pageDigest, type PageQuery, type TableExportSource } from "../../../lib/page-query";

type Selection = {
    workspaceId: string;
    table: "credentials" | "adapters";
    language: "zh" | "en";
};

/**
 * The desktop host resolves all rows and owns the file picker. Only query scope and page digests cross IPC.
 */
export type SaveIdentityWorkbook = (
    selection: Selection & { q: string; sort: string; total: number; pages: string[] },
    signal: AbortSignal,
) => Promise<void>;

type Version = { versionId: string; revoked: boolean };

/**
 * Use the same authorized list and page order as the browser. Exhausting exportBatches completes
 * its reverse comparison and final grant check before the host can start an independent read.
 */
export function identityWorkbook(
    save: SaveIdentityWorkbook | undefined,
    scope: AbortSignal,
    selection: Selection,
    collection: {
        params: PageQuery;
        view: { exportSource?: TableExportSource<Version> | undefined; filteredCount: number };
    },
) {
    if (!save) return undefined;
    const { q = "", sort = "" } = collection.params;
    const { exportSource, filteredCount: total } = collection.view;
    return async (request: AbortSignal) => {
        if (!exportSource?.authorize) throw new Error("Missing identity export authorization");
        const signal = AbortSignal.any([scope, request]);
        const pages: string[] = [];
        for await (const items of exportBatches(exportSource, total, signal)) {
            // A fixed version can still be revoked. Keep that transition in the host comparison.
            pages.push(await pageDigest(items.map(({ versionId, revoked }) => [versionId, revoked])));
        }
        signal.throwIfAborted();
        await save({ ...selection, q, sort, total, pages }, signal);
    };
}
