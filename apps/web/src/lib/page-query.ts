/**
 * Shared pages and the desktop host use the same page number, search criteria and count structure;
 * each module declares its permitted filters from the generated contract.
 */
import type { PlatformPaths } from "@veriq/contracts";

/**
 * Use the same initial row count when constructing a table request and rendering its paging controls.
 */
export const defaultTablePageSize = 10;
/**
 * Shared search limit in Unicode code points for views using the standard collection contract.
 */
export const defaultSearchLength = 254;

/**
 * The API counts Unicode code points. HTML maxlength counts UTF-16 units, so
 * search controls reserve two units per point and apply the exact limit here.
 */
export function limitSearchText(value: string, limit: number | undefined) {
    if (limit === undefined || value.length <= limit) return value;
    return Array.from(value).slice(0, limit).join("");
}

/**
 * Common paging, search and ordering terms. Endpoint-specific filters belong to the generated
 * collection query for that route.
 */
export type PageQuery = { page?: number; size?: number; q?: string; sort?: string };
/**
 * Preserve the server's total and page count even when the requested page is empty. The current item
 * count alone cannot establish whether earlier pages still exist.
 */
export type Page<T> = { items: T[]; page: number; size: number; total: number; totalPages: number };
/**
 * Derive the query shape from the selected GET operation. Routes with no query contract cannot
 * accidentally acquire the filters of a different collection.
 */
export type CollectionQuery<Path extends keyof PlatformPaths> =
    NonNullable<PlatformPaths[Path]["get"]> extends { parameters: { query?: infer Query } }
        ? NonNullable<Query>
        : never;

/**
 * Serialization skips unspecified conditions while preserving explicit false and zero values;
 * the backend handles authorization, validation and counting matching records.
 */
export function pageQueryString(options: Record<string, string | number | boolean | undefined> = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries<string | number | boolean | undefined>({
        page: 1,
        size: defaultTablePageSize,
        ...options,
    })) {
        if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return "?" + query.toString();
}

/**
 * Describe one ordered collection for the entire lifetime of a workbook export. Bind the reader to the
 * selected filters and sort before iteration so both verification passes address the same data.
 */
export type TableExportSource<Row> = {
    /**
     * Identify this selection to the export owner when a view or query changes.
     */
    key: string;
    /**
     * Require the initial page to commit to every page digest and all pages to carry the same
     * authorized scope.
     */
    requireManifest?: boolean;
    /**
     * Fetch the exact requested page and size with cancellation. Return any revision or compiled
     * descriptor consistently across both forward and reverse reads.
     */
    read: (
        page: number,
        size: number,
        signal: AbortSignal,
    ) => Promise<
        Page<Row> & {
            exportScope?: string;
            exportPageDigests?: string[];
            revision?: unknown;
            descriptorSha256?: unknown;
        }
    >;
    /**
     * Recheck the separate export grant before reading and before allowing the completed workbook to
     * leave the pending state.
     */
    authorize?: ((signal: AbortSignal) => Promise<boolean>) | undefined;
};

/**
 * Hash an ordered JSON array as UTF-8. Export rechecks use complete rows in wire key order.
 * A host may also compare a separate projection that contains only version identifiers and state.
 */
export async function pageDigest(items: readonly unknown[]) {
    const bytes = new TextEncoder().encode(JSON.stringify(items));
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);

/**
 * Stream authorized rows into the pending workbook, then recheck the same query in reverse.
 * The caller must exhaust this iterator before publishing anything. A second read detects
 * equal-count edits and replacements even on tables without a common record ID.
 */
