import { diagnosticFetch } from "@veriq/runtime/diagnostics";
import type { Session } from "electron";
import { type NativeAuthorization, OAuthTransportUnavailable } from "./oauth";
import { createHash } from "node:crypto";
import { attachmentFileBytes, type PlatformComponents } from "@veriq/contracts";
import type { CloudOperation } from "../../shared/operations.generated";
import { isSaveOperation, parseSchema, resolveOperation, type ResolvedOperation } from "../ipc/policy";
import { object } from "../../shared/ipc-payload.js";
import { isTransientGateway, isTransientNetworkError } from "../transport";

type S = PlatformComponents["schemas"];
/**
 * Public sign-in state contains only the current user profile and expiry time, and OAuth credentials are held only by
 * the host; the separate projection avoids passing credential fields from the complete server session to the page.
 */
export type PublicSession = Pick<S["SessionDTO"], "user" | "expiresAt">;

// The host uses the server's per-employee query quota and idle deadline, and an in-flight creation also reserves a
// slot so a receipt cannot arrive without being registered.
const maxIssuedTables = 32;
const tableIdleMs = 30 * 60_000;
type IssuedTable = {
    params: { workspaceId: string; queryId: string };
    identity: AbortSignal;
    scope: AbortSignal;
    expiresAt: number;
    activeRequests: number;
    closing?: Promise<unknown>;
};

export class HostHttpError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
    ) {
        super(code);
    }
}

/**
 * The control address configuration accepts only a complete HTTPS Origin or a local development HTTP Origin, rejecting
 * paths, user information, and query strings; an issuer label in a package cannot replace this explicitly configured
 * authentication destination.
 */
