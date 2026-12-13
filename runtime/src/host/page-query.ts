import { requirePresent } from "@veriq/contracts/required";
/**
 * Local storage and desktop IPC share strict page boundaries, and query parameters must not pass through SQL field
 * names or arbitrary sort expressions.
 */
export type LocalPageQuery = { page?: number; size?: number; q?: string; sort?: string };

/**
 * The caller selects a collection-specific set of public fields. SQL names always come from the host.
 */
export function localSortTerms(value: unknown, allowed: readonly string[]) {
    if (value === undefined) return [];
    if (typeof value !== "string" || !value || value.length > 2048) throw Error("INVALID_SORT");
    const seen = new Set<string>();
    return value.split(",").map((term) => {
        const [key, direction, ...extra] = term.split(":");
        if (
            !key ||
            !allowed.includes(key) ||
            extra.length ||
            seen.size >= 10 ||
            seen.has(key) ||
            (direction !== "asc" && direction !== "desc")
        )
            throw Error("INVALID_SORT");
        seen.add(key);
        return { key, descending: direction === "desc" };
    });
}

export function localOrderBy(value: unknown, fields: Record<string, string>, fallback: string) {
    const terms = localSortTerms(value, Object.keys(fields));
    return [...terms.map(({ key, descending }) => fields[key] + (descending ? " DESC" : " ASC")), fallback].join(", ");
}

type Scalar = string | boolean | number | null | undefined;
export function localComparator<Row>(
    value: unknown,
    fields: Record<string, (row: Row) => Scalar>,
    fallback?: (a: Row, b: Row) => number,
) {
    const terms = localSortTerms(value, Object.keys(fields));
    return (a: Row, b: Row) => {
        for (const { key, descending } of terms) {
            const left = requirePresent(fields[key])(a);
            const right = requirePresent(fields[key])(b);
            const delta =
                left == null || right == null
                    ? Number(right == null) - Number(left == null)
                    : left < right
                      ? -1
                      : left > right
                        ? 1
                        : 0;
            if (delta) return descending ? -delta : delta;
        }
        return fallback?.(a, b) ?? 0;
    };
}

export function localPageQuery(input: LocalPageQuery = {}, extra: readonly string[] = []) {
    if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => !["page", "size", "q", ...extra].includes(key))
    )
        throw new Error("INVALID_PAGE");
    const { page = 1, size = 25, q = "" } = input;
    if (
        !Number.isSafeInteger(page) ||
        page < 1 ||
        !Number.isSafeInteger(size) ||
        size < 1 ||
        size > 100 ||
        typeof q !== "string" ||
        q.length > 254
    )
        throw new Error("INVALID_PAGE");
    return { page, size, q: q.trim().toLowerCase() };
}

/**
 * A single query uses only the row array of one authorized version, and after stable sorting produces the total count,
 * current page, and out-of-range information at the same time.
 */
export function projectPage<T>(
    rows: T[],
    query: LocalPageQuery,
    fields: (row: T) => unknown[],
    compare?: (a: T, b: T) => number,
    sortable: Record<string, (row: T) => Scalar> = {},
) {
    const { page, size, q } = localPageQuery(query, Object.keys(sortable).length ? ["sort"] : []);
    const matching = q
        ? rows.filter((row) =>
              fields(row).some((value) =>
                  String(value ?? "")
                      .toLowerCase()
                      .includes(q),
              ),
          )
        : [...rows];
    if (compare || query.sort !== undefined) matching.sort(localComparator(query.sort, sortable, compare));
    return {
        page,
        size,
        total: matching.length,
        totalPages: Math.ceil(matching.length / size),
        items: matching.slice((page - 1) * size, page * size),
    };
}
