import { useContext, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate, useSearchParams } from "react-router-dom";
import { Button } from "../../../components";
import { ErrorState } from "../../../components/ErrorState";
import { FormDialog } from "../../../components/FormDialog";
import { useCollectionPage } from "../../../components/collection-page";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../../components/table-view";
import { Notice, Panel } from "../../../components/ui";
import { tx, useAppLocale } from "../../../i18n/locale";
import { useRequestLifetime } from "../../../transport/request-lifetime";
import { Auth } from "../../accounts/auth-context";
import { useWorkspace } from "../../workspaces/WorkspaceContext";
import { useWorkspaceDirectory, WorkspaceStatus } from "../../workspaces/WorkspaceDirectory";
import type { Workspace } from "../../workspaces/adapters";
import { hasWorkspacePermission } from "../../workspaces/workspace-access";
import { ManualAssignmentDialog } from "./ManualAssignmentDialog";
import { ManualStateBadge, ManualTestDetail } from "./ManualTestDetail";
import { manualTestId, manualTestsApi, type ManualTest } from "./manual-api";
import "./manual-tests.css";

export function ManualTestsPage() {
    useAppLocale();
    const { user } = useContext(Auth);
    const { workspace } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    const scope = useRequestLifetime(signal)?.signal;
    if (!user) return <Navigate to="/login" />;
    return (
        <Panel title="Manual tests">
            <WorkspaceStatus />
            {scope && workspace && hasWorkspacePermission(workspace, "view") && (
                <ManualTests key={`${user.id}/${workspace.id}`} owner={user.id} workspace={workspace} signal={scope} />
            )}
        </Panel>
    );
}

function ManualTests({ owner, workspace, signal }: { owner: string; workspace: Workspace; signal: AbortSignal }) {
    const { language } = useAppLocale();
    const [params, setParams] = useSearchParams();
    const client = useQueryClient();
    const [assignment, setAssignment] = useState<true | ManualTest>();
    const [busy, setBusy] = useState(false);
    const [selection, setSelection] = useState<{ linkId: string; id: string }>();
    const rawId = params.get("manualExecutionId") ?? "";
    const validLink = manualTestId.test(rawId);
    const selectedId = selection?.linkId === rawId ? selection.id : validLink ? rawId.toLowerCase() : "";
    const rawDocument = params.get("documentId") ?? "";
    const linkedDocument = manualTestId.test(rawDocument) ? rawDocument.toLowerCase() : undefined;
    const canAssign = !workspace.archived && hasWorkspacePermission(workspace, "edit");
    const canExecute = !workspace.archived && hasWorkspacePermission(workspace, "execute");
    const api = manualTestsApi(workspace.id);
    const key = ["workspace", workspace.id, "manual-tests", owner];
    const detailKey = [...key, "detail", selectedId];
    const listKey = [...key, "list"];
    const list = useCollectionPage({
        queryKey: listKey,
        queryFn: ({ pageParam, signal: querySignal }) => api.list(pageParam, AbortSignal.any([signal, querySignal])),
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

    function openTest(id?: string) {
        setSelection({ linkId: rawId, id: id ?? "" });
        if (id || !rawId) return;
        const next = new URLSearchParams(params);
        next.delete("manualExecutionId");
        next.delete("workspaceId");
        setParams(next, { replace: true, preventScrollReset: true });
    }

    function onUpdate(test: ManualTest) {
        client.setQueryData([...key, "detail", test.id], test);
        void client.invalidateQueries({ queryKey: listKey });
    }

    return (
        <>
            <DataTable
                label={title}
                searchLabel={tx("Search manual tests")}
                view={{ ...list.view, rows, filteredCount: listData?.total }}
                busy={list.isFetching}
                beforeDownload={
                    <Button tone="secondary" onClick={() => list.view.setSearch("")}>
                        {tx("Table show all")}
                    </Button>
                }
                actions={canAssign && <Button onClick={() => setAssignment(true)}>{tx("Assign manual test")}</Button>}
            >
                {rawId && !validLink && <Notice error="Invalid manual test link." />}
                {list.error && <ErrorState error={list.error} retry={() => void list.refetch()} />}
                <TableViewport>
                    <Table appearance="standard" className="vq-manual-table" aria-label={title}>
                        <thead>
                            <tr>
                                {["Manual test title", "Manual test assignee", "Status", "Time (UTC)"].map((column) => (
                                    <th key={column} scope="col">
                                        {tx(column)}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <TableBody
                            columns={4}
                            loading={list.isFetching && !listData}
                            loadingLabel={tx("Loading VeriQ…")}
                        >
                            {listData && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={4}>
                                        {tx(list.params.q ? "No matching manual tests." : "No manual tests.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((test) => (
                                <tr key={test.id}>
                                    <td>
                                        <Button
                                            className="vq-manual-open"
                                            tone="ghost"
                                            onClick={() => openTest(test.id)}
                                        >
                                            {test.title}
                                        </Button>
                                    </td>
                                    <td>{test.assigneeId}</td>
                                    <td>
                                        <ManualStateBadge state={test.state} />
                                    </td>
                                    <td>{new Date(test.createdAt).toLocaleString(language, { timeZone: "UTC" })}</td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            <FormDialog
                open={Boolean(selectedId)}
                onOpenChange={(open) => !open && openTest()}
                title={record?.title ?? selected?.title ?? tx("Manual test details")}
                busy={busy}
            >
                {detail.error ? (
                    <ErrorState error={detail.error} retry={() => void detail.refetch()} />
                ) : record ? (
                    <ManualTestDetail
                        key={record.id}
                        record={record}
                        api={api}
                        signal={signal}
                        execute={canExecute && record.assigneeId === owner}
                        assign={canTriage ? () => setAssignment(record) : undefined}
                        defectPath={
                            canTriage
                                ? `/quality/test-defects?${new URLSearchParams({
                                      workspaceId: workspace.id,
                                      manualExecutionId: record.id,
                                  })}`
                                : undefined
                        }
                        onOpenTest={openTest}
                        onUpdate={onUpdate}
                        refresh={detail.refetch}
                        onBusyChange={setBusy}
                    />
                ) : (
                    <p role="status">{tx("Loading VeriQ…")}</p>
                )}
            </FormDialog>
            {canAssign && assignment && (
                <ManualAssignmentDialog
                    api={api}
                    workspaceId={workspace.id}
                    signal={signal}
                    canSelfAssign={canExecute}
                    linkedDocument={linkedDocument}
                    retest={assignment === true ? undefined : assignment}
                    close={() => setAssignment(undefined)}
                    saved={(test) => {
                        setAssignment(undefined);
                        onUpdate(test);
                        openTest(test.id);
                    }}
                />
            )}
        </>
    );
}
