import { UuidText } from "@veriq/ui";
import type { PlatformComponents } from "@veriq/contracts";
import { useQueries } from "@tanstack/react-query";
import { Fragment } from "react";
import { useCollectionPage } from "../../components/collection-page";
import { FormDialog } from "../../components/FormDialog";
import { StatusTag } from "../../components/StatusTag";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { Tooltip } from "../../components/Tooltip";
import { tx, useAppLocale } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";
import { CloudResourceAdapter } from "../resources/adapters";
import { runtimeApi } from "../runtimes/adapters";

type Plan = Pick<PlatformComponents["schemas"]["ExecutionPlanDTO"], "id" | "name" | "revision">;
type Matrix = PlatformComponents["schemas"]["ExecutionPlanMatrixPreview"];

function useMatrixNames(workspaceId: string, items: Matrix["items"], signal: AbortSignal) {
    const resources = new CloudResourceAdapter(workspaceId);
    const versionIds = [
        ...new Set(
            items.flatMap(({ caseVersionId, datasetVersionId }) =>
                datasetVersionId ? [caseVersionId, datasetVersionId] : [caseVersionId],
            ),
        ),
    ];
    const runtimeIds = [...new Set(items.flatMap((item) => item.compatibleRuntimeIds))];
    const versions = useQueries({
        queries: versionIds.map((id) => ({
            queryKey: ["workspace", workspaceId, "pinned-version", id],
            queryFn: ({ signal: querySignal }: { signal: AbortSignal }) =>
                resources.versionOption(id, AbortSignal.any([signal, querySignal])),
            retry: false,
        })),
    });
    const runtimes = useQueries({
        queries: runtimeIds.map((id) => ({
            queryKey: ["workspace", workspaceId, "runtime", "selected", id],
            queryFn: ({ signal: querySignal }: { signal: AbortSignal }) =>
                runtimeApi.detail(workspaceId, id, AbortSignal.any([signal, querySignal])),
            retry: false,
        })),
    });
    return {
        versions: new Map(
            versions.flatMap(({ data }) => (data ? [[data.id, `${data.resourceName} · v${data.versionNo}`]] : [])),
        ),
        runtimes: new Map(runtimes.flatMap(({ data }) => (data ? [[data.id, data.name]] : []))),
    };
}

function MatrixName({ id, name }: { id: string; name?: string }) {
    return (
        <Tooltip content={<code>{id}</code>}>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: make the UUID tooltip reachable by keyboard. */}
            <span tabIndex={0}>{name || <UuidText withTooltip={false}>{id}</UuidText>}</span>
        </Tooltip>
    );
}

function CompatibleDevices({ ids, names }: { ids: readonly string[]; names: ReadonlyMap<string, string> }) {
    if (!ids.length) return tx("No compatible Runtimes");
    const remaining = ids.slice(2);
    return (
        <>
            {ids.slice(0, 2).map((id, index) => (
                <Fragment key={id}>
                    {index > 0 && " · "}
                    <MatrixName id={id} name={names.get(id)} />
                </Fragment>
            ))}
            {remaining.length > 0 && (
                <>
                    {" · "}
                    <Tooltip
                        content={remaining.map((id) => (
                            <div key={id}>
                                {names.get(id)} <code>{id}</code>
                            </div>
                        ))}
                    >
                        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: make the remaining device tooltip reachable. */}
                        <span
                            tabIndex={0}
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
        sorting: { table: "matrix", fields: { entry: tx("Suite entry") } },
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
    const conflict = preview.error instanceof ApiError && preview.error.code === "PLAN_REVISION_CONFLICT";
    return (
        <div className="vq-plan-matrix">
            <div className="vq-plan-matrix-summary">
                <StatusTag tone="neutral">
                    {tx("Plan matrix revision", { name: plan.name, revision: plan.revision })}
                </StatusTag>
                {preview.data && (
                    <StatusTag tone="neutral">
                        {tx("Plan matrix device requirements", {
                            location: tx(`Run source: ${preview.data.executionLocation}`),
                            engine: preview.data.engineVersion,
                        })}
                    </StatusTag>
                )}
            </div>
            <DataTable label={title} view={{ ...preview.view, rows: items }} busy={preview.isFetching}>
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard scroll entry. */}
                <TableViewport as="section" aria-label={title} tabIndex={0}>
                    <Table className="vq-plan-table" aria-label={title}>
                        <thead>
                            <tr>
                                {headers.map((header) => (
                                    <th
                                        scope="col"
                                        key={header}
                                        className={header === "Suite entry" ? "vq-plan-numeric" : undefined}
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
                                        <th scope="row" className="vq-plan-numeric">
                                            {item.suiteEntryIndex + 1}
                                        </th>
                                        <td>
                                            <MatrixName
                                                id={item.caseVersionId}
                                                name={names.versions.get(item.caseVersionId)}
                                            />
                                        </td>
                                        <td>
                                            {item.datasetVersionId && (
                                                <MatrixName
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
