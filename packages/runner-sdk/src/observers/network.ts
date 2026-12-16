import { isAllowedOrigin } from "@veriq/contracts";
/**
 * This file arms network exchange observers: matches requests and responses by rule and extracts assertable data:
 * removes all listeners when the step ends, so callers can understand the network path.
 */

import { requireDefined, requirePresent } from "@veriq/contracts/required";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Page, Request, Response, APIResponse } from "@playwright/test";
import { canonicalBytes, type JsonValue, type NetworkObserverV1, type ObserverResultPayloadV1 } from "@veriq/contracts";

/**
 * Public interface Exchange represents one matched HTTP exchange: includes request and response digests: for HTTP
 * assertions to read (Exchange).
 */
export interface Exchange {
    requestId: string;
    request: {
        method: string;
        path: string;
        query: Record<string, JsonValue>;
        body: JsonValue;
        headers: Record<string, string>;
    };
    response: {
        status: number;
        body: JsonValue;
        bodyKind: "json" | "text" | "empty";
        headers: Record<string, string>;
    };
    durationMs: number;
}
/**
 * Public interface ObserverHandle describes a single network observer handle: it can capture requests and is
 * disposed when finished (ObserverHandle).
 */
export interface ObserverHandle {
    waitFirst(): Promise<Exchange>;
    finalize(): Promise<ObserverResultPayloadV1>;
    /**
     * Public method dispose removes and clears all observers: it must be called when a step or case ends to prevent
     * listener leaks, so callers can understand the dispose path.
     */
    dispose(): void;
    captureRequest?(
        url: string,
        data: Exchange["request"],
    ): ((response: Exchange["response"] | Error) => void) | undefined;
}
/**
 * Public class ObserverRegistry registers active network observers within a step: forwards requests uniformly and
 * clears them on dispose (ObserverRegistry).
 */
export class ObserverRegistry {
    private handles = new Set<Pick<ObserverHandle, "dispose" | "captureRequest">>();
    /**
     * Public method add registers an observer handle in the registry: subsequent requests are dispatched to its
     * captureRequest, so callers can understand the add path.
     */
    add(handle: Pick<ObserverHandle, "dispose" | "captureRequest">): void {
        this.handles.add(handle);
    }
    /**
     * Public method remove removes an observer handle from the registry: it no longer receives subsequent request
     * callbacks, so callers can understand the inputs and failure semantics of the remove path.
     */
    remove(handle: Pick<ObserverHandle, "dispose" | "captureRequest">): void {
        this.handles.delete(handle);
    }
    /**
     * Public method captureRequest dispatches a request to active observers: returns a response finalization
     * callback: unmatched observers ignore it (captureRequest).
     */
    captureRequest(url: string, data: Exchange["request"]): (response: Exchange["response"] | Error) => void {
        const callbacks = [...this.handles].map((h) => h.captureRequest?.(url, data));
        return (response) => {
            for (const cb of callbacks) cb?.(response);
        };
    }
    /**
     * Public method activeCount returns the number of network observers still registered: for end-of-step assertions
     * that observers have been removed (activeCount).
     */
    activeCount(): number {
        return this.handles.size;
    }
    dispose(): void {
        for (const h of this.handles) h.dispose();
    }
}
/**
 * Public interface NetworkContext provides network observers with runtime dependencies such as the page/context
 * and registry (NetworkContext).
 */
export interface NetworkContext {
    page: Page;
    apiBaseURL: string;
    allowedOrigins: string[];
    registry: ObserverRegistry;
    signal?: AbortSignal;
    deadline?: number;
}
/**
 * Public function responseData reads the response body according to its encoding and limits its size: fails when
 * exceeded: for assertions to extract fields, so callers can understand the responseData path.
 */
export async function responseData(response: Response | APIResponse): Promise<Exchange["response"]> {
    const text = await response.text();
    let body: JsonValue = text,
        bodyKind: Exchange["response"]["bodyKind"] = text ? "text" : "empty";
    if (text) {
        try {
            body = JSON.parse(text) as JsonValue;
            bodyKind = "json";
        } catch {
            /*
             * When the body cannot be parsed as JSON, the original text and its text type are retained, so assertions
             * can still distinguish non-JSON content, an empty response, and a JSON null.
             */
        }
    }
    return {
        status: response.status(),
        body,
        bodyKind,
        headers: response.headers(),
    };
}
/**
 * Public function requestData extracts an assertable data view from a captured request: does not replay the
 * original stream, so callers can understand the requestData path.
 */
