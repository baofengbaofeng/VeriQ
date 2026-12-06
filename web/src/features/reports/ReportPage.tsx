import { StatusTag } from "../../components/StatusTag";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useCollectionPage, CollectionControls } from "../../components/collection-page";
/**
 * Report page: lists Runs per Workspace, and once selected loads the report, timeline, evidence, and audit. After
 * an SSE disconnect, reconnection stops when the signal aborts.
 * Uses CloudReportAdapter(selected); subscriptions abort along with the Workspace signal.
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
import { traceViewerPreferences } from "@veriq/ui/trace-viewer";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Auth } from "../accounts/auth-context";
import { useUiAudit } from "../audit/audit-context";
import { useAgentWindow } from "../agent/agent-window";
import { IconButton, Button } from "../../components/Button";
import { Sheet } from "../../components/Sheet";
import { DetailTable } from "../../components/DetailTable";
import { useOperationFeedback } from "../../components/operation-feedback";
import { Panel } from "../../components/ui";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { TableFilters } from "../../components/TableFilters";
import icons from "../../styles/admin-icons.svg?no-inline";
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
import { ReportDiagnostics } from "./ReportDiagnostics";
import { ReportSystemLogs } from "./ReportSystemLogs";
import { TraceReplay } from "./TraceReplay";
import { OperationAudit } from "../audit/OperationAudit";
import "./reports.css";
const useLabels = () => useTranslation("reports", { i18n: reportI18n }).t;
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2));
const object = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// Older report versions may contain states absent from the current enum table; show translations for known states
// and preserve unknown technical values verbatim.
const reportCode = (t: ReturnType<typeof useLabels>, group: string, value: unknown, fallback: string) =>
    typeof value === "string" ? t(`${group}.${value}`, { defaultValue: value }) : fallback;
const runOutcomeTones = {
    PASSED: "success",
    FAILED: "danger",
    ERROR: "danger",
    UNSTABLE: "warning",
    CANCELLED: "neutral",
    INCOMPLETE: "warning",
    SKIPPED: "neutral",
} as const;
const runOutcomes = Object.keys(runOutcomeTones) as (keyof typeof runOutcomeTones)[];
/**
 * Report history follows the top-bar space, and a run ID from the link is handed only to a target with confirmed
 * authorization; changing identity, space, or run rebuilds the view.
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
                    filterRunOutcomes={!adapter.readOnly}
                    auditAllowed={hasWorkspacePermission(workspace, "read_audit")}
                    evidenceWorkspaceId={
                        !reportAdapter && hasWorkspacePermission(workspace, "view") ? workspace.id : undefined
                    }
                    canCollectSystemLogs={!workspace.archived && hasWorkspacePermission(workspace, "execute")}
                    canAskAgent={
                        !workspace.archived &&
                        hasWorkspacePermission(workspace, "edit") &&
                        hasWorkspacePermission(workspace, "execute")
                    }
                    defectWorkspaceId={
                        !adapter.readOnly &&
                        !reportAdapter &&
                        !workspace.archived &&
                        hasWorkspacePermission(workspace, "edit")
                            ? workspace.id
                            : undefined
                    }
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
 * The run list searches by ID, source, status, and outcome within the authorized space and returns the requested
 * page; filtering and pagination do not affect the history subscription of an already open report.
 */
