import { pageQueryString, type CollectionQuery } from "../../lib/page-query";
/**
 * Report adapters: Cloud fetches runs/report/history/artifacts and subscribes over SSE; Local reads only the
 * host's already-verified snapshot.
 * Raw evidence downloads remain constrained by Workspace role; redacted display fields come from the display API.
 */

import { validateSchema, type BrowserLoginResultV1, type PlatformComponents } from "@veriq/contracts";
import type { TraceViewerPreferences } from "@veriq/ui/trace-viewer";
import { EventSourceParserStream } from "eventsource-parser/stream";
import {
    ApiError,
    request,
    streamRequest,
    streamAuthorizationError,
    binaryRequest,
    waitForStreamRetry,
} from "../../transport/api";
import { getWorkspaceAudit } from "../../generated/control-client";
type S = PlatformComponents["schemas"];

export async function reportFailureGroups(workspaceId: string, runId: string, signal: AbortSignal) {
    type DiagnosticPage = S["RunDiagnosticEnvelope"]["data"];
    const path = `/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}/diagnostics`;
    const groups: Extract<DiagnosticPage["items"][number], { kind: "FAILURE" }>[] = [];
    let page = 1;
    let totalPages: number;
    do {
        const result = await request<DiagnosticPage>(
            path + pageQueryString({ page, size: 100, kind: "FAILURE" }),
            "GET",
            undefined,
            signal,
        );
        groups.push(...result.items.filter((item) => item.kind === "FAILURE"));
        totalPages = result.totalPages;
        page += 1;
    } while (page <= totalPages);
    return groups;
}

// The report subscription reconnects only after a network drop, timeout, or recoverable gateway failure; business
// rejections and protocol errors are left to the current report view.
function reportStreamUnavailable(error: unknown): boolean {
    return (
        error instanceof TypeError ||
        (error instanceof DOMException && ["NetworkError", "TimeoutError"].includes(error.name)) ||
        (error instanceof ApiError && [502, 503, 504].includes(error.status)) ||
        (error instanceof Error && error.message === "STREAM_TRANSPORT_UNAVAILABLE")
    );
}

const reportRefreshMs = 5_000;

// HTTP/1.1 tabs share a small pool of connections. Keep one live report stream per origin and let the
// other report tabs recheck current access and refresh with finite requests.
export async function observeReportHeader(
    adapter: ReportAdapter,
    runId: string,
    receive: (header: ReportHeader) => void,
    signal: AbortSignal,
) {
    const poll = async () => {
        while (!signal.aborted) {
            await waitForStreamRetry(reportRefreshMs, signal);
            if (signal.aborted) return;
            try {
                receive(await adapter.header(runId, signal));
            } catch (error) {
                if (!signal.aborted && !reportStreamUnavailable(error)) throw error;
            }
        }
    };
    if (!navigator.locks) return poll();
    return navigator.locks.request("veriq:diagnostic-report-stream", { ifAvailable: true }, (lock) => {
        if (signal.aborted) return Promise.resolve();
        return lock ? adapter.subscribeHeader(runId, receive, signal) : poll();
    });
}
/**
 * RunReportDTO: the aggregate gate, case results, and current Attempt pointers for a Run, shared by the report
 * header and list. Gate fields distinguish execution-time values from current ones.
 * subscribe also pushes this type; workspaceId must match the adapter scope.
 */
export type RunReport = S["RunReportDTO"];
export type ReportHeader = S["RunReportHeader"];
/**
 * ReportEventDTO: step/assertion/network events in the Attempt timeline, used for incremental history rendering.
 * Sequence numbers must be consumed in monotonically increasing order. `after` paginates by sequence; missing
 * values may be shown as withheld because of redaction.
 */
export type ReportEvent = S["ReportEventDTO"];

/**
 * A malformed page cannot move the cursor past undisplayed or foreign events.
 */
export class ReportSequenceError extends Error {}

/**
 * Both the local host and the cloud number authorized projections from one, including withheld
 * events. Publish the first page promptly, then accumulate the remaining pages once. A failure
 * discards only the unpublished suffix, so retry can resume at the last committed sequence.
 */
