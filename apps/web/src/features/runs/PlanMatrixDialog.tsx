import type { PlatformComponents } from "@veriq/contracts";
import { Fragment } from "react";
import { useCollectionPage } from "../../components/collection-page";
import { ErrorState } from "../../components/ErrorState";
import { FormDialog } from "../../components/FormDialog";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { Tooltip } from "../../components/Tooltip";
import { tx, useAppLocale } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";
import { PlanReference, usePlanNames } from "./PlanReference";

type Plan = Pick<PlatformComponents["schemas"]["ExecutionPlanDTO"], "id" | "revision">;
type Matrix = PlatformComponents["schemas"]["ExecutionPlanMatrixPreview"];

function useMatrixNames(workspaceId: string, items: Matrix["items"], signal: AbortSignal) {
    const versionIds = [
        ...new Set(
            items.flatMap(({ caseVersionId, datasetVersionId }) =>
                datasetVersionId ? [caseVersionId, datasetVersionId] : [caseVersionId],
            ),
        ),
    ];
    const runtimeIds = [...new Set(items.flatMap((item) => item.compatibleRuntimeIds))];
    return usePlanNames(workspaceId, versionIds, runtimeIds, signal);
}

function CompatibleDevices({ ids, names }: { ids: readonly string[]; names: ReadonlyMap<string, string | undefined> }) {
    if (!ids.length) return tx("No compatible Runtimes");
    const remaining = ids.slice(2);
    return (
        <>
            {ids.slice(0, 2).map((id, index) => (
                <Fragment key={id}>
                    {index > 0 && " · "}
                    <PlanReference id={id} name={names.get(id)} />
                </Fragment>
            ))}
            {remaining.length > 0 && (
                <>
                    {" · "}
                    <Tooltip
                        focusable
                        content={remaining.map((id) => (
                            <div key={id}>
                                {names.get(id)} <code>{id}</code>
                            </div>
                        ))}
                    >
                        <span
                            role="note"
                            aria-label={tx("{{count}} more compatible devices", { count: remaining.length })}
                        >
                            +{remaining.length}
                        </span>
                    </Tooltip>
                </>
            )}
        </>
    );
}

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
            description={tx("Review the browser and device combinations for this plan.")}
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
    const names = useMatrixNames(workspaceId, items, signal);
    const headers = [
        "Suite entry",
        "Case version",
        "Dataset version",
        "Data row key",
        "Role key",
        "Browser",
        "Compatible Runtimes",
    ];
    const errorCode = preview.error instanceof ApiError ? preview.error.code : undefined;
    const retryable = !(preview.error instanceof ApiError) || preview.error.status >= 500;
    const errorMessage =
        errorCode === "PLAN_REVISION_CONFLICT"
            ? tx("The plan was revised. Open the preview from the latest plan.")
            : errorCode === "INVALID_EXECUTION_SELECTION"
              ? tx("Check the suite, environment, roles and fixture credentials before previewing the matrix.")
              : tx("Could not load the execution matrix.");
    return (
        <div className="vq-plan-matrix">
            <DataTable label={title} view={{ ...preview.view, rows: items }} busy={preview.isFetching}>
                <TableViewport as="section" aria-label={title} tabIndex={0}>
                    <Table className="vq-plan-table" aria-label={title}>
                        <thead>
                            <tr>
                                {headers.map((header) => (
                                    <th
                                        scope="col"
                                        key={header}
                                        className={
                                            header === "Suite entry" ? "vq-table-center vq-plan-numeric" : undefined
                                        }
                                    >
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
                                            <ErrorState
                                                error={new Error(errorMessage)}
                                                retry={retryable ? () => void preview.refetch() : undefined}
                                            />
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
                                        <th scope="row" className="vq-table-center vq-plan-numeric">
                                            {item.suiteEntryIndex + 1}
                                        </th>
                                        <td>
                                            <PlanReference
                                                id={item.caseVersionId}
                                                name={names.versions.get(item.caseVersionId)}
                                            />
                                        </td>
                                        <td>
                                            {item.datasetVersionId && (
                                                <PlanReference
                                                    id={item.datasetVersionId}
                                                    name={names.versions.get(item.datasetVersionId)}
                                                />
                                            )}
                                        </td>
                                        <td>{item.rowKey}</td>
                                        <td>{item.roleKey}</td>
                                        <td>{item.browser}</td>
                                        <td>
                                            <CompatibleDevices ids={item.compatibleRuntimeIds} names={names.runtimes} />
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