export function ReportWorkspaceView({
    initialRunId = "",
    initialAuditOpen = false,
    adapter,
    signal,
    rawEvidenceAllowed = false,
    allowTableExport = false,
    filterRunOutcomes = false,
    auditAllowed = true,
    auditHref,
    operationAudit,
    evidenceWorkspaceId,
    canCollectSystemLogs = false,
    canAskAgent = false,
    defectWorkspaceId,
}: {
    initialRunId?: string;
    initialAuditOpen?: boolean;
    adapter: ReportAdapter;
    signal?: AbortSignal;
    rawEvidenceAllowed?: boolean;
    allowTableExport?: boolean;
    filterRunOutcomes?: boolean;
    auditAllowed?: boolean;
    auditHref?: string;
    operationAudit?: { identity: string; workspaceId: string };
    evidenceWorkspaceId?: string;
    canCollectSystemLogs?: boolean;
    canAskAgent?: boolean;
    defectWorkspaceId?: string;
}) {
    const { language } = useAppLocale();
    const recordAudit = useUiAudit();
    const t = useLabels(),
        [selected, setSelected] = useState(initialRunId),
        [outcome, setOutcome] = useState<(typeof runOutcomes)[number]>();
    const runs = useCollectionPage({
        queryKey: ["workspace", "reports", adapter, outcome],
        queryFn: ({ pageParam, signal: querySignal }) =>
            adapter.list({ ...pageParam, outcome }, signal ? AbortSignal.any([signal, querySignal]) : querySignal),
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
    const reset = () => {
        setOutcome(undefined);
        runView.setSearch("");
    };
    const formatDate = (value: string) => new Date(value).toLocaleString(language, { timeZone: "Asia/Shanghai" });
    return (
        <div className="veriq-reports">
            {initialAuditOpen && auditPanel}
            <h2 className="report-history-heading">{t("history")}</h2>
            {runs.error && (
                <div>
                    <p role="alert">{runs.error.message}</p>
                    <Button tone="secondary" onClick={() => void runs.refetch()}>
                        {t("retry")}
                    </Button>
                </div>
            )}
            {!runs.isError && (
                <DataTable
                    label={t("history")}
                    view={runView}
                    searchLabel={t("runSearch")}
                    paginationLabel={t("history")}
                    busy={runs.isFetching || runs.isError}
                    beforeDownload={
                        filterRunOutcomes ? (
                            <TableFilters
                                filters={[
                                    {
                                        label: t("runOutcome"),
                                        value: outcome ?? "",
                                        choices: [
                                            ["", tx("Table show all")],
                                            ...runOutcomes.map(
                                                (value) => [value, tx(`Run outcome: ${value}`)] as const,
                                            ),
                                        ],
                                        onChange: (value) =>
                                            setOutcome(runOutcomes.find((candidate) => candidate === value)),
                                    },
                                ]}
                                onReset={reset}
                            />
                        ) : (
                            <Button size="regular" tone="secondary" onClick={reset}>
                                {tx("Table show all")}
                            </Button>
                        )
                    }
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
                    {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keep independent horizontal scroll. */}
                    <TableViewport as="section" aria-label={t("history")} tabIndex={0}>
                        <Table className="report-history-table" aria-label={t("history")}>
                            <colgroup>
                                <col className="report-history-id" />
                                <col className="report-history-time" />
                                <col className="report-history-source" />
                                <col className="report-history-status" />
                                <col />
                                <col className="report-history-action" />
                            </colgroup>
                            <thead>
                                <tr>
                                    <th scope="col">{t("runId")}</th>
                                    <th scope="col">{tx("Created")}</th>
                                    <th scope="col">{t("runSource")}</th>
                                    <th scope="col">{tx("Status")}</th>
                                    <th scope="col">{t("runOutcome")}</th>
                                    <TableActionHeader scope="col" className="report-history-action" />
                                </tr>
                            </thead>
                            <TableBody
                                columns={6}
                                loading={runs.isFetching && !runView.rows.length}
                                loadingLabel={t("loading")}
                            >
                                {!runView.rows.length && (
                                    <tr>
                                        <TableStateCell colSpan={6}>
                                            {t(outcome || runs.data?.total ? "runNoMatches" : "empty")}
                                        </TableStateCell>
                                    </tr>
                                )}
                                {runView.rows.map((run) => (
                                    <tr key={run.id}>
                                        <td className="report-run-id">{run.id}</td>
                                        <td>
                                            <time dateTime={run.createdAt}>{formatDate(run.createdAt)}</time>
                                        </td>
                                        <td>{tx(`Run source: ${run.source}`)}</td>
                                        <td>
                                            <StatusTag>{tx(`Run state: ${run.state}`)}</StatusTag>
                                        </td>
                                        <td>
                                            <StatusTag tone={run.outcome ? runOutcomeTones[run.outcome] : "neutral"}>
                                                {run.outcome ? tx(`Run outcome: ${run.outcome}`) : tx("Pending")}
                                            </StatusTag>
                                        </td>
                                        <TableActionCell className="report-history-action">
                                            <IconButton
                                                tone="secondary"
                                                aria-label={t("viewRun", { id: run.id })}
                                                title={t("viewRunAction")}
                                                aria-pressed={selected === run.id}
                                                onClick={() => {
                                                    setSelected(run.id);
                                                    recordAudit("viewRunReport");
                                                }}
                                            >
                                                <svg aria-hidden="true" width="16" height="16">
                                                    <use href={`${icons}#view`} />
                                                </svg>
                                            </IconButton>
                                        </TableActionCell>
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            )}
            {selected ? (
                <ReportView
                    key={selected}
                    adapter={adapter}
                    runId={selected}
                    signal={signal}
                    rawEvidenceAllowed={rawEvidenceAllowed}
                    evidenceWorkspaceId={evidenceWorkspaceId}
                    canCollectSystemLogs={canCollectSystemLogs}
                    canAskAgent={canAskAgent}
                    defectWorkspaceId={defectWorkspaceId}
                />
            ) : (
                <p>{t("select")}</p>
            )}
            {!initialAuditOpen && auditPanel}
        </div>
    );
}
/**
 * Workspace audit and per-run evidence use separate entry points; audit records are read page by page only when
 * expanded, and requests stop immediately after the workspace session disconnects.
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
    // Later pages may be rejected after a membership change; on load failure, stop showing previously cached
    // workspace audit entries and restore them only after a successful re-read.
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
                    <Button tone="secondary" disabled={audit.isFetching} onClick={() => void audit.refetch()}>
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
 * A single Run's report body shows its gate, case tree, and Attempt events; evidence metadata and the download
 * operations allowed for the current role are presented separately.
 * subscribe updates the report header; history appends incrementally by `after` and does not present Playwright
 * retries.
 */
export function ReportView({
    adapter,
    runId,
    signal,
    rawEvidenceAllowed = false,
    evidenceWorkspaceId,
    canCollectSystemLogs = false,
    canAskAgent = false,
    defectWorkspaceId,
}: {
    adapter: ReportAdapter;
    runId: string;
    signal?: AbortSignal;
    rawEvidenceAllowed?: boolean;
    evidenceWorkspaceId?: string;
    canCollectSystemLogs?: boolean;
    canAskAgent?: boolean;
    defectWorkspaceId?: string;
}) {
    useAppLocale();
    const agentWindow = useAgentWindow();
    const t = useLabels(),
        [report, setReport] = useState<ReportHeader>(),
        [error, setError] = useState(""),
        [attemptId, setAttempt] = useState(""),
        [generation, setGeneration] = useState(0),
        [restart, setRestart] = useState(0);
    const caseList = useRef<HTMLElement>(null);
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
    // The subscription always occupies the same child position and must not remount when the report goes from
    // loading to success; only a key change from an explicit Retry ends the old subscription, preserving the
    // selected item and page size owned by the parent.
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
                        <Button tone="secondary" onClick={retry}>
                            {t("retry")}
                        </Button>
                    )}
                </div>
            </>
        );
    const caseResults = (
        <>
            {cases.data?.items.map((c) => (
                <CaseCard
                    key={c.id}
                    value={c}
                    runId={runId}
                    adapter={adapter}
                    choose={setAttempt}
                    defectWorkspaceId={
                        report.run.triggerKind !== "DEBUG" && report.run.source !== "OFFLINE_IMPORT"
                            ? defectWorkspaceId
                            : undefined
                    }
                />
            ))}
            <CollectionControls label={t("cases")} view={cases.view} busy={cases.isFetching} />
            {cases.error && (
                <button type="button" onClick={() => void cases.refetch()}>
                    {t("retry")}
                </button>
            )}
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
                {evidenceWorkspaceId && canAskAgent && agentWindow && (
                    <Button
                        tone="secondary"
                        onClick={() =>
                            agentWindow.open({
                                kind: "context",
                                workspaceId: evidenceWorkspaceId,
                                context: { domain: "EXECUTION_REPORT", runId },
                            })
                        }
                    >
                        {tx("Analyze report with Agent")}
                    </Button>
                )}
                {evidenceWorkspaceId && (
                    <>
                        <ReportDiagnostics
                            workspaceId={evidenceWorkspaceId}
                            runId={runId}
                            signal={signal}
                            generation={generation}
                            onSelectCase={(id) => {
                                cases.view.setSearch(id);
                                caseList.current?.focus();
                            }}
                        />
                        <ReportSystemLogs
                            workspaceId={evidenceWorkspaceId}
                            runId={runId}
                            signal={signal}
                            canCollect={canCollectSystemLogs && report.run.source !== "OFFLINE_IMPORT"}
                        />
                    </>
                )}
                {evidenceWorkspaceId ? (
                    <section ref={caseList} tabIndex={-1} aria-label={t("cases")}>
                        {caseResults}
                    </section>
                ) : (
                    caseResults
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
    // Once the first stream snapshot takes over this report generation, cancel the initial read so late snapshots and
    // their transport-layer authentication errors become invalid; the stream keeps using the view's lifetime signal.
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
    defectWorkspaceId,
}: {
    value: RunReport["cases"][number];
    adapter: ReportAdapter;
    runId: string;
    choose: (id: string) => void;
    defectWorkspaceId?: string;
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
            {defectWorkspaceId && (value.outcome === "FAILED" || value.outcome === "ERROR") && (
                <Link
                    to={`/quality/test-defects?${new URLSearchParams({
                        workspaceId: defectWorkspaceId,
                        caseExecutionId: value.id,
                    })}`}
                >
                    {tx("Report defect")}
                </Link>
            )}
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
                    <Button tone="secondary" onClick={() => choose(a.id)}>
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
    const { language } = useAppLocale();
    const feedback = useOperationFeedback();
    const t = useLabels(),
        [events, setEvents] = useState<ReportEvent[]>([]),
        [more, setMore] = useState(false),
        [error, setError] = useState(""),
        [preview, setPreview] = useState(""),
        [selectedTrace, setSelectedTrace] = useState<string>();
    const lifetime = useMemo(() => new AbortController(), []),
        active = useMemo(
            () => (signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal),
            [signal, lifetime],
        );
    const previewUrl = useRef("");
    const traceTrigger = useRef<HTMLButtonElement | null>(null);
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
    const trace =
        rawEvidenceAllowed &&
        !active.aborted &&
        artifacts.data?.items.some(
            (artifact) => artifact.id === selectedTrace && artifact.kind === "TRACE" && artifact.state === "AVAILABLE",
        )
            ? selectedTrace
            : undefined;
    useEffect(() => {
        const close = () => setSelectedTrace(undefined);
        if (active.aborted) close();
        else active.addEventListener("abort", close, { once: true });
        return () => active.removeEventListener("abort", close);
    }, [active]);
    useEffect(() => {
        if (!trace) setSelectedTrace(undefined);
    }, [trace]);
    const refreshArtifacts = artifacts.refetch;
    useEffect(() => {
        if (generation) void refreshArtifacts();
    }, [generation, refreshArtifacts]);
    const metadata = useQuery({
        queryKey: ["workspace", "report-display", adapter, runId, attemptId],
        queryFn: ({ signal }) => adapter.display(runId, attemptId, AbortSignal.any([signal, active])),
    });
    const cursor = useRef(0);
    // The cursor is read only by the next explicit load, and advancing it triggers no extra request; concurrent
    // responses still merge by sequence and the cursor moves forward monotonically, neither draining pagination
    // automatically nor introducing an extra stale-generation discard protocol.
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
    // Only the current attempt may report failures from explicitly opening or downloading evidence; history query
    // errors remain in the step area so the user can decide whether to reload.
    const evidenceFailed = (failure: unknown) => {
        if (!active.aborted) feedback.showFailure(failure instanceof Error ? failure.message : t("evidenceFailed"));
    };
    const saveEvidence = (artifact: ReportArtifact) => {
        // Both a host-confirmed cancellation and an actual save return void, so on desktop the native window still
        // presents the outcome, and the shared dialog reports only explicit failures.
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
                const evidenceName = `evidence-${artifact.id}`;
                const names = {
                    TRACE: "trace.zip",
                    HTML: "report.html",
                    JUNIT: "junit.xml",
                    SCREENSHOT: `${evidenceName}.png`,
                    LOG: `${evidenceName}.log`,
                };
                link.download = Object.hasOwn(names, artifact.kind)
                    ? names[artifact.kind as keyof typeof names]
                    : `${evidenceName}.bin`;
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
        // The browser first confirms that the content read this time is decodable, then shows the preview and
        // success receipt; on unmount it revokes only the temporary object URL created this time.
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
                                            <DetailTable
                                                label={assertion.sourceId}
                                                fields={[
                                                    {
                                                        label: t("expected"),
                                                        value: <pre>{event ? shown(p.expected) : t("noResult")}</pre>,
                                                    },
                                                    {
                                                        label: t("actual"),
                                                        value: (
                                                            <>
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
                                                            </>
                                                        ),
                                                    },
                                                ]}
                                            />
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
                                                {result && (
                                                    <DetailTable
                                                        label={observer.id}
                                                        fields={Object.entries(p)
                                                            .filter(([key]) => key !== "observerId")
                                                            .map(([label, value]) => ({ label, value: shown(value) }))}
                                                    />
                                                )}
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
                <Button tone="secondary" onClick={() => void load()}>
                    {t("moreEvents")}
                </Button>
            )}
            <details>
                <summary>{t("technical")}</summary>
                <pre>{JSON.stringify(events, null, 2)}</pre>
            </details>
            <h3>{t("evidence")}</h3>
            <p>{t("rawHelp")}</p>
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
                                    <Button tone="secondary" onClick={() => saveEvidence(artifact)}>
                                        {t("download")} {kind}
                                    </Button>
                                    {artifact.kind === "TRACE" && (
                                        <Button
                                            tone="secondary"
                                            onClick={(event) => {
                                                if (adapter.nativeArtifact) {
                                                    void adapter
                                                        .nativeArtifact(
                                                            attemptId,
                                                            artifact.id,
                                                            "trace",
                                                            active,
                                                            traceViewerPreferences(language),
                                                        )
                                                        .catch(evidenceFailed);
                                                } else {
                                                    traceTrigger.current = event.currentTarget;
                                                    setSelectedTrace(artifact.id);
                                                }
                                            }}
                                        >
                                            {tx("打开 Trace / Open Trace")}
                                        </Button>
                                    )}
                                    {artifact.kind === "SCREENSHOT" && (
                                        <Button tone="secondary" onClick={() => previewScreenshot(artifact)}>
                                            {t("preview")}
                                        </Button>
                                    )}
                                </>
                            )}
                        </li>
                    );
                })}
            </ul>
            {!adapter.nativeArtifact && (
                <Sheet
                    open={!!trace}
                    onOpenChange={(open) => {
                        if (!open) setSelectedTrace(undefined);
                    }}
                    title={tx("Playwright Trace Viewer")}
                    size="full"
                    fallbackFocus={traceTrigger}
                >
                    {trace && (
                        <TraceReplay
                            key={trace}
                            adapter={adapter}
                            attemptId={attemptId}
                            artifactId={trace}
                            signal={active}
                        />
                    )}
                </Sheet>
            )}
            {preview && <img className="report-screenshot" src={preview} alt={t("previewAlt")} />}
        </section>
    );
}

function HistoryPageLoader({ load }: { load: () => Promise<void> }) {
    useAppLocale();
    // Each server report-generation commit mounts only one headless loader, while accumulated events still belong
    // to AttemptDetails; neither evidence-query completion nor a history state change remounts it, and a manual
    // More also calls the same load function only once.
    useEffect(() => {
        void load();
    }, [load]);
    return null;
}
