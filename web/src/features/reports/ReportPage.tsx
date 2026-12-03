import { useCollectionPage, CollectionControls } from "../../components/collection-page";
/**
 * 报告页：按 Workspace 列出 Run，选中后加载报告、时间线、证据与审计。SSE 断开后按 signal 停止重连。
 * CloudReportAdapter(selected)；订阅随 Workspace signal abort。
 */

import { tx, useAppLocale } from "../../i18n/locale";
import {
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type Dispatch,
    type SetStateAction,
} from "react";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Auth } from "../accounts/auth-context";
import { useUiAudit } from "../audit/audit-context";
import { Button } from "../../components/Button";
import { useOperationFeedback } from "../../components/operation-feedback";
import { Panel } from "../../components/ui";
import { DataTable } from "../../components/table-view";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import {
    CloudReportAdapter,
    reportAuthentication,
    type ReportAdapter,
    type ReportArtifact,
    type RunReport,
    type ReportHeader,
    type ReportEvent,
} from "./adapters";
import { reportI18n } from "./i18n";
import { OperationAudit } from "../audit/OperationAudit";
import "./reports.css";
const useLabels = () => useTranslation("reports", { i18n: reportI18n }).t;
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2));
const object = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// 版本较旧的报告可能包含当前枚举表没有的状态，展示已知状态的翻译并原样保留未知的技术值。
const reportCode = (t: ReturnType<typeof useLabels>, group: string, value: unknown, fallback: string) =>
    typeof value === "string" ? t(`${group}.${value}`, { defaultValue: value }) : fallback;
/**
 * 报告历史跟随顶栏空间，链接中的运行标识只交给已确认授权的目标；身份、空间或运行变化会重建视图。
 */
export function ReportPage({
    initialAuditOpen = false,
    reportAdapter,
}: { initialAuditOpen?: boolean; reportAdapter?: ReportAdapter } = {}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace, requested } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const t = useLabels();
    const [params] = useSearchParams();
    const initialRunId = requested ? (params.get("runId") ?? "") : "";
    const adapter = useMemo(() => reportAdapter ?? new CloudReportAdapter(selected), [reportAdapter, selected]);
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title={t("reports")}>
            <WorkspaceStatus />
            {workspace && (
                <ReportWorkspaceView
                    initialRunId={initialRunId}
                    initialAuditOpen={initialAuditOpen}
                    key={`${user.id}/${selected}/${initialRunId}`}
                    adapter={adapter}
                    signal={signal}
                    rawEvidenceAllowed={hasWorkspacePermission(workspace, "manage_environment")}
                    allowTableExport={canExportWorkspaceTable(workspace)}
                    auditAllowed={hasWorkspacePermission(workspace, "read_audit")}
                    auditHref={
                        !initialAuditOpen && workspace.permissions && hasWorkspacePermission(workspace, "read_audit")
                            ? `/reports/audit?workspaceId=${encodeURIComponent(workspace.id)}`
                            : undefined
                    }
                />
            )}
        </Panel>
    );
}
/**
 * 运行清单在授权空间按标识、来源、状态和结果搜索后返回指定页；筛选与分页不影响已打开报告的历史订阅。
 */
