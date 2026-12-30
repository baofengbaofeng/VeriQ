import { browserLog } from "./browser-logging";

/**
 * Generate fixed-width hexadecimal identifiers for the trace headers. An all-zero value is reserved,
 * and each byte needs two digits to preserve leading zeroes.
 */
function newId(length: number): string {
    const bytes = new Uint8Array(length);
    do {
        crypto.getRandomValues(bytes);
    } while (bytes.every((byte) => byte === 0));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Accept only well-formed correlation IDs from the peer. Fall back to the local identifier when an
 * intermediary strips or rewrites a header so the diagnostic remains searchable.
 */
function responseId(response: Response, header: string, pattern: RegExp, fallback: string): string {
    const value = response.headers.get(header);
    return value && pattern.test(value) ? value.toLowerCase() : fallback;
}

/**
 * Instrument a single browser request through response headers. Timing ends before body consumption so
 * JSON, binary downloads and long-lived event streams share a comparable measurement. The caller
 * retains the response and its error semantics.
 */
export async function tracedFetch(
    operation: "web.api.binary" | "web.api.json" | "web.api.stream",
    path: string,
    options: RequestInit,
): Promise<Response> {
    const headers = new Headers(options.headers);
    const providedTrace = headers.get("x-trace-id");
    const traceid =
        providedTrace && /^(?!0{32}$)[0-9a-f]{32}$/i.test(providedTrace) ? providedTrace.toLowerCase() : newId(16);
    // Preserve a valid trace across related calls but allocate fresh span identifiers for each
    // exchange. A retry should remain distinguishable from the original attempt in the same trace.
    const spanid = newId(8);
    const cspanid = newId(8);
    headers.set("x-trace-id", traceid);
    headers.set("x-cspanid", cspanid);
    const start = performance.now();
    let response: Response;
    try {
        response = await fetch(`/api/v1${path}`, { ...options, headers });
    } catch (error) {
        // A rejected fetch has no trusted HTTP status. Emit a bounded failure class without copying the
        // URL or exception text, then preserve the original error for the caller's retry logic.
        browserLog("ERROR", "_com_http_failure", {
            traceid,
            spanid,
            cspanid,
            operation,
            proc_time: (performance.now() - start) / 1000,
            errno: options.signal?.aborted ? "ABORTED" : "FETCH_FAILED",
            errmsg: options.signal?.aborted ? "Request aborted" : "Network request failed",
        });
        throw error;
    }
    // Keep the outbound correlation value even when a downstream service reports its own span. Add the
    // returned identifier only when it is valid and differs from the one sent.
    const responseSpan = responseId(response, "x-cspanid", /^(?!0{16}$)[0-9a-f]{16}$/i, cspanid);
    const fields = {
        traceid: responseId(response, "x-trace-id", /^(?!0{32}$)[0-9a-f]{32}$/i, traceid),
        spanid,
        cspanid,
        ...(responseSpan === cspanid ? {} : { response_spanid: responseSpan }),
        operation,
        proc_time: (performance.now() - start) / 1000,
    };
    if (response.ok) browserLog("NOTICE", "_com_http_success", { ...fields, status: response.status });
    else browserLog("ERROR", "_com_http_failure", { ...fields, errno: response.status, errmsg: "HTTP request failed" });
    return response;
}
