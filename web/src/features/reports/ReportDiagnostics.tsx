import type { PlatformComponents } from "@veriq/contracts";
import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/Button";
import { StatusTag } from "../../components/StatusTag";
import { IconLink, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { TableFilters } from "../../components/TableFilters";
import { Tooltip } from "../../components/Tooltip";
import icons from "../../styles/admin-icons.svg?no-inline";
import { useCollectionPage } from "../../components/collection-page";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";
import { reportI18n } from "./i18n";
import { reportOverviewSearch } from "./report-location";

type DiagnosticPage = PlatformComponents["schemas"]["RunDiagnosticEnvelope"]["data"];
const diagnosticKinds = ["FAILURE", "RETRY_RECOVERY"] as const;
type DiagnosticKind = (typeof diagnosticKinds)[number];

type ReportScope = {
    workspaceId: string;
    runId: string;
    signal?: AbortSignal;
    generation: number;
};

export function ReportDiagnostics({ workspaceId, runId, signal, generation }: ReportScope) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
    const [params] = useSearchParams();
    const label = t("diagnostics.title");
    const [selected, setSelected] = useState<string[]>([]);
    const kind = selected.length === 1 ? selected[0] : "ALL";
    const kindLabel = (kind: DiagnosticKind) => t(kind === "FAILURE" ? "diagnostics.failure" : "diagnostics.recovery");
    const diagnostics = useCollectionPage({
        queryKey: ["workspace", "run-diagnostics", workspaceId, runId, kind],
        gcTime: 0,
        queryFn: ({ pageParam, signal: querySignal }) =>
            request<DiagnosticPage>(
                `/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}/diagnostics` +
                    pageQueryString({ ...pageParam, kind }),
                "GET",
                undefined,
                signal ? AbortSignal.any([signal, querySignal]) : querySignal,
            ),
    });
    const previousGeneration = useRef(generation);
    const { refetch } = diagnostics;
    useEffect(() => {
        if (previousGeneration.current === generation) return;
        previousGeneration.current = generation;
        void refetch();
    }, [generation, refetch]);
    const columns = [
        { label: t("diagnostics.kind") },
        { label: t("diagnostics.identifier") },
        { label: t("diagnostics.occurrences"), numeric: true },
        { label: t("diagnostics.firstOutcome") },
        { label: t("diagnostics.attemptCount"), numeric: true },
    ];
    const rows = diagnostics.isError ? [] : (diagnostics.data?.items ?? []);
    const view = { ...diagnostics.view, filteredCount: diagnostics.isError ? 0 : diagnostics.view.filteredCount, rows };
    const status = diagnostics.error instanceof ApiError ? diagnostics.error.status : undefined;
    const denied = status === 401 || status === 403 || status === 404;
    const expired = status === 410;
    const columnCount = columns.length + 1;
    return (
        <section className="report-diagnostics" aria-label={label}>
            <DataTable
                label={label}
                view={view}
                searchLabel={t("diagnostics.search")}
                busy={diagnostics.isFetching}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: t("diagnostics.kind"),
                                multiple: true,
                                value: selected,
                                choices: diagnosticKinds.map((kind) => [kind, kindLabel(kind)]),
                                onChange: (values) => {
                                    setSelected(values);
                                    view.setPage(1);
                                },
                            },
                        ]}
                        onReset={() => {
                            setSelected([]);
                            view.setSearch("");
                        }}
                    />
                }
            >
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keep independent horizontal scroll. */}
                <TableViewport tabIndex={0}>
                    <Table className="report-diagnostics-table" aria-label={label}>
                        <thead>
                            <tr>
                                {columns.map(({ label, numeric }) => (
                                    <th
                                        key={label}
                                        scope="col"
                                        className={numeric ? "report-diagnostics-count" : undefined}
                                    >
                                        {label}
                                    </th>
                                ))}
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody
                            columns={columnCount}
                            loading={diagnostics.isFetching && !rows.length}
                            loadingLabel={null}
                        >
                            {diagnostics.isError ? (
                                <tr>
                                    <TableStateCell colSpan={columnCount}>
                                        <span role="alert">
                                            {t(
                                                denied
                                                    ? "diagnostics.denied"
                                                    : expired
                                                      ? "diagnostics.expired"
                                                      : "diagnostics.failed",
                                            )}
                                        </span>
                                        {!denied && !expired && (
                                            <Button tone="secondary" onClick={() => void refetch()}>
                                                {t("diagnostics.retry")}
                                            </Button>
                                        )}
                                    </TableStateCell>
                                </tr>
                            ) : rows.length ? (
                                rows.map((row) => {
                                    const failure = row.kind === "FAILURE";
                                    const identifier = failure ? row.code : row.caseExecutionId;
                                    const viewLabel = t("diagnostics.viewAttempts", { id: identifier });
                                    const target = reportOverviewSearch(params);
                                    target.set(failure ? "failureCode" : "caseExecutionId", identifier);
                                    return (
                                        <tr key={`${row.kind}-${identifier}`}>
                                            <td>{kindLabel(row.kind)}</td>
                                            <td>{identifier}</td>
                                            <td className="report-diagnostics-count">{failure && row.occurrences}</td>
                                            <td>
                                                {!failure && (
                                                    <StatusTag tone="danger">
                                                        {t(`status.${row.firstOutcome}`)}
                                                    </StatusTag>
                                                )}
                                            </td>
                                            <td className="report-diagnostics-count">{!failure && row.attemptCount}</td>
                                            <TableActionCell>
                                                <Tooltip content={viewLabel}>
                                                    <IconLink
                                                        aria-label={viewLabel}
                                                        to={{ search: target.toString(), hash: "" }}
                                                        target="_blank"
                                                        rel="noopener"
                                                    >
                                                        <svg width="16" height="16" aria-hidden="true">
                                                            <use href={`${icons}#view`} />
                                                        </svg>
                                                    </IconLink>
                                                </Tooltip>
                                            </TableActionCell>
                                        </tr>
                                    );
                                })
                            ) : (
                                <tr>
                                    <TableStateCell colSpan={columnCount}>
                                        {t(
                                            diagnostics.params.q || selected.length || view.filteredCount
                                                ? "diagnostics.noMatches"
                                                : "diagnostics.empty",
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
