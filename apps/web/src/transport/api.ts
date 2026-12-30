/**
 * This module provides the /api/v1 transport layer for Cookie/CSRF sessions, so feature adapters
 * reuse the same credential boundary. Write requests must be same-origin and must not persist
 * secrets to disk. Only AUTHENTICATION_REQUIRED for the current session broadcasts an expiry
 * event; other credential errors are still presented by callers. Non-GET writes carry the
 * in-memory CSRF token owned by the current identity.
 */

import { agentFormRequestHeader } from "./agent-form-origin";
import { controlInput, controlRoute, controlView } from "./control";
import { tracedFetch } from "./traced-fetch";
export { inheritAgentFormSignal, scopeAgentFormSignal } from "./agent-form-origin";
let csrfToken = "";
/**
 * Read the current cookie at dispatch time because another tab can rotate it between requests. Use the
 * last in-memory token only when the document has no readable cookie value.
 */
function currentCsrf() {
    return (
        (typeof document === "undefined" ? "" : /(?:^|;\s*)veriq_csrf=([^;]+)/.exec(document.cookie)?.[1]) || csrfToken
    );
}
let sessionOwner = 0;
// A hard navigation does not unmount React. Release only receipts held by this document and session.
// A page in the back-forward cache is still live and will reuse its registered queries.
const tableQueries = new Map<string, number>();
/**
 * Try to close outstanding query handles on document exit. A page restored from the back-forward cache
 * will still own its views, and a replacement identity must never inherit the old session's cleanup
 * work.
 */
function releaseTableQueries(event: PageTransitionEvent) {
    if (event.persisted) return;
    for (const [path, owner] of tableQueries) {
        if (owner === sessionOwner) void request(path, "DELETE").catch(() => {});
    }
    tableQueries.clear();
}

let authRequest: AbortController | undefined;
let pendingSessionEnd: { owner: number; observedExpiry: boolean } | undefined;

// Only a login that establishes a new identity immediately revokes session side-effect permission from
// old requests; the generation advances after logout completes or the current session genuinely
// expires, ensuring that a real current-identity expiry can still reach the login page while logout
// has not yet returned.
function ownsSession(owner: number, signal?: AbortSignal): boolean {
    return owner === sessionOwner && !signal?.aborted;
}
function expireSession(owner: number, code: unknown, signal?: AbortSignal): void {
    // Enrollment codes, service-account credentials and wrong login passwords are not platform user
    // session expiries; keep the original ApiError for the request caller, and let only a missing
    // authentication on the current session affect the global identity, never silently swallowing
    // business errors.
    if (code !== "AUTHENTICATION_REQUIRED" || !ownsSession(owner, signal)) return;
    if (pendingSessionEnd?.owner === owner) {
        // When a password change or revocation has been committed, concurrent requests may receive the
        // expiry notice first. Give the initiating page a chance to publish this operation's receipt.
        pendingSessionEnd.observedExpiry = true;
        return;
    }
    sessionOwner += 1;
    window.dispatchEvent(new Event("veriq:session-expired"));
}
/**
 * The desktop host adapter replaces only the business transport without changing the page's data
 * contract; Web continues to use same-origin Cookies by default. The injector maps paths to finite
 * operation identifiers, while the host still verifies the real permission independently.
 */
export interface HostTransport {
    /**
     * Shared pages hand relative business paths, methods and bodies to the host compatibility layer
     * for mapping and cannot choose the authentication source or browser Cookies themselves; the
     * signal discards results from cancelled views, while the ultimate host still independently
     * validates the finite operation and workspace parameters.
     */
    json(
        path: string,
        method: string,
        data?: unknown,
        signal?: AbortSignal,
        headers?: Record<string, string>,
    ): Promise<unknown>;
    /**
     * The report stream exposes a standard Response for the existing SSE parser, but the underlying
     * data comes from a finite handle the host pulls chunk by chunk; the cancellation signal must
     * release that handle, and page cancellation cannot be implemented merely as ignoring later
     * events.
     */
    stream(path: string, data: unknown, signal: AbortSignal): Promise<Response>;
    /**
     * The binary compatibility entry is only for generated source code the host explicitly opens; a
     * Response does not mean the page gains general download permission. Signed package installation
     * and raw evidence use their own native entries and cannot bypass authorization confirmation
     * through this method.
     */
    binary(path: string, signal?: AbortSignal): Promise<Response>;
}
let hostTransport: HostTransport | undefined;
/**
 * Let shared features select capabilities after host installation. This flag describes routing only.
 * The host still decides which individual operation the current identity may perform.
 */
