import { isAllowedOrigin } from "@veriq/contracts";
/**
 * Issue business requests through the page's Playwright request context. Keep redirect decisions in
 * this layer so a hop cannot silently leave the approved origin, repeat a write or extend the step's
 * time budget.
 */

import { businessHeaders } from "./fixtures/auth.js";
import type { HttpMethod, JsonObject, JsonValue } from "@veriq/contracts";
import { randomUUID } from "node:crypto";
import { budget, type StepContext } from "./context.js";
import { responseData, queryData, queryParameters, type Exchange } from "./observers/network.js";
import { authorizedURL } from "./request-origin.js";

/**
 * Observe one logical API exchange, including permitted read redirects. The original URL and submitted
 * values describe the request in evidence. The terminal response supplies its result. The request
 * context shares browser cookies, and the business adapter can add a credential for its bound origin.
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
    // Apply scalar overrides to the existing URL and append array entries as repeated parameters.
    // Preserve their order so request observers see the same query as the business endpoint.
    const parameters = queryParameters(query ?? {});
    for (const [key, value] of Object.entries(query ?? {})) {
        if (!Array.isArray(value)) url.searchParams.delete(key);
        for (const item of parameters.getAll(key)) url.searchParams.append(key, item);
    }
    // All hops share one absolute deadline, additionally bounded by the enclosing step. Reapplying the
    // full timeout to each hop would multiply the duration of a single action.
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
    // Record the method before dispatch. A timeout or a lost response cannot prove that the server did
    // not process a write, so whole-case retry safety must account for this call even on failure.
    ctx.onBusinessRequest?.(method);
    // Arm the observer once using the requested operation. Resolving a read redirect changes the
    // transport destination without creating a second application-level request for assertions.
    const captured = ctx.registry.captureRequest(original.href, data);
    try {
        for (let redirects = 0; redirects <= 10; redirects++) {
            // Disable automatic retries and redirect handling in Playwright. Each hop must pass the
            // SDK's checks and receive credentials selected for its own resolved URL.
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
                    // Resolve relative locations against the current hop while retaining the first
                    // origin as the boundary. Even another allowlisted origin cannot inherit this
                    // request's headers or body.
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
                // Release Playwright's buffered response on every path, including a continued redirect
                // and a rejected body. Long cases can otherwise retain one response per intermediate
                // hop.
                await response.dispose();
            }
        }
        throw new Error("REDIRECT_LIMIT");
    } catch (e) {
        // Settle observers on failure too. Forward the original rejection to the step runner while
        // giving dependent assertions an Error they can recognize.
        captured(e instanceof Error ? e : new Error(String(e)));
        throw e;
    }
}
