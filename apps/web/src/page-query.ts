/**
 * 共享页面与桌面宿主使用相同的页码、检索条件和计数结构，每个模块根据生成契约声明各自允许的筛选。
 */
import type { PlatformPaths } from "@veriq/contracts";

export type PageQuery = { page?: number; size?: number; q?: string };
export type Page<T> = { items: T[]; page: number; size: number; total: number; totalPages: number };
export type CollectionQuery<Path extends keyof PlatformPaths> =
    NonNullable<PlatformPaths[Path]["get"]> extends { parameters: { query?: infer Query } }
        ? NonNullable<Query>
        : never;

/**
 * 序列化时跳过未指定的条件并保留显式假值与零值，后端负责授权、校验和计算匹配记录的总数。
 */
export function pageQueryString(options: Record<string, string | number | boolean | undefined> = {}) {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries<string | number | boolean | undefined>({
        page: 1,
        size: 25,
        ...options,
    })) {
        if (value !== undefined && value !== "") query.set(key, String(value));
    }
    return "?" + query.toString();
}
