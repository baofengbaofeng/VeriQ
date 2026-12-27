import { PageLoading } from "../../components/PageLoading";
import { StatusTag } from "../../components/StatusTag";
import { useContext, useRef, useState } from "react";
import { Navigate } from "react-router-dom";
import { Auth } from "../accounts/auth-context";
import { useCollectionPage } from "../../components/collection-page";
import { AnalyticsChart, Button, Tooltip } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import { useDisplayTimeZone, useTableTimestamp } from "../../i18n/display-time-zone";
import { dateRangeInstants } from "../../components/collection-dates";
import type { CollectionPeriod } from "../../components/collection-periods";
import { getSystemAudit, getWorkspaceAudit } from "../../generated/control-client";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { Notice, Panel } from "../../components/ui";
import { TableResetButton } from "../../components/TableFilters";
import {
    AuditFilterDialog,
    type AuditFilters,
    auditSources,
    auditOutcomes,
    emptyAuditFilters,
    isWorkspaceSource,
} from "./AuditFilterDialog";
import { auditMessages } from "./audit-messages";
import { auditPeriodRange } from "./audit-period";
import { canExportWorkspaceTable } from "../workspaces/workspace-access";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import "./operation-audit.css";

const outcomeTones = {
    success: "success",
    failure: "danger",
    denied: "warning",
    aborted: "neutral",
    pending: "neutral",
    unknown: "warning",
} as const;
const auditIdPattern = String.raw`\s*[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\s*`;
const auditUuid = new RegExp(`^${auditIdPattern}$`);
const auditColumns = [
    "Audit workspace",
    "Audit operation",
    "Audit actor",
    "Audit target",
    "Source",
    "Outcome",
    "Audit time",
];

const display = (options: readonly (readonly [string, string])[], value: string) =>
    tx(options.find(([key]) => key === value)?.[1] ?? value);

function operationLabel(action: string) {
    // Client observations include the channel and outcome, already shown in separate columns.
    const key = "Audit action " + action.replace(/^(?:ui|desktop)\.(?:200|400|403|499)\./, "");
    return tx(Object.hasOwn(auditMessages, key) ? key : "Other operation");
}

function auditLabel(name: string | null | undefined, identifier: string | null) {
    return name || (identifier && auditUuid.test(identifier) ? tx("Audit name unavailable") : identifier);
}
function AuditIdentifierCell({ name, identifier }: { name?: string | null; identifier: string | null }) {
    const uuid = identifier && auditUuid.test(identifier) ? identifier : null;
    const label = auditLabel(name, identifier);
    return (
        <td data-vq-identifier={(!name && !uuid && !!identifier) || undefined}>
            {uuid ? (
                <Tooltip content={uuid} focusable disableHoverableContent>
                    <span>{label}</span>
                </Tooltip>
            ) : (
                label
            )}
        </td>
    );
}

export function OperationAuditPage({ system = false }: { system?: boolean }) {
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    if (!user) return <Navigate to="/login" />;
    if (system) {
        if (!user.systemAdmin)
            return (
                <Panel title={tx("Access restricted")}>
                    <p role="alert">{tx("System administrator permission is required.")}</p>
                </Panel>
            );
        return (
            <Panel title={tx("Operation audit")} hideTitle>
                <OperationAudit key={user.id} identity={user.id} exportAllowed={user.systemAdmin} initialPeriod="7D" />
            </Panel>
        );
    }
    return (
        <Panel title={tx("Operation audit")} hideTitle>
            <WorkspaceStatus />
            {workspace && (
                <OperationAudit
                    key={`${user.id}/${workspace.id}`}
                    identity={user.id}
                    workspaceId={workspace.id}
                    workspaceName={workspace.name}
                    exportAllowed={canExportWorkspaceTable(workspace)}
                    signal={signal}
                />
            )}
        </Panel>
    );
}

/**
 * The current identity and workspace determine the audit query scope; filtering and pagination are handled by
 * the server, and the trend uses per-day summaries within the authorized range.
 */