export async function* reportHistoryBatches(
    adapter: Pick<ReportAdapter, "history">,
    context: AttemptContext,
    after: number,
    signal: AbortSignal,
) {
    const pending: ReportEvent[] = [];
    let cursor = after;
    for (;;) {
        signal.throwIfAborted();
        const page = await adapter.history(context, cursor, signal);
        signal.throwIfAborted();
        // Sorting or dropping duplicates would disguise a missing event and
        // could make a later terminal outcome appear to complete this attempt.
        const next = cursor + page.items.length;
        if (
            !Number.isSafeInteger(next) ||
            page.nextSequence !== next ||
            (page.hasMore && cursor === next) ||
            page.items.some((event, i) => event.attemptId !== context.attemptId || event.sequence !== cursor + i + 1)
        ) {
            throw new ReportSequenceError();
        }
        if (!cursor && next) yield page.items;
        else pending.push(...page.items);
        cursor = next;
        if (!page.hasMore) break;
    }
    if (pending.length) yield pending;
}

/**
 * Reads only contract-validated authentication facts from the attempt's terminal event; unknown fields in the
 * generic history JSON or arbitrary error text must not enter the summary.
 */
export function reportAuthentication(events: readonly ReportEvent[]): BrowserLoginResultV1 | undefined {
    const payload = events.find((event) => event.type === "ATTEMPT_FINISHED")?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const authentication: unknown = payload.authentication;
    if (authentication === undefined || validateSchema("BrowserLoginResultV1", authentication).length) return undefined;
    return authentication as BrowserLoginResultV1;
}
/**
 * ReportArtifactDTO: metadata for evidence such as screenshots/traces; download fetches the Blob separately and
 * keeps raw bytes out of React state. Cloud originals require both environment management and download access.
 * Failed transfers must surface an error without creating an empty file.
 */
export type ReportArtifact = S["ReportArtifactDTO"];
/**
 * ReportDisplayDTO: history labels and the redacted display projection, so the UI never parses raw traces that
 * contain credentials. When labels are missing, the UI shows placeholder text.
 * When labels are unavailable, ReportView shows the labelsAbsent notice.
 */
export type ReportDisplay = S["ReportDisplayDTO"];
/**
 * Report view contract: list/report/display/history/artifacts/download/audit/subscribe plus a readOnly flag.
 * Cloud can write and subscribe; Local is read-only and download relies on the host's readRaw.
 */
type AttemptContext = Readonly<{ runId: string; attemptId: string }>;
export interface ReportAdapter {
    readonly cloudWorkspaceId?: string;
    readonly readOnly: boolean;
    /**
     * Desktop raw evidence is authorized, verified, and saved or viewed locally by the host; this optional entry
     * point keeps sensitive bytes out of the renderer. Ordinary Web adapters that do not implement it keep the
     * existing Blob download behavior.
     */
    nativeArtifact?(
        context: AttemptContext & { readonly artifactId: string },
        action: "save" | "trace" | "preview",
        signal?: AbortSignal,
        preferences?: TraceViewerPreferences,
    ): Promise<void>;
    list(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/runs">,
        signal?: AbortSignal,
    ): Promise<S["RunDTOPageEnvelope"]["data"]>;
    cases(
        runId: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/runs/{runId}/report/cases">,
        signal?: AbortSignal,
    ): Promise<S["ReportCasePageEnvelope"]["data"]>;
    header(runId: string, signal?: AbortSignal): Promise<ReportHeader>;
    subscribeHeader(runId: string, receive: (header: ReportHeader) => void, signal: AbortSignal): Promise<void>;
    report(runId: string, signal?: AbortSignal): Promise<RunReport>;
    display(runId: string, attemptId: string, signal?: AbortSignal): Promise<ReportDisplay>;
    history(context: AttemptContext, after: number, signal?: AbortSignal): Promise<S["ReportHistoryDTO"]>;
    artifacts(
        context: AttemptContext,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/attempts/{attemptId}/artifacts">,
        signal?: AbortSignal,
    ): Promise<S["ReportArtifactsDTO"]>;
    runArtifacts?(
        runId: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/runs/{runId}/report/artifacts">,
        signal?: AbortSignal,
    ): Promise<S["RunReportArtifacts"]>;
    download(attemptId: string, artifactId: string, signal?: AbortSignal): Promise<Blob>;
    audit(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/audit">,
        signal?: AbortSignal,
    ): Promise<S["ReportAuditDTO"]>;
    subscribe(runId: string, receive: (report: RunReport) => void, signal: AbortSignal): Promise<void>;
}
/**
 * Workspace-scoped HTTP+SSE: streamRequest parses report events, and an authorization event throws to require a
 * reload. download uses same-origin fetch, and audits are queried by the server at the requested page.
 */