export function ReportWorkspaceView({
    initialRunId = "",
    initialAuditOpen = false,
    adapter,
    signal,
    rawEvidenceAllowed = false,
    allowTableExport = false,
    auditAllowed = true,
    auditHref,
    operationAudit,
}: {
    initialRunId?: string;
    initialAuditOpen?: boolean;
    adapter: ReportAdapter;
    signal?: AbortSignal;
    rawEvidenceAllowed?: boolean;
    allowTableExport?: boolean;
    auditAllowed?: boolean;
    auditHref?: string;
    operationAudit?: { identity: string; workspaceId: string };
}) {
    const { language } = useAppLocale();
    const recordAudit = useUiAudit();
    const t = useLabels(),
        [selected, setSelected] = useState(initialRunId);
    const runs = useCollectionPage({
        queryKey: ["workspace", "reports", adapter],
        queryFn: ({ pageParam, signal: querySignal }) =>
            adapter.list(pageParam, signal ? AbortSignal.any([signal, querySignal]) : querySignal),
    });
    const auditPanel = auditAllowed && !adapter.readOnly && (
        <WorkspaceAudit
            adapter={adapter}
            signal={signal}
            initiallyOpen={initialAuditOpen}
            auditHref={auditHref}
            operationAudit={operationAudit}
        />
    );
    const runView = { ...runs.view, rows: runs.data?.items ?? [] };
    const formatDate = (value: string) => new Date(value).toLocaleString(language, { timeZone: "Asia/Shanghai" });
    return (
        <div className="veriq-reports">
            {initialAuditOpen && auditPanel}
            <h2 className="report-history-heading">{t("history")}</h2>
            {runs.error && (
                <div>
                    <p role="alert">{runs.error.message}</p>
                    <Button size="compact" tone="secondary" onClick={() => void runs.refetch()}>
                        {t("retry")}
                    </Button>
                </div>
            )}
            {runs.isPending && (
                <p role="status" className="vq-table-loading">
                    {t("loading")}
                </p>
            )}
            {!runs.isError && (
                <DataTable
                    label={t("history")}
                    view={runView}
                    searchLabel={t("runSearch")}
                    paginationLabel={t("history")}
                    busy={runs.isFetching || runs.isError}
                    exportAllowed={allowTableExport}
                    exportColumns={[
                        { label: t("runId"), value: ({ id }) => id },
                        { label: tx("Created"), value: ({ createdAt }) => formatDate(createdAt) },
                        { label: t("runSource"), value: ({ source }) => tx(`Run source: ${source}`) },
                        { label: tx("Status"), value: ({ state }) => tx(`Run state: ${state}`) },
                        {
                            label: t("runOutcome"),
                            value: ({ outcome }) => (outcome ? tx(`Run outcome: ${outcome}`) : tx("Pending")),
                        },
                    ]}
                >
                    {/* biome-ignore lint/a11y/noNoninteractiveTabindex: 为键盘用户保留独立的历史表格横向滚动位置。 */}
                    <section className="table-scroll" aria-label={t("history")} tabIndex={0}>
                        <table className="report-history-table" aria-label={t("history")}>
                            <colgroup>
                                <col className="report-history-id" />
                                <col className="report-history-time" />
                                <col className="report-history-source" />
                                <col className="report-history-status" />
                                <col className="report-history-outcome" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th scope="col">{t("runId")}</th>
                                    <th scope="col">{tx("Created")}</th>
                                    <th scope="col">{t("runSource")}</th>
                                    <th scope="col">{tx("Status")}</th>
                                    <th scope="col">{t("runOutcome")}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {runView.filteredCount === 0 && (
                                    <tr>
                                        <td className="vq-table-empty" colSpan={5}>
                                            {t(runs.data?.total ? "runNoMatches" : "empty")}
                                        </td>
                                    </tr>
                                )}
                                {runView.rows.map((run) => (
                                    <tr key={run.id}>
                                        <td>
                                            <Button
                                                size="compact"
                                                tone="secondary"
                                                aria-pressed={selected === run.id}
                                                onClick={() => {
                                                    setSelected(run.id);
                                                    recordAudit("viewRunReport");
                                                }}
                                            >
                                                {run.id}
                                            </Button>
                                        </td>
                                        <td>
                                            <time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time>
                                        </td>
                                        <td>{tx(`Run source: ${run.source}`)}</td>
                                        <td>{tx(`Run state: ${run.state}`)}</td>
                                        <td>{run.outcome ? tx(`Run outcome: ${run.outcome}`) : tx("Pending")}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </section>
                </DataTable>
            )}
            {selected ? (
                <ReportView
                    key={selected}
                    adapter={adapter}
                    runId={selected}
                    signal={signal}
                    rawEvidenceAllowed={rawEvidenceAllowed}
                />
            ) : (
                <p>{t("select")}</p>
            )}
            {!initialAuditOpen && auditPanel}
        </div>
    );
}
/**
 * 空间审计与单次运行证据使用独立入口；展开时才按页码读取审计记录，断开空间会话后立即停止请求。
 */
function WorkspaceAudit({
    adapter,
    signal,
    initiallyOpen,
    auditHref,
    operationAudit,
}: {
    adapter: ReportAdapter;
    signal?: AbortSignal;
    initiallyOpen: boolean;
    auditHref?: string;
    operationAudit?: { identity: string; workspaceId: string };
}) {
    const t = useLabels();
    const [open, setOpen] = useState(initiallyOpen);
    const [expanded, setExpanded] = useState(false);
    const audit = useCollectionPage({
        queryKey: ["workspace", "report-audit-pages", adapter],
        enabled: open,
        queryFn: ({ pageParam, signal: querySignal }) =>
            adapter.audit(pageParam, signal ? AbortSignal.any([signal, querySignal]) : querySignal),
    });
    // 后续页可能因成员资格变化而被拒绝；加载失败时停止显示此前缓存的空间审计，重新读取成功后再恢复。
    const pages = audit.error ? undefined : audit.data?.items;
    return (
        <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
            <summary>{t("audit")}</summary>
            {open && auditHref && <Link to={auditHref}>{tx("Open operation audit")}</Link>}
            {open && operationAudit && (
                <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
                    <summary>{tx("Open operation audit")}</summary>
                    {expanded && <OperationAudit {...operationAudit} signal={signal} />}
                </details>
            )}
            {audit.error && (
                <>
                    <p role="alert">{audit.error.message}</p>
                    <Button
                        tone="secondary"
                        size="compact"
                        disabled={audit.isFetching}
                        onClick={() => void audit.refetch()}
                    >
                        {t("reloadAudit")}
                    </Button>
                </>
            )}
            {audit.isLoading && <p role="status">{tx("正在加载 / Loading…")}</p>}
            {pages?.length === 0 && <p>{t("auditEmpty")}</p>}
            {pages && (
                <ul>
                    {pages.map((item) => (
                        <li key={item.id}>
                            {item.createdAt} · {item.action} · {item.actorId ?? tx("Service")} · {item.targetId}
                        </li>
                    ))}
                </ul>
            )}
            {open && !audit.error && (
                <CollectionControls label={t("moreAudit")} view={audit.view} busy={audit.isFetching} />
            )}
        </details>
    );
}

/**
 * 单个 Run 的报告主体展示其门禁、用例树和 Attempt 事件，证据元数据与当前角色可执行的下载操作分开呈现。
 * subscribe 更新 report 头；history 按 after 增量追加，不做 Playwright 重试展示。
 */
export function ReportView({
    adapter,
    runId,
    signal,
    rawEvidenceAllowed = false,
}: {
    adapter: ReportAdapter;
    runId: string;
    signal?: AbortSignal;
    rawEvidenceAllowed?: boolean;
}) {
    useAppLocale();
    const t = useLabels(),
        [report, setReport] = useState<ReportHeader>(),
        [error, setError] = useState(""),
        [attemptId, setAttempt] = useState(""),
        [generation, setGeneration] = useState(0),
        [restart, setRestart] = useState(0);
    const cases = useCollectionPage({
        queryKey: ["workspace", "report-cases", adapter, runId],
        queryFn: ({ pageParam, signal: qs }) =>
            adapter.cases(runId, pageParam, signal ? AbortSignal.any([signal, qs]) : qs),
        enabled: !!report,
    });
    const { refetch: refreshCases } = cases;
    useEffect(() => {
        if (generation) void refreshCases();
    }, [generation, refreshCases]);

    const retry = () => {
        setError("");
        setReport(undefined);
        setRestart((r) => r + 1);
    };
    // 订阅始终占据同一子节点位置，报告由加载态变为成功态时不能重挂载；只有显式 Retry 的 key 改变才结束旧订阅，并保留父
    // 组件拥有的选中项和分页数量。
    const subscription = (
        <ReportSubscription
            key={restart}
            adapter={adapter}
            runId={runId}
            signal={signal}
            setReport={setReport}
            setError={setError}
            setGeneration={setGeneration}
        />
    );
    if (!report)
        return (
            <>
                {subscription}
                <div>
                    <p role={error ? "alert" : "status"}>{error ? tx(error) : t("loading")}</p>
                    {error && (
                        <Button size="compact" tone="secondary" onClick={retry}>
                            {t("retry")}
                        </Button>
                    )}
                </div>
            </>
        );
    return (
        <>
            {subscription}
            <section aria-label={tx("Run report")}>
                <h2>
                    {report.run.outcome
                        ? tx(`Run outcome: ${report.run.outcome}`)
                        : tx(`Run state: ${report.run.state}`)}{" "}
                    · {tx(`Run source: ${report.run.source}`)}
                </h2>
                <p>
                    {t("gateAt")}: <strong>{t(report.gateAtExecution.passed ? "gatePass" : "gateBlocked")}</strong>
                    {" · "}
                    {t("gateNow")}: <strong>{t(report.gateNow.passed ? "gatePass" : "gateBlocked")}</strong>
                </p>
                {!report.gateNow.passed && <p>{report.gateNow.reasons.join(", ")}</p>}
                <p>
                    {`${t("cases")}: ${report.statistics.caseCount} · ` +
                        `${t("firstPass")}: ${report.statistics.firstPassCount} · ` +
                        `${t("retryPass")}: ${report.statistics.retryPassCount} · ${t("infra")}: ` +
                        `${report.statistics.infrastructureErrorCount}`}
                </p>
                {cases.data?.items.map((c) => (
                    <CaseCard key={c.id} value={c} runId={runId} adapter={adapter} choose={setAttempt} />
                ))}
                <CollectionControls label={t("cases")} view={cases.view} busy={cases.isFetching} />
                {cases.error && (
                    <button type="button" onClick={() => void cases.refetch()}>
                        {t("retry")}
                    </button>
                )}
                <details>
                    <summary>{t("technical")}</summary>
                    <p>
                        {tx("Run ")}
                        {runId}
                    </p>
                    <pre>{JSON.stringify(report.run, null, 2)}</pre>
                </details>
                {attemptId && (
                    <AttemptDetails
                        key={attemptId + restart}
                        adapter={adapter}
                        runId={runId}
                        attemptId={attemptId}
                        generation={generation}
                        signal={signal}
                        rawEvidenceAllowed={rawEvidenceAllowed}
                    />
                )}
            </section>
        </>
    );
}
function ReportSubscription({
    adapter,
    runId,
    signal,
    setReport,
    setError,
    setGeneration,
}: {
    adapter: ReportAdapter;
    runId: string;
    signal?: AbortSignal;
    setReport: Dispatch<SetStateAction<ReportHeader | undefined>>;
    setError: Dispatch<SetStateAction<string>>;
    setGeneration: Dispatch<SetStateAction<number>>;
}) {
    useAppLocale();
    // 首个流快照接管本代报告后取消初始读取，使迟到的快照及其传输层认证错误都失效；流继续使用视图的生命周期信号。
    useEffect(() => {
        const lifetime = new AbortController();
        const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
        const snapshot = new AbortController();
        const initial = AbortSignal.any([active, snapshot.signal]);
        void adapter
            .header(runId, initial)
            .then((r) => {
                if (!initial.aborted) setReport(r);
            })
            .catch((e) => {
                if (!initial.aborted) setError(e instanceof Error ? e.message : String(e));
            });
        void adapter
            .subscribeHeader(
                runId,
                (r) => {
                    if (!active.aborted) {
                        snapshot.abort();
                        setError("");
                        setReport(r);
                        setGeneration((g) => g + 1);
                    }
                },
                active,
            )
            .catch((e) => {
                if (!active.aborted) {
                    setError(e instanceof Error ? e.message : String(e));
                    setReport(undefined);
                    lifetime.abort();
                }
            });
        return () => lifetime.abort();
    }, [adapter, runId, signal, setReport, setError, setGeneration]);
    return null;
}

function CaseCard({
    value,
    adapter,
    runId,
    choose,
}: {
    value: RunReport["cases"][number];
    adapter: ReportAdapter;
    runId: string;
    choose: (id: string) => void;
}) {
    useAppLocale();
    const t = useLabels();
    const first = value.attempts[0]?.id;
    const metadata = useQuery({
        queryKey: ["workspace", "report-display", adapter, runId, first],
        queryFn: ({ signal }) => adapter.display(runId, first!, signal),
        enabled: !!first,
    });
    return (
        <section className="report-case">
            <h3>
                {metadata.data?.display
                    ? `${metadata.data.display.title} (${metadata.data.display.caseKey})`
                    : t("labelsAbsent")}{" "}
                · {reportCode(t, "status", value.outcome ?? value.state, t("unknown"))}
            </h3>
            {metadata.error && <p role="alert">{metadata.error.message}</p>}
            {metadata.data && (
                <p>
                    {t("environment")}: {metadata.data.environment.browser ?? "—"} ·{" "}
                    {metadata.data.environment.baseURL ?? "—"} · {metadata.data.environment.locale ?? "—"} /{" "}
                    {metadata.data.environment.timezone ?? "—"}
                </p>
            )}
            {!value.attempts.length && <p>{t("noAttempt")}</p>}
            {value.attempts.map((a) => (
                <article key={a.id}>
                    <Button size="compact" tone="secondary" onClick={() => choose(a.id)}>
                        {t("attempt")} {a.attemptNo} · {reportCode(t, "status", a.outcome ?? a.phase, t("unknown"))}
                    </Button>
                    <p>
                        {t("business")}: {reportCode(t, "status", a.facts.business, t("unknown"))}
                        {" · "}
                        {t("cleanup")}: {reportCode(t, "status", a.facts.cleanup, t("unknown"))}
                        {" · "}
                        {t("evidence")}: {reportCode(t, "status", a.facts.evidence, t("unknown"))}
                    </p>
                    {a.activatedAt && a.finishedAt && (
                        <p>
                            {t("duration")}: {new Date(a.finishedAt).getTime() - new Date(a.activatedAt).getTime()} ms
                        </p>
                    )}
                    {typeof a.facts.errorCode === "string" && <p role="status">{a.facts.errorCode}</p>}
                    {a.compensations.length > 0 && (
                        <p>
                            {t("compensation")}:{" "}
                            {a.compensations
                                .map((c) =>
                                    [c.state, c.outcome]
                                        .filter((value) => value !== null)
                                        .map((value) => reportCode(t, "status", value, t("unknown")))
                                        .join(" · "),
                                )
                                .join(", ")}
                        </p>
                    )}
                    <details>
                        <summary>{t("technical")}</summary>
                        <p>
                            {a.createdAt} {tx(" · Runtime ")}
                            {a.runtimeId}
                        </p>
                        <pre>
                            {JSON.stringify(
                                {
                                    versionId: value.caseVersionId,
                                    variant: value.provenance,
                                    provenance: a.provenance,
                                    facts: a.facts,
                                },
                                null,
                                2,
                            )}
                        </pre>
                    </details>
                </article>
            ))}
        </section>
    );
}
function AttemptDetails({
    adapter,
    runId,
    attemptId,
    generation,
    signal,
    rawEvidenceAllowed,
}: {
    adapter: ReportAdapter;
    runId: string;
    attemptId: string;
    generation: number;
    signal?: AbortSignal;
    rawEvidenceAllowed: boolean;
}) {
    useAppLocale();
    const feedback = useOperationFeedback();
    const t = useLabels(),
        [events, setEvents] = useState<ReportEvent[]>([]),
        [more, setMore] = useState(false),
        [error, setError] = useState(""),
        [preview, setPreview] = useState("");
    const lifetime = useMemo(() => new AbortController(), []),
        active = useMemo(
            () => (signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal),
            [signal, lifetime],
        );
    const previewUrl = useRef("");
    useEffect(
        () => () => {
            lifetime.abort();
            if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
        },
        [lifetime],
    );
    const artifacts = useCollectionPage({
        queryKey: ["workspace", "report-artifacts", adapter, attemptId],
        queryFn: ({ pageParam, signal }) => adapter.artifacts(attemptId, pageParam, AbortSignal.any([signal, active])),
    });
    const refreshArtifacts = artifacts.refetch;
    useEffect(() => {
        if (generation) void refreshArtifacts();
    }, [generation, refreshArtifacts]);
    const metadata = useQuery({
        queryKey: ["workspace", "report-display", adapter, runId, attemptId],
        queryFn: ({ signal }) => adapter.display(runId, attemptId, AbortSignal.any([signal, active])),
    });
    const cursor = useRef(0);
    // 游标只供下一次显式加载读取，推进它不触发额外请求；并发响应仍按 sequence 合并且游标单调前进，既不自动排空分页，也
    // 不引入额外的过期代次丢弃协议。
    const load = useCallback(async () => {
        try {
            const page = await adapter.history(attemptId, cursor.current, active);
            if (active.aborted) return;
            setEvents((previous) => {
                const map = new Map(previous.map((e) => [e.sequence, e]));
                for (const e of page.items) map.set(e.sequence, e);
                return [...map.values()].sort((a, b) => a.sequence - b.sequence);
            });
            cursor.current = Math.max(cursor.current, page.nextSequence);
            setMore(page.hasMore);
        } catch (e) {
            if (!active.aborted) setError(e instanceof Error ? e.message : String(e));
        }
    }, [adapter, attemptId, active]);
    const display = metadata.data?.display;
    const authentication = reportAuthentication(events);
    const started = events.find((event) => event.type === "ATTEMPT_STARTED")?.payload;
    const observedVersion =
        started && typeof started === "object" && !Array.isArray(started) ? started.browserVersion : undefined;
    const browserVersion =
        typeof observedVersion === "string" && /^[0-9]+(?:\.[0-9]+){3}$/.test(observedVersion)
            ? observedVersion
            : undefined;
    // 仅当前尝试可以反馈显式打开或下载证据的失败，历史查询错误则继续保留在步骤区，供用户判断是否重新载入。
    const evidenceFailed = (failure: unknown) => {
        if (!active.aborted) feedback.showFailure(failure instanceof Error ? failure.message : t("evidenceFailed"));
    };
    const saveEvidence = (artifact: ReportArtifact) => {
        // 宿主确认取消与实际保存都返回空值，所以桌面仍由原生窗口呈现处理结果，共享弹窗只报告明确失败。
        if (adapter.nativeArtifact) {
            void adapter.nativeArtifact(attemptId, artifact.id, "save", active).catch(evidenceFailed);
            return;
        }
        const trigger = document.activeElement;
        if (!(trigger instanceof HTMLElement)) return;
        const result = feedback.showPending(tx("Working…"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => result.dismiss();
        active.addEventListener("abort", dismiss, { once: true });
        void adapter
            .download(attemptId, artifact.id, active)
            .then((blob) => {
                if (active.aborted) return;
                const url = URL.createObjectURL(blob),
                    link = document.createElement("a");
                link.href = url;
                const names = { TRACE: "trace.zip", HTML: "report.html", JUNIT: "junit.xml" };
                link.download = Object.hasOwn(names, artifact.kind)
                    ? names[artifact.kind as keyof typeof names]
                    : `evidence-${artifact.id}.${artifact.kind === "SCREENSHOT" ? "png" : "bin"}`;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
                result.complete("success", t("downloadStarted"));
            })
            .catch((failure: unknown) => {
                if (!active.aborted)
                    result.complete("failure", failure instanceof Error ? failure.message : t("evidenceFailed"));
            })
            .finally(() => active.removeEventListener("abort", dismiss));
    };
    const previewScreenshot = (artifact: ReportArtifact) => {
        if (adapter.nativeArtifact) {
            void adapter.nativeArtifact(attemptId, artifact.id, "preview", active).catch(evidenceFailed);
            return;
        }
        // 浏览器先确认本次读取的内容可解码，再显示预览和成功回执；切换运行时只回收本次创建的临时对象地址。
        const trigger = document.activeElement;
        if (!(trigger instanceof HTMLElement)) return;
        const result = feedback.showPending(tx("Working…"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => result.dismiss();
        active.addEventListener("abort", dismiss, { once: true });
        void adapter
            .download(attemptId, artifact.id, active)
            .then(async (blob) => {
                if (active.aborted) return;
                const url = URL.createObjectURL(new Blob([blob], { type: "image/png" }));
                const image = new Image();
                image.src = url;
                try {
                    await image.decode();
                    active.throwIfAborted();
                } catch (error) {
                    URL.revokeObjectURL(url);
                    throw error;
                }
                if (previewUrl.current) URL.revokeObjectURL(previewUrl.current);
                previewUrl.current = url;
                setPreview(url);
                result.complete("success", t("previewReady"));
            })
            .catch((failure: unknown) => {
                if (!active.aborted)
                    result.complete("failure", failure instanceof Error ? failure.message : t("evidenceFailed"));
            })
            .finally(() => active.removeEventListener("abort", dismiss));
    };
    return (
        <section aria-label={tx("Attempt details")}>
            <HistoryPageLoader key={generation} load={load} />
            {browserVersion && (
                <p>
                    {tx("Chromium version at Runtime startup")} · <code>{browserVersion}</code>
                </p>
            )}
            {authentication && (
                <section aria-label={t("authentication")}>
                    <h3>{t("authentication")}</h3>
                    <p>
                        {t(`authenticationStage.${authentication.stage}`)} ·{" "}
                        {t(`authenticationOutcome.${authentication.outcome}`)} · {authentication.durationMs} ms
                        {authentication.errorCode && (
                            <>
                                {" "}
                                · <code>{authentication.errorCode}</code>
                            </>
                        )}
                    </p>
                </section>
            )}
            <h3>{t("steps")}</h3>
            {error && <p role="alert">{tx(error)}</p>}
            {metadata.error && <p role="alert">{metadata.error.message}</p>}
            {!display && (
                <p>
                    {t("labelsAbsent")}
                    {metadata.data?.metadataStatus === "REDACTED" ? " · " + t("unavailable") : ""}
                </p>
            )}
            <ol className="report-steps">
                {display?.steps.map((step) => {
                    const finish = events.find((e) => e.type === "STEP_FINISHED" && e.stepId === step.id),
                        payload = object(finish?.payload);
                    const parent = display.steps.find((s) => s.id === step.parentId);
                    return (
                        <li key={step.id}>
                            <h4>
                                {parent ? parent.sourceId + " / " : ""}
                                {step.sourceId} · {step.action} ·{" "}
                                {reportCode(t, "status", payload.status, t("noResult"))}
                            </h4>
                            {typeof payload.durationMs === "number" && (
                                <p>
                                    {t("duration")}: {payload.durationMs} ms
                                </p>
                            )}
                            {step.assertions.map((assertion) => {
                                const event = events.find(
                                        (e) =>
                                            e.type === "ASSERTION_RESULT" &&
                                            e.stepId === step.id &&
                                            e.assertionId === assertion.id,
                                    ),
                                    p = object(event?.payload),
                                    actual = object(p.actual),
                                    sample = object(p.sample),
                                    basis = shown(p.expectedSource ?? assertion.expectedSource);
                                return (
                                    <div className="report-assertion" key={assertion.id}>
                                        <h5>
                                            {assertion.sourceId} · {assertion.type} {assertion.operator ?? ""} ·{" "}
                                            {reportCode(t, "status", p.status, t("noResult"))}
                                        </h5>
                                        <p>
                                            {t("severity")}:{" "}
                                            {reportCode(t, "severityLabel", assertion.severity, t("unknown"))} ·{" "}
                                            {t("basis")}: {basis} · {t("duration")}: {shown(p.durationMs ?? "—")} ms
                                        </p>
                                        {typeof sample.fetchedAt === "string" &&
                                            typeof sample.sourceVersionId === "string" && (
                                                <p>
                                                    {tx("采样时间 / Sampled at")}{" "}
                                                    <time dateTime={sample.fetchedAt}>{sample.fetchedAt}</time>
                                                </p>
                                            )}
                                        {event && !event.valuesAvailable ? (
                                            <p className="vq-table-empty">{t("unavailable")}</p>
                                        ) : (
                                            <dl className="report-assertion-values">
                                                <div>
                                                    <dt>{t("expected")}</dt>
                                                    <dd>
                                                        <pre>{event ? shown(p.expected) : t("noResult")}</pre>
                                                    </dd>
                                                </div>
                                                <div>
                                                    <dt>{t("actual")}</dt>
                                                    <dd>
                                                        <pre>
                                                            {event
                                                                ? actual.present === false
                                                                    ? t("missing")
                                                                    : shown(actual.value)
                                                                : t("noResult")}
                                                        </pre>
                                                        {shown(actual.value).includes(tx("[REDACTED]")) && (
                                                            <small>{t("withheld")}</small>
                                                        )}
                                                    </dd>
                                                </div>
                                            </dl>
                                        )}
                                    </div>
                                );
                            })}
                            {!!step.observers.length && (
                                <div>
                                    <h5>{t("requests")}</h5>
                                    {step.observers.map((observer) => {
                                        const result = events.find(
                                            (e) =>
                                                e.type === "OBSERVER_RESULT" &&
                                                e.stepId === step.id &&
                                                object(e.payload).observerId === observer.id,
                                        );
                                        const p = object(result?.payload);
                                        return (
                                            <div key={observer.id}>
                                                <strong>
                                                    {observer.id} · {observer.method ?? observer.kind}{" "}
                                                    {observer.path ?? ""}
                                                </strong>
                                                <dl>
                                                    {Object.entries(p)
                                                        .filter(([k]) => k !== "observerId")
                                                        .map(([k, v]) => (
                                                            <div key={k}>
                                                                <dt>{k}</dt>
                                                                <dd>{shown(v)}</dd>
                                                            </div>
                                                        ))}
                                                </dl>
                                                {!result && <p>{t("noResult")}</p>}
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </li>
                    );
                })}
            </ol>
            {more && (
                <Button size="compact" tone="secondary" onClick={() => void load()}>
                    {t("moreEvents")}
                </Button>
            )}
            <details>
                <summary>{t("technical")}</summary>
                <pre>{JSON.stringify(events, null, 2)}</pre>
            </details>
            <h3>{t("evidence")}</h3>
            <p>{t("rawHelp")}</p>
            <p>
                {t("traceHelp")} <code>veriq trace open trace.zip</code>
            </p>
            {artifacts.error && <p role="alert">{artifacts.error.message}</p>}
            <ul>
                <CollectionControls label={t("artifacts")} view={artifacts.view} />
                {artifacts.data?.items.map((artifact) => {
                    const kind = reportCode(t, "artifactKind", artifact.kind, t("unknown"));
                    return (
                        <li key={artifact.id}>
                            {kind} · {t("evidenceSize", { count: artifact.sizeBytes })} ·{" "}
                            {reportCode(t, "status", artifact.state, t("unknown"))} · {t("restricted")}{" "}
                            {artifact.state === "AVAILABLE" && rawEvidenceAllowed && (
                                <>
                                    <Button size="compact" tone="secondary" onClick={() => saveEvidence(artifact)}>
                                        {t("download")} {kind}
                                    </Button>
                                    {artifact.kind === "TRACE" && adapter.nativeArtifact && (
                                        <Button
                                            size="compact"
                                            tone="secondary"
                                            onClick={() =>
                                                void adapter
                                                    .nativeArtifact?.(attemptId, artifact.id, "trace", active)
                                                    .catch(evidenceFailed)
                                            }
                                        >
                                            {tx("打开 Trace / Open Trace")}
                                        </Button>
                                    )}
                                    {artifact.kind === "SCREENSHOT" && (
                                        <Button
                                            size="compact"
                                            tone="secondary"
                                            onClick={() => previewScreenshot(artifact)}
                                        >
                                            {t("preview")}
                                        </Button>
                                    )}
                                </>
                            )}
                        </li>
                    );
                })}
            </ul>
            {preview && <img className="report-screenshot" src={preview} alt={t("previewAlt")} />}
        </section>
    );
}

function HistoryPageLoader({ load }: { load: () => Promise<void> }) {
    useAppLocale();
    // 每次服务端报告代次提交仅挂载一个无界面加载器，累计事件仍属于 AttemptDetails；证据查询完成或历史状态变化不会重挂载
    // 它，手动 More 也只调用同一加载函数一次。
    useEffect(() => {
        void load();
    }, [load]);
    return null;
}