export function OperationAudit({
    identity,
    initialPeriod,
    exportAllowed = false,
    workspaceId,
    workspaceName,
    signal,
}: {
    identity: string;
    initialPeriod?: CollectionPeriod;
    exportAllowed?: boolean;
    workspaceId?: string;
    workspaceName?: string;
    signal?: AbortSignal;
}) {
    const { language } = useAppLocale();
    const timeZone = useDisplayTimeZone();
    const [filters, setFilters] = useState<AuditFilters>(() => ({
        ...emptyAuditFilters,
        preset: initialPeriod ? { period: initialPeriod, observedAt: new Date().toISOString() } : undefined,
    }));
    const [filterOpen, setFilterOpen] = useState(false);
    const filterTrigger = useRef<HTMLButtonElement>(null);
    const { actorIds, sources, outcomes, startDate, endDate, preset } = filters;
    const period = preset?.period ?? "ALL";
    const presetRange = preset && auditPeriodRange(preset.period, preset.observedAt, timeZone);
    const { fromAt, toAt } = presetRange ?? dateRangeInstants(startDate, endDate, timeZone);
    const query = useCollectionPage({
        sorting: { table: workspaceId ? "workspaceAudit" : "audit", fields: { createdAt: tx("Audit time") } },
        queryKey: [
            "workspace",
            "operation-audit",
            identity,
            workspaceId,
            sources,
            outcomes,
            actorIds,
            filters.workspaceId,
            period,
            fromAt,
            toAt,
        ],
        queryFn: ({ pageParam, signal: requestSignal }) => {
            const params = {
                ...pageParam,
                sources: sources.length > 1 ? sources.join(",") : undefined,
                outcome: outcomes.length === 1 ? outcomes[0] : undefined,
                outcomes: outcomes.length > 1 ? outcomes.join(",") : undefined,
                actorId: actorIds.length === 1 ? actorIds[0] : undefined,
                actorIds: actorIds.length > 1 ? actorIds.join(",") : undefined,
                period,
                fromAt,
                toAt,
            };
            const options = { signal: signal ? AbortSignal.any([signal, requestSignal]) : requestSignal };
            const source = sources.length === 1 ? sources[0] : undefined;
            return workspaceId
                ? getWorkspaceAudit(
                      encodeURIComponent(workspaceId),
                      {
                          ...params,
                          source: source && isWorkspaceSource(source) ? source : undefined,
                      },
                      options,
                  )
                : getSystemAudit({ ...params, source, workspaceId: filters.workspaceId || undefined }, options);
        },
    });
    const shown = !query.error && query.isFetchedAfterMount ? query.data : undefined;
    const rows = shown?.items ?? [];
    const loading = !shown && !query.error && (query.isPending || query.isFetching);
    const hasFilters = Boolean(
        query.params.q || sources.length || outcomes.length || actorIds.length || filters.workspaceId || fromAt || toAt,
    );
    const columns = auditColumns.length;
    const title = tx("Operation audit");
    const displayedTime = useTableTimestamp();
    const choosePeriod = (period: CollectionPeriod) => {
        setFilters((current) => ({
            ...current,
            startDate: "",
            endDate: "",
            preset: { period, observedAt: new Date().toISOString() },
        }));
        query.view.setPage(1);
    };
    return (
        <div className="vq-operation-audit">
            <PageLoading pending={loading} initialOnly />
            <AnalyticsChart
                title={tx("Audit activity")}
                description={
                    shown
                        ? tx("Matching audit records: {{total}}", {
                              total: new Intl.NumberFormat(language).format(shown.total),
                          })
                        : undefined
                }
                periodLabel={tx("Statistics period")}
                period={fromAt || toAt ? (preset?.period ?? null) : "ALL"}
                onPeriodChange={choosePeriod}
                unit={shown?.trend?.unit ?? "day"}
                points={
                    shown?.trend?.points ??
                    shown?.daily?.map(({ date, count }) => ({ at: date + "T00:00:00Z", count })) ??
                    []
                }
                series={[{ field: "count", label: tx("Operations") }]}
                empty={shown?.total === 0}
                emptyMessage={tx(shown?.total ? "No trend data for this period." : "No matching audit entries.")}
                loading={loading}
                error={
                    query.error && (
                        <div className="vq-audit-query-error">
                            <Notice error={query.error.message} />
                            <Button
                                tone="secondary"
                                onClick={() => {
                                    filterTrigger.current?.focus({ preventScroll: true });
                                    void query.refetch();
                                }}
                            >
                                {tx("Retry")}
                            </Button>
                        </div>
                    )
                }
            />
            {filterOpen && (
                <AuditFilterDialog
                    identity={identity}
                    workspaceId={workspaceId}
                    workspaceName={workspaceName}
                    value={{
                        ...filters,
                        startDate: presetRange?.startDate ?? startDate,
                        endDate: presetRange?.endDate ?? endDate,
                    }}
                    signal={signal}
                    onClearDates={() => {
                        setFilters((current) => ({ ...current, preset: undefined, startDate: "", endDate: "" }));
                        query.view.setPage(1);
                    }}
                    onClose={() => setFilterOpen(false)}
                    onApply={(value) => {
                        setFilters(value);
                        query.view.setPage(1);
                        setFilterOpen(false);
                    }}
                />
            )}
            <DataTable
                label={title}
                view={{ ...query.view, rows, filteredCount: shown?.total }}
                busy={loading || query.isFetching}
                exportAllowed={query.isSuccess && exportAllowed}
                exportColumns={[
                    { label: tx("Audit workspace"), value: (row) => auditLabel(row.workspaceName, row.workspaceId) },
                    { label: tx("Audit operation"), value: (row) => operationLabel(row.action) },
                    { label: tx("Audit actor"), value: (row) => auditLabel(row.actorName, row.actorId) },
                    { label: tx("Audit target"), value: (row) => auditLabel(row.targetLabel, row.targetId) },
                    { label: tx("Source"), value: (row) => display(auditSources, row.source) },
                    { label: tx("Outcome"), value: (row) => display(auditOutcomes, row.outcome) },
                    { label: tx("Audit time"), value: (row) => displayedTime(row.createdAt) },
                ]}
                searchLabel={tx("Search audit operations")}
                beforeDownload={
                    <>
                        <Button
                            ref={filterTrigger}
                            className="vq-audit-tool"
                            tone="secondary"
                            aria-haspopup="dialog"
                            onClick={() => setFilterOpen(true)}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M2 4.5h12M4.5 8h7M6.5 11.5h3"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {tx("Filter")}
                        </Button>
                        <TableResetButton
                            onReset={() => {
                                query.view.setSearch("");
                                query.view.setPage(1);
                                setFilters(emptyAuditFilters);
                            }}
                        />
                    </>
                }
            >
                <TableViewport>
                    <Table appearance="standard" className="vq-operation-audit-table" aria-label={title}>
                        <thead>
                            <tr>
                                {auditColumns.map((caption) => (
                                    <th
                                        key={caption}
                                        scope="col"
                                        className={caption === "Outcome" ? "vq-table-center" : undefined}
                                    >
                                        {tx(caption)}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={loading} loadingLabel={tx("Loading VeriQ…")}>
                            {shown && rows.length === 0 && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {tx(hasFilters ? "No matching audit entries." : "No audit entries.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((entry) => (
                                <tr key={entry.id}>
                                    <AuditIdentifierCell name={entry.workspaceName} identifier={entry.workspaceId} />
                                    <td>{operationLabel(entry.action)}</td>
                                    <AuditIdentifierCell name={entry.actorName} identifier={entry.actorId} />
                                    <AuditIdentifierCell name={entry.targetLabel} identifier={entry.targetId} />
                                    <td>{display(auditSources, entry.source)}</td>
                                    <td>
                                        <StatusTag tone={outcomeTones[entry.outcome]}>
                                            {display(auditOutcomes, entry.outcome)}
                                        </StatusTag>
                                    </td>
                                    <td>
                                        <time dateTime={entry.createdAt}>{displayedTime(entry.createdAt)}</time>
                                    </td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </div>
    );
}
