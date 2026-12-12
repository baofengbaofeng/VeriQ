/**
 * Shared pages and the desktop host use the same page number, search criteria and count structure;
 * each module declares its permitted filters from the generated contract.
 */
import type { PlatformPaths } from "@veriq/contracts";

export const defaultTablePageSize = 10;

export type PageQuery = { page?: number; size?: number; q?: string; sort?: string };
export type Page<T> = { items: T[]; page: number; size: number; total: number; totalPages: number };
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