export function usesHostTransport() {
    return !!hostTransport;
}
// Retain the original subscription owner for errors that arrive inside an otherwise successful stream.
// Weak keys allow a discarded response and its cancellation signal to be collected together.
const streamOwners = new WeakMap<Response, { owner: number; signal: AbortSignal }>();
/**
 * Host transport for shared views may be initialized only once; the desktop build entry installs the
 * adapter before mounting React. The normal Web entry never calls this function, so the existing
 * same-origin session and CSRF handling stay unchanged.
 */
export function installHostTransport(transport: HostTransport): void {
    if (hostTransport) throw new Error("HOST_TRANSPORT_ALREADY_INSTALLED");
    hostTransport = transport;
}
/**
 * Binary reads keep the server's current permission checks and redirect prohibition; the desktop host
 * may read generated source and verified attachment bytes for a named download operation.
 * Native saves for raw evidence and signed packages can keep bytes out of the renderer process.
 */
export async function binaryRequest(path: string, signal?: AbortSignal): Promise<Response> {
    if (hostTransport) return hostTransport.binary(path, signal);
    const owner = sessionOwner;
    const response = await tracedFetch("web.api.binary", path, {
        credentials: "same-origin",
        signal,
        redirect: "error",
    });
    // A successful binary response must not be consumed as JSON; on failure only clone the JSON error
    // envelope to determine the current session. Return the original Response as-is to the existing
    // download adapter, preserving its error handling and byte ownership.
    if (response.status === 401) {
        const body = await response.clone().json();
        expireSession(owner, body.code, signal);
    }
    signal?.throwIfAborted();
    return response;
}

/**
 * Map non-2xx JSON bodies to errors carrying code/status/requestId for consistent display by Notice
 * and adapters. Only a missing authentication for the current identity triggers the global expiry
 * event; stale responses and other credential errors retain their original status, error code and
 * request identifier, so business callers can handle them according to their own request ownership.
 */
export class ApiError extends Error {
    constructor(
        public code: string,
        message: string,
        public status: number,
        public requestId: string,
    ) {
        super(message);
    }
}
/**
 * A body already produced by a JSON serializer can be sent directly; host IPC still receives a plain JSON object.
 */
class SerializedJsonBody {
    constructor(readonly text: string) {}
}
/**
 * Send a complete JSON document produced by the caller's serializer. Browser transport forwards the
 * encoded text once. Host transport parses it back to a value so IPC receives the same shape as an
 * ordinary object request.
 */
export function requestSerialized<T>(path: string, method: string, text: string, signal?: AbortSignal): Promise<T> {
    return request<T>(path, method, new SerializedJsonBody(text), signal);
}
/**
 * Generic JSON request: same-origin Cookie, optional AbortSignal, and a refresh of the in-memory
 * csrfToken on success. Paths are relative to /api/v1; business adapters should pass paths that
 * already include workspaceId and must not join scopes at this layer.
 */
