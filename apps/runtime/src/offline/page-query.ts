/**
 * 本地存储和桌面 IPC 共用严格页码边界，查询参数不得透传 SQL 字段名或任意排序表达式。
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