export async function* exportBatches<Row>(source: TableExportSource<Row>, total: number, signal: AbortSignal) {
    if (!Number.isSafeInteger(total) || total < 1) throw new Error("Invalid export total");
    // Keep page boundaries fixed for both passes. Manifest entries are positional, so changing the page
    // size partway through would invalidate their meaning even for identical records.
    const size = 100;
    const pages = Math.ceil(total / size);
    let manifest: string[] | undefined;
    let scope: string | undefined;
    let first = true;
    let revision: unknown;
    let descriptor: unknown;
    // A list endpoint can remain readable after a separate download grant is revoked.
    async function verifyAccess() {
        signal.throwIfAborted();
        if (source.authorize && !(await source.authorize(signal))) throw new Error("Export permission revoked");
        signal.throwIfAborted();
    }
    // Validate the response against the requested coordinates and original total. A silently capped
    // server page or an unexpectedly short middle page would otherwise omit rows without changing the
    // reported total.
    async function read(page: number) {
        signal.throwIfAborted();
        const batch = await source.read(page, size, signal);
        signal.throwIfAborted();
        if (
            batch.page !== page ||
            batch.size !== size ||
            batch.total !== total ||
            batch.totalPages !== pages ||
            batch.items.length !== Math.min(total - (page - 1) * size, size)
        )
            throw new Error("Inconsistent export page");
        // Existing immutable sources expose their own context revision or
        // compiled descriptor. Losing one mid-read also invalidates the file.
        if (!first && (batch.revision !== revision || batch.descriptorSha256 !== descriptor))
            throw new Error("Export rows changed");
        first = false;
        revision = batch.revision;
        descriptor = batch.descriptorSha256;
        if (source.requireManifest) {
            // Bind every page to the initial authorized selection. A reversible
            // filter change could otherwise evade both passes of an offset read.
            if (!isDigest(batch.exportScope) || (scope !== undefined && scope !== batch.exportScope))
                throw new Error("Invalid export manifest");
            scope = batch.exportScope;
            const hashes = batch.exportPageDigests;
            if (page === 1) {
                if (!Array.isArray(hashes) || hashes.length !== pages || !hashes.every(isDigest))
                    throw new Error("Invalid export manifest");
                // The reverse pass reaches page one again. Compare the entire manifest before replacing
                // it, including hashes of pages already rechecked, to detect a changed selection at the
                // end of export.
                if (manifest && hashes.some((hash, index) => hash !== manifest?.[index]))
                    throw new Error("Export rows changed");
                manifest = [...hashes];
            } else if (hashes !== undefined) throw new Error("Invalid export manifest");
        }
        return batch.items;
    }
    await verifyAccess();
    // Labels and spreadsheet cells can repeat legitimately. Only an explicit
    // record ID can expose a duplicated row while crossing a page boundary.
    const digests: string[] = [];
    const seen = new Set<string | number>();
    for (let page = 1; page <= pages; page++) {
        const items = await read(page);
        if (pages > 1) {
            for (const row of items) {
                if (!row || typeof row !== "object" || !("id" in row)) continue;
                const { id } = row;
                if (typeof id !== "string" && typeof id !== "number") continue;
                if (seen.has(id)) throw new Error("Repeated export identity");
                seen.add(id);
            }
        }
        // A single page has no cross-page drift interval but can still have a server commitment. Verify
        // that commitment before yielding any rows to the workbook writer.
        if (pages > 1 || source.requireManifest) {
            const actual = await pageDigest(items);
            signal.throwIfAborted();
            if (source.requireManifest && actual !== manifest?.[page - 1]) throw new Error("Export rows changed");
            if (pages > 1) digests.push(actual);
        }
        // Rows yielded here are provisional. Iteration must continue past the last batch to run the
        // reverse checks and the final authorization check.
        yield items;
    }
    // The earliest page spans the longest read interval. Check it last.
    // For sources without a server manifest, matching reads can only detect visible drift.
    for (let page = digests.length; page > 0; page--) {
        const expected = digests[page - 1];
        const actual = await pageDigest(await read(page));
        signal.throwIfAborted();
        if (!expected || actual !== expected) throw new Error("Export rows changed");
    }
    // An export grant can be revoked during hashing or workbook construction. Reconfirm it after the
    // last awaited page read and before the generator completes.
    await verifyAccess();
}