export function requestData(request: Request): Exchange["request"] {
    const url = new URL(request.url());
    let body: JsonValue = request.postData();
    if (body !== null) {
        try {
            body = JSON.parse(body) as JsonValue;
        } catch {
            /*
             * When request body parsing fails, the original string is retained, avoiding misclassifying a non-JSON
             * request body as a missing body or a JSON null.
             */
        }
    }
    return {
        method: request.method(),
        path: url.pathname,
        query: queryData(url),
        body,
        headers: request.headers(),
    };
}
/**
 * Public function queryParameters parses URL query parameters into an object: for assertions to read values by name
 * (queryParameters).
 */
export function queryParameters(query: Record<string, JsonValue>): URLSearchParams {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
        for (const item of Array.isArray(value) ? value : [value]) {
            params.append(
                key,
                item !== null && typeof item === "object"
                    ? new TextDecoder().decode(canonicalBytes(item))
                    : String(item),
            );
        }
    }
    return params;
}
/**
 * Public function queryData extracts query or body data fragments from an exchange: for field-level HTTP
 * assertions, so callers can understand the queryData path.
 */
export function queryData(url: URL | URLSearchParams): Record<string, JsonValue> {
    const params = url instanceof URL ? url.searchParams : url;
    return Object.fromEntries(
        [...new Set(params.keys())].map((k) => {
            const v = params.getAll(k);
            return [k, v.length === 1 ? requirePresent(v[0]) : v];
        }),
    );
}
function subset(actual: JsonValue, expected: JsonValue): boolean {
    if (expected === null || typeof expected !== "object" || Array.isArray(expected))
        return isDeepStrictEqual(actual, expected);
    return (
        actual !== null &&
        typeof actual === "object" &&
        !Array.isArray(actual) &&
        Object.entries(expected).every(([k, v]) => Object.hasOwn(actual, k) && subset(requireDefined(actual[k]), v))
    );
}
/**
 * Public function armObserver arms a network observer according to the compiled rule and registers it with
 * ObserverRegistry: it must be disposed when the step ends.
 */
