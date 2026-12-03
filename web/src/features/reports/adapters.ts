import { pageQueryString, type CollectionQuery } from "../../lib/page-query";
/**
 * 报告适配：Cloud 拉 runs/report/history/artifacts 并 SSE 订阅；Local 只读宿主已验签快照。
 * 原始证据下载仍受 Workspace 角色约束；脱敏展示字段由 display 接口提供。
 */

import { validateSchema, type BrowserSsoResultV1, type PlatformComponents } from "@veriq/contracts";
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

// 报告订阅只在断网、超时或可恢复的网关故障后重连，业务拒绝与协议错误交给当前报告视图处理。
function reportStreamUnavailable(error: unknown): boolean {
    return (
        error instanceof TypeError ||
        (error instanceof DOMException && ["NetworkError", "TimeoutError"].includes(error.name)) ||
        (error instanceof ApiError && [502, 503, 504].includes(error.status)) ||
        (error instanceof Error && error.message === "STREAM_TRANSPORT_UNAVAILABLE")
    );
}
/**
 * RunReportDTO：某次 Run 的汇总门禁、用例结果与当前 Attempt 指针，供报告头与列表共用。门禁字段区分执行时与当前。
 * subscribe 推送的也是此类型；workspaceId 必须与适配器作用域一致。
 */
export type RunReport = S["RunReportDTO"];
export type ReportHeader = S["RunReportHeader"];
/**
 * ReportEventDTO：Attempt 时间线中的步骤/断言/网络事件，用于增量 history 渲染。序号必须单调递增消费。after 序号分页；
 * 缺失值可能因脱敏显示为 withheld。
 */
export type ReportEvent = S["ReportEventDTO"];
/**
 * 只从尝试的终态事件读取经过契约校验的认证事实，通用历史 JSON 中的未知字段或任意错误文本不能进入摘要。
 */
export function reportAuthentication(events: readonly ReportEvent[]): BrowserSsoResultV1 | undefined {
    const payload = events.find((event) => event.type === "ATTEMPT_FINISHED")?.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
    const authentication: unknown = payload.authentication;
    if (authentication === undefined || validateSchema("BrowserSsoResultV1", authentication).length) return undefined;
    return authentication as BrowserSsoResultV1;
}
/**
 * ReportArtifactDTO：截图/Trace 等证据元数据；download 另取 Blob，不把原始字节放进 React state。受限证据仅
 * Owner/Admin 可取；失败时表面错误而非空文件。
 */
export type ReportArtifact = S["ReportArtifactDTO"];
/**
 * ReportDisplayDTO：历史标签与脱敏后的展示投影，避免 UI 直接解析含凭证的原始 Trace。缺失标签时 UI 显示占位文案。
 * labels 不可用时 ReportView 显示 labelsAbsent 提示。
 */
export type ReportDisplay = S["ReportDisplayDTO"];
/**
 * 报告视图契约：list/report/display/history/artifacts/download/audit/subscribe 与 readOnly 标志。
 * Cloud 可写订阅；Local 只读且 download 依赖宿主 readRaw。
 */
export interface ReportAdapter {
    readonly readOnly: boolean;
    /**
     * 桌面原始证据在宿主完成授权、校验与保存或本机查看，这个可选入口避免敏感字节经过渲染进程；普通 Web 适配器不实现它
     * 时继续保持现有 Blob 下载行为。
     */
    nativeArtifact?(
        attemptId: string,
        artifactId: string,
        action: "save" | "trace" | "preview",
        signal?: AbortSignal,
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
    history(attemptId: string, after: number, signal?: AbortSignal): Promise<S["ReportHistoryDTO"]>;
    artifacts(
        attemptId: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/attempts/{attemptId}/artifacts">,
        signal?: AbortSignal,
    ): Promise<S["ReportArtifactsDTO"]>;
    download(attemptId: string, artifactId: string, signal?: AbortSignal): Promise<Blob>;
    audit(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/audit">,
        signal?: AbortSignal,
    ): Promise<S["ReportAuditDTO"]>;
    subscribe(runId: string, receive: (report: RunReport) => void, signal: AbortSignal): Promise<void>;
}
/**
 * Workspace 作用域 HTTP+SSE：streamRequest 解析 report 事件，authorization 事件则抛错要求重载。download 用
 * same-origin fetch，审计由服务端按指定页码查询。
 */
export class CloudReportAdapter implements ReportAdapter {
    readonly readOnly = false;
    constructor(readonly workspaceId: string) {}
    private base = () => `/workspaces/${this.workspaceId}`;
    list = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/runs">, signal?: AbortSignal) =>
        request<S["RunDTOPageEnvelope"]["data"]>(
            this.base() + "/runs" + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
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
    history = (id: string, after: number, signal?: AbortSignal) =>
        request<S["ReportHistoryDTO"]>(
            this.base() + `/attempts/${id}/history?after=${after}`,
            "GET",
            undefined,
            signal,
        );
    artifacts = (
        id: string,
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/attempts/{attemptId}/artifacts">,
        signal?: AbortSignal,
    ) =>
        request<S["ReportArtifactsDTO"]>(
            this.base() + `/attempts/${id}/artifacts` + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    audit = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/audit">, signal?: AbortSignal) =>
        getWorkspaceAudit(encodeURIComponent(this.workspaceId), { page: 1, size: 25, ...options }, { signal });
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
 * 宿主验签后的不可变快照：reports/history/displays/artifacts，构造 LocalReportAdapter 前必须校验空间一致。
 * 原始字节授权与签名验证属于宿主，不在渲染进程重复实现。
 */
export interface LocalReportSnapshot {
    workspaceId: string;
    reports: RunReport[];
    history: Record<string, ReportEvent[]>;
    displays?: Record<string, ReportDisplay>;
    artifacts: Record<string, ReportArtifact[]>;
}
/**
 * 只读适配器：structuredClone 快照后按 attempt 提供 history/artifacts；跨空间条目构造即失败。
 * subscribe 为空操作或立即推送静态 report，避免桌面离线包误连云端流。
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
        if (
            !this.readRaw ||
            !this.snapshot.artifacts[attempt]?.some((a) => a.id === artifact && a.state === "AVAILABLE")
        )
            throw new Error("Raw evidence requires host authorization.");
        return this.readRaw(attempt, artifact, signal);
    };
    subscribe = async (_id: string, _receive: (report: RunReport) => void, _signal: AbortSignal) => {};
}
