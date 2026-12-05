import { StatusTag } from "../../components/StatusTag";
import { lazy, Suspense, useContext, useState } from "react";
import { Navigate } from "react-router-dom";
import { Auth } from "../accounts/auth-context";
import { useCollectionPage } from "../../components/collection-page";
import { Button, Tooltip } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import { getSystemAudit, getWorkspaceAudit } from "../../generated/control-client";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { Notice, Panel } from "../../components/ui";
import { TableResetButton } from "../../components/TableFilters";
import { AuditFilterDialog, auditSources, auditOutcomes, emptyAuditFilters } from "./AuditFilterDialog";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import "./operation-audit.css";

const AuditTrend = lazy(() => import("./AuditTrend"));
const outcomeTones = { success: "success", failure: "danger", denied: "warning", aborted: "neutral" } as const;
const auditIdPattern = String.raw`\s*[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\s*`;
const auditUuid = new RegExp(`^${auditIdPattern}$`);
const auditColumns = [
    "Audit workspace",
    "创建或轮换 / Operation",
    "Audit actor",
    "Audit target",
    "Source",
    "Outcome",
    "Audit time",
];

const display = (options: readonly (readonly [string, string])[], value: string) =>
    tx(options.find(([key]) => key === value)?.[1] ?? value);

function AuditIdentifierCell({ name, identifier }: { name?: string | null; identifier: string | null }) {
    const uuid = identifier && auditUuid.test(identifier) ? identifier : null;
    const label = name || (uuid ? tx("Audit name unavailable") : identifier || "—");
    return (
        <td>
            {uuid ? (
                <Tooltip content={uuid} disableHoverableContent>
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
                <OperationAudit key={user.id} identity={user.id} />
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
    workspaceId,
    workspaceName,
    signal,
}: {
    identity: string;
    workspaceId?: string;
    workspaceName?: string;
    signal?: AbortSignal;
}) {
    const { language } = useAppLocale();
    const [filters, setFilters] = useState(emptyAuditFilters);
    const [filterOpen, setFilterOpen] = useState(false);
    const { source, outcome, startDate, endDate } = filters;
    const from = startDate?.toString();
    const to = endDate?.add({ days: 1 }).toString();
    const query = useCollectionPage({
        queryKey: [
            "workspace",
            "operation-audit",
            identity,
            workspaceId,
            source,
            outcome,
            filters.actorId,
            filters.workspaceId,
            from,
            to,
        ],
        queryFn: ({ pageParam, signal: requestSignal }) => {
            const params = {
                ...pageParam,
                source: source || undefined,
                outcome: outcome || undefined,
                actorId: filters.actorId || undefined,
                from,
                to,
            };
            const options = { signal: signal ? AbortSignal.any([signal, requestSignal]) : requestSignal };
            return workspaceId
                ? getWorkspaceAudit(encodeURIComponent(workspaceId), params, options)
                : getSystemAudit({ ...params, workspaceId: filters.workspaceId || undefined }, options);
        },
    });
    const shown = !query.error && query.isFetchedAfterMount ? query.data : undefined;
    const rows = shown?.items ?? [];
    const loading = !shown && !query.error && (query.isPending || query.isFetching);
    const hasFilters = Boolean(
        query.params.q || source || outcome || filters.actorId || filters.workspaceId || from || to,
    );
    const columns = auditColumns.length;
    const title = tx("Operation audit");
    const displayedTime = (value: string) => new Date(value).toLocaleString(language, { timeZone: "UTC" });
    return (
        <div className="vq-operation-audit">
            {shown?.daily && shown.daily.length > 0 && (
                <Suspense fallback={<p role="status">{tx("Loading VeriQ…")}</p>}>
                    <AuditTrend daily={shown.daily} />
                </Suspense>
            )}
            {filterOpen && (
                <AuditFilterDialog
                    identity={identity}
                    workspaceId={workspaceId}
                    workspaceName={workspaceName}
                    value={filters}
                    signal={signal}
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
                searchLabel={tx("Search audit operations")}
                beforeDownload={
                    <>
                        <Button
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
                {query.error && (
                    <div className="vq-audit-query-error">
                        <Notice error={query.error.message} />
                        <Button tone="secondary" onClick={() => void query.refetch()}>
                            {tx("Retry")}
                        </Button>
                    </div>
                )}
                <TableViewport>
                    <Table appearance="standard" className="vq-operation-audit-table" aria-label={title}>
                        <thead>
                            <tr>
                                {auditColumns.map((caption) => (
                                    <th
                                        key={caption}
                                        scope="col"
                                        title={caption === "Audit time" ? tx("Time (UTC)") : undefined}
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
                                    <td>{entry.action}</td>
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