export function controlOrigin(value: string): string {
    if (!URL.canParse(value)) throw new Error("CONTROL_ORIGIN_INVALID");
    const url = new URL(value);
    if (
        url.username ||
        url.password ||
        url.pathname !== "/" ||
        url.search ||
        url.hash ||
        !(
            url.protocol === "https:" ||
            (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        )
    )
        throw new Error("CONTROL_ORIGIN_INVALID");
    return url.origin;
}

/**
 * Employee business transport sends only the host-held OAuth access token, and the fixed control Origin and restricted
 * operations become invalid immediately after an employee or workspace switch.
 */
export class HostSession {
    private lifetime = new AbortController();
    private tableReceipts = new AbortController();
    private readonly issuedTables = new Set<IssuedTable>();
    private readonly pendingTableCreates = new Set<symbol>();
    private authentication: Promise<unknown> = Promise.resolve();
    private retired = false;
    private streams = new Map<string, ReadableStreamDefaultReader<Uint8Array>>();
    private pendingStreams = new Map<string, AbortController>();
    workspace: S["WorkspaceDTO"] | undefined;
    user: PublicSession | undefined;
    readonly origin: string;

    /**
     * The host receives the fixed Origin, restricted network adapter, and independent OAuth authorizer, and public
     * state contains no credentials; device registration and execution tokens use a separate background channel.
     */
    constructor(
        private readonly session: Pick<Session, "fetch" | "clearStorageData">,
        origin: string,
        private readonly onInvalidate?: () => void,
        private readonly oauth?: NativeAuthorization,
    ) {
        this.origin = controlOrigin(origin);
    }

    /**
     * Business requests obtain the current access token before checking the request generation, uniformly omitting
     * Cookie, Origin, and CSRF; an old request cannot be sent under the new employee identity.
     */
    private async response(
        operation: ResolvedOperation,
        lifetime = this.lifetime.signal,
        owner = lifetime,
        dispatchScope?: AbortSignal,
    ): Promise<Response> {
        if (this.retired) throw new Error("HOST_SESSION_CHANGED");
        if (!this.oauth) throw new Error("OAUTH_NOT_CONFIGURED");
        let token: string;
        try {
            token = await this.oauth.accessToken();
        } catch (error) {
            if (!owner.aborted && !(error instanceof OAuthTransportUnavailable)) this.invalidate();
            throw error;
        }
        // If the workspace switches while waiting for a token, cancel the not-yet-sent creation request; sent requests
        // still receive a receipt for cleanup under the original employee identity.
        if (lifetime.aborted || dispatchScope?.aborted) throw new Error("HOST_SESSION_CHANGED");
        const connection = operation.kind === "stream" ? new AbortController() : undefined;
        const timer = connection
            ? setTimeout(() => connection.abort(new DOMException("Timed out", "TimeoutError")), 60000)
            : undefined;
        const deadline = connection?.signal ?? AbortSignal.timeout(60000);
        try {
            return await diagnosticFetch(
                this.session.fetch.bind(this.session),
                "desktop.control",
                this.origin + operation.path,
                {
                    method: operation.method,
                    credentials: "omit",
                    redirect: "error",
                    signal: AbortSignal.any([lifetime, deadline]),
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${token}`,
                        ...(operation.agentFormTurnId ? { "X-VeriQ-Agent-Form": operation.agentFormTurnId } : {}),
                        ...(operation.idempotencyKey ? { "Idempotency-Key": operation.idempotencyKey } : {}),
                    },
                    ...(operation.data === undefined ? {} : { body: JSON.stringify(operation.data) }),
                },
            );
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Ordinary JSON responses enforce a thirty-two MiB limit through streaming reads, and error responses cannot
     * bypass it; only standard uppercase error codes pass through to the interface, and server-returned HTML, arbitrary
     * exception text, or a missing data envelope never become a trusted DTO. Each read accumulates actual bytes before
     * storing the chunk.
     * Exceeding the limit enters finally immediately to cancel the reader. A successful read also releases the stream,
     * so an old response does not occupy the connection. Buffer merging happens after the limit check.
     * A JSON.parse failure is rejected directly, never returning an empty success object. object rejects arrays or
     * non-object envelopes.
     * Non-success status distinguishes authentication problems only after reading the error code. ENROLLMENT_INVALID is
     * a device-flow error and cannot revoke a still-valid ordinary employee sign-in.
     * Other 401s revoke the user summary, workspace, and old subscriptions. HTTP success without a data field is also
     * treated as a protocol error.
     * Sign-in state is projected separately as a credential-free public result.
     */
    private async json(
        operation: ResolvedOperation,
        lifetime = this.lifetime.signal,
        { owner = lifetime, dispatchScope }: { owner?: AbortSignal; dispatchScope?: AbortSignal } = {},
    ): Promise<unknown> {
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        const response = await this.response(operation, lifetime, owner, dispatchScope);
        if (lifetime.aborted) {
            await response.body?.cancel();
            throw new Error("HOST_SESSION_CHANGED");
        }
        if (response.status === 204 && operation.method === "DELETE" && /\/table-queries\/[^/]+$/.test(operation.path))
            return;
        const reader = response.body?.getReader();
        const parts: Uint8Array[] = [];
        let length = 0;
        if (reader)
            try {
                while (true) {
                    const part = await reader.read();
                    if (part.done) break;
                    length += part.value.length;
                    if (length > 32 * 1024 * 1024) throw new Error("HOST_RESPONSE_LIMIT");
                    parts.push(part.value);
                }
            } finally {
                await reader.cancel();
            }
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        const envelope = object(JSON.parse(Buffer.concat(parts).toString("utf8")));
        if (!response.ok) {
            if (!owner.aborted && response.status === 401 && envelope.code !== "ENROLLMENT_INVALID") this.invalidate();
            throw new HostHttpError(
                response.status,
                typeof envelope.code === "string" && /^[A-Z_]{1,80}$/.test(envelope.code)
                    ? envelope.code
                    : "CLOUD_REQUEST_FAILED",
            );
        }
        if (!Object.hasOwn(envelope, "data")) throw new Error("INVALID_HOST_RESPONSE");
        const data = envelope.data;
        return data;
    }

    private serializeAuthentication<T>(work: () => Promise<T>, changesIdentity = false): Promise<T> {
        // The same host completes employee authorization and upstream cleanup in request order; an old logout must
        // finish first, preventing another refresh credential from being deleted after a new sign-in.
        const next = this.authentication.then(async () => {
            if (this.retired) throw new Error("HOST_SESSION_CHANGED");
            if (!changesIdentity) return work();
            const receipts = this.tableReceipts;
            this.revokeTables();
            try {
                return await work();
            } finally {
                if (this.tableReceipts === receipts) this.tableReceipts = new AbortController();
            }
        });
        this.authentication = next.catch(() => {});
        return next;
    }

    /**
     * Cancel only terminates the current host wait for system-browser authorization and does not expose the callback
     * address, state random value, or any reusable authentication credential to the renderer.
     */
    cancelLogin(): void {
        this.oauth?.cancel();
    }

    /**
     * The XML of a safe CI summary is given only to the native save entry, and the host still validates the fixed
     * operation, current workspace, and payload limit, so it cannot become an arbitrary download channel.
     */
    async download(operation: CloudOperation): Promise<Uint8Array> {
        if (!isSaveOperation(operation.operation)) throw new Error("IPC_OPERATION_DENIED");
        const lifetime = this.lifetime.signal;
        const response = await this.response(resolveOperation(operation, this.workspace?.id));
        if (!response.ok) throw new Error("DOWNLOAD_DENIED");
        const bytes = await this.bytes(
            response,
            operation.operation === "getCIJUnit" ? 1024 * 1024 : attachmentFileBytes,
        );
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        return bytes;
    }

    /**
     * Sign-in only starts host system-browser authorization and then calls the same server session endpoint to confirm
     * the employee; the renderer always receives only the user profile and expiry time.
     */
    login(): Promise<PublicSession> {
        return this.serializeAuthentication(async () => {
            if (!this.oauth) throw new Error("OAUTH_NOT_CONFIGURED");
            this.invalidate();
            const lifetime = this.lifetime.signal;
            await this.oauth.login();
            const value = parseSchema(
                "SessionDTO",
                await this.json(resolveOperation({ operation: "session" }, undefined)),
            );
            if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
            this.invalidate(false);
            this.user = { user: value.user, expiresAt: value.expiresAt };
            return this.user;
        }, true);
    }

    /**
     * Recovery uses the platform-protected refresh credential to obtain a new access token, and then the server checks
     * the current employee and authorization family; a local cache cannot prove the session is valid.
     */
    restore(): Promise<PublicSession> {
        return this.serializeAuthentication(async () => {
            const lifetime = this.lifetime.signal;
            const value = parseSchema(
                "SessionDTO",
                await this.json(resolveOperation({ operation: "session" }, undefined)),
            );
            if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
            if (this.user && this.user.user.id !== value.user.id) this.invalidate(false);
            this.user = { user: value.user, expiresAt: value.expiresAt };
            return this.user;
        });
    }

    /**
     * Business operations validate the name, payload, and workspace along the shared production contract, and the
     * current role is still decided by the server; binary evidence uses a separate native delivery entry.
     */
    async cloud(operation: CloudOperation): Promise<unknown> {
        if (operation.operation === "session") return { ...(await this.restore()), csrfToken: "not-applicable" };
        if (operation.operation === "logout") {
            await this.logout();
            return {};
        }
        const workspace = this.workspace;
        const lifetime = this.lifetime.signal;
        const resolved = resolveOperation(operation, workspace?.id);
        if (operation.operation === "downloadDefectAttachment") {
            return this.download(operation);
        }
        if (resolved.kind !== "json" && resolved.kind !== "source") throw new Error("IPC_OPERATION_DENIED");
        if (resolved.kind === "source" && "query" in operation && operation.query?.path) {
            const response = await this.response(resolved);
            if (!response.ok) throw new Error("SOURCE_DOWNLOAD_FAILED");
            const data = await this.bytes(response, 1024 * 1024);
            if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
            return data;
        }
        if (operation.operation === "previewHttpDataset" && operation.data.samplePage) {
            const sample = operation.data.samplePage;
            if (!("id" in sample)) return this.createTable(resolved, operation.params.workspaceId, lifetime, true);
            const issued = this.findTable({ workspaceId: operation.params.workspaceId, queryId: sample.id });
            if (issued) return this.accessTable(issued, resolved, lifetime);
        }
        if (operation.operation === "createTableQuery")
            return this.createTable(resolved, operation.params.workspaceId, lifetime);
        if (
            operation.operation === "queryTableRows" ||
            operation.operation === "replaceTableQuery" ||
            operation.operation === "closeTableQuery"
        ) {
            const table = this.findTable(operation.params);
            if (table) return this.accessTable(table, resolved, lifetime);
        }
        const data = await this.json(resolved);
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        if (operation.operation === "changePassword" || operation.operation === "revokeAccountSessions") {
            this.invalidate();
            await this.oauth?.logout();
        }
        if (operation.operation === "renameWorkspace" && workspace === this.workspace && workspace) {
            this.workspace = parseSchema("WorkspaceDTO", data);
        }
        if (operation.operation === "archiveWorkspace" && workspace === this.workspace && workspace) {
            this.workspace = { ...workspace, archived: true };
        }
        return data;
    }

    /**
     * Only the host may backfill the current employee's own pending events to the fixed control endpoint; background
     * failures are retried by the outbox.
     */
    async uploadAudit(userId: string, events: S["DesktopAuditEvent"][]): Promise<string[]> {
        const lifetime = this.lifetime.signal;
        if (!this.oauth || this.user?.user.id !== userId || this.retired) throw new Error("HOST_SESSION_CHANGED");
        const token = await this.oauth.accessToken();
        if (lifetime.aborted || this.user?.user.id !== userId) throw new Error("HOST_SESSION_CHANGED");
        const response = await this.session.fetch(this.origin + "/api/v1/audit/desktop-events", {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(parseSchema("DesktopAuditBatch", { events })),
            credentials: "omit",
            redirect: "error",
            signal: AbortSignal.any([lifetime, AbortSignal.timeout(5000)]),
        });
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error("DESKTOP_AUDIT_UPLOAD_FAILED");
        }
        const body = JSON.parse(Buffer.from(await this.bytes(response, 16 * 1024)).toString("utf8"));
        if (lifetime.aborted || this.user?.user.id !== userId) throw new Error("HOST_SESSION_CHANGED");
        const result = parseSchema("DesktopAuditReceiptEnvelope", body).data.accepted;
        const accepted = new Set(result);
        if (
            result.length !== events.length ||
            accepted.size !== events.length ||
            events.some(({ id }) => !accepted.has(id))
        )
            throw new Error("INVALID_DESKTOP_AUDIT_RECEIPT");
        return result;
    }

    private findTable(params: IssuedTable["params"]): IssuedTable | undefined {
        for (const table of this.issuedTables)
            if (table.params.workspaceId === params.workspaceId && table.params.queryId === params.queryId)
                return table;
    }

    private pruneTables(): void {
        const now = Date.now();
        for (const table of this.issuedTables)
            if (!table.closing && table.activeRequests === 0 && table.expiresAt <= now) this.issuedTables.delete(table);
    }

    /**
     * A registration slot is reserved before creation is sent, and only after the same identity receives and validates
     * the server receipt can the issued identifier be used for cross-workspace cleanup.
     * The registration retains the workspace and identity generation, and payload, revision, and query results travel
     * only with the current request.
     */
    private async createTable(operation: ResolvedOperation, workspaceId: string, scope: AbortSignal, sample = false) {
        const identity = this.tableReceipts.signal;
        this.pruneTables();
        if (this.issuedTables.size + this.pendingTableCreates.size >= maxIssuedTables)
            throw new HostHttpError(429, "TABLE_QUERY_LIMIT");
        const slot = Symbol();
        this.pendingTableCreates.add(slot);
        let receipt: S["TableQueryDTO"];
        let payload: unknown;
        try {
            payload = await this.json(operation, identity, { owner: scope, dispatchScope: scope });
            receipt = parseSchema(
                "TableQueryDTO",
                sample && payload && typeof payload === "object" && "context" in payload ? payload.context : payload,
            );
        } finally {
            this.pendingTableCreates.delete(slot);
        }
        if (identity.aborted) throw new Error("HOST_SESSION_CHANGED");
        const params = { workspaceId, queryId: receipt.id };
        const table = this.findTable(params) ?? { params, identity, scope, expiresAt: 0, activeRequests: 0 };
        table.expiresAt = Date.now() + tableIdleMs;
        this.issuedTables.add(table);
        if (scope.aborted) {
            await this.cleanupTable(table);
            throw new Error("HOST_SESSION_CHANGED");
        }
        return sample ? payload : receipt;
    }

    private forgetMissingTable(table: IssuedTable, error: unknown): void {
        if (
            error instanceof HostHttpError &&
            ((error.status === 404 && error.code === "TABLE_QUERY_NOT_FOUND") ||
                (error.status === 410 && error.code === "TABLE_QUERY_EXPIRED"))
        )
            this.issuedTables.delete(table);
    }

    private closeTable(table: IssuedTable): Promise<unknown> {
        if (!table.closing) {
            const close = resolveOperation(
                { operation: "closeTableQuery", params: table.params },
                table.params.workspaceId,
            );
            table.closing = this.json(close, table.identity, { owner: table.scope })
                .then((data) => {
                    this.issuedTables.delete(table);
                    return data;
                })
                .catch((error: unknown) => {
                    this.forgetMissingTable(table, error);
                    throw error;
                })
                .finally(() => {
                    delete table.closing;
                });
        }
        return table.closing;
    }

    /**
     * Read and write requests are still revoked with the current workspace, and a response extends the host
     * registration's idle deadline only after confirming the server used the context.
     * The registration is retained until pending reads finish, preventing a paginated response from losing ownership
     * when it crosses the original idle deadline. Close requests and switch cleanup share the actual network receipt.
     */
    private async accessTable(table: IssuedTable, operation: ResolvedOperation, scope: AbortSignal): Promise<unknown> {
        table.activeRequests++;
        try {
            const closing = operation.method === "DELETE";
            const data = await (closing ? this.closeTable(table) : this.json(operation, scope));
            if (scope.aborted) throw new Error("HOST_SESSION_CHANGED");
            if (!closing) table.expiresAt = Date.now() + tableIdleMs;
            return data;
        } catch (error) {
            this.forgetMissingTable(table, error);
            if (scope.aborted) throw new Error("HOST_SESSION_CHANGED");
            throw error;
        } finally {
            table.activeRequests--;
        }
    }

    /**
     * On switch, first wait for already sent normal close requests to finish; success or confirmed object absence
     * releases the registration, and other failures are compensated once.
     * The host registration is released when compensation ends, and the server idle deadline handles remaining objects
     * on network failure.
     */
    private async cleanupTable(table: IssuedTable): Promise<void> {
        if (table.closing) await table.closing.catch(() => {});
        if (!this.issuedTables.has(table) || table.identity.aborted) return;
        await this.closeTable(table).catch(() => {});
        this.issuedTables.delete(table);
    }

    private revokeTables(): void {
        this.tableReceipts.abort();
        this.issuedTables.clear();
        this.pendingTableCreates.clear();
    }

    /**
     * Workspace selection replaces the window scope only after the server's current membership check, and old
     * subscriptions close at the instant of switching; even with a previous list cache, cached roles may not directly
     * establish new host authorization. First access the target workspace endpoint and reuse the server membership
     * check. If the check fails, the target UUID is not saved as authorized state. On success, abort requests and
     * streams of the original workspace. The ordinary user summary may be retained. The new workspace DTO is assigned
     * after revoking the old scope.
     */
    async select(workspaceId: string): Promise<S["WorkspaceDTO"]> {
        const lifetime = this.lifetime.signal;
        const value = parseSchema(
            "WorkspaceDTO",
            await this.json(resolveOperation({ operation: "getWorkspace", params: { workspaceId } }, workspaceId)),
        );
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        this.clearWorkspace();
        this.pruneTables();
        for (const table of this.issuedTables) if (table.scope === lifetime) void this.cleanupTable(table);
        this.workspace = value;
        return value;
    }

    /**
     * Logout first revokes the VeriQ employee session, then revokes upstream refresh authorization and clears local
     * credentials and old streams; a network failure must be reported and does not affect device identity.
     */
    logout(): Promise<void> {
        return this.serializeAuthentication(async () => {
            try {
                await this.json(resolveOperation({ operation: "logout", data: {} }, this.workspace?.id));
            } finally {
                this.invalidate();
                await this.oauth?.logout();
                await this.session.clearStorageData({ storages: ["cookies"] });
            }
        }, true);
    }

    /**
     * Switching the control platform first cancels unfinished browser authorization and terminates old requests; the
     * old host no longer accepts operations, and the source can be replaced only after existing authentication cleanup
     * completes.
     */
    async retire(): Promise<void> {
        this.oauth?.cancel();
        this.retired = true;
        this.invalidate();
        await this.authentication;
    }

    /**
     * Binary reads require both a response stream and an explicit byte budget from the caller, counting actually
     * received chunks before merging; a missing response body is not an empty-file success, and cancelling the reader
     * covers both limit exceptions and normal completion. Source reads use a one MiB limit. Raw report evidence uses a
     * thirty-two MiB limit.
     * An untrusted Content-Length is not used as the actual length. An empty but present stream may return zero bytes,
     * and the specific consumer continues to judge the format. After merging, a Uint8Array is explicitly constructed to
     * avoid exposing host Buffer capabilities. A network interruption exits along the original failure path of await
     * read. finally cancels the reader belonging to this request. Callers must still check HTTP status and business
     * metadata.
     */
    private async bytes(response: Response, maximum: number): Promise<Uint8Array> {
        const reader = response.body?.getReader(),
            parts: Uint8Array[] = [];
        let size = 0;
        if (!reader) throw new Error("DOWNLOAD_BODY_MISSING");
        try {
            while (true) {
                const part = await reader.read();
                if (part.done) break;
                size += part.value.length;
                if (size > maximum) throw new Error("DOWNLOAD_SIZE_LIMIT");
                parts.push(part.value);
            }
        } finally {
            await reader.cancel();
        }
        return new Uint8Array(Buffer.concat(parts));
    }

    /**
     * Raw cloud evidence first reads the artifact description under the current permission, then downloads through the
     * same session and checks size and SHA256; callers receive only host-local bytes, and the renderer must still go
     * through the native save or view flow. First obtain the currently visible artifact list by Attempt. Select only
     * the entry with the same ID and AVAILABLE status. Download is forbidden when the record exists but is not yet
     * available. The actual download route is still bound to the current workspace. The returned length must equal
     * sizeBytes in the description. The actual SHA256 must equal the digest in the description.
     * Any change is rejected before entering the native view or save flow. Bytes and description are returned together
     * to main without passing through the renderer.
     */
    async artifact(
        workspaceId: string,
        attemptId: string,
        artifactId: string,
    ): Promise<{ bytes: Uint8Array; artifact: S["ReportArtifactDTO"] }> {
        const lifetime = this.lifetime.signal;
        const metadata = parseSchema(
            "ReportArtifactsDTO",
            await this.cloud({
                operation: "getAttemptArtifacts",
                params: { workspaceId, attemptId },
                query: { page: 1, size: 1, q: artifactId },
            }),
        );
        const artifact = metadata.items.find((item) => item.id === artifactId && item.state === "AVAILABLE");
        if (!artifact) throw new Error("ARTIFACT_UNAVAILABLE");
        const response = await this.response(
            resolveOperation(
                {
                    operation: "downloadAttemptArtifact",
                    params: { workspaceId, attemptId, artifactId },
                },
                this.workspace?.id,
            ),
        );
        if (!response.ok) throw new Error("ARTIFACT_DOWNLOAD_DENIED");
        const bytes = await this.bytes(response, 32 * 1024 * 1024);
        if (lifetime.aborted) throw new Error("HOST_SESSION_CHANGED");
        if (bytes.length !== artifact.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256)
            throw new Error("ARTIFACT_CHANGED");
        return { bytes, artifact };
    }

    /**
     * A report stream must come from an explicit report operation and bind the current window workspace, and the host
     * stores only the stream handle; the renderer applies backpressure through chunked pulls and cannot supply another
     * network address or custom authentication headers. Quota counting includes open readers and requests still waiting
     * for HTTP. A random handle is registered as pending before the first await. Thus four slow connections also fill
     * the four limited slots. The current lifecycle signal is saved, and a response return cannot switch to the new
     * epoch. When the session has already switched, cancel the late response body first and then return an explicit
     * failure. An empty response or error HTTP
     * status also cancels the existing response body. Only a valid stream moves to the active reader table. finally
     * releases the pending slot on both success and failure.
     */
    async openStream(operation: CloudOperation, id: string = crypto.randomUUID()): Promise<string> {
        const resolved = resolveOperation(operation, this.workspace?.id);
        if (resolved.kind !== "stream" || this.streams.size + this.pendingStreams.size >= 4)
            throw new Error("STREAM_OPERATION_DENIED");
        if (!/^[0-9a-f-]{36}$/.test(id) || this.pendingStreams.has(id) || this.streams.has(id))
            throw new Error("IPC_PAYLOAD_INVALID");
        const pending = new AbortController();
        const lifetime = AbortSignal.any([this.lifetime.signal, pending.signal]);
        this.pendingStreams.set(id, pending);
        try {
            const response = await this.response(resolved, lifetime).catch((error: unknown) => {
                if (lifetime.aborted) throw new Error("STREAM_SESSION_CHANGED");
                if (isTransientNetworkError(error)) throw new Error("STREAM_TRANSPORT_UNAVAILABLE");
                throw error;
            });
            if (lifetime.aborted) {
                await response.body?.cancel().catch(() => undefined);
                throw new Error("STREAM_SESSION_CHANGED");
            }
            if (!response.ok || !response.body) {
                await response.body?.cancel().catch(() => undefined);
                if (lifetime.aborted) throw new Error("STREAM_SESSION_CHANGED");
                // Before the stream opens, authorization is updated only from the limited HTTP status; error bodies do
                // not enter the rendering layer, and rejection by an old session does not revoke a new session.
                const denied = {
                    401: "AUTHENTICATION_REQUIRED",
                    403: "WORKSPACE_FORBIDDEN",
                    404: "RUN_NOT_FOUND",
                    410: "REPORT_EXPIRED",
                } as Record<number, string>;
                if (response.status === 401) this.invalidate();
                if (isTransientGateway(response.status)) throw new Error("STREAM_TRANSPORT_UNAVAILABLE");
                throw new Error(denied[response.status] ?? "STREAM_OPEN_FAILED");
            }
            this.streams.set(id, response.body.getReader());
            return id;
        } finally {
            if (this.pendingStreams.get(id) === pending) this.pendingStreams.delete(id);
        }
    }

    /**
     * Pull accepts only active stream identifiers created by this session, and every transferred chunk has an explicit
     * limit; the capability is deleted immediately after the stream ends, and old identifiers produced by logout or a
     * switch may not be reused to continue reading old-space reports. A nonexistent handle cannot trigger a new network
     * request. Each IPC pull corresponds to one underlying read.
     * The handle is released when the network read in the current session ends, letting the page reconnect along the
     * existing cursor; late reads after an active close or generation change are still rejected.
     * A single chunk over one MiB closes the entire stream. What is returned is a serialized byte chunk.
     */
    async pullStream(id: string): Promise<{ done: boolean; bytes?: Uint8Array }> {
        const reader = this.streams.get(id);
        if (!reader) throw new Error("STREAM_NOT_FOUND");
        const next = await reader.read().catch(() => {
            if (this.streams.get(id) !== reader) throw new Error("STREAM_NOT_FOUND");
            this.streams.delete(id);
            throw new Error("STREAM_TRANSPORT_UNAVAILABLE");
        });
        if (this.streams.get(id) !== reader) throw new Error("STREAM_NOT_FOUND");
        if (next.done) {
            this.streams.delete(id);
            return { done: true };
        }
        if (next.value.length > 1024 * 1024) {
            await this.closeStream(id);
            throw new Error("STREAM_CHUNK_LIMIT");
        }
        return { done: false, bytes: next.value };
    }

    /**
     * Explicit cancellation of a report subscription applies only to handles owned by that session, and repeatedly
     * closing a finished stream remains idempotent; after the underlying reader is cancelled, the server connection and
     * host memory are no longer occupied by an invalid window. Delete the mapping first, then cancel the underlying
     * reader. Repeated calls during close do not find a second handle.
     * A completed or already cancelled handle can be closed idempotently.
     */
    async closeStream(id: string): Promise<void> {
        this.pendingStreams.get(id)?.abort();
        this.pendingStreams.delete(id);
        const reader = this.streams.get(id);
        this.streams.delete(id);
        await reader?.cancel();
    }

    /**
     * An employee or workspace change immediately cancels old requests and stream handles, and a workspace switch may
     * retain the user summary; revoked handles do not become effective again under a new identity.
     */
    invalidate(clearUser = true): void {
        this.revokeTables();
        this.tableReceipts = new AbortController();
        if (clearUser) {
            this.user = undefined;
        }
        this.clearWorkspace();
    }

    private clearWorkspace(): void {
        this.lifetime.abort();
        this.lifetime = new AbortController();
        this.pendingStreams.clear();
        for (const id of this.streams.keys()) void this.closeStream(id).catch(() => {});
        this.workspace = undefined;
        this.onInvalidate?.();
    }
}