export class CloudReportAdapter implements ReportAdapter {
    readonly readOnly = false;
    get cloudWorkspaceId() {
        return this.workspaceId;
    }
    constructor(readonly workspaceId: string) {}
    private base = () => `/workspaces/${this.workspaceId}`;
    list = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/runs">, signal?: AbortSignal) =>
        request<S["RunDTOPageEnvelope"]["data"]>(
            this.base() + "/runs" + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    run = (id: string, signal?: AbortSignal) =>
        request<S["RunDTO"]>(this.base() + "/runs/" + encodeURIComponent(id), "GET", undefined, signal);
    cases = (
        id: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/runs/{runId}/report/cases">,
        signal?: AbortSignal,
    ) =>
        request<S["ReportCasePageEnvelope"]["data"]>(
            this.base() + "/runs/" + encodeURIComponent(id) + "/report/cases" + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    header = (id: string, signal?: AbortSignal) =>
        request<ReportHeader>(this.base() + `/runs/${id}/report/header`, "GET", undefined, signal);
    report = (id: string, signal?: AbortSignal) =>
        request<RunReport>(this.base() + `/runs/${id}/report`, "GET", undefined, signal);
    display = (runId: string, attemptId: string, signal?: AbortSignal) =>
        request<ReportDisplay>(this.base() + `/runs/${runId}/attempts/${attemptId}/display`, "GET", undefined, signal);
    history = ({ attemptId: id }: AttemptContext, after: number, signal?: AbortSignal) =>
        request<S["ReportHistoryDTO"]>(
            this.base() + `/attempts/${id}/history?after=${after}`,
            "GET",
            undefined,
            signal,
        );
    artifacts = (
        { attemptId: id }: AttemptContext,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/attempts/{attemptId}/artifacts">,
        signal?: AbortSignal,
    ) =>
        request<S["ReportArtifactsDTO"]>(
            this.base() + `/attempts/${id}/artifacts` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    runArtifacts: NonNullable<ReportAdapter["runArtifacts"]> = (runId, options, signal) =>
        request<S["RunReportArtifacts"]>(
            `${this.base()}/runs/${runId}/report/artifacts${pageQueryString(options)}`,
            "GET",
            undefined,
            signal,
        );
    audit = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/audit">, signal?: AbortSignal) =>
        getWorkspaceAudit(encodeURIComponent(this.workspaceId), { page: 1, size: 10, ...options }, { signal });
    async download(attemptId: string, artifactId: string, signal?: AbortSignal) {
        const response = await binaryRequest(this.base() + `/attempts/${attemptId}/artifacts/${artifactId}`, signal);
        if (!response.ok) throw new Error((await response.json()).message);
        return response.blob();
    }
    subscribe = (id: string, receive: (report: RunReport) => void, signal: AbortSignal) =>
        this.stream(id, signal, false, (data) => receive(JSON.parse(data).report as RunReport));
    subscribeHeader = (id: string, receive: (header: ReportHeader) => void, signal: AbortSignal) =>
        this.stream(id, signal, true, (data) => receive(JSON.parse(data) as ReportHeader));
    private async stream(runId: string, signal: AbortSignal, header: boolean, receive: (data: string) => void) {
        let cursor: string | undefined;
        let wait = 1000;
        const recoverTransport = (error: unknown) => {
            if (!signal.aborted && !reportStreamUnavailable(error)) throw error;
            return undefined;
        };
        while (!signal.aborted) {
            const response = await streamRequest(
                this.base() + `/runs/${runId}/events/stream`,
                header ? { projection: "header" } : cursor ? { cursor } : {},
                signal,
            ).catch(recoverTransport);
            if (response) {
                if (!response.body) throw new Error("Report stream is unavailable.");
                const reader = response.body
                    .pipeThrough(new TextDecoderStream())
                    .pipeThrough(
                        new EventSourceParserStream({
                            maxBufferSize: 32 * 1024 * 1024,
                            onError: "terminate",
                        }),
                    )
                    .getReader();
                try {
                    while (!signal.aborted) {
                        const next = await reader.read().catch(recoverTransport);
                        if (!next || next.done || signal.aborted) break;
                        const { value } = next;
                        if (value.event === "authorization")
                            throw streamAuthorizationError(response, JSON.parse(value.data));
                        // A stream can carry unrelated projections. Advance the
                        // resume position only after delivering our own frame.
                        if (value.event === (header ? "header" : "report")) {
                            receive(value.data);
                            cursor = value.id;
                            wait = 1000;
                        }
                    }
                } finally {
                    await reader.cancel().catch(() => undefined);
                    reader.releaseLock();
                }
            }
            await waitForStreamRetry(wait, signal);
            wait = Math.min(wait * 2, 15000);
        }
    }
}
/**
 * Immutable snapshot after host signature verification: reports/history/displays/artifacts; space consistency must
 * be validated before constructing LocalReportAdapter.
 * Raw-byte authorization and signature verification belong to the host and are not reimplemented in the renderer.
 */
export interface LocalReportSnapshot {
    workspaceId: string;
    reports: RunReport[];
    history: Record<string, ReportEvent[]>;
    displays?: Record<string, ReportDisplay>;
    artifacts: Record<string, ReportArtifact[]>;
}
/**
 * Read-only adapter: structuredClone's the snapshot and then serves history/artifacts per attempt; cross-space
 * entries fail at construction.
 * subscribe is a no-op or immediately pushes a static report, preventing desktop offline bundles from mistakenly
 * connecting to cloud streams.
 */
export class LocalReportAdapter implements ReportAdapter {
    readonly readOnly = true;
    private readonly snapshot: LocalReportSnapshot;
    constructor(
        snapshot: LocalReportSnapshot,
        private readonly readRaw?: (attempt: string, artifact: string, signal?: AbortSignal) => Promise<Blob>,
        private readonly host?: Pick<ReportAdapter, "list" | "artifacts" | "audit" | "cases" | "history"> &
            Partial<Pick<ReportAdapter, "header">>,
    ) {
        this.snapshot = structuredClone(snapshot);
        if (this.snapshot.reports.some((report) => report.run.workspaceId !== snapshot.workspaceId))
            throw new Error("Foreign Workspace report");
        const attempts = new Set(
            this.snapshot.reports.flatMap((r) => r.cases.flatMap((c) => c.attempts.map((a) => a.id))),
        );
        for (const [id, events] of Object.entries(this.snapshot.history)) {
            if (!attempts.has(id) || events.some((e) => e.attemptId !== id)) throw new Error("Foreign Attempt history");
        }
        for (const [id, artifacts] of Object.entries(this.snapshot.artifacts)) {
            if (!attempts.has(id) || artifacts.some((a) => a.attemptId !== id))
                throw new Error("Foreign Attempt artifacts");
        }
        if (Object.keys(this.snapshot.displays ?? {}).some((id) => !attempts.has(id)))
            throw new Error("Foreign Attempt display");
    }
    private async found(id: string) {
        const report = this.snapshot.reports.find((r) => r.run.id === id);
        if (!report) throw new Error("Report not found");
        return structuredClone(report);
    }
    private requireHost() {
        if (!this.host) throw new Error("LOCAL_QUERY_UNAVAILABLE");
        return this.host;
    }
    cases: ReportAdapter["cases"] = (...args) => this.requireHost().cases(...args);
    list: ReportAdapter["list"] = (...args) => this.requireHost().list(...args);
    header: ReportAdapter["header"] = (id, signal) => {
        const host = this.requireHost();
        if (!host.header) throw new Error("LOCAL_QUERY_UNAVAILABLE");
        return host.header(id, signal);
    };
    subscribeHeader = async (_id: string, _receive: (header: ReportHeader) => void, _signal: AbortSignal) => {};
    report = (id: string) => this.found(id);
    display = async (runId: string, attemptId: string): Promise<ReportDisplay> => {
        const report = await this.found(runId);
        if (!report.cases.some((c) => c.attempts.some((a) => a.id === attemptId)))
            throw new Error("Attempt not found in Run");
        return structuredClone(
            this.snapshot.displays?.[attemptId] ?? {
                display: null,
                metadataStatus: "ABSENT",
                environment: {},
            },
        );
    };
    history: ReportAdapter["history"] = (...args) => this.requireHost().history(...args);
    artifacts: ReportAdapter["artifacts"] = (...args) => this.requireHost().artifacts(...args);
    audit: ReportAdapter["audit"] = (...args) => this.requireHost().audit(...args);
    download = async (attempt: string, artifact: string, signal?: AbortSignal) => {
        // Availability in a verified offline snapshot is a prerequisite only.
        // Let the host decide access again on each read, including retries.
        if (
            !this.readRaw ||
            !this.snapshot.artifacts[attempt]?.some((a) => a.id === artifact && a.state === "AVAILABLE")
        )
            throw new Error("Raw evidence requires host authorization.");
        return this.readRaw(attempt, artifact, signal);
    };
    subscribe = async (_id: string, _receive: (report: RunReport) => void, _signal: AbortSignal) => {};
}
