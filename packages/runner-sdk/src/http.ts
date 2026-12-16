import { isAllowedOrigin } from "@veriq/contracts";
/**
 * This file provides business HTTP helpers: normalizes authorized URLs: and issues API requests that do not follow
 * redirects under a cancellation signal (http/INVALID_PATH).
 */

import { businessHeaders } from "./fixtures/auth.js";
import type { HttpMethod, JsonObject, JsonValue } from "@veriq/contracts";
import { randomUUID } from "node:crypto";
import { budget, type StepContext } from "./context.js";
import { responseData, queryData, queryParameters, type Exchange } from "./observers/network.js";
import { authorizedURL } from "./request-origin.js";

/**
 * Public function apiRequest issues a business request that does not follow redirects and omits Cookies: respects
 * AbortSignal: fails closed on an oversized response body.
 */
export async function apiRequest(
    ctx: StepContext,
    method: HttpMethod,
    path: string,
    query?: JsonObject,
    body?: JsonValue,
    headers?: Record<string, string>,
    timeout = 10000,
): Promise<Exchange> {
    let url = authorizedURL(path, ctx.environment.apiBaseURL, ctx.environment.allowedOrigins);
    const parameters = queryParameters(query ?? {});
    for (const [key, value] of Object.entries(query ?? {})) {
        if (!Array.isArray(value)) url.searchParams.delete(key);
        for (const item of parameters.getAll(key)) url.searchParams.append(key, item);
    }
    const start = Date.now(),
        deadline = start + budget(ctx, timeout),
        original = url;
    const data = {
        method,
        path: original.pathname,
        query: queryData(original),
        body: body ?? null,
        headers: headers ?? {},
    };
    ctx.onBusinessRequest?.(method);
    const captured = ctx.registry.captureRequest(original.href, data);
    try {
        for (let redirects = 0; redirects <= 10; redirects++) {
            const response = await ctx.page.request.fetch(url.href, {
                method,
                ...(body === undefined ? {} : { data: body }),
                headers: {
                    ...headers,
                    ...businessHeaders(ctx.page.context(), url.href),
                },
                timeout: budget(ctx, deadline - Date.now()),
                maxRedirects: 0,
                maxRetries: 0,
            });
            try {
                if ([301, 302, 303, 307, 308].includes(response.status())) {
                    const location = response.headers().location;
                    if (!location) throw new Error("INVALID_REDIRECT");
                    url = new URL(location, url);
                    if (url.origin !== original.origin || !isAllowedOrigin(ctx.environment.allowedOrigins, url.origin))
                        throw new Error("ORIGIN_NOT_ALLOWED");
                    authorizedURL(
                        url.pathname + url.search,
                        ctx.environment.apiBaseURL,
                        ctx.environment.allowedOrigins,
                    );
                    // A redirect target must satisfy path format, same-origin, and Origin allowlist checks, and only
                    // GET and HEAD may continue to that target.
                    if (method !== "GET" && method !== "HEAD") throw new Error("WRITE_REDIRECT_FORBIDDEN");
                    continue;
                }
                const result = await responseData(response);
                captured(result);
                return {
                    requestId: randomUUID(),
                    request: data,
                    response: result,
                    durationMs: Date.now() - start,
                };
            } finally {
                await response.dispose();
            }
        }
        throw new Error("REDIRECT_LIMIT");
    } catch (e) {
        captured(e instanceof Error ? e : new Error(String(e)));
        throw e;
    }
}
