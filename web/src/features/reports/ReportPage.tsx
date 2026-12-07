import { PageLoading } from "../../components/PageLoading";
import { useDisplayTimeZone, useDisplayTimestamp } from "../../i18n/display-time-zone";
import { StatusTag, type StatusTone } from "../../components/StatusTag";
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
    useId,
    useRef,
    useState,
    type Dispatch,
    type ReactNode,
    type SetStateAction,
} from "react";
import { Link, Navigate, useSearchParams, useNavigate, useLocation } from "react-router-dom";
import type { ReportCaseStatus } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import { Trans, useTranslation } from "react-i18next";
import { Auth } from "../accounts/auth-context";
import { useUiAudit } from "../audit/audit-context";
import { useAgentWindow } from "../agent/agent-window";
import { IconButton, Button } from "../../components/Button";
import { Sheet } from "../../components/Sheet";
import { SourceEditor } from "../../components/SourceEditor";
import { Select, SelectItem } from "../../components/Select";
import { DetailTable } from "../../components/DetailTable";
import { Panel } from "../../components/ui";
import {
    TableViewport,
    Table,
    TableStateCell,
    DataTable,
    TableBody,
    TablePagination,
    type TableDataView,
} from "../../components/table-view";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../workspaces/workspace-access";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { TableFilters, TableResetButton } from "../../components/TableFilters";
import icons from "../../styles/admin-icons.svg?no-inline";
import {
    CloudReportAdapter,
    observeDiagnosticReport,
    reportAuthentication,
    type ReportAdapter,
    type ReportArtifact,
    type RunReport,
    type ReportHeader,
    type ReportEvent,
} from "./adapters";
import { reportI18n } from "./i18n";
import { ReportDiagnostics } from "./ReportDiagnostics";
import { reportDiagnosticTarget, type ReportDiagnosticTarget } from "./report-location";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { ReportSystemLogs } from "./ReportSystemLogs";
import { EvidenceNumber, useReportEvidenceActions } from "./ReportEvidenceActions";
import { DiagnosticAttemptEvents } from "./DiagnosticAttemptEvents";
import { OperationAudit } from "../audit/OperationAudit";
import { ReportFilterDialog, emptyReportFilters, reportFilterQuery, type ReportFilters } from "./ReportFilterDialog";
import { FilterDialogButton } from "../../components/FilterDialogButton";
import "./reports.css";
import "./report-detail.css";
const useLabels = () => useTranslation("reports", { i18n: reportI18n }).t;
const formatEvidenceSize = (bytes: number, language: string) =>
    (bytes / 1024).toLocaleString(language, { maximumFractionDigits: 3 });
const shown = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value ?? null, null, 2));
const object = (value: unknown): Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// Older report versions may contain states absent from the current enum table; show translations for known states
// and preserve unknown technical values verbatim.
const reportCode = (t: ReturnType<typeof useLabels>, group: string, value: unknown, fallback: string) =>
    typeof value === "string" ? t(`${group}.${value}`, { defaultValue: value }) : fallback;
