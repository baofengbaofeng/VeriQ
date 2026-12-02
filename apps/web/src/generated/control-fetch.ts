import { request } from "../api";

/**
 * Orval 只生成路径、参数和类型，身份、桌面宿主适配与错误继续由共享请求入口处理。
 */
export function controlFetch<T>(url: string, init: RequestInit): Promise<T> {
    if (!url.startsWith("/api/v1/")) throw new Error("Invalid control API path");
    if (init.body != null && typeof init.body !== "string") throw new Error("Expected control API JSON body");
    const data: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init.headers);
    headers.delete("content-type");
    return request<T>(
        url.slice("/api/v1".length),
        init.method ?? "GET",
        data,
        init.signal ?? undefined,
        Object.fromEntries(headers),
    );
}
