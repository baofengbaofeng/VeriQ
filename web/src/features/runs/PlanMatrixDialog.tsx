import type { PlatformComponents } from "@veriq/contracts";
import { useCollectionPage } from "../../components/collection-page";
import { FormDialog } from "../../components/FormDialog";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { tx, useAppLocale } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";

type Plan = Pick<PlatformComponents["schemas"]["ExecutionPlanDTO"], "id" | "name" | "revision">;
type Matrix = PlatformComponents["schemas"]["ExecutionPlanMatrixPreview"];

export function PlanMatrixDialog({
    workspaceId,
    plan,
    signal,
    close,
}: {
    workspaceId: string;
    plan: Plan | null;
    signal: AbortSignal;
    close: () => void;
}) {
    useAppLocale();
    return (
        <FormDialog
            open={!!plan}
            size="extra-wide"
            onOpenChange={(open) => !open && close()}
            title={tx("Preview execution matrix")}
        >
            {plan && (
                <PlanMatrixTable
                    key={`${workspaceId}:${plan.id}:${plan.revision}`}
                    {...{ workspaceId, plan, signal }}
                />
            )}
        </FormDialog>
    );
}

function PlanMatrixTable({ workspaceId, plan, signal }: { workspaceId: string; plan: Plan; signal: AbortSignal }) {
    const preview = useCollectionPage({
        queryKey: ["workspace", workspaceId, "plan-matrix-preview", plan.id, plan.revision],
        queryFn: ({ pageParam, signal: querySignal }) =>
            request<Matrix>(
                `/workspaces/${workspaceId}/execution-plans/${plan.id}/matrix-preview` +
                    pageQueryString({ ...pageParam, revision: plan.revision }),
                "GET",
                undefined,
                AbortSignal.any([signal, querySignal]),
            ),
        gcTime: 0,
    });
    const title = tx("Execution matrix");
    const items = preview.data?.items ?? [];
    const headers = [
        "Suite entry",
        "Case version",
        "Dataset version",
        "Data row key",
        "Role key",
        "Browser",
        "Compatible Runtimes",
    ];
    const conflict = preview.error instanceof ApiError && preview.error.code === "PLAN_REVISION_CONFLICT";
    return (
        <div className="vq-plan-matrix">
            <p>{tx("Plan matrix revision", { name: plan.name, revision: plan.revision })}</p>
            {preview.data && (
                <p>
                    {tx("Plan matrix device requirements", {
                        location: tx(`Run source: ${preview.data.executionLocation}`),
                        engine: preview.data.engineVersion,
                    })}
                </p>
            )}
            <DataTable label={title} view={{ ...preview.view, rows: items }} busy={preview.isFetching}>
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scroll entry. */}
                <TableViewport as="section" aria-label={title} tabIndex={0}>
                    <Table className="vq-plan-table" aria-label={title}>
                        <thead>
                            <tr>
                                {headers.map((header) => (
                                    <th scope="col" key={header}>
                                        {tx(header)}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <TableBody columns={headers.length} loading={preview.isPending}>
                            {preview.error || !items.length ? (
                                <tr>
                                    <TableStateCell colSpan={headers.length}>
                                        {preview.error ? (
                                            <span role="alert">
                                                {tx(
                                                    conflict
                                                        ? "The plan was revised. Open the preview from the latest plan."
                                                        : "Could not load the execution matrix.",
                                                )}
                                            </span>
                                        ) : (
                                            tx("No execution matrix variants on this page.")
                                        )}
                                    </TableStateCell>
                                </tr>
                            ) : (
                                items.map((item) => (
                                    <tr
                                        key={JSON.stringify([
                                            item.suiteEntryIndex,
                                            item.roleKey,
                                            item.browser,
                                            item.rowKey,
                                        ])}
                                    >
                                        <th scope="row">{item.suiteEntryIndex + 1}</th>
                                        <td>
                                            <code>{item.caseVersionId}</code>
                                        </td>
                                        <td>{item.datasetVersionId ? <code>{item.datasetVersionId}</code> : "—"}</td>
                                        <td>{item.rowKey ?? "—"}</td>
                                        <td>{item.roleKey}</td>
                                        <td>{item.browser}</td>
                                        <td>
                                            {item.compatibleRuntimeIds.length ? (
                                                <ul>
                                                    {item.compatibleRuntimeIds.map((id) => (
                                                        <li key={id}>
                                                            <code>{id}</code>
                                                        </li>
                                                    ))}
                                                </ul>
                                            ) : (
                                                tx("No compatible Runtimes")
                                            )}
                                        </td>
                                    </tr>
                                ))
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </div>
    );
}
