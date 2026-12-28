import { Tooltip } from "@veriq/ui";
import { PageLoading } from "../../../components/PageLoading";
import { Spinner } from "../../../components/Spinner";
import { useContext, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useLocation, useSearchParams } from "react-router-dom";
import { Button, IconButton } from "../../../components/Button";
import { ErrorState } from "../../../components/ErrorState";
import { RowActions, TableActionCell, TableActionHeader } from "../../../components/TableActions";
import { Sheet } from "../../../components/Sheet";
import { TableResetButton } from "../../../components/TableFilters";
import { useCollectionPage } from "../../../components/collection-page";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { Notice, Panel, useAction } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { useDisplayTimeZone, useTableTimestamp } from "../../../i18n/display-time-zone";
import { dateRangeInstants } from "../../../components/collection-dates";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { Auth } from "../../accounts/auth-context";
import { useWorkspace } from "../../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../workspaces/WorkspaceDirectory";
import type { Workspace } from "../../workspaces/adapters";
import { canExportWorkspaceTable, hasWorkspacePermission } from "../../workspaces/workspace-access";
import { FilterDialogButton } from "../../../components/FilterDialogButton";
import { ManualAssignmentForm } from "./ManualAssignmentDialog";
import { ManualStateBadge, ManualTestDetail } from "./ManualTestDetail";
import { ManualFilterDialog, emptyManualFilters } from "./ManualFilterDialog";
import { manualStates, manualTestId, manualTestsApi, type ManualTest } from "./manual-api";
import "./manual-tests.css";

export function ManualTestsPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    const scope = useRequestLifetime(signal)?.signal;
    if (!user) return <Navigate to="/login" />;
    return (
        <>
            <WorkspaceStatus />
            {scope && workspace && hasWorkspacePermission(workspace, "view") && (
                <ManualTests key={`${user.id}/${workspace.id}`} owner={user.id} workspace={workspace} signal={scope} />
            )}
        </>
    );
}

function linkedName(id?: string, label?: string) {
    return id ? label || tx("Linked name unavailable") : "";
}
function LinkedLabel({ id, label }: { id?: string; label?: string }) {
    if (!id) return null;
    return (
        <Tooltip focusable content={id} disableHoverableContent>
            <span>{linkedName(id, label)}</span>
        </Tooltip>
    );
}