const runOutcomeTones: Readonly<Record<string, StatusTone | undefined>> = {
    PASSED: "success",
    FAILED: "danger",
    ERROR: "danger",
    UNSTABLE: "warning",
    CANCELLED: "neutral",
    INCOMPLETE: "warning",
    SKIPPED: "neutral",
};
type HistoryPosition = { filters: ReportFilters; search: string; page: number; pageSize: number };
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
    const diagnosticTarget =
        initialRunId && !reportAdapter && hasWorkspacePermission(workspace, "view")
            ? reportDiagnosticTarget(params)
            : undefined;
    const adapter = useMemo(() => reportAdapter ?? new CloudReportAdapter(selected), [reportAdapter, selected]);
    const navigate = useNavigate();
    const previous = useRef<{ owner: string; workspaceId: string; position: HistoryPosition }>();
    if (!user) return <Navigate to="/login" />;
    const position =
        previous.current?.owner === user.id && previous.current.workspaceId === selected
            ? previous.current.position
            : undefined;
    return (
        <Panel
            title={
                diagnosticTarget ? tx("Diagnostic execution attempts") : initialRunId ? tx("Run report") : t("reports")
            }
            hideTitle
        >
            <WorkspaceStatus quiet />
            {workspace &&
                (initialAuditOpen ? (
                    hasWorkspacePermission(workspace, "read_audit") &&
                    !adapter.readOnly && <WorkspaceAudit adapter={adapter} signal={signal} initiallyOpen />
                ) : initialRunId ? (
                    <div className="veriq-reports">
                        <ReportView
                            key={`${user.id}/${selected}/${initialRunId}`}
                            adapter={adapter}
                            runId={initialRunId}
                            diagnosticTarget={diagnosticTarget}
                            signal={signal}
                            rawEvidenceAllowed={hasWorkspacePermission(workspace, "manage_environment")}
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
                        />
                    </div>
                ) : (
                    <RunHistory
                        key={`${user.id}/${selected}`}
                        adapter={adapter}
                        signal={signal}
                        allowTableExport={canExportWorkspaceTable(workspace)}
                        filterable={!adapter.readOnly}
                        initial={position}
                        open={(id, current) => {
                            previous.current = { owner: user.id, workspaceId: workspace.id, position: current };
                            const target = new URLSearchParams();
                            if (params.get("fromAgentForm") === "1") target.set("fromAgentForm", "1");
                            target.set("workspaceId", workspace.id);
                            target.set("runId", id);
                            void navigate({ pathname: "/reports", search: target.toString() });
                        }}
                    />
                ))}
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
    auditAllowed = true,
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
    auditAllowed?: boolean;
    operationAudit?: { identity: string; workspaceId: string };
    evidenceWorkspaceId?: string;
    canCollectSystemLogs?: boolean;
    canAskAgent?: boolean;
    defectWorkspaceId?: string;
}) {
    const t = useLabels();
    const [selected, setSelected] = useState(initialRunId);
    const auditPanel = auditAllowed && !adapter.readOnly && (
        <WorkspaceAudit
            adapter={adapter}
            signal={signal}
            initiallyOpen={initialAuditOpen}
            operationAudit={operationAudit}
        />
    );
    return (
        <div className="veriq-reports">
            {initialAuditOpen && auditPanel}
            <h2 className="report-history-heading">{t("history")}</h2>
            <RunHistory
                adapter={adapter}
                signal={signal}
                allowTableExport={allowTableExport}
                selected={selected}
                open={setSelected}
            />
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

function RunHistory({
    adapter,
    signal,
    allowTableExport,
    filterable = false,
    selected,
    initial,
    open,
}: {
    adapter: ReportAdapter;
    signal?: AbortSignal;
    allowTableExport: boolean;
    filterable?: boolean;
    selected?: string;
    initial?: HistoryPosition;
    open: (id: string, position: HistoryPosition) => void;
}) {
    const timeZone = useDisplayTimeZone();
    const { language } = useAppLocale();
    const recordAudit = useUiAudit();
    const t = useLabels();
    const [filters, setFilters] = useState(initial?.filters ?? emptyReportFilters);
    const [filterOpen, setFilterOpen] = useState(false);
    const query = reportFilterQuery(filters);
    const runs = useCollectionPage({
        queryKey: ["workspace", "reports", adapter, query],
        initial,
        queryFn: ({ pageParam, signal: querySignal }) =>
            adapter.list({ ...pageParam, ...query }, signal ? AbortSignal.any([signal, querySignal]) : querySignal),
    });
    const runView = { ...runs.view, rows: runs.isError ? [] : (runs.data?.items ?? []) };
    const reset = () => {
        setFilters(emptyReportFilters);
        runView.setSearch("");
        if (!Object.keys(query).length && !runView.search && runView.page === 1) void runs.refetch();
    };
    const formatDate = (value: string) => new Date(value).toLocaleString(language, { timeZone });
    return (
        <div className="veriq-reports">
            <PageLoading pending={runs.isPending} initialOnly quiet />
            {runs.error && (
                <div>
                    <p role="alert">{runs.error.message}</p>
                    <Button tone="secondary" onClick={() => void runs.refetch()}>
                        {t("retry")}
                    </Button>
                </div>
            )}
            <DataTable
                label={t("history")}
                view={runView}
                searchLabel={t("runSearch")}
                paginationLabel={t("history")}
                busy={runs.isFetching || runs.isError}
                beforeDownload={
                    <>
                        {filterable && <FilterDialogButton onClick={() => setFilterOpen(true)} />}
                        <TableResetButton onReset={reset} />
                    </>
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
                        <TableBody columns={6} loading={runs.isFetching && !runView.rows.length} loadingLabel={null}>
                            {!runView.rows.length && (
                                <tr>
                                    <TableStateCell colSpan={6}>
                                        {t(
                                            Object.keys(query).length || runs.params.q || runs.data?.total
                                                ? "runNoMatches"
                                                : "empty",
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {runView.rows.map((run) => (
                                <tr key={run.id}>
                                    <td>{run.id}</td>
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
                                            tooltip={t("viewRunAction")}
                                            aria-pressed={selected === undefined ? undefined : selected === run.id}
                                            onClick={() => {
                                                open(run.id, {
                                                    filters,
                                                    page: runView.page,
                                                    pageSize: runView.pageSize,
                                                    search: runView.search,
                                                });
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
            {filterOpen && (
                <ReportFilterDialog
                    value={filters}
                    onClose={() => setFilterOpen(false)}
                    onApply={(next) => {
                        setFilters(next);
                        runView.setPage(1);
                        setFilterOpen(false);
                    }}
                />
            )}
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
    operationAudit,
}: {
    adapter: ReportAdapter;
    signal?: AbortSignal;
    initiallyOpen: boolean;
    operationAudit?: { identity: string; workspaceId: string };
}) {
    const timestamp = useDisplayTimestamp();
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
                            <time dateTime={item.createdAt}>{timestamp(item.createdAt)}</time> · {item.action} ·{" "}
                            {item.actorId ?? tx("Service")} · {item.targetId}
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
    diagnosticTarget,
}: {
    adapter: ReportAdapter;
    runId: string;
    signal?: AbortSignal;
    rawEvidenceAllowed?: boolean;
    evidenceWorkspaceId?: string;
    canCollectSystemLogs?: boolean;
    canAskAgent?: boolean;
    defectWorkspaceId?: string;
    diagnosticTarget?: ReportDiagnosticTarget;
}) {
    useAppLocale();
    const agentWindow = useAgentWindow();
    const t = useLabels(),
        [report, setReport] = useState<ReportHeader>(),
        [error, setError] = useState(""),
        [generation, setGeneration] = useState(0),
        [restart, setRestart] = useState(0);
    const diagnosticKey = diagnosticTarget?.failureCode ?? diagnosticTarget?.caseExecutionId;
    const diagnosticPage = useRef<HTMLElement>(null);
    useEffect(() => {
        if (diagnosticKey) diagnosticPage.current?.closest("main")?.scrollTo({ top: 0 });
    }, [diagnosticKey]);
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
            diagnostic={!!diagnosticTarget}
            setReport={setReport}
            setError={setError}
            setGeneration={setGeneration}
        />
    );
    if (diagnosticTarget && !error) {
        return (
            <>
                {subscription}
                <section
                    ref={diagnosticPage}
                    className="report-diagnostic-page"
                    aria-label={tx("Diagnostic execution attempts")}
                >
                    <DiagnosticAttempts
                        key={diagnosticKey}
                        filter={diagnosticTarget}
                        adapter={adapter}
                        runId={runId}
                        generation={generation}
                        signal={signal}
                        rawEvidenceAllowed={rawEvidenceAllowed}
                    />
                </section>
            </>
        );
    }
    if (!report || diagnosticTarget)
        return (
            <>
                {subscription}
                {error ? (
                    <div>
                        <p role="alert">{tx(error)}</p>
                        <Button tone="secondary" onClick={retry}>
                            {t("retry")}
                        </Button>
                    </div>
                ) : (
                    <PageLoading quiet />
                )}
            </>
        );
    const { run, statistics } = report;
    const formatCount = new Intl.NumberFormat(reportI18n.language);
    return (
        <>
            {subscription}
            <section className="report-detail" aria-label={tx("Run report")}>
                <section className="report-detail-section report-summary" aria-label={t("summary")}>
                    <header className="report-summary-heading">
                        <div className="report-summary-status">
                            {run.outcome && (
                                <StatusTag tone={runOutcomeTones[run.outcome]}>
                                    {tx(`Run outcome: ${run.outcome}`)}
                                </StatusTag>
                            )}
                            <StatusTag tone={run.source === "OFFLINE_IMPORT" ? "neutral" : "accent"}>
                                {tx(`Run source: ${run.source}`)}
                            </StatusTag>
                            <StatusTag tone={run.state === "FINISHED" ? "neutral" : "warning"}>
                                {tx(`Run state: ${run.state}`)}
                            </StatusTag>
                        </div>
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
                    </header>
                    <dl className="report-summary-gates">
                        {(
                            [
                                ["gateAt", report.gateAtExecution],
                                ["gateNow", report.gateNow],
                            ] as const
                        ).map(([label, gate]) => {
                            const reasons = new Set(
                                gate.reasons?.map((reason) =>
                                    t(`gateReasons.${reason}`, { defaultValue: t("gateReasonUnknown") }),
                                ),
                            );
                            return (
                                <div className="report-summary-metric" key={label}>
                                    <dt>{t(label)}</dt>
                                    <dd>
                                        <StatusTag tone={gate.passed ? "success" : "danger"}>
                                            {t(gate.passed ? "gatePass" : "gateBlocked")}
                                        </StatusTag>
                                        {reasons.size > 0 && (
                                            <ul className="report-gate-reasons">
                                                {[...reasons].map((reason) => (
                                                    <li key={reason}>
                                                        <StatusTag>{reason}</StatusTag>
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                    </dd>
                                </div>
                            );
                        })}
                    </dl>
                    <dl className="report-summary-counts">
                        {(
                            [
                                ["cases", statistics.caseCount],
                                ["firstPass", statistics.firstPassCount],
                                ["retryPass", statistics.retryPassCount],
                                ["infra", statistics.infrastructureErrorCount],
                            ] as const
                        ).map(([label, count]) => (
                            <div className="report-summary-metric" key={label}>
                                <dt>{t(label)}</dt>
                                <dd>
                                    <strong>{formatCount.format(count)}</strong>
                                </dd>
                            </div>
                        ))}
                    </dl>
                </section>
                <ReportEvidenceTabs
                    adapter={adapter}
                    workspaceId={evidenceWorkspaceId}
                    runId={runId}
                    signal={signal}
                    generation={generation}
                    canCollect={canCollectSystemLogs && run.source !== "OFFLINE_IMPORT"}
                    defectWorkspaceId={
                        run.triggerKind !== "DEBUG" && run.source !== "OFFLINE_IMPORT" ? defectWorkspaceId : undefined
                    }
                    rawEvidenceAllowed={rawEvidenceAllowed}
                />
            </section>
        </>
    );
}
type EvidenceTab = "diagnostics" | "system-logs" | "attempts" | "evidence";
type AttemptSelection = { caseExecutionId: string; attemptId?: string };
type ReportAttemptScope = Omit<Parameters<typeof AttemptDetails>[0], "attemptId" | "showCaseTitle">;

function ReportEvidenceTabs({
    workspaceId,
    canCollect,
    defectWorkspaceId,
    ...scope
}: ReportAttemptScope & {
    workspaceId?: string;
    canCollect: boolean;
    defectWorkspaceId?: string;
}) {
    const t = useLabels();
    const prefix = useId();
    const { hash } = useLocation();
    const [active, setActive] = useState<EvidenceTab>(
        !workspaceId ? "attempts" : hash === "#system-logs" ? "system-logs" : "diagnostics",
    );
    const [hasLogPanel, setHasLogPanel] = useState(false);
    const [selection, setSelection] = useState<AttemptSelection>();
    useEffect(() => {
        if (workspaceId && hash === "#system-logs") setActive("system-logs");
    }, [workspaceId, hash]);
    const selected = !hasLogPanel && active === "system-logs" ? "diagnostics" : active;
    const tabs: { id: EvidenceTab; label: string }[] = [];
    if (workspaceId) tabs.push({ id: "diagnostics", label: t("diagnostics.title") });
    if (workspaceId && hasLogPanel) tabs.push({ id: "system-logs", label: tx("System logs") });
    tabs.push({ id: "attempts", label: t("attemptsTitle") });
    if (scope.adapter.runArtifacts) tabs.push({ id: "evidence", label: t("evidence") });
    const logScope = { runId: scope.runId, signal: scope.signal };
    return (
        <section className="report-diagnostic-tables" aria-label={t("diagnosticTables")}>
            <SettingsTabList
                tabs={tabs}
                selected={selected}
                prefix={prefix}
                activate={setActive}
                label={t("diagnosticTables")}
                className="vq-settings-tabs"
            />
            {workspaceId && (
                <>
                    <SettingsPanel tab="diagnostics" prefix={prefix} selected={selected}>
                        <ReportDiagnostics workspaceId={workspaceId} {...logScope} generation={scope.generation} />
                    </SettingsPanel>
                    <SettingsPanel tab="system-logs" prefix={prefix} selected={selected}>
                        <ReportSystemLogs
                            workspaceId={workspaceId}
                            {...logScope}
                            canCollect={canCollect}
                            active={selected === "system-logs"}
                            onConfiguredChange={setHasLogPanel}
                        />
                    </SettingsPanel>
                </>
            )}
            <SettingsPanel tab="attempts" prefix={prefix} selected={selected}>
                <ReportAttempts {...scope} defectWorkspaceId={defectWorkspaceId} onSelect={setSelection} />
            </SettingsPanel>
            {scope.adapter.runArtifacts && (
                <SettingsPanel tab="evidence" prefix={prefix} selected={selected}>
                    <ReportArtifactsTable
                        {...scope}
                        readArtifacts={scope.adapter.runArtifacts}
                        enabled={selected === "evidence"}
                        onSelect={setSelection}
                    />
                </SettingsPanel>
            )}
            <Sheet
                title={t("caseEvidence")}
                open={!!selection}
                onOpenChange={(open) => {
                    if (!open) setSelection(undefined);
                }}
                resizable
            >
                {selection && (
                    <CaseEvidence
                        key={selection.caseExecutionId}
                        {...scope}
                        selection={selection}
                        onSelect={setSelection}
                    />
                )}
            </Sheet>
        </section>
    );
}

function CaseEvidence({
    selection,
    onSelect,
    ...scope
}: ReportAttemptScope & { selection: AttemptSelection; onSelect: (selection: AttemptSelection) => void }) {
    const t = useLabels();
    const { adapter, runId, signal, generation } = scope;
    const { caseExecutionId, attemptId } = selection;
    const query = useQuery({
        queryKey: ["workspace", "report-case-evidence", adapter, runId, caseExecutionId],
        gcTime: 0,
        queryFn: ({ signal: current }) =>
            adapter.cases(runId, { caseExecutionId }, signal ? AbortSignal.any([signal, current]) : current),
    });
    const previousGeneration = useRef(generation);
    const { refetch } = query;
    useEffect(() => {
        if (previousGeneration.current === generation) return;
        previousGeneration.current = generation;
        void refetch();
    }, [generation, refetch]);
    if (query.isPending) return <div aria-busy="true" />;
    if (query.isError) return <p role="alert">{query.error.message}</p>;
    const entry = query.data.items.find((item) => item.id === caseExecutionId);
    if (!entry?.attempts.length) return <p>{t("noAttempt")}</p>;
    const attempt = attemptId ? entry.attempts.find((item) => item.id === attemptId) : undefined;
    return (
        <div className="veriq-reports report-case-evidence">
            <p>{t("caseExecution", { id: caseExecutionId })}</p>
            <Select
                value={attempt?.id ?? "all"}
                onValueChange={(id) =>
                    onSelect(id === "all" ? { caseExecutionId } : { caseExecutionId, attemptId: id })
                }
                aria-label={t("attempt")}
                escapeClosesSelectOnly
            >
                {adapter.runArtifacts && <SelectItem value="all">{t("allAttempts")}</SelectItem>}
                {entry.attempts.map((item) => (
                    <SelectItem key={item.id} value={item.id}>
                        {t("attempt")} {item.attemptNo} ·{" "}
                        {reportCode(t, "status", item.outcome ?? item.phase, t("unknown"))}
                    </SelectItem>
                ))}
            </Select>
            {attempt ? (
                <>
                    <AttemptFacts entry={entry} attempt={attempt} />
                    <AttemptDetails key={attempt.id} {...scope} attemptId={attempt.id} showCaseTitle />
                </>
            ) : adapter.runArtifacts ? (
                <ReportArtifactsTable
                    {...scope}
                    readArtifacts={adapter.runArtifacts}
                    caseExecutionId={caseExecutionId}
                    onSelect={onSelect}
                />
            ) : (
                <p>{t("noAttempt")}</p>
            )}
        </div>
    );
}

function ReportArtifactsTable({
    adapter,
    runId,
    generation,
    signal,
    caseExecutionId,
    enabled = true,
    readArtifacts,
    rawEvidenceAllowed,
    onSelect,
}: ReportAttemptScope & {
    caseExecutionId?: string;
    enabled?: boolean;
    readArtifacts: NonNullable<ReportAdapter["runArtifacts"]>;
    onSelect: (selection: AttemptSelection) => void;
}) {
    const t = useLabels();
    const access = useReportEvidenceActions(adapter, !!caseExecutionId && rawEvidenceAllowed, signal);
    const evidence = useCollectionPage({
        queryKey: ["workspace", "run-report-artifacts", adapter, runId, caseExecutionId],
        enabled,
        queryFn: ({ pageParam, signal: current }) =>
            readArtifacts(
                runId,
                { ...pageParam, caseExecutionId },
                signal ? AbortSignal.any([signal, current]) : current,
            ),
    });
    const previousGeneration = useRef(generation);
    const { refetch } = evidence;
    useEffect(() => {
        if (!enabled || previousGeneration.current === generation) return;
        previousGeneration.current = generation;
        void refetch();
    }, [enabled, generation, refetch]);
    const label = t(caseExecutionId ? "caseEvidence" : "runEvidence");
    const rows = evidence.isSuccess ? evidence.data.items : [];
    const columns = caseExecutionId ? 6 : 7;
    return (
        <>
            {evidence.isError && <p role="alert">{evidence.error.message}</p>}
            <DataTable
                label={label}
                view={{ ...evidence.view, rows }}
                searchLabel={t("searchEvidence")}
                busy={evidence.isFetching}
            >
                <TableViewport>
                    <Table aria-label={label} className="report-evidence-table" numberRows={!caseExecutionId}>
                        <thead>
                            <tr>
                                {caseExecutionId ? (
                                    <th scope="col" className="vq-table-sequence" aria-label={tx("Line number")}>
                                        #
                                    </th>
                                ) : (
                                    <th scope="col">{t("artifactId")}</th>
                                )}
                                {!caseExecutionId && <th scope="col">{t("caseExecutionColumn")}</th>}
                                <th scope="col">{t("attempt")}</th>
                                <th scope="col">{t("evidenceKind")}</th>
                                <th scope="col">{t("evidenceKilobytes")}</th>
                                <th scope="col">{tx("Status")}</th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={evidence.isFetching && !rows.length} loadingLabel={null}>
                            {rows.map((artifact, index) => (
                                <tr key={artifact.id}>
                                    {caseExecutionId ? (
                                        <EvidenceNumber id={artifact.id} number={index + 1} />
                                    ) : (
                                        <td>{artifact.id}</td>
                                    )}
                                    {!caseExecutionId && <td>{artifact.caseExecutionId}</td>}
                                    <td>{artifact.attemptNo}</td>
                                    <td>{reportCode(t, "artifactKind", artifact.kind, t("unknown"))}</td>
                                    <td>{formatEvidenceSize(artifact.sizeBytes, reportI18n.language)}</td>
                                    <td>
                                        <StatusTag tone={artifact.state === "AVAILABLE" ? "success" : "neutral"}>
                                            {reportCode(t, "status", artifact.state, t("unknown"))}
                                        </StatusTag>
                                    </td>
                                    <TableActionCell>
                                        {caseExecutionId ? (
                                            access.actions(
                                                artifact,
                                                artifact.attemptId,
                                                reportCode(t, "artifactKind", artifact.kind, t("unknown")),
                                            )
                                        ) : (
                                            <IconButton
                                                aria-label={t("viewAttemptEvidence", { number: artifact.attemptNo })}
                                                tooltip={t("viewAttemptEvidence", { number: artifact.attemptNo })}
                                                onClick={() =>
                                                    onSelect({
                                                        caseExecutionId: artifact.caseExecutionId,
                                                        attemptId: artifact.attemptId,
                                                    })
                                                }
                                            >
                                                <svg aria-hidden="true" width="16" height="16">
                                                    <use href={`${icons}#view`} />
                                                </svg>
                                            </IconButton>
                                        )}
                                    </TableActionCell>
                                </tr>
                            ))}
                            {!rows.length && !evidence.isError && (
                                <tr>
                                    <TableStateCell colSpan={columns}>{t("noEvidence")}</TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {access.dialog}
        </>
    );
}

function DiagnosticAttempts({
    filter,
    adapter,
    runId,
    generation,
    signal,
    rawEvidenceAllowed,
}: Omit<Parameters<typeof AttemptDetails>[0], "attemptId"> & { filter: ReportDiagnosticTarget }) {
    const t = useLabels();
    const prefix = useId();
    const [selected, setSelected] = useState("");
    const cases = useCollectionPage({
        queryKey: ["workspace", "diagnostic-attempts", adapter, runId, filter],
        gcTime: 0,
        queryFn: ({ pageParam, signal: querySignal }) =>
            adapter.cases(
                runId,
                { ...pageParam, ...filter },
                signal ? AbortSignal.any([signal, querySignal]) : querySignal,
            ),
    });
    const previousGeneration = useRef(generation);
    const { refetch } = cases;
    useEffect(() => {
        if (previousGeneration.current === generation) return;
        previousGeneration.current = generation;
        void refetch();
    }, [generation, refetch]);
    if (cases.isPending) return <PageLoading quiet />;
    if (cases.isError) return <p role="alert">{cases.error.message}</p>;
    const attempts = cases.data.items.flatMap((entry) =>
        entry.attempts.map((attempt) => ({ caseId: entry.id, attempt })),
    );
    const current = attempts.find(({ attempt }) => attempt.id === selected) ?? attempts[0];
    const multipleCases = cases.data.total > 1;
    return (
        <div className="report-diagnostic-attempts">
            {current ? (
                <>
                    <SettingsTabList
                        tabs={attempts.map(({ caseId, attempt }) => {
                            const status = reportCode(t, "status", attempt.outcome ?? attempt.phase, t("unknown"));
                            const name = `${t("attempt")} ${attempt.attemptNo} · ${status}`;
                            return {
                                id: attempt.id,
                                label: multipleCases ? (
                                    <span>
                                        <code className="report-case-uuid">{caseId.slice(0, 8)}</code> · {name}
                                    </span>
                                ) : (
                                    name
                                ),
                            };
                        })}
                        selected={current.attempt.id}
                        activate={setSelected}
                        prefix={prefix}
                        label={t("attemptsTitle")}
                        className="vq-vertical-tabs"
                        orientation="vertical"
                    />
                    {attempts.map(({ caseId, attempt }) => (
                        <SettingsPanel key={attempt.id} selected={current.attempt.id} tab={attempt.id} prefix={prefix}>
                            {attempt.id === current.attempt.id && (
                                <AttemptDetails
                                    adapter={adapter}
                                    runId={runId}
                                    attemptId={attempt.id}
                                    generation={generation}
                                    signal={signal}
                                    rawEvidenceAllowed={rawEvidenceAllowed}
                                    diagnosticCaseId={caseId}
                                />
                            )}
                        </SettingsPanel>
                    ))}
                </>
            ) : (
                <p>{t("noAttempt")}</p>
            )}
            {cases.view.pageCount > 1 && (
                <TablePagination view={cases.view} label={t("cases")} busy={cases.isFetching} />
            )}
        </div>
    );
}

function ReportSubscription({
    adapter,
    runId,
    signal,
    diagnostic,
    setReport,
    setError,
    setGeneration,
}: {
    adapter: ReportAdapter;
    runId: string;
    signal?: AbortSignal;
    diagnostic: boolean;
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
        if (!diagnostic) {
            void adapter
                .header(runId, initial)
                .then((r) => {
                    if (!initial.aborted) setReport(r);
                })
                .catch((e) => {
                    if (!initial.aborted) setError(e instanceof Error ? e.message : String(e));
                });
        }
        const receive = (header: ReportHeader) => {
            if (active.aborted) return;
            snapshot.abort();
            setError("");
            if (!diagnostic) setReport(header);
            setGeneration((g) => g + 1);
        };
        const observe = diagnostic
            ? observeDiagnosticReport(adapter, runId, receive, active)
            : adapter.subscribeHeader(runId, receive, active);
        void observe.catch((e) => {
            if (!active.aborted) {
                setError(e instanceof Error ? e.message : String(e));
                setReport(undefined);
                lifetime.abort();
            }
        });
        return () => lifetime.abort();
    }, [adapter, runId, signal, diagnostic, setReport, setError, setGeneration]);
    return null;
}

type ReportCase = RunReport["cases"][number];

const reportCaseStatuses = [
    "QUEUED",
    "RUNNING",
    "CANCEL_REQUESTED",
    "FINISHED",
    "PASSED",
    "FAILED",
    "ERROR",
    "UNSTABLE",
    "CANCELLED",
    "INCOMPLETE",
    "SKIPPED",
] as const satisfies readonly ReportCaseStatus[];

function ReportAttempts({
    adapter,
    runId,
    generation,
    signal,
    defectWorkspaceId,
    onSelect,
}: Omit<ReportAttemptScope, "rawEvidenceAllowed"> & {
    defectWorkspaceId?: string;
    onSelect: (attempt: AttemptSelection) => void;
}) {
    const t = useLabels();
    const [status, setStatus] = useState<ReportCaseStatus>();
    const cases = useCollectionPage({
        queryKey: ["workspace", "report-cases", adapter, runId, status],
        queryFn: ({ pageParam, signal: current }) =>
            adapter.cases(runId, { ...pageParam, status }, signal ? AbortSignal.any([signal, current]) : current),
    });
    const previousGeneration = useRef(generation);
    const { refetch } = cases;
    useEffect(() => {
        if (previousGeneration.current === generation) return;
        previousGeneration.current = generation;
        void refetch();
    }, [generation, refetch]);
    const rows = cases.isSuccess ? cases.data.items : [];
    const view = { ...cases.view, rows };
    const label = t("attemptsTitle");
    const columns = defectWorkspaceId ? 6 : 5;
    return (
        <section className="report-attempts" aria-label={label}>
            <DataTable
                label={label}
                view={view}
                searchLabel={t("searchCases")}
                busy={cases.isFetching}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: tx("Status"),
                                value: status ?? "",
                                choices: [
                                    ["", tx("All")],
                                    ...reportCaseStatuses.map((value) => [value, t(`status.${value}`)] as const),
                                ],
                                onChange: (value) => {
                                    setStatus(reportCaseStatuses.find((status) => status === value));
                                    view.setPage(1);
                                },
                            },
                        ]}
                        onReset={() => {
                            setStatus(undefined);
                            view.setSearch("");
                        }}
                    />
                }
            >
                <TableViewport>
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{t("cases")}</th>
                                <th scope="col">{tx("Status")}</th>
                                <th scope="col">{t("environment")}</th>
                                <th scope="col">{label}</th>
                                <th scope="col">{t("evidence")}</th>
                                {defectWorkspaceId && <TableActionHeader />}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={cases.isFetching && !rows.length} loadingLabel={null}>
                            {rows.map((entry) => (
                                <tr key={entry.id}>
                                    <ReportCaseCells entry={entry} adapter={adapter} runId={runId} signal={signal} />
                                    <td>
                                        {entry.attempts.length ? (
                                            <div className="report-attempt-buttons">
                                                {entry.attempts.map((attempt) => (
                                                    <Button
                                                        key={attempt.id}
                                                        tone="secondary"
                                                        size="regular"
                                                        onClick={() =>
                                                            onSelect({
                                                                caseExecutionId: entry.id,
                                                                attemptId: attempt.id,
                                                            })
                                                        }
                                                    >
                                                        {t("attempt")} {attempt.attemptNo} ·{" "}
                                                        {reportCode(
                                                            t,
                                                            "status",
                                                            attempt.outcome ?? attempt.phase,
                                                            t("unknown"),
                                                        )}
                                                    </Button>
                                                ))}
                                            </div>
                                        ) : (
                                            t(
                                                entry.state === "QUEUED" && !entry.outcome
                                                    ? "waitingForClaim"
                                                    : "noAttempt",
                                            )
                                        )}
                                    </td>
                                    <td>
                                        {entry.attempts.length > 0 && (
                                            <IconButton
                                                aria-label={t("viewCaseEvidence")}
                                                tooltip={t("viewCaseEvidence")}
                                                onClick={() =>
                                                    onSelect({
                                                        caseExecutionId: entry.id,
                                                        ...(!adapter.runArtifacts && {
                                                            attemptId: entry.attempts[0].id,
                                                        }),
                                                    })
                                                }
                                            >
                                                <svg aria-hidden="true" width="16" height="16">
                                                    <use href={`${icons}#view`} />
                                                </svg>
                                            </IconButton>
                                        )}
                                    </td>
                                    {defectWorkspaceId && (
                                        <TableActionCell>
                                            {(entry.outcome === "FAILED" || entry.outcome === "ERROR") && (
                                                <Link
                                                    to={`/quality/test-defects?${new URLSearchParams({
                                                        workspaceId: defectWorkspaceId,
                                                        caseExecutionId: entry.id,
                                                    })}`}
                                                >
                                                    {tx("Report defect")}
                                                </Link>
                                            )}
                                        </TableActionCell>
                                    )}
                                </tr>
                            ))}
                            {!rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {cases.error ? (
                                            <>
                                                <span role="alert">{cases.error.message}</span>{" "}
                                                <Button tone="secondary" onClick={() => void refetch()}>
                                                    {t("retry")}
                                                </Button>
                                            </>
                                        ) : (
                                            t("noCases")
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </section>
    );
}

function ReportCaseCells({
    entry,
    adapter,
    runId,
    signal,
}: {
    entry: ReportCase;
    adapter: ReportAdapter;
    runId: string;
    signal?: AbortSignal;
}) {
    const t = useLabels();
    const first = entry.attempts[0]?.id;
    const metadata = useQuery({
        queryKey: ["workspace", "report-display", adapter, runId, first],
        queryFn: ({ signal: current }) =>
            adapter.display(runId, first!, signal ? AbortSignal.any([signal, current]) : current),
        enabled: !!first,
    });
    const display = metadata.data?.display;
    const environment = metadata.data?.environment;
    return (
        <>
            <th scope="row" className="report-case-title">
                {display ? `${display.title} (${display.caseKey})` : t("caseExecution", { id: entry.id })}
            </th>
            <td>
                <StatusTag tone={entry.outcome ? runOutcomeTones[entry.outcome] : "neutral"}>
                    {reportCode(t, "status", entry.outcome ?? entry.state, t("unknown"))}
                </StatusTag>
            </td>
            <td>
                {environment &&
                    [environment.browser, environment.baseURL, environment.locale, environment.timezone]
                        .filter(Boolean)
                        .join(" · ")}
            </td>
        </>
    );
}

function AttemptFacts({ entry, attempt }: { entry: ReportCase; attempt: ReportCase["attempts"][number] }) {
    const timestamp = useDisplayTimestamp();
    const t = useLabels();
    return (
        <>
            <p>
                {t("business")}: {reportCode(t, "status", attempt.facts.business, t("unknown"))} · {t("cleanup")}:{" "}
                {reportCode(t, "status", attempt.facts.cleanup, t("unknown"))} · {t("evidence")}:{" "}
                {reportCode(t, "status", attempt.facts.evidence, t("unknown"))}
            </p>
            {attempt.activatedAt && attempt.finishedAt && (
                <p>
                    {t("duration")}: {new Date(attempt.finishedAt).getTime() - new Date(attempt.activatedAt).getTime()}{" "}
                    ms
                </p>
            )}
            {typeof attempt.facts.errorCode === "string" && <p role="status">{attempt.facts.errorCode}</p>}
            {attempt.compensations.length > 0 && (
                <p>
                    {t("compensation")}:{" "}
                    {attempt.compensations
                        .map((item) =>
                            [item.state, item.outcome]
                                .filter(Boolean)
                                .map((value) => reportCode(t, "status", value, t("unknown")))
                                .join(" · "),
                        )
                        .join(", ")}
                </p>
            )}
            <details>
                <summary>{t("technical")}</summary>
                <p>
                    <time dateTime={attempt.createdAt}>{timestamp(attempt.createdAt)}</time> {tx(" · Runtime ")}
                    {attempt.runtimeId}
                </p>
                <pre>
                    {JSON.stringify(
                        {
                            versionId: entry.caseVersionId,
                            variant: entry.provenance,
                            provenance: attempt.provenance,
                            facts: attempt.facts,
                        },
                        null,
                        2,
                    )}
                </pre>
            </details>
        </>
    );
}

function AttemptDetails({
    adapter,
    runId,
    attemptId,
    generation,
    signal,
    rawEvidenceAllowed,
    showCaseTitle = false,
    diagnosticCaseId,
}: {
    adapter: ReportAdapter;
    runId: string;
    attemptId: string;
    generation: number;
    signal?: AbortSignal;
    rawEvidenceAllowed: boolean;
    showCaseTitle?: boolean;
    diagnosticCaseId?: string;
}) {
    const timestamp = useDisplayTimestamp();
    const t = useLabels(),
        [events, setEvents] = useState<ReportEvent[]>([]),
        [more, setMore] = useState(false),
        [error, setError] = useState(""),
        [historyBusy, setHistoryBusy] = useState(true),
        [drawer, setDrawer] = useState<"technical" | "evidence">();
    const lifetime = useMemo(() => new AbortController(), []),
        active = useMemo(
            () => (signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal),
            [signal, lifetime],
        );
    useEffect(() => () => lifetime.abort(), [lifetime]);
    const readArtifacts = !diagnosticCaseId || drawer === "evidence";
    const artifacts = useCollectionPage({
        queryKey: ["workspace", "report-artifacts", adapter, attemptId],
        enabled: readArtifacts,
        queryFn: ({ pageParam, signal }) => adapter.artifacts(attemptId, pageParam, AbortSignal.any([signal, active])),
    });
    const refreshArtifacts = artifacts.refetch;
    const artifactGeneration = useRef(generation);
    useEffect(() => {
        if (artifactGeneration.current === generation) return;
        artifactGeneration.current = generation;
        if (readArtifacts) void refreshArtifacts();
    }, [generation, readArtifacts, refreshArtifacts]);
    const metadata = useQuery({
        queryKey: ["workspace", "report-display", adapter, runId, attemptId],
        queryFn: ({ signal }) => adapter.display(runId, attemptId, AbortSignal.any([signal, active])),
    });
    const cursor = useRef(0);
    const loadingHistory = useRef(false);
    const refreshHistory = useRef(false);
    // Only the diagnostic view drains the bounded history pages. Coalesce report updates received during a read.
    const load = useCallback(async () => {
        if (loadingHistory.current) {
            refreshHistory.current = true;
            return;
        }
        loadingHistory.current = true;
        setHistoryBusy(true);
        setError("");
        try {
            let hasMore: boolean;
            do {
                refreshHistory.current = false;
                const after = cursor.current;
                const page = await adapter.history(attemptId, after, active);
                if (active.aborted) return;
                if (page.hasMore && page.nextSequence <= after) throw new Error("REPORT_RESYNC_REQUIRED");
                if (page.items.length) {
                    setEvents((previous) => {
                        const merged = new Map(previous.map((event) => [event.sequence, event]));
                        for (const event of page.items) merged.set(event.sequence, event);
                        return [...merged.values()].sort((a, b) => a.sequence - b.sequence);
                    });
                }
                cursor.current = Math.max(after, page.nextSequence);
                hasMore = page.hasMore;
                setMore(hasMore);
            } while (!active.aborted && (refreshHistory.current || (diagnosticCaseId && hasMore)));
        } catch (e) {
            if (!active.aborted) setError(e instanceof Error ? e.message : String(e));
        } finally {
            loadingHistory.current = false;
            if (!active.aborted) setHistoryBusy(false);
        }
    }, [adapter, attemptId, active, diagnosticCaseId]);
    const display = metadata.data?.display;
    const authentication = reportAuthentication(events);
    const started = events.find((event) => event.type === "ATTEMPT_STARTED")?.payload;
    const observedVersion =
        started && typeof started === "object" && !Array.isArray(started) ? started.browserVersion : undefined;
    const browserVersion =
        typeof observedVersion === "string" && /^[0-9]+(?:\.[0-9]+){3}$/.test(observedVersion)
            ? observedVersion
            : undefined;
    const access = useReportEvidenceActions(adapter, rawEvidenceAllowed, active);
    const evidenceRows = artifacts.isSuccess ? artifacts.data.items : [];
    const evidenceActions = (artifact: ReportArtifact) =>
        access.actions(artifact, attemptId, reportCode(t, "artifactKind", artifact.kind, t("unknown")));
    const evidenceTable = (
        <AttemptEvidenceTable
            view={{ ...artifacts.view, rows: evidenceRows }}
            loading={artifacts.isFetching}
            error={artifacts.error}
            actions={evidenceActions}
        />
    );
    return (
        <section aria-label={tx("Attempt details")}>
            {diagnosticCaseId && (
                <div className="report-event-toolbar">
                    <div className="report-attempt-badges">
                        <StatusTag>
                            <Trans
                                t={t}
                                i18nKey="caseExecutionBadge"
                                values={{ id: diagnosticCaseId }}
                                components={{ identifier: <code className="report-case-uuid" /> }}
                            />
                        </StatusTag>
                        {display && (
                            <StatusTag tone="accent">
                                {display.title} ({display.caseKey})
                            </StatusTag>
                        )}
                        {browserVersion && (
                            <StatusTag>
                                {tx("Chromium version at Runtime startup")} · {browserVersion}
                            </StatusTag>
                        )}
                    </div>
                    <div className="report-event-actions">
                        <Button tone="secondary" onClick={() => setDrawer("technical")}>
                            {t("technical")}
                        </Button>
                        <Button tone="secondary" onClick={() => setDrawer("evidence")}>
                            {t("evidence")}
                        </Button>
                    </div>
                </div>
            )}
            {showCaseTitle && display && (
                <h3>
                    {display.title} ({display.caseKey})
                </h3>
            )}
            <HistoryPageLoader key={generation} load={load} />
            {!diagnosticCaseId && browserVersion && (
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
            {!diagnosticCaseId && <h3>{t("steps")}</h3>}
            {error && <p role="alert">{tx(error)}</p>}
            {metadata.error && <p role="alert">{metadata.error.message}</p>}
            {metadata.isSuccess && !display && (
                <p>{t(metadata.data.metadataStatus === "REDACTED" ? "unavailable" : "labelsAbsent")}</p>
            )}
            {diagnosticCaseId ? (
                <>
                    <DiagnosticAttemptEvents events={events} display={display} busy={historyBusy} />
                    <Sheet
                        title={t("technical")}
                        size="wide"
                        resizable
                        open={drawer === "technical"}
                        onOpenChange={(open) => {
                            if (!open) setDrawer(undefined);
                        }}
                    >
                        {drawer === "technical" && (
                            <div className="report-technical-source" aria-busy={historyBusy}>
                                <SourceEditor
                                    label={t("technical")}
                                    value={JSON.stringify(events, null, 2)}
                                    readOnly
                                    automaticTabNavigation
                                />
                            </div>
                        )}
                    </Sheet>
                    <Sheet
                        title={t("evidence")}
                        resizable
                        open={drawer === "evidence"}
                        onOpenChange={(open) => {
                            if (!open) setDrawer(undefined);
                        }}
                    >
                        {drawer === "evidence" && evidenceTable}
                    </Sheet>
                </>
            ) : (
                <>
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
                                                    {t("basis")}: {basis} · {t("duration")}:{" "}
                                                    {shown(p.durationMs ?? "—")} ms
                                                </p>
                                                {typeof sample.fetchedAt === "string" &&
                                                    typeof sample.sourceVersionId === "string" && (
                                                        <p>
                                                            {tx("采样时间 / Sampled at")}{" "}
                                                            <time dateTime={sample.fetchedAt}>
                                                                {timestamp(sample.fetchedAt)}
                                                            </time>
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
                                                                value: (
                                                                    <pre>
                                                                        {event ? shown(p.expected) : t("noResult")}
                                                                    </pre>
                                                                ),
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
                                                                        {shown(actual.value).includes(
                                                                            tx("[REDACTED]"),
                                                                        ) && <small>{t("withheld")}</small>}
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
                                                                    .map(([label, value]) => ({
                                                                        label,
                                                                        value: shown(value),
                                                                    }))}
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
                    {showCaseTitle ? (
                        evidenceTable
                    ) : (
                        <>
                            <p>{t("rawHelp")}</p>
                            {artifacts.error && <p role="alert">{artifacts.error.message}</p>}
                            <ul>
                                <CollectionControls label={t("artifacts")} view={artifacts.view} />
                                {evidenceRows.map((artifact) => {
                                    const kind = reportCode(t, "artifactKind", artifact.kind, t("unknown"));
                                    return (
                                        <li key={artifact.id}>
                                            {kind} ·{" "}
                                            {t("evidenceSize", {
                                                size: formatEvidenceSize(artifact.sizeBytes, reportI18n.language),
                                            })}{" "}
                                            · {reportCode(t, "status", artifact.state, t("unknown"))} ·{" "}
                                            {t("restricted")} {evidenceActions(artifact)}
                                        </li>
                                    );
                                })}
                            </ul>
                        </>
                    )}
                </>
            )}
            {access.dialog}
        </section>
    );
}

function AttemptEvidenceTable({
    view,
    loading,
    error,
    actions,
}: {
    view: TableDataView<ReportArtifact>;
    loading: boolean;
    error: Error | null;
    actions: (artifact: ReportArtifact) => ReactNode;
}) {
    const t = useLabels();
    const { language } = useAppLocale();
    return (
        <>
            <p>{t("rawHelp")}</p>
            {error && <p role="alert">{error.message}</p>}
            <DataTable label={t("evidence")} view={view} searchLabel={t("searchEvidence")} busy={loading}>
                <TableViewport>
                    <Table appearance="standard" aria-label={t("evidence")} numberRows={false}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-table-sequence" aria-label={tx("Line number")}>
                                    #
                                </th>
                                <th scope="col">{t("evidenceKind")}</th>
                                <th scope="col">{t("evidenceKilobytes")}</th>
                                <th scope="col">{tx("Status")}</th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={5} loading={loading && !view.rows.length} loadingLabel={null}>
                            {view.rows.map((artifact, index) => (
                                <tr key={artifact.id}>
                                    <EvidenceNumber id={artifact.id} number={index + 1} />
                                    <td>{reportCode(t, "artifactKind", artifact.kind, t("unknown"))}</td>
                                    <td>{formatEvidenceSize(artifact.sizeBytes, language)}</td>
                                    <td>
                                        <StatusTag tone={artifact.state === "AVAILABLE" ? "success" : "neutral"}>
                                            {reportCode(t, "status", artifact.state, t("unknown"))}
                                        </StatusTag>
                                    </td>
                                    <TableActionCell>{actions(artifact)}</TableActionCell>
                                </tr>
                            ))}
                            {!view.rows.length && !error && (
                                <tr>
                                    <TableStateCell colSpan={5}>{t("noEvidence")}</TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </>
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