export async function request<T>(
    path: string,
    method = "GET",
    data?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
): Promise<T> {
    // Recover the form origin from the caller's signal before combining cancellation sources. A newly
    // composed signal would otherwise lose its association with the initiating Agent turn.
    const requestHeaders = { ...headers, ...agentFormRequestHeader(path, method, signal) };
    if (hostTransport)
        return (await hostTransport.json(
            path,
            method,
            data instanceof SerializedJsonBody ? JSON.parse(data.text) : data,
            signal,
            requestHeaders,
        )) as T;
    const endsOwnSessions = method === "POST" && ["/account/password", "/account/sessions/revoke"].includes(path);
    const changesCookie = endsOwnSessions || (method === "POST" && ["/auth/login", "/auth/logout"].includes(path));
    let authentication: AbortController | undefined;
    if (changesCookie) {
        // The browser may apply Set-Cookie before fetch returns, so checking the generation only after
        // parsing the body is insufficient; cancel the old authentication request before sending the
        // new one, preventing an old logout response from later clearing the same-named Cookie of a
        // new login.
        authRequest?.abort();
        authentication = new AbortController();
        authRequest = authentication;
        if (path === "/auth/login") sessionOwner += 1;
    }
    // A login can be superseded by a newer authentication operation or cancelled by its screen. Listen
    // to both sources while leaving unrelated requests on their original signal.
    const active = authentication
        ? signal
            ? AbortSignal.any([signal, authentication.signal])
            : authentication.signal
        : signal;
    // Retain the committed creation receipt for compensating close by the same account; an independent
    // timeout bounds how long an unmounted view and the source body wait for the receipt.
    const sample = data && typeof data === "object" && "samplePage" in data ? data.samplePage : undefined;
    const createTable = method === "POST" && /^\/workspaces\/[^/]+\/table-queries$/.test(path);
    const closeTable = method === "DELETE" && /^\/workspaces\/[^/]+\/table-queries\/[^/]+$/.test(path);
    // Remove the local registration when closing begins. A subsequent pagehide must not start another
    // close for the same handle while this request is in flight.
    if (closeTable) tableQueries.delete(path);
    // A preview without a sample ID may allocate a new server-side query. Allow the response to arrive
    // after view cancellation so the original account can close it. Requests using an existing sample
    // already know which handle to release.
    const retainCreate =
        createTable ||
        (method === "POST" &&
            path.endsWith("/http-preview") &&
            !!sample &&
            typeof sample === "object" &&
            !("id" in sample));
    if (retainCreate) active?.throwIfAborted();
    const owner = sessionOwner;
    // Carry any observed expiry forward when one session-ending operation supersedes another. Losing
    // that observation could leave the UI authenticated after the replacement operation fails.
    const sessionEnd = endsOwnSessions
        ? { owner, observedExpiry: pendingSessionEnd?.owner === owner && pendingSessionEnd.observedExpiry }
        : undefined;
    if (sessionEnd) pendingSessionEnd = sessionEnd;
    try {
        const route = controlRoute(path, method);
        const verb = method;
        const input = controlInput(path, method, data);
        const csrf = currentCsrf();
        const response = await tracedFetch("web.api.json", route, {
            method: verb,
            ...(closeTable && { keepalive: true }),
            credentials: "same-origin",
            signal: retainCreate ? AbortSignal.timeout(60_000) : active,
            headers: {
                ...requestHeaders,
                "Content-Type": "application/json",
                ...(verb !== "GET" ? { "X-CSRF-Token": csrf } : {}),
            },
            ...(input === undefined
                ? {}
                : { body: input instanceof SerializedJsonBody ? input.text : JSON.stringify(input) }),
        });
        // Only query closure admits a successful response with no JSON body here. Other calls rely on
        // decoding the envelope before publishing data or applying identity changes.
        const empty = response.status === 204 && closeTable;
        const body = empty
            ? {}
            : await response.json().catch((error: unknown) => {
                  // Preserve the HTTP status without showing a gateway response as UI text.
                  if (response.status < 500) throw error;
                  return {
                      code: "SERVER_RESPONSE_ERROR",
                      message: "Server response unavailable",
                      requestId: response.headers.get("X-Request-Id") ?? "",
                  };
              });
        // A successful creation receipt can outlive its owning view, but it must never move across a
        // login boundary. Failed creations have no handle to recover and follow normal cancellation.
        if (!retainCreate || !response.ok) active?.throwIfAborted();
        if (retainCreate && response.ok && owner !== sessionOwner)
            throw new DOMException("Session changed", "AbortError");
        if (response.status === 401) expireSession(owner, body.code, active);
        if (!response.ok) throw new ApiError(body.code, body.message, response.status, body.requestId);
        // Only a live request from the current generation may refresh shared credentials. Otherwise a
        // delayed response could replace a newer login's token even if its own component ignores the
        // result.
        if (ownsSession(owner, active) && typeof body.data?.csrfToken === "string") csrfToken = body.data.csrfToken;
        if (changesCookie && path !== "/auth/login" && ownsSession(owner, active)) sessionOwner += 1;
        if (
            createTable &&
            typeof window !== "undefined" &&
            typeof body?.id === "string" &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(body.id)
        ) {
            // Track only validated server-issued IDs. Store the relative close path together with the
            // original owner so later cleanup can issue a scoped request without retaining the table
            // contents.
            if (!tableQueries.size) window.addEventListener("pagehide", releaseTableQueries);
            tableQueries.set(path + "/" + body.id, owner);
        }
        return controlView(path, method, body) as T;
    } finally {
        if (sessionEnd && pendingSessionEnd === sessionEnd) {
            pendingSessionEnd = undefined;
            // After a successful receipt, the initiating page actively refreshes its identity. When the
            // request fails, re-send a previously confirmed real expiry event so an old identity does not
            // linger.
            if (sessionEnd.observedExpiry) expireSession(owner, "AUTHENTICATION_REQUIRED");
        }
        // When an old request ends, release only the controller it owns and never erase the cancellation
        // handle of a newer login or logout; Cookie facts from an already completed request cannot be
        // retracted by a generation check, and the related header ordering still requires real-browser
        // acceptance.
        if (authentication && authRequest === authentication) authRequest = undefined;
    }
}
/**
 * POST streaming transport: attaches CSRF and returns the raw Response for SSE parsing, also throwing
 * ApiError on failure. Callers are responsible for cancelling the reader and releasing the lock.
 * CloudReportAdapter.subscribe uses it to pull runs/.../events/stream and must not buffer the whole
 * package in memory.
 */