function ManualTests({ owner, workspace, signal }: { owner: string; workspace: Workspace; signal: AbortSignal }) {
    useAppLocale();
    const timestamp = useTableTimestamp();
    const [params, setParams] = useSearchParams();
    const client = useQueryClient();
    const [assignment, setAssignment] = useState<true | ManualTest>();
    const [assignmentOpen, setAssignmentOpen] = useState(false);
    const assignmentAction = useAction();
    const retestTrigger = useRef<HTMLButtonElement>(null);
    const [busy, setBusy] = useState(false);
    const [filterOpen, setFilterOpen] = useState(false);
    const [filters, setFilters] = useState(emptyManualFilters);
    const detailsTrigger = useRef<HTMLButtonElement | null>(null);
    const assignTrigger = useRef<HTMLButtonElement>(null);
    const { key: locationKey } = useLocation();
    const [selection, setSelection] = useState<{ locationKey: string; id: string }>();
    const executionIds = params.getAll("manualExecutionId");
    const rawId = executionIds[0] ?? "";
    const validLink = executionIds.length === 1 && manualTestId.test(rawId);
    const selectedId = selection?.locationKey === locationKey ? selection.id : validLink ? rawId.toLowerCase() : "";
    const rawDocument = params.get("documentId") ?? "";
    const linkedDocument = manualTestId.test(rawDocument) ? rawDocument.toLowerCase() : undefined;
    const canAssign = !workspace.archived && hasWorkspacePermission(workspace, "edit");
    const canExecute = !workspace.archived && hasWorkspacePermission(workspace, "execute");
    const api = manualTestsApi(workspace.id);
    const key = ["workspace", workspace.id, "manual-tests", owner];
    const detailKey = [...key, "detail", selectedId];
    const listKey = [...key, "list"];
    const timeZone = useDisplayTimeZone();
    const conditions = {
        assignees: filters.assignees,
        states: filters.states,
        ...dateRangeInstants(filters.from, filters.to, timeZone),
    };
    const list = useCollectionPage({
        sorting: { table: "manual", fields: { state: tx("Status"), createdAt: tx("Assigned at") } },
        queryKey: [...listKey, conditions],
        queryFn: ({ pageParam, signal: querySignal }) =>
            api.list({ ...pageParam, ...conditions }, AbortSignal.any([signal, querySignal])),
    });
    const detail = useQuery({
        queryKey: detailKey,
        enabled: !!selectedId,
        queryFn: ({ signal: querySignal }) => api.detail(selectedId, AbortSignal.any([signal, querySignal])),
    });

    const listData = list.isSuccess ? list.data : undefined;
    const rows = listData?.items ?? [];
    const record = detail.isSuccess && detail.isFetchedAfterMount ? detail.data : undefined;
    const canTriage = !!record && canAssign && (record.state === "FAILED" || record.state === "BLOCKED");
    const selected = rows.find(({ id }) => id === selectedId);
    const title = tx("Manual tests");
    const hasFilters = Boolean(
        list.params.q || filters.assignees.length || filters.states.length || filters.from || filters.to,
    );

    function openTest(id?: string) {
        setSelection({ locationKey, id: id ?? "" });
        if (id || !executionIds.length) return;
        const next = new URLSearchParams(params);
        next.delete("manualExecutionId");
        next.delete("workspaceId");
        setParams(next, { replace: true, preventScrollReset: true });
    }

    function onUpdate(test: ManualTest) {
        client.setQueryData([...key, "detail", test.id], test);
        void client.invalidateQueries({ queryKey: listKey });
    }

    const retest = assignment === true ? undefined : assignment;
    const assigning = canAssign && assignment && (!retest || retest.id === selectedId);
    const assignmentTitle = tx(retest ? "Assign retest" : "Assign manual test");

    function closeAssignment() {
        setAssignmentOpen(false);
        if (retest) {
            setAssignment(undefined);
            requestAnimationFrame(() => retestTrigger.current?.focus());
        }
    }

    function assign(test: true | ManualTest) {
        setAssignment(test);
        setAssignmentOpen(true);
    }

    return (
        <Panel title="Manual tests" hideTitle>
            <PageLoading pending={list.isPending} initialOnly />
            <DataTable
                actions={
                    canAssign && (
                        <Button
                            ref={assignTrigger}
                            className="vq-manual-assign"
                            size="regular"
                            onClick={() => assign(true)}
                        >
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <path
                                    d="M8 3v10M3 8h10"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            {tx("Assign manual test")}
                        </Button>
                    )
                }
                label={title}
                searchLabel={tx("Search manual tests")}
                view={{ ...list.view, rows, filteredCount: listData?.total }}
                busy={list.isFetching}
                exportAllowed={list.isSuccess && canExportWorkspaceTable(workspace)}
                exportColumns={[
                    { label: tx("Manual test title"), value: (row) => row.title },
                    {
                        label: tx("Requirement revision"),
                        value: (row) => linkedName(row.documentId, row.documentLabel),
                    },
                    {
                        label: tx("Published case version"),
                        value: (row) => linkedName(row.caseVersionId, row.caseVersionLabel),
                    },
                    { label: tx("Total steps"), value: (row) => row.stepCount },
                    { label: tx("Manual test assignee"), value: (row) => linkedName(row.assigneeId, row.assigneeName) },
                    { label: tx("Status"), value: (row) => tx(manualStates[row.state][0]) },
                    { label: tx("Assigned at"), value: (row) => timestamp(row.createdAt) },
                ]}
                beforeDownload={
                    <>
                        <FilterDialogButton onClick={() => setFilterOpen(true)} />
                        <TableResetButton
                            onReset={() => {
                                list.view.setSearch("");
                                setFilters(emptyManualFilters);
                            }}
                        />
                    </>
                }
            >
                {executionIds.length > 0 && !validLink && <Notice error="Invalid manual test link." />}
                <TableViewport>
                    <Table appearance="standard" className="vq-manual-table" aria-label={title}>
                        <thead>
                            <tr>
                                {[
                                    "Manual test title",
                                    "Requirement revision",
                                    "Published case version",
                                    "Total steps",
                                    "Manual test assignee",
                                    "Status",
                                    "Assigned at",
                                ].map((column) => (
                                    <th
                                        key={column}
                                        scope="col"
                                        className={
                                            column === "Total steps"
                                                ? "vq-manual-step-count"
                                                : column === "Status"
                                                  ? "vq-table-center"
                                                  : undefined
                                        }
                                    >
                                        {tx(column)}
                                    </th>
                                ))}
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody
                            columns={8}
                            loading={list.isFetching && !listData}
                            loadingLabel={tx("Loading VeriQ…")}
                        >
                            {!rows.length && (list.error || listData) && (
                                <tr>
                                    <TableStateCell colSpan={8}>
                                        {list.error ? (
                                            <ErrorState error={list.error} retry={() => void list.refetch()} />
                                        ) : (
                                            tx(hasFilters ? "No matching manual tests." : "No manual tests.")
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((test) => (
                                <tr key={test.id}>
                                    <th scope="row">{test.title}</th>
                                    <td>
                                        <LinkedLabel id={test.documentId} label={test.documentLabel} />
                                    </td>
                                    <td>
                                        <LinkedLabel id={test.caseVersionId} label={test.caseVersionLabel} />
                                    </td>
                                    <td className="vq-table-compact vq-manual-step-count">{test.stepCount}</td>
                                    <td>
                                        <LinkedLabel id={test.assigneeId} label={test.assigneeName} />
                                    </td>
                                    <td>
                                        <ManualStateBadge state={test.state} />
                                    </td>
                                    <td>
                                        <time dateTime={test.createdAt}>{timestamp(test.createdAt)}</time>
                                    </td>
                                    <TableActionCell>
                                        <RowActions>
                                            <IconButton
                                                tone="secondary"
                                                aria-label={tx("View manual test")}
                                                tooltip={tx("View manual test")}
                                                onClick={(event) => {
                                                    detailsTrigger.current = event.currentTarget;
                                                    openTest(test.id);
                                                }}
                                            >
                                                <svg aria-hidden="true" width="16" height="16">
                                                    <use href={`${icons}#view`} />
                                                </svg>
                                            </IconButton>
                                        </RowActions>
                                    </TableActionCell>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {filterOpen && (
                <ManualFilterDialog
                    workspaceId={workspace.id}
                    signal={signal}
                    value={filters}
                    close={() => setFilterOpen(false)}
                    apply={(value) => {
                        setFilters(value);
                        list.view.setPage(1);
                        setFilterOpen(false);
                    }}
                />
            )}
            <Sheet
                open={Boolean(selectedId) || (Boolean(assigning) && assignmentOpen)}
                onOpenChange={(open) => {
                    if (open || busy || assignmentAction.busy) return;
                    if (assigning) closeAssignment();
                    else openTest();
                }}
                title={assigning ? assignmentTitle : (record?.title ?? selected?.title ?? tx("Manual test details"))}
                resizable
                fallbackFocus={assignment === true ? assignTrigger : detailsTrigger}
                onAfterClose={() => setAssignment(undefined)}
            >
                {assigning ? (
                    <ManualAssignmentForm
                        action={assignmentAction}
                        heading={assignmentTitle}
                        api={api}
                        workspaceId={workspace.id}
                        signal={signal}
                        canSelfAssign={canExecute}
                        linkedDocument={linkedDocument}
                        retest={retest}
                        close={closeAssignment}
                        saved={(test) => {
                            setAssignmentOpen(false);
                            setAssignment(undefined);
                            onUpdate(test);
                            openTest(test.id);
                        }}
                    />
                ) : detail.error ? (
                    <ErrorState error={detail.error} retry={() => void detail.refetch()} />
                ) : record ? (
                    <ManualTestDetail
                        key={record.id}
                        record={record}
                        api={api}
                        signal={signal}
                        execute={canExecute && record.assigneeId === owner}
                        retestTrigger={retestTrigger}
                        assign={canTriage ? () => assign(record) : undefined}
                        defectPath={
                            canTriage
                                ? `/quality/test-defects?${new URLSearchParams({
                                      workspaceId: workspace.id,
                                      manualExecutionId: record.id,
                                  })}`
                                : undefined
                        }
                        workspaceId={workspace.id}
                        onUpdate={onUpdate}
                        refresh={detail.refetch}
                        onBusyChange={setBusy}
                    />
                ) : (
                    <Spinner label={tx("Loading VeriQ…")} />
                )}
            </Sheet>
        </Panel>
    );
}
