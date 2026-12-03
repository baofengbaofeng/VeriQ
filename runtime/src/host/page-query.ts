/**
 * Local storage and desktop IPC share strict page boundaries, and query parameters must not pass through SQL field
 * names or arbitrary sort expressions.
 */
export type LocalPageQuery = { page?: number; size?: number; q?: string };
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
) {
    const { page, size, q } = localPageQuery(query);
    const matching = q
        ? rows.filter((row) =>
              fields(row).some((value) =>
                  String(value ?? "")
                      .toLowerCase()
                      .includes(q),
              ),
          )
        : [...rows];
    if (compare) matching.sort(compare);
    return {
        page,
        size,
        total: matching.length,
        totalPages: Math.ceil(matching.length / size),
        items: matching.slice((page - 1) * size, page * size),
    };
}
