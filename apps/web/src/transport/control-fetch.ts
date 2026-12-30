import { request } from "./api";

/**
 * Orval only generates paths, parameters and types; identity, desktop host adaptation and
 * errors continue to be handled by the shared request entry.
 */
export function controlFetch<T>(url: string, init: RequestInit): Promise<T> {
    if (!url.startsWith("/api/v1/")) throw new Error("Invalid control API path");
    if (init.body != null && typeof init.body !== "string") throw new Error("Expected control API JSON body");
    // Decode the generated JSON exactly once before entering the shared adapter. Passing encoded text
    // as a normal value would serialize the whole document as a JSON string.
    const data: unknown = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    const headers = new Headers(init.headers);
    // The receiving transport owns content encoding. Forward the generated operation's other headers
    // without imposing browser-specific encoding on host IPC.
    headers.delete("content-type");
    return request<T>(
        url.slice("/api/v1".length),
        init.method ?? "GET",
        data,
        init.signal ?? undefined,
        Object.fromEntries(headers),
    );
}