export function armObserver(spec: NetworkObserverV1, ctx: NetworkContext): ObserverHandle {
    const start = Date.now(),
        timeout = Math.min(start + (spec.timeoutMs ?? 15000), ctx.deadline ?? Infinity);
    const queryMatch = spec.queryMatch ? queryData(queryParameters(spec.queryMatch)) : undefined;
    const fixedEnd = spec.window?.mode === "FIXED" ? start + spec.window.durationMs : undefined;
    const records: {
        request?: Request;
        data: Exchange["request"];
        at: number;
        completedAt?: number;
        response?: Exchange["response"];
        error?: Error;
        id: string;
    }[] = [];
    const pending = new Set<Promise<void>>();
    const watchers = new Set<() => void>();
    let disposed = false,
        last = start;
    const notify = () => {
        for (const f of watchers) f();
    };
    function captureRequest(address: string, data: Exchange["request"]) {
        const url = new URL(address);
        const now = Date.now();
        if (disposed || (fixedEnd !== undefined && now > Math.min(timeout, fixedEnd))) return;
        if (
            url.origin !== new URL(ctx.apiBaseURL).origin ||
            !isAllowedOrigin(ctx.allowedOrigins, url.origin) ||
            data.method !== spec.method ||
            url.pathname !== spec.path
        )
            return;
        if ((queryMatch && !subset(data.query, queryMatch)) || (spec.bodyMatch && !subset(data.body, spec.bodyMatch)))
            return;
        const record: (typeof records)[number] = {
            data,
            at: now,
            id: randomUUID(),
        };
        records.push(record);
        last = now;
        notify();
        return record;
    }
    const onRequest = (request: Request) => {
        const r = captureRequest(request.url(), requestData(request));
        if (r) r.request = request;
    };
    const onResponse = (response: Response) => {
        const record = records.find((r) => r.request === response.request());
        if (!record) return;
        const work = responseData(response)
            .then(
                (data) => {
                    record.response = data;
                    record.completedAt = Date.now();
                },
                (e) => {
                    record.error = e instanceof Error ? e : new Error(String(e));
                },
            )
            .finally(() => {
                pending.delete(work);
                notify();
            });
        pending.add(work);
    };
    const onFailed = (request: Request) => {
        const r = records.find((r) => r.request === request);
        if (r) {
            r.error = new Error("NETWORK_REQUEST_FAILED");
            notify();
        }
    };
    function check(): void {
        if (ctx.signal?.aborted) throw new Error("CANCELLED");
        if (disposed) throw new Error("OBSERVER_DISPOSED");
    }
    function changed(until: number): Promise<void> {
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                watchers.delete(done);
                resolve();
            };
            const timer = setTimeout(done, Math.max(0, until - Date.now()));
            watchers.add(done);
        });
    }
    const handle: ObserverHandle = {
        captureRequest(url, data) {
            const r = captureRequest(url, data);
            if (!r) return;
            return (response) => {
                if (response instanceof Error) r.error = response;
                else {
                    r.response = response;
                    r.completedAt = Date.now();
                }
                notify();
            };
        },
        async waitFirst() {
            while (true) {
                check();
                const r = records[0];
                if (r?.error) throw r.error;
                if (r?.response)
                    return {
                        requestId: r.id,
                        request: r.data,
                        response: r.response,
                        durationMs: requirePresent(r.completedAt) - r.at,
                    };
                if (Date.now() >= timeout) throw new Error("NETWORK_TIMEOUT");
                await changed(timeout);
            }
        },
        async finalize() {
            const settled = Date.now();
            // Ordinary observers must match at least one request before the deadline but need not wait for the
            // response body to complete; windows specifying an exact count verify the count after closing.
            if (spec.expectedCount === undefined) {
                const acquisitionEnd = Math.min(timeout, fixedEnd ?? Infinity);
                while (records.length === 0) {
                    check();
                    if (Date.now() >= acquisitionEnd) throw new Error("NETWORK_TIMEOUT");
                    await changed(acquisitionEnd);
                }
                if (requirePresent(records[0]).at > acquisitionEnd) throw new Error("NETWORK_TIMEOUT");
            }
            while (true) {
                check();
                const end =
                    fixedEnd ??
                    Math.max(settled, last) +
                        (spec.window?.mode === "UNTIL_ACTION_SETTLED" ? (spec.window.quietMs ?? 500) : 500);
                const now = Date.now();
                if (now >= end && (fixedEnd === undefined || end <= timeout)) break;
                if (now >= timeout) throw new Error("NETWORK_TIMEOUT");
                await changed(Math.min(end, timeout));
            }
            check();
            const first = records[0];
            const ambiguous =
                records.length > 1 &&
                (spec.retryPolicy !== "ALLOW_MATCHING_RETRIES" ||
                    records.some((r) => !isDeepStrictEqual(r.data, requirePresent(first).data)));
            if (ambiguous) throw new Error("AMBIGUOUS_REQUEST");
            if (spec.expectedCount !== undefined && records.length !== spec.expectedCount)
                throw new Error("REQUEST_COUNT_MISMATCH");
            return {
                observerId: spec.id,
                matchedCount: records.length,
                windowMode: spec.window?.mode ?? "UNTIL_ACTION_SETTLED",
                durationMs: Date.now() - start,
                ambiguous,
                requests: records.map((r) => ({
                    requestId: r.id,
                    method: spec.method,
                    path: r.data.path,
                    ...(r.response ? { status: r.response.status } : {}),
                })),
            };
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            ctx.page.off("request", onRequest);
            ctx.page.off("response", onResponse);
            ctx.page.off("requestfailed", onFailed);
            ctx.signal?.removeEventListener("abort", notify);
            ctx.registry.remove(handle);
            notify();
        },
    };
    ctx.page.on("request", onRequest);
    ctx.page.on("response", onResponse);
    ctx.page.on("requestfailed", onFailed);
    ctx.signal?.addEventListener("abort", notify);
    ctx.registry.add(handle);
    return handle;
}
