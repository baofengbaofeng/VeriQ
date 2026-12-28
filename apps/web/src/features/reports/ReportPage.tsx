import { requirePresent } from "@veriq/contracts/required";
import { Checkbox, UuidText } from "@veriq/ui";
import { pageSelection } from "../../lib/page-selection";
import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import { useTableTimestamp, useDisplayTimestamp } from "../../i18n/display-time-zone";
import { StatusTag, type StatusTone } from "../../components/StatusTag";
import { IconLink, RowActions, RowActionSlot, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useCollectionPage, CollectionControls } from "../../components/collection-page";
/**
 * Report page: lists Runs per Workspace, and once selected loads the report, timeline, evidence, and audit. After
 * an SSE disconnect, reconnection stops when the signal aborts.
 * Uses CloudReportAdapter(selected); subscriptions abort along with the Workspace signal.
 */

import { CreateDefectDrawer } from "../quality/defects/CreateDefectDrawer";
import { RunStepFiles } from "./RunStepFiles";
import { RunDocument, ArchiveButton } from "./RunDocument";
import { tx, useAppLocale } from "../../i18n/locale";
import { useCallback, useContext, useEffect, useMemo, useId, useRef, useState, type ReactNode } from "react";
import { Link, Navigate, useSearchParams, useNavigate, useLocation, type To } from "react-router-dom";
import type { ReportCaseStatus } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import { Trans, useTranslation } from "react-i18next";
import { Auth } from "../accounts/auth-context";
import { useUiAudit } from "../audit/audit-context";
import { ErrorState, retryTable } from "../../components/ErrorState";
import { request } from "../../transport/api";
import { ReportAnalysisButton } from "./ReportAnalysisButton";
import { IconButton, Button } from "../../components/Button";
import { Sheet } from "../../components/Sheet";
import { useSheetDismissal } from "../../components/sheet-interaction";
import { SourceEditor } from "../../components/SourceEditor";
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
import {
    canExportWorkspaceTable,
    canPreviewStepFiles,
    canReadCloudEvidence,
    hasWorkspacePermission,
} from "../workspaces/workspace-access";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { TableFilters, TableResetButton } from "../../components/TableFilters";
import { Tooltip } from "../../components/Tooltip";
import icons from "../../styles/admin-icons.svg?no-inline";
import {
    CloudReportAdapter,
    ReportSequenceError,
    reportAuthentication,
    reportFailureGroups,
    reportHistoryBatches,
    type ReportAdapter,
    type ReportArtifact,
    type RunReport,
    type ReportHeader,
    type ReportEvent,
} from "./adapters";
import { useReportSubscription } from "./useReportSubscription";
import { reportI18n } from "./i18n";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { reportAttemptLocation, reportDiagnosticTarget, type ReportDiagnosticTarget } from "./report-location";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { reportDatabaseAccess, ReportDatabaseEvidence, type ReportDatabaseAccess } from "./ReportDatabaseEvidence";
import { ReportSystemLogs } from "./ReportSystemLogs";
import { EvidenceNumber, useReportEvidenceActions } from "./ReportEvidenceActions";
import { AttemptDrawerDismissal, DiagnosticAttemptEvents } from "./DiagnosticAttemptEvents";
import { OperationAudit } from "../audit/OperationAudit";
import { ReportFilterDialog, emptyReportFilters, reportFilterQuery, type ReportFilters } from "./ReportFilterDialog";
import { FilterDialogButton } from "../../components/FilterDialogButton";
import "./reports.css";
import "./report-detail.css";
const useLabels = () => useTranslation("reports", { i18n: reportI18n }).t;
const formatEvidenceSize = (bytes: number, language: string) =>
    (bytes / 1024).toLocaleString(language, { maximumFractionDigits: 3 });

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
    nativeAdapter,
}: { initialAuditOpen?: boolean; reportAdapter?: ReportAdapter; nativeAdapter?: ReportAdapter } = {}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace, requested } = useWorkspaceDirectory();
    const { selected, signal } = useWorkspace();
    const t = useLabels();
    const [params] = useSearchParams();
    const { hash } = useLocation();
    const initialRunId = requested ? (params.get("runId") ?? "") : "";
    const diagnosticTarget =
        initialRunId && !reportAdapter && hasWorkspacePermission(workspace, "view")
            ? reportDiagnosticTarget(params)
            : undefined;
    const adapter = useMemo<ReportAdapter>(
        () => reportAdapter ?? nativeAdapter ?? new CloudReportAdapter(selected),
        [reportAdapter, nativeAdapter, selected],
    );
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
            <WorkspaceStatus />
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
                            canPreviewFiles={canPreviewStepFiles(workspace)}
                            signal={signal}
                            rawEvidenceAllowed={canReadCloudEvidence(workspace)}
                            sourceWorkspaceId={
                                !reportAdapter && hasWorkspacePermission(workspace, "download")
                                    ? workspace.id
                                    : undefined
                            }
                            evidenceWorkspaceId={
                                !reportAdapter && hasWorkspacePermission(workspace, "view") ? workspace.id : undefined
                            }
                            databaseAccess={reportDatabaseAccess(workspace)}
                            allowTableExport={canExportWorkspaceTable(workspace)}
                            showSystemLogs={hash === "#system-logs"}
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
                        manage={
                            !!adapter.cloudWorkspaceId &&
                            !workspace.archived &&
                            hasWorkspacePermission(workspace, "manage_workspace")
                        }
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
    sourceWorkspaceId,
    databaseAccess,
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
    sourceWorkspaceId?: string;
    databaseAccess?: ReportDatabaseAccess | undefined;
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
                    sourceWorkspaceId={sourceWorkspaceId}
                    databaseAccess={databaseAccess}
                    allowTableExport={allowTableExport}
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
    manage,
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
    manage?: boolean;
    filterable?: boolean;
    selected?: string;
    initial?: HistoryPosition;
    open: (id: string, position: HistoryPosition) => void;
}) {
    const formatDate = useTableTimestamp();
    useAppLocale();
    const recordAudit = useUiAudit();
    const t = useLabels();
    const [filters, setFilters] = useState(initial?.filters ?? emptyReportFilters);
    const [filterOpen, setFilterOpen] = useState(false);
    const cloud = adapter.cloudWorkspaceId;
    const zh = useAppLocale().language === "zh";
    const [chosen, choose] = useState<string[]>([]);
    const query = reportFilterQuery(filters);
    const runs = useCollectionPage({
        sorting: {
            table: "runs",
            fields: { createdAt: tx("Created"), source: t("runSource"), state: tx("Status"), outcome: t("runOutcome") },
        },
        queryKey: ["workspace", "reports", adapter, query],
        initial,
        queryFn: ({ pageParam, signal: querySignal }) =>
            adapter.list({ ...pageParam, ...query }, signal ? AbortSignal.any([signal, querySignal]) : querySignal),
    });
    const runView = { ...runs.view, rows: runs.isError ? [] : (runs.data?.items ?? []) };
    const selection =
        manage && cloud
            ? pageSelection(
                  chosen,
                  runView.rows.map(({ id }) => id),
              )
            : undefined;
    const reset = () => {
        choose([]);
        setFilters(emptyReportFilters);
        runView.setSearch("");
        if (!Object.keys(query).length && !runView.search && runView.page === 1) void runs.refetch();
    };
    return (
        <div className="veriq-reports">
            <PageLoading pending={runs.isPending} initialOnly />
            <DataTable
                label={t("history")}
                view={runView}
                searchLabel={t("runSearch")}
                paginationLabel={t("history")}
                busy={runs.isFetching || runs.isError}
                beforeDownload={
                    <>
                        {(filterable || cloud) && <FilterDialogButton onClick={() => setFilterOpen(true)} />}
                        <TableResetButton onReset={reset} />
                    </>
                }
                actions={
                    manage &&
                    cloud && (
                        <ArchiveButton
                            ids={chosen}
                            workspace={cloud}
                            done={() => {
                                choose([]);
                                void runs.refetch();
                            }}
                        />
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
                <TableViewport as="section" aria-label={t("history")} tabIndex={0}>
                    <Table className="report-history-table" aria-label={t("history")}>
                        <thead>
                            <tr>
                                <th scope="col">
                                    <span className="report-history-id">
                                        {selection && (
                                            <Checkbox
                                                aria-label={t("selectPageRuns")}
                                                ref={(input) => {
                                                    if (input) input.indeterminate = selection.partial;
                                                }}
                                                checked={selection.checked}
                                                disabled={runs.isFetching || !runView.rows.length}
                                                onChange={() => choose(selection.next)}
                                            />
                                        )}
                                        {t("runId")}
                                    </span>
                                </th>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Created")}
                                </th>
                                <th scope="col" className="vq-table-compact">
                                    {t("runSource")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Status")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {t("runOutcome")}
                                </th>
                                <TableActionHeader scope="col" className="report-history-action" />
                            </tr>
                        </thead>
                        <TableBody columns={6} loading={runs.isFetching && !runView.rows.length}>
                            {!runView.rows.length && (
                                <tr>
                                    <TableStateCell colSpan={6}>
                                        {runs.error ? (
                                            <div className="vq-query-error">
                                                <span role="alert">{runs.error.message}</span>
                                                <Button
                                                    tone="secondary"
                                                    onClick={(event) => retryTable(event.currentTarget, runs.refetch)}
                                                >
                                                    {t("retry")}
                                                </Button>
                                            </div>
                                        ) : (
                                            t(
                                                Object.keys(query).length || runs.params.q || runs.data?.total
                                                    ? "runNoMatches"
                                                    : "empty",
                                            )
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {runView.rows.map((run) => (
                                <tr key={run.id}>
                                    <td data-vq-identifier>
                                        <span className="report-history-id">
                                            {selection && (
                                                <Checkbox
                                                    aria-label={(zh ? "选择任务 " : "Select run ") + run.id}
                                                    checked={chosen.includes(run.id)}
                                                    onChange={() =>
                                                        choose((old) =>
                                                            old.includes(run.id)
                                                                ? old.filter((i) => i !== run.id)
                                                                : [...old, run.id],
                                                        )
                                                    }
                                                />
                                            )}
                                            <UuidText>{run.id}</UuidText>
                                        </span>
                                    </td>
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
                    includeArchive={!!cloud}
                    value={filters}
                    onClose={() => setFilterOpen(false)}
                    onApply={(next) => {
                        choose([]);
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
                    <Button
                        tone="secondary"
                        disabled={audit.isFetching}
                        onClick={(event) => {
                            event.currentTarget
                                .closest("details")
                                ?.querySelector<HTMLInputElement>(':scope > div input[type="search"]')
                                ?.focus();
                            void audit.refetch();
                        }}
                    >
                        {t("reloadAudit")}
                    </Button>
                </>
            )}
            {audit.isLoading && <Spinner label={tx("Loading page")} size="compact" />}
            {pages?.length === 0 && <p>{t("auditEmpty")}</p>}
            {pages && (
                <ul>
                    {pages.map((item) => (
                        <li key={item.id}>
                            <time dateTime={item.createdAt}>{timestamp(item.createdAt)}</time> · {item.action} ·{" "}
                            <UuidText>{item.actorId ?? tx("Service")}</UuidText> ·{" "}
                            <UuidText>{item.targetId ?? ""}</UuidText>
                        </li>
                    ))}
                </ul>
            )}
            {open && (
                <CollectionControls
                    label={t("moreAudit")}
                    view={audit.error ? { ...audit.view, page: 1, pageCount: 1, filteredCount: 0 } : audit.view}
                    busy={audit.isFetching || audit.isError}
                />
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
    sourceWorkspaceId,
    databaseAccess,
    allowTableExport = false,
    showSystemLogs = false,
    canPreviewFiles = false,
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
    sourceWorkspaceId?: string;
    databaseAccess?: ReportDatabaseAccess;
    allowTableExport?: boolean;
    showSystemLogs?: boolean;
    canPreviewFiles?: boolean;
    canCollectSystemLogs?: boolean;
    canAskAgent?: boolean;
    defectWorkspaceId?: string;
    diagnosticTarget?: ReportDiagnosticTarget;
}) {
    useAppLocale();
    const t = useLabels(),
        [report, setReport] = useState<ReportHeader>(),
        [error, setError] = useState(""),
        [generation, setGeneration] = useState(0),
        [restart, setRestart] = useState(0);
    const diagnosticKey = diagnosticTarget && JSON.stringify(diagnosticTarget);
    const diagnosticPage = useRef<HTMLElement>(null);
    const reportPage = useRef<HTMLElement>(null);
    const retryButton = useRef<HTMLButtonElement>(null);
    const retryGeneration = useRef<number>();
    useEffect(() => {
        if (retryGeneration.current === undefined) return;
        // The diagnostic section mounts while the header is still pending. Only a successful
        // refresh advances its generation, while a failed retry restores the retry button.
        if (!error && (diagnosticKey ? generation === retryGeneration.current : !report)) return;
        const target = error ? retryButton.current : diagnosticKey ? diagnosticPage.current : reportPage.current;
        if (!target) return;
        retryGeneration.current = undefined;
        if (document.activeElement === document.body) target.focus({ preventScroll: true });
    }, [error, report, diagnosticKey, generation]);
    useEffect(() => {
        if (diagnosticKey) diagnosticPage.current?.closest("main")?.scrollTo({ top: 0 });
    }, [diagnosticKey]);
    const retry = () => {
        retryGeneration.current = generation;
        setError("");
        setReport(undefined);
        setRestart((r) => r + 1);
    };
    useReportSubscription({
        adapter,
        runId,
        signal,
        diagnostic: !!diagnosticTarget,
        restart,
        setReport,
        setError,
        setGeneration,
    });
    if (diagnosticTarget && !error) {
        return (
            <>
                <section
                    ref={diagnosticPage}
                    tabIndex={-1}
                    className="report-diagnostic-page"
                    aria-label={tx("Diagnostic execution attempts")}
                >
                    <DiagnosticAttempts
                        key={diagnosticKey}
                        sourceWorkspaceId={sourceWorkspaceId}
                        databaseAccess={databaseAccess}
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
                {error ? (
                    <div>
                        <p role="alert">{tx(error)}</p>
                        <Button ref={retryButton} tone="secondary" onClick={retry}>
                            {t("retry")}
                        </Button>
                    </div>
                ) : (
                    <PageLoading />
                )}
            </>
        );
    const { run, statistics } = report;
    const formatCount = new Intl.NumberFormat(reportI18n.language);
    return (
        <>
            <section ref={reportPage} tabIndex={-1} className="report-detail" aria-label={tx("Run report")}>
                <section className="report-summary" aria-label={t("summary")}>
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
                        {evidenceWorkspaceId && canAskAgent && (
                            <ReportAnalysisButton
                                adapter={adapter}
                                report={report}
                                workspaceId={evidenceWorkspaceId}
                                rawEvidenceAllowed={rawEvidenceAllowed}
                                signal={signal}
                            />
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
                    canPreviewFiles={canPreviewFiles}
                    allowTableExport={allowTableExport}
                    showSystemLogs={showSystemLogs}
                    databaseAccess={run.source === "OFFLINE_IMPORT" ? undefined : databaseAccess}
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
type EvidenceTab = "document" | "attempts" | "system-logs" | "evidence" | "data-evidence";
type AttemptSelection = { caseExecutionId: string; attemptId: string };
type ReportAttemptScope = {
    adapter: ReportAdapter;
    runId: string;
    generation: number;
    signal?: AbortSignal;
    rawEvidenceAllowed: boolean;
    sourceWorkspaceId?: string;
    databaseAccess?: ReportDatabaseAccess;
};

function ReportEvidenceTabs({
    canPreviewFiles,
    workspaceId,
    databaseAccess,
    showSystemLogs,
    allowTableExport,
    canCollect,
    defectWorkspaceId,
    ...scope
}: ReportAttemptScope & {
    workspaceId?: string;
    canPreviewFiles: boolean;
    showSystemLogs: boolean;
    allowTableExport: boolean;
    canCollect: boolean;
    defectWorkspaceId?: string;
}) {
    const t = useLabels();
    const prefix = useId();
    const [active, setActive] = useState<EvidenceTab>(showSystemLogs && workspaceId ? "system-logs" : "document");
    const [hasLogPanel, setHasLogPanel] = useState(false);
    const updateLogPanel = useCallback(
        (visible: boolean, focused: boolean) => {
            setHasLogPanel(visible);
            if (!visible && active === "system-logs") {
                setActive("document");
                if (focused || document.activeElement?.id === `${prefix}-system-logs-tab`) {
                    document.getElementById(`${prefix}-document-tab`)?.focus();
                }
            }
        },
        [active, prefix],
    );
    const [selection, setSelection] = useState<AttemptSelection>();
    const onDismiss = useSheetDismissal();
    const dismissAttempt = useCallback(() => {
        onDismiss();
        setSelection(undefined);
    }, [onDismiss]);
    useEffect(() => {
        if (workspaceId && showSystemLogs) setActive("system-logs");
    }, [workspaceId, showSystemLogs]);
    const tabs: { id: EvidenceTab; label: string; icon: string }[] = [];
    const zh = useAppLocale().language === "zh";
    if (workspaceId) tabs.push({ id: "document", label: zh ? "报告" : "Report", icon: "nav-document" });
    tabs.push({ id: "attempts", label: t("attemptsTitle"), icon: "execution" });
    if (scope.adapter.runArtifacts) tabs.push({ id: "evidence", label: t("fileEvidence"), icon: "archive" });
    if (databaseAccess) tabs.push({ id: "data-evidence", label: t("dataEvidence"), icon: "nav-database" });
    if (workspaceId && hasLogPanel) tabs.push({ id: "system-logs", label: tx("System logs"), icon: "nav-audit" });
    const selected = tabs.some((tab) => tab.id === active) ? active : (tabs[0]?.id ?? "attempts");
    const logScope = { runId: scope.runId, signal: scope.signal };
    return (
        <section className="report-diagnostic-tables" aria-label={t("diagnosticTables")}>
            <SettingsTabList
                tabs={tabs}
                selected={selected}
                prefix={prefix}
                activate={setActive}
                label={t("diagnosticTables")}
                variant="icons"
            />
            {workspaceId && (
                <SettingsPanel tab="document" prefix={prefix} selected={selected}>
                    {selected === "document" && (
                        <RunDocument key={workspaceId + scope.runId} workspace={workspaceId} id={scope.runId} />
                    )}
                </SettingsPanel>
            )}
            <SettingsPanel tab="attempts" prefix={prefix} selected={selected}>
                <ReportAttempts
                    {...scope}
                    workspaceId={workspaceId}
                    active={selected === "attempts"}
                    defectWorkspaceId={defectWorkspaceId}
                    onSelect={setSelection}
                />
            </SettingsPanel>
            {workspaceId && (
                <SettingsPanel tab="system-logs" prefix={prefix} selected={selected}>
                    <ReportSystemLogs
                        workspaceId={workspaceId}
                        {...logScope}
                        allowTableExport={allowTableExport}
                        canCollect={canCollect}
                        active={selected === "system-logs"}
                        onConfiguredChange={updateLogPanel}
                    />
                </SettingsPanel>
            )}
            {scope.adapter.runArtifacts && (
                <SettingsPanel tab="evidence" prefix={prefix} selected={selected}>
                    {workspaceId && selected === "evidence" && (
                        <RunStepFiles canPreview={canPreviewFiles} workspace={workspaceId} run={scope.runId} />
                    )}
                    <ReportArtifactsTable
                        {...scope}
                        readArtifacts={scope.adapter.runArtifacts}
                        enabled={selected === "evidence"}
                    />
                </SettingsPanel>
            )}
            {databaseAccess && (
                <SettingsPanel tab="data-evidence" prefix={prefix} selected={selected}>
                    {selected === "data-evidence" && (
                        <ReportDatabaseEvidence access={databaseAccess} runId={scope.runId} signal={scope.signal} />
                    )}
                </SettingsPanel>
            )}
            {!workspaceId && (
                <Sheet
                    title={t("caseEvidence")}
                    open={!!selection}
                    onOpenChange={(open) => {
                        if (!open) setSelection(undefined);
                    }}
                    resizable
                >
                    <AttemptDrawerDismissal.Provider value={dismissAttempt}>
                        {selection && <SelectedAttempt key={selection.attemptId} {...scope} selection={selection} />}
                    </AttemptDrawerDismissal.Provider>
                </Sheet>
            )}
        </section>
    );
}

function SelectedAttempt({ selection, ...scope }: ReportAttemptScope & { selection: AttemptSelection }) {
    const t = useLabels();
    const { adapter, runId, signal, generation } = scope;
    const { caseExecutionId, attemptId } = selection;
    const query = useQuery({
        queryKey: ["workspace", "report-selected-case", adapter, runId, caseExecutionId],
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
    if (query.isPending) return <Spinner label={tx("Loading page")} />;
    if (query.isError)
        return (
            <section className="report-attempt-drawer" aria-label={tx("Attempt details")}>
                <ErrorState error={query.error} retry={() => void refetch()} />
            </section>
        );
    const entry = query.data.items.find((item) => item.id === caseExecutionId);
    const attempt = entry?.attempts.find((item) => item.id === attemptId);
    if (!entry || !attempt) return <p>{t("noAttempt")}</p>;
    return <AttemptDetails {...scope} attemptId={attempt.id} presentation={{ kind: "drawer", entry, attempt }} />;
}

function useEvidenceFilters() {
    const t = useLabels();
    const [states, setStates] = useState<string[]>([]);
    const [kinds, setKinds] = useState<string[]>([]);
    return {
        query: { states: states.join(",") || undefined, kinds: kinds.join(",") || undefined },
        controls: (setPage: (page: number) => void, clearCase?: () => void) => (
            <TableFilters
                filters={[
                    {
                        label: tx("Status"),
                        multiple: true,
                        choices: [
                            ["AVAILABLE", t("status.AVAILABLE")],
                            ["EXPIRED", t("status.EXPIRED")],
                        ],
                        value: states,
                        onChange: (values) => {
                            setStates(values);
                            setPage(1);
                        },
                    },
                    {
                        label: t("evidenceKind"),
                        multiple: true,
                        choices: (
                            [
                                "SCREENSHOT",
                                "TRACE",
                                "VIDEO",
                                "HTML",
                                "JUNIT",
                                "LOG",
                                "SOURCE",
                                "MANIFEST",
                                "DOWNLOAD",
                                "BINARY",
                            ] as const
                        ).map((kind) => [kind, t(`artifactKind.${kind}`)] as const),
                        value: kinds,
                        onChange: (values) => {
                            setKinds(values);
                            setPage(1);
                        },
                    },
                ]}
                onReset={() => {
                    clearCase?.();
                    setStates([]);
                    setKinds([]);
                    setPage(1);
                }}
            />
        ),
    };
}

function EvidenceNameCell({ artifact }: { artifact: ReportArtifact }) {
    return (
        <td>
            <Tooltip focusable content={artifact.id} disableHoverableContent>
                <span>
                    {artifact.filename?.trim() ? (
                        artifact.filename
                    ) : (
                        <UuidText withTooltip={false}>{artifact.id}</UuidText>
                    )}
                </span>
            </Tooltip>
        </td>
    );
}

function ReportArtifactsTable({
    adapter,
    runId,
    generation,
    signal,
    rawEvidenceAllowed,
    enabled = true,
    readArtifacts,
}: ReportAttemptScope & {
    enabled?: boolean;
    readArtifacts: NonNullable<ReportAdapter["runArtifacts"]>;
}) {
    const t = useLabels();
    const searchId = useId();
    const [caseExecutionId, setCaseExecutionId] = useState("");
    const filters = useEvidenceFilters();
    const access = useReportEvidenceActions(adapter, runId, enabled && rawEvidenceAllowed, signal);
    const evidence = useCollectionPage({
        sorting: {
            table: "runArtifacts",
            fields: {
                attempt: t("attempt"),
                kind: t("evidenceKind"),
                sizeBytes: t("evidenceKilobytes"),
                createdAt: tx("Created"),
            },
        },
        queryKey: ["workspace", "run-report-artifacts", adapter, runId, caseExecutionId, filters.query],
        enabled,
        queryFn: ({ pageParam, signal: current }) =>
            readArtifacts(
                runId,
                {
                    ...pageParam,
                    includeLabels: true,
                    caseExecutionId: caseExecutionId || undefined,
                    ...filters.query,
                },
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
    const label = t("runEvidence");
    const rows = evidence.isSuccess ? evidence.data.items : [];
    const columns = 7;
    const view = { ...evidence.view, rows };
    return (
        <>
            <DataTable
                label={label}
                view={view}
                busy={evidence.isFetching}
                beforeDownload={
                    <div className="report-evidence-tools">
                        <div className="report-evidence-case-filter">
                            <PagedSearchCombobox
                                id={searchId}
                                value={caseExecutionId}
                                fallbackLabel={t(caseExecutionId ? "unnamedCase" : "allCases")}
                                placeholder={t("searchEvidenceCases")}
                                toggleLabel={t("searchEvidenceCases")}
                                loadingLabel={tx("Loading VeriQ…")}
                                emptyLabel={t("noCases")}
                                emptyOption={{ label: t("allCases"), when: "unfiltered" }}
                                queryKey={["workspace", "report-evidence-case-options", adapter, runId, generation]}
                                pageSize={100}
                                read={(page, current) =>
                                    adapter.cases(runId, { ...page, includeCaseTitles: true }, current)
                                }
                                readSelected={async (id, current) =>
                                    (
                                        await adapter.cases(
                                            runId,
                                            { caseExecutionId: id, size: 1, includeCaseTitles: true },
                                            current,
                                        )
                                    ).items[0]
                                }
                                rowId={(row) => row.id}
                                rowLabel={(row) => row.title?.trim() || t("unnamedCase")}
                                singleLineOptions
                                columnHeaders={[tx("Execution ID"), tx("Case name")]}
                                rowColumns={(row) => [row.id, row.title?.trim() || t("unnamedCase")]}
                                selectionSummary={([id, primary]) => ({ primary, details: [id] })}
                                rowTooltip={(row) => `${row.id} · ${row.title?.trim() || t("unnamedCase")}`}
                                onChange={(id) => {
                                    setCaseExecutionId(id);
                                    view.setPage(1);
                                }}
                                enabled={enabled}
                                signal={signal}
                                portal
                            />
                        </div>
                        {filters.controls(view.setPage, () => setCaseExecutionId(""))}
                    </div>
                }
            >
                <TableViewport>
                    <Table aria-label={label} className="report-evidence-table">
                        <thead>
                            <tr>
                                <th scope="col">{t("evidenceName")}</th>
                                <th scope="col">{t("caseExecutionColumn")}</th>
                                <th scope="col" className="vq-table-compact report-attempt-number">
                                    {t("attempt")}
                                </th>
                                <th scope="col" className="vq-table-compact">
                                    {t("evidenceKind")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {t("evidenceKilobytes")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Status")}
                                </th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={evidence.isFetching && !rows.length}>
                            {rows.map((artifact) => (
                                <tr key={artifact.id}>
                                    <EvidenceNameCell artifact={artifact} />
                                    <td>
                                        <Tooltip focusable content={artifact.caseExecutionId} disableHoverableContent>
                                            <span>{artifact.caseTitle?.trim() || t("unnamedCase")}</span>
                                        </Tooltip>
                                    </td>
                                    <td className="vq-table-compact report-attempt-number">{artifact.attemptNo}</td>
                                    <td>{reportCode(t, "artifactKind", artifact.kind, t("unknown"))}</td>
                                    <td>{formatEvidenceSize(artifact.sizeBytes, reportI18n.language)}</td>
                                    <td>
                                        <StatusTag tone={artifact.state === "AVAILABLE" ? "success" : "neutral"}>
                                            {reportCode(t, "status", artifact.state, t("unknown"))}
                                        </StatusTag>
                                    </td>
                                    <TableActionCell>
                                        {access.actions(
                                            artifact,
                                            artifact.attemptId,
                                            reportCode(t, "artifactKind", artifact.kind, t("unknown")),
                                        )}
                                    </TableActionCell>
                                </tr>
                            ))}
                            {!rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {evidence.isError ? (
                                            <ErrorState error={evidence.error} retry={() => void evidence.refetch()} />
                                        ) : (
                                            t("noEvidence")
                                        )}
                                    </TableStateCell>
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

function AttemptViewLink({ to, label }: { to: To; label: string }) {
    return (
        <Tooltip content={label}>
            <IconLink to={to} target="_blank" rel="noopener" aria-label={label}>
                <svg width="16" height="16" aria-hidden="true">
                    <use href={`${icons}#view`} />
                </svg>
            </IconLink>
        </Tooltip>
    );
}

function retryDiagnostic(read: () => unknown) {
    document.activeElement?.closest<HTMLElement>('[role="tabpanel"], .report-diagnostic-page')?.focus();
    void read();
}

function DiagnosticAttempts({
    filter,
    adapter,
    runId,
    generation,
    signal,
    rawEvidenceAllowed,
    sourceWorkspaceId,
    databaseAccess,
}: ReportAttemptScope & { filter: ReportDiagnosticTarget }) {
    const t = useLabels();
    const prefix = useId();
    const [selected, setSelected] = useState(filter.attemptId ?? "");
    const cases = useCollectionPage({
        queryKey: ["workspace", "diagnostic-attempts", adapter, runId, filter],
        gcTime: 0,
        queryFn: ({ pageParam, signal: querySignal }) =>
            adapter.cases(
                runId,
                { ...pageParam, caseExecutionId: filter.caseExecutionId, failureCode: filter.failureCode },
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
    // The full-page loader hides the focused diagnostic section. Retry inside the existing page.
    if (cases.isPending) return cases.isFetched ? <Spinner label={tx("Loading page")} /> : <PageLoading />;
    if (cases.isError) return <ErrorState error={cases.error} retry={() => retryDiagnostic(cases.refetch)} />;
    const attempts = cases.data.items.flatMap((entry) => entry.attempts.map((attempt) => ({ entry, attempt })));
    if (filter.attemptId && !attempts.some(({ attempt }) => attempt.id === filter.attemptId)) {
        return <p>{t("noAttempt")}</p>;
    }
    const current = attempts.find(({ attempt }) => attempt.id === selected) ?? attempts[0];
    const multipleCases = cases.data.total > 1;
    return (
        <div className="report-diagnostic-attempts">
            {current ? (
                <>
                    <SettingsTabList
                        tabs={attempts.map(({ entry, attempt }) => {
                            const status = reportCode(t, "status", attempt.outcome ?? attempt.phase, t("unknown"));
                            const name = `${t("attempt")} ${attempt.attemptNo} · ${status}`;
                            return {
                                id: attempt.id,
                                icon: "execution",
                                label: multipleCases ? (
                                    <span>
                                        <UuidText>{entry.id}</UuidText> · {name}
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
                        variant="icons"
                    />
                    {attempts.map(({ entry, attempt }) => (
                        <SettingsPanel key={attempt.id} selected={current.attempt.id} tab={attempt.id} prefix={prefix}>
                            {attempt.id === current.attempt.id && (
                                <AttemptDetails
                                    sourceWorkspaceId={sourceWorkspaceId}
                                    databaseAccess={databaseAccess}
                                    adapter={adapter}
                                    runId={runId}
                                    attemptId={attempt.id}
                                    generation={generation}
                                    signal={signal}
                                    rawEvidenceAllowed={rawEvidenceAllowed}
                                    presentation={{
                                        kind: "diagnostic",
                                        caseExecutionId: entry.id,
                                        summary: filter.caseExecutionId ? { entry, attempt } : undefined,
                                    }}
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
    workspaceId,
    active,
    defectWorkspaceId,
    onSelect,
}: Omit<ReportAttemptScope, "rawEvidenceAllowed"> & {
    workspaceId?: string;
    active: boolean;
    defectWorkspaceId?: string;
    onSelect: (attempt: AttemptSelection) => void;
}) {
    const t = useLabels();
    const defectTrigger = useRef<HTMLButtonElement | null>(null);
    const [defect, setDefect] = useState<{ executionId: string; open: boolean }>();
    const [status, setStatus] = useState<ReportCaseStatus>();
    const [diagnosticKinds, setDiagnosticKinds] = useState<string[]>([]);
    const [failureCodes, setFailureCodes] = useState<string[]>([]);
    const failureGroups = useQuery({
        queryKey: ["workspace", "report-failure-groups", workspaceId, runId, generation],
        enabled: !!workspaceId && active,
        gcTime: 0,
        queryFn: ({ signal: current }) =>
            reportFailureGroups(
                requirePresent(workspaceId),
                runId,
                signal ? AbortSignal.any([signal, current]) : current,
            ),
    });
    const cases = useCollectionPage({
        sorting: {
            table: "cases",
            fields: {
                state: tx("Status"),
                outcome: t("runOutcome"),
                ...(!adapter.readOnly && { createdAt: tx("Created") }),
            },
        },
        queryKey: ["workspace", "report-cases", adapter, runId, status, diagnosticKinds, failureCodes, !!workspaceId],
        queryFn: ({ pageParam, signal: current }) =>
            adapter.cases(
                runId,
                {
                    ...pageParam,
                    status,
                    ...(workspaceId
                        ? {
                              includeDiagnostics: true,
                              diagnosticKinds: diagnosticKinds.join(",") || undefined,
                              failureCodes: failureCodes.join(",") || undefined,
                          }
                        : {}),
                },
                signal ? AbortSignal.any([signal, current]) : current,
            ),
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
    const hasActions = !!workspaceId || !!defectWorkspaceId;
    const canReportDefect = (entry: ReportCase) =>
        !!defectWorkspaceId && (entry.outcome === "FAILED" || entry.outcome === "ERROR");
    const showDefectSlot = rows.some(canReportDefect);
    const columns = 4 + Number(!!workspaceId) + Number(hasActions);
    const counts = new Map((failureGroups.data ?? []).map(({ code, occurrences }) => [code, occurrences]));
    const codeChoices = [...new Set([...counts.keys(), ...failureCodes])].map(
        (code) =>
            [
                code,
                `${t(`failureReasons.${code}`, { defaultValue: t("unknownFailure") })}` +
                    ` (${(counts.get(code) ?? 0).toLocaleString(reportI18n.language)})`,
            ] as const,
    );
    return (
        <section className="report-attempts" aria-label={label}>
            <DataTable
                label={label}
                view={view}
                searchLabel={t(workspaceId ? "searchCasesAndFailures" : "searchCases")}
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
                            ...(workspaceId
                                ? [
                                      {
                                          label: t("diagnostics.kind"),
                                          choices: [
                                              ["FAILURE", t("diagnostics.failure")],
                                              ["RETRY_RECOVERY", t("diagnostics.recovery")],
                                          ] as const,
                                          multiple: true as const,
                                          value: diagnosticKinds,
                                          onChange: (values: string[]) => {
                                              setDiagnosticKinds(values);
                                              view.setPage(1);
                                          },
                                      },
                                      {
                                          label: t("diagnostics.failureCode"),
                                          choices: codeChoices,
                                          multiple: true as const,
                                          value: failureCodes,
                                          onChange: (values: string[]) => {
                                              setFailureCodes(values);
                                              view.setPage(1);
                                          },
                                      },
                                  ]
                                : []),
                        ]}
                        onReset={() => {
                            setStatus(undefined);
                            setDiagnosticKinds([]);
                            setFailureCodes([]);
                            view.setSearch("");
                            view.setPage(1);
                        }}
                    />
                }
            >
                <TableViewport>
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{t("cases")}</th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Status")}
                                </th>
                                <th scope="col">{t("environment")}</th>
                                <th scope="col">{label}</th>
                                {workspaceId && (
                                    <th scope="col" className="vq-table-start">
                                        {t("diagnostics.column")}
                                    </th>
                                )}
                                {hasActions && <TableActionHeader />}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={cases.isFetching && !rows.length}>
                            {rows.map((entry) => (
                                <tr key={entry.id}>
                                    <ReportCaseCells entry={entry} adapter={adapter} runId={runId} signal={signal} />
                                    <td>
                                        {entry.attempts.length ? (
                                            <div className="report-attempt-capsules">
                                                {entry.attempts.map((attempt) => {
                                                    const props = {
                                                        className: "report-attempt-capsule",
                                                        "data-tone":
                                                            attempt.outcome && runOutcomeTones[attempt.outcome],
                                                        children: (
                                                            <>
                                                                <span>
                                                                    {t("attempt")} {attempt.attemptNo}
                                                                </span>{" "}
                                                                <span>
                                                                    {reportCode(
                                                                        t,
                                                                        "status",
                                                                        attempt.outcome ?? attempt.phase,
                                                                        t("unknown"),
                                                                    )}
                                                                </span>
                                                            </>
                                                        ),
                                                    };
                                                    return workspaceId ? (
                                                        <Link
                                                            key={attempt.id}
                                                            {...props}
                                                            to={reportAttemptLocation(
                                                                workspaceId,
                                                                runId,
                                                                entry.id,
                                                                attempt.id,
                                                            )}
                                                            target="_blank"
                                                            rel="noopener"
                                                        />
                                                    ) : (
                                                        <button
                                                            key={attempt.id}
                                                            {...props}
                                                            type="button"
                                                            aria-haspopup="dialog"
                                                            onClick={() =>
                                                                onSelect({
                                                                    caseExecutionId: entry.id,
                                                                    attemptId: attempt.id,
                                                                })
                                                            }
                                                        />
                                                    );
                                                })}
                                            </div>
                                        ) : (
                                            t(
                                                entry.state === "QUEUED" && !entry.outcome
                                                    ? "waitingForClaim"
                                                    : "noAttempt",
                                            )
                                        )}
                                    </td>
                                    {workspaceId && (
                                        <td>
                                            <div className="report-attempt-diagnostics">
                                                {entry.diagnostics?.failureCodes.map((code) => (
                                                    <StatusTag key={code} tone="danger">
                                                        {t(`failureReasons.${code}`, {
                                                            defaultValue: t("unknownFailure"),
                                                        })}
                                                    </StatusTag>
                                                ))}
                                                {entry.diagnostics?.retryRecovered && (
                                                    <StatusTag tone="success">{t("diagnostics.recovery")}</StatusTag>
                                                )}
                                            </div>
                                        </td>
                                    )}
                                    {hasActions && (
                                        <TableActionCell>
                                            <RowActions>
                                                {workspaceId && entry.attempts.length > 0 && (
                                                    <AttemptViewLink
                                                        label={t("diagnostics.viewAttempts", { id: entry.id })}
                                                        to={reportAttemptLocation(workspaceId, runId, entry.id)}
                                                    />
                                                )}
                                                {showDefectSlot && (
                                                    <RowActionSlot>
                                                        {defectWorkspaceId && canReportDefect(entry) && (
                                                            <IconButton
                                                                aria-label={tx("Report defect")}
                                                                tooltip={tx("Report defect")}
                                                                onClick={(event) => {
                                                                    defectTrigger.current = event.currentTarget;
                                                                    setDefect({ executionId: entry.id, open: true });
                                                                }}
                                                            >
                                                                <svg width="16" height="16" aria-hidden="true">
                                                                    <use href={`${icons}#nav-bug`} />
                                                                </svg>
                                                            </IconButton>
                                                        )}
                                                    </RowActionSlot>
                                                )}
                                            </RowActions>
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
                                                <Button
                                                    tone="secondary"
                                                    onClick={(event) => retryTable(event.currentTarget, refetch)}
                                                >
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
            {defectWorkspaceId && defect && (
                <CreateDefectDrawer
                    key={defect.executionId}
                    open={defect.open}
                    fallbackFocus={defectTrigger}
                    workspaceId={defectWorkspaceId}
                    signal={signal}
                    sourceDraft={{ type: "automated", executionId: defect.executionId }}
                    close={() => setDefect({ ...defect, open: false })}
                    afterClose={() => setDefect(undefined)}
                />
            )}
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
            adapter.display(runId, first, signal ? AbortSignal.any([signal, current]) : current),
        enabled: !!first,
    });
    const display = metadata.data?.display;
    const environment = metadata.data?.environment;
    return (
        <>
            <th scope="row" className="report-case-title">
                <UuidText>
                    {display ? `${display.title} (${display.caseKey})` : t("caseExecution", { id: entry.id })}
                </UuidText>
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

type ReportAttempt = ReportCase["attempts"][number];
type AttemptSummary = { entry: ReportCase; attempt: ReportAttempt };

type AttemptPresentation =
    | { kind: "diagnostic"; caseExecutionId: string; summary?: AttemptSummary }
    | ({ kind: "drawer" } & AttemptSummary);

const attemptFactTones: Readonly<Record<string, StatusTone | undefined>> = {
    ...runOutcomeTones,
    SUCCEEDED: "success",
    COMPLETE: "success",
};

function AttemptFactBadges({ attempt }: { attempt: ReportAttempt }) {
    const t = useLabels();
    return (
        <>
            {(["business", "cleanup", "evidence"] as const).map((fact) => {
                const value = attempt.facts[fact];
                return (
                    <StatusTag key={fact} tone={typeof value === "string" ? attemptFactTones[value] : undefined}>
                        {t(fact)}: {reportCode(t, "status", value, t("unknown"))}
                    </StatusTag>
                );
            })}
            {attempt.activatedAt && attempt.finishedAt && (
                <StatusTag>
                    {t("sinceActivation")}: {Date.parse(attempt.finishedAt) - Date.parse(attempt.activatedAt)} ms
                </StatusTag>
            )}
            {typeof attempt.facts.errorCode === "string" && (
                <StatusTag tone="danger">{attempt.facts.errorCode}</StatusTag>
            )}
            {attempt.compensations.length > 0 && (
                <StatusTag>
                    {t("compensation")}:{" "}
                    {attempt.compensations
                        .map((item) =>
                            [item.state, item.outcome]
                                .filter(Boolean)
                                .map((value) => reportCode(t, "status", value, t("unknown")))
                                .join(" · "),
                        )
                        .join(", ")}
                </StatusTag>
            )}
        </>
    );
}

function attemptTechnicalValue(events: readonly ReportEvent[], summary?: AttemptSummary) {
    if (!summary) return JSON.stringify(events, null, 2);
    const { entry, attempt } = summary;
    return JSON.stringify(
        {
            createdAt: attempt.createdAt,
            runtimeId: attempt.runtimeId,
            versionId: entry.caseVersionId,
            variant: entry.provenance,
            provenance: attempt.provenance,
            facts: attempt.facts,
            events,
        },
        null,
        2,
    );
}

function AttemptTechnicalDetails({ entry, attempt, events }: AttemptSummary & { events: readonly ReportEvent[] }) {
    const t = useLabels();
    const value = useMemo(() => attemptTechnicalValue(events, { entry, attempt }), [entry, attempt, events]);
    return (
        <section className="report-inline-technical" aria-label={t("technical")}>
            <h3>{t("technical")}</h3>
            <SourceEditor label={t("technical")} value={value} readOnly automaticTabNavigation />
        </section>
    );
}

type AttemptDetailsProps = ReportAttemptScope & { attemptId: string; presentation: AttemptPresentation };

function AttemptDetails(props: AttemptDetailsProps) {
    const lifetime = useRequestLifetime(props.signal);
    return lifetime ? (
        <ScopedAttemptDetails {...props} key={`${props.attemptId}/${lifetime.generation}`} active={lifetime.signal} />
    ) : null;
}

function ScopedAttemptDetails({
    adapter,
    runId,
    attemptId,
    generation,
    active,
    rawEvidenceAllowed,
    sourceWorkspaceId,
    databaseAccess,
    presentation,
}: AttemptDetailsProps & { active: AbortSignal }) {
    const diagnostic = presentation.kind === "diagnostic";
    const t = useLabels(),
        [events, setEvents] = useState<ReportEvent[]>([]),
        [error, setError] = useState<Error>(),
        [historyBusy, setHistoryBusy] = useState(true),
        [drawer, setDrawer] = useState<"technical" | "evidence">();
    const summary = presentation.kind === "drawer" ? presentation : presentation.summary;
    const filters = useEvidenceFilters();
    const readArtifacts = !diagnostic || drawer === "evidence";
    const artifacts = useCollectionPage({
        sorting: {
            table: "artifacts",
            fields: {
                kind: t("evidenceKind"),
                sizeBytes: t("evidenceKilobytes"),
                ...(!adapter.readOnly && { createdAt: tx("Created") }),
            },
        },
        queryKey: ["workspace", "report-artifacts", adapter, runId, attemptId, filters.query],
        enabled: readArtifacts,
        queryFn: ({ pageParam, signal }) =>
            adapter.artifacts(
                { runId, attemptId },
                { ...pageParam, ...(diagnostic && filters.query), includeLabels: true },
                AbortSignal.any([signal, active]),
            ),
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
    // Drain the bounded history pages for this attempt. Coalesce updates received during a read.
    const load = useCallback(async () => {
        if (loadingHistory.current) {
            refreshHistory.current = true;
            return;
        }
        loadingHistory.current = true;
        setHistoryBusy(true);
        setError(undefined);
        try {
            do {
                refreshHistory.current = false;
                const batches = reportHistoryBatches(adapter, { runId, attemptId }, cursor.current, active);
                for await (const batch of batches) {
                    if (active.aborted) return;
                    // React may replay the state updater. Advance the committed
                    // cursor once here so a retry never skips a pending suffix.
                    setEvents((previous) => (previous.length ? previous.concat(batch) : batch));
                    cursor.current += batch.length;
                }
            } while (!active.aborted && refreshHistory.current);
        } catch (e) {
            if (!active.aborted) setError(e instanceof Error ? e : new Error(String(e)));
        } finally {
            loadingHistory.current = false;
            if (!active.aborted) setHistoryBusy(false);
        }
    }, [adapter, runId, attemptId, active]);
    const display = metadata.data?.display;
    const authentication = useMemo(() => reportAuthentication(events), [events]);
    const started = useMemo(() => events.find((event) => event.type === "ATTEMPT_STARTED")?.payload, [events]);
    const observedVersion =
        started && typeof started === "object" && !Array.isArray(started) ? started.browserVersion : undefined;
    const browserVersion =
        typeof observedVersion === "string" && /^[0-9]+(?:\.[0-9]+){3}$/.test(observedVersion)
            ? observedVersion
            : undefined;
    const access = useReportEvidenceActions(adapter, runId, rawEvidenceAllowed, active);
    const evidenceRows = artifacts.isSuccess ? artifacts.data.items : [];
    const evidenceActions = (artifact: ReportArtifact) =>
        access.actions(artifact, attemptId, reportCode(t, "artifactKind", artifact.kind, t("unknown")));
    const evidenceTable = (
        <>
            {databaseAccess && (
                <ReportDatabaseEvidence access={databaseAccess} runId={runId} attemptId={attemptId} signal={active} />
            )}
            {sourceWorkspaceId && (
                <AttemptSources
                    key={attemptId}
                    workspaceId={sourceWorkspaceId}
                    attemptId={attemptId}
                    active={active}
                    generation={generation}
                />
            )}
            <AttemptEvidenceTable
                filters={diagnostic ? filters.controls(artifacts.view.setPage) : undefined}
                view={{ ...artifacts.view, rows: evidenceRows }}
                loading={artifacts.isFetching}
                error={artifacts.error}
                retry={() => void refreshArtifacts()}
                actions={evidenceActions}
            />
        </>
    );
    return (
        <section
            aria-label={tx("Attempt details")}
            className={diagnostic ? undefined : "veriq-reports report-attempt-drawer"}
        >
            <div className={diagnostic ? "report-event-toolbar" : undefined}>
                <div className="report-attempt-badges">
                    {presentation.kind === "diagnostic" && (
                        <StatusTag>
                            <Trans
                                t={t}
                                i18nKey="caseExecutionBadge"
                                values={{ id: presentation.caseExecutionId }}
                                components={{ identifier: <code className="report-case-uuid" /> }}
                            />
                        </StatusTag>
                    )}
                    {display && (
                        <StatusTag tone="accent">
                            {display.title} ({display.caseKey})
                        </StatusTag>
                    )}
                    {browserVersion && (
                        <StatusTag>
                            {tx("Chromium version at Runtime startup")} ·{" "}
                            <code className="report-case-uuid">{browserVersion}</code>
                        </StatusTag>
                    )}
                    {summary && <AttemptFactBadges attempt={summary.attempt} />}
                </div>
                {diagnostic && (
                    <div className="report-event-actions">
                        <Button tone="secondary" onClick={() => setDrawer("technical")}>
                            {t("technical")}
                        </Button>
                        <Button tone="secondary" onClick={() => setDrawer("evidence")}>
                            {t("evidence")}
                        </Button>
                    </div>
                )}
            </div>
            <HistoryPageLoader key={generation} load={load} />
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
            {error && (
                <ErrorState
                    error={error instanceof ReportSequenceError ? new Error(t("historySequence")) : error}
                    retry={() => retryDiagnostic(load)}
                />
            )}
            {metadata.error && <ErrorState error={metadata.error} retry={() => retryDiagnostic(metadata.refetch)} />}
            {metadata.isSuccess && !display && metadata.data.metadataStatus !== "REDACTED" && (
                <p>{t("labelsAbsent")}</p>
            )}
            <DiagnosticAttemptEvents events={events} display={display} busy={historyBusy} />
            {presentation.kind === "diagnostic" ? (
                <>
                    <Sheet
                        title={t("technical")}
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
                                    value={attemptTechnicalValue(events, summary)}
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
                        {drawer === "evidence" && <div className="report-evidence-drawer">{evidenceTable}</div>}
                    </Sheet>
                </>
            ) : (
                <>
                    <section className="report-inline-evidence" aria-label={t("evidence")}>
                        <h3>{t("evidence")}</h3>
                        {evidenceTable}
                    </section>
                    <AttemptTechnicalDetails
                        entry={presentation.entry}
                        attempt={presentation.attempt}
                        events={events}
                    />
                </>
            )}
            {access.dialog}
        </section>
    );
}

type SourceSnapshot = {
    name: string;
    kind: "LOCAL" | "SSH" | "ELK" | "GIT";
    state: "READY" | "FAILED" | "READING" | "WAITING";
    evidence?: { commit?: string; branch?: string; truncated?: boolean; records?: unknown[] } | null;
};

function AttemptSources({
    workspaceId,
    attemptId,
    active,
    generation,
}: {
    workspaceId: string;
    attemptId: string;
    active: AbortSignal;
    generation: number;
}) {
    const [page, setPage] = useState(1);
    const path =
        "/workspaces/" +
        encodeURIComponent(workspaceId) +
        "/attempts/" +
        encodeURIComponent(attemptId) +
        "/source-evidence";
    const sources = useQuery({
        queryKey: ["workspace", "attempt-sources", workspaceId, attemptId, page, generation],
        gcTime: 0,
        queryFn: ({ signal }) =>
            request<{ items: SourceSnapshot[]; totalPages: number }>(
                path + "?size=10&page=" + page,
                "GET",
                undefined,
                AbortSignal.any([signal, active]),
            ),
        refetchInterval: (query) =>
            query.state.data?.items.some((s) => s.state === "WAITING" || s.state === "READING") ? 3000 : false,
    });
    const title = tx("Evidence sources");
    if (sources.error) return <ErrorState error={sources.error} retry={() => void sources.refetch()} />;
    if (!sources.data?.items.length) return null;
    return (
        <section aria-label={title}>
            <h3>{title}</h3>
            {sources.data.items.map(({ name, kind, state, evidence }) => (
                <details key={kind + ":" + name}>
                    <summary>
                        {name} · {kind === "GIT" ? tx("Git repository") : tx("Log source")} ·{" "}
                        {state === "FAILED"
                            ? tx("Source capture failed")
                            : state === "READY"
                              ? tx("Source captured")
                              : tx("Waiting for source evidence")}
                        {evidence?.commit && (
                            <>
                                {" "}
                                · {evidence.branch} · <code>{evidence.commit}</code>
                            </>
                        )}
                        {evidence?.truncated && <> · {tx("Partial log results")}</>}
                    </summary>
                    {evidence && (
                        <SourceEditor
                            label={name}
                            value={JSON.stringify(evidence, null, 2)}
                            readOnly
                            compact
                            automaticTabNavigation
                        />
                    )}
                </details>
            ))}
            {sources.data.totalPages > 1 && (
                <TablePagination
                    view={{ page, pageCount: sources.data.totalPages, setPage }}
                    label={title}
                    busy={sources.isFetching}
                />
            )}
        </section>
    );
}

function AttemptEvidenceTable({
    filters,
    view,
    loading,
    error,
    retry,
    actions,
}: {
    filters?: ReactNode;
    view: TableDataView<ReportArtifact>;
    loading: boolean;
    error: Error | null;
    retry: () => void;
    actions: (artifact: ReportArtifact) => ReactNode;
}) {
    const t = useLabels();
    const { language } = useAppLocale();
    return (
        <>
            <p>{t("rawHelp")}</p>
            <DataTable
                label={t("evidence")}
                view={view}
                compactControls
                searchLabel={filters ? undefined : t("searchEvidence")}
                beforeDownload={filters}
                busy={loading}
            >
                <TableViewport>
                    <Table appearance="standard" aria-label={t("evidence")} numberRows={false}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-table-row-number" aria-label={tx("Line number")}>
                                    #
                                </th>
                                <th scope="col">{t("evidenceName")}</th>
                                <th scope="col" className="vq-table-compact">
                                    {t("evidenceKind")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {t("evidenceKilobytes")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Status")}
                                </th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={6} loading={loading && !view.rows.length}>
                            {view.rows.map((artifact, index) => (
                                <tr key={artifact.id}>
                                    <EvidenceNumber id={artifact.id} number={index + 1} />
                                    <EvidenceNameCell artifact={artifact} />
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
                            {!view.rows.length && (
                                <tr>
                                    <TableStateCell colSpan={6}>
                                        {error ? <ErrorState error={error} retry={retry} /> : t("noEvidence")}
                                    </TableStateCell>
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
    // Each report generation mounts one loader while the selected attempt retains its history cursor.
    useEffect(() => {
        void load();
    }, [load]);
    return null;
}