export async function streamRequest(path: string, data: unknown, signal: AbortSignal) {
    if (hostTransport) return hostTransport.stream(path, data, signal);
    const owner = sessionOwner;
    const response = await tracedFetch("web.api.stream", path, {
        method: "POST",
        credentials: "same-origin",
        signal,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": currentCsrf() },
        body: JSON.stringify(data),
    });
    if (!response.ok) {
        const body = await response.json().catch((error: unknown) => {
            // A gateway can return an HTML error before the stream opens. Only the designated
            // availability statuses receive a synthetic transport code. Other malformed responses must
            // retain their parsing failure.
            if (![502, 503, 504].includes(response.status)) throw error;
            return { code: "STREAM_TRANSPORT_UNAVAILABLE", message: "Stream temporarily unavailable", requestId: "" };
        });
        signal.throwIfAborted();
        if (response.status === 401) expireSession(owner, body.code, signal);
        throw new ApiError(body.code, body.message, response.status, body.requestId);
    }
    signal.throwIfAborted();
    // Associate ownership with the exact Response consumed by the event parser. A later stream on the
    // same path may belong to a different session.
    streamOwners.set(response, { owner, signal });
    return response;
}

// The reconnect wait ends when the subscription is cancelled; both timer expiry and cancellation
// clear the timer and remove the listener, avoiding pending callbacks.
export function waitForStreamRetry(milliseconds: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
        function finish() {
            clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
        }
        const timer = setTimeout(finish, milliseconds);
        signal.addEventListener("abort", finish, { once: true });
    });
}

/**
 * A real SSE authorization frame after HTTP 200 still belongs to the original request; invalidate the
 * session only for an explicit AUTHENTICATION_REQUIRED while ownership remains valid. Report retention
 * expiry is the 410 domain terminal state and workspace permission changes are 403; neither may sign
 * out a healthy user.
 */
export function streamAuthorizationError(response: Response, payload: unknown): ApiError {
    const code =
        payload !== null && typeof payload === "object" && "code" in payload && typeof payload.code === "string"
            ? payload.code
            : "REPORT_ACCESS_CHANGED";
    const owner = streamOwners.get(response);
    if (code === "AUTHENTICATION_REQUIRED" && owner) expireSession(owner.owner, code, owner.signal);
    const status = code === "REPORT_EXPIRED" ? 410 : code === "AUTHENTICATION_REQUIRED" ? 401 : 403;
    const message =
        code === "REPORT_EXPIRED"
            ? "Report has expired."
            : code === "AUTHENTICATION_REQUIRED"
              ? "Please sign in"
              : "Report access changed. Reload after signing in or confirming Workspace access.";
    return new ApiError(code, message, status, response.headers.get("X-Request-ID") ?? "");
}
