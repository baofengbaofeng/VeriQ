import type { PlatformComponents } from "@veriq/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/Button";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { useCollectionPage } from "../../components/collection-page";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { tx } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { ApiError, request } from "../../transport/api";
import { reportI18n } from "./i18n";

type DiagnosticPage = PlatformComponents["schemas"]["RunDiagnosticEnvelope"]["data"];
type Kind = PlatformComponents["schemas"]["RunDiagnosticEntry"]["kind"];
type ReportScope = {
    workspaceId: string;
    runId: string;
    signal?: AbortSignal;
    generation: number;
    onSelectCase: (caseExecutionId: string) => void;
};

export function ReportDiagnostics(scope: ReportScope) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
    const [kind, setKind] = useState<Kind>("FAILURE");
    const prefix = useId();
    const titleId = `${prefix}-title`;
    const tabs = [
        { id: "FAILURE", label: t("diagnostics.failure") },
        { id: "RETRY_RECOVERY", label: t("diagnostics.recovery") },
    ] as const;
    return (
        <section className="report-diagnostics" aria-labelledby={titleId}>
            <h3 id={titleId}>{t("diagnostics.title")}</h3>
            <SettingsTabList
                tabs={tabs}
                selected={kind}
                prefix={prefix}
                activate={setKind}
                label={t("diagnostics.title")}
                className="vq-settings-tabs"
            />
            {tabs.map(({ id, label }) => (
                <SettingsPanel key={id} tab={id} prefix={prefix} selected={kind}>
                    {id === kind && <DiagnosticTable {...scope} kind={id} label={label} />}
                </SettingsPanel>
            ))}
        </section>
    );
}

function DiagnosticTable({
    workspaceId,
    runId,
    signal,
    generation,
    onSelectCase,
    kind,
    label,
}: ReportScope & { kind: Kind; label: string }) {
    const { t } = useTranslation("reports", { i18n: reportI18n });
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
    const failure = kind === "FAILURE";
    const columns = failure
        ? [t("diagnostics.code"), t("diagnostics.occurrences")]
        : [t("diagnostics.caseExecutionId"), t("diagnostics.firstOutcome"), t("diagnostics.attemptCount")];
    const rows = diagnostics.isError ? [] : (diagnostics.data?.items ?? []);
    const view = { ...diagnostics.view, filteredCount: diagnostics.isError ? 0 : diagnostics.view.filteredCount, rows };
    const status = diagnostics.error instanceof ApiError ? diagnostics.error.status : undefined;
    const denied = status === 401 || status === 403 || status === 404;
    const expired = status === 410;
    return (
        <DataTable
            label={label}
            view={view}
            searchLabel={t(failure ? "diagnostics.searchFailures" : "diagnostics.searchRecoveries")}
            busy={diagnostics.isFetching}
            beforeDownload={
                <Button size="regular" tone="secondary" onClick={() => view.setSearch("")}>
                    {tx("Table show all")}
                </Button>
            }
        >
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keep independent horizontal scroll. */}
            <TableViewport as="section" aria-label={label} tabIndex={0}>
                <Table className="report-diagnostics-table" aria-label={label}>
                    <thead>
                        <tr>
                            {columns.map((column) => (
                                <th key={column} scope="col">
                                    {column}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <TableBody
                        columns={columns.length}
                        loading={diagnostics.isFetching && !rows.length}
                        loadingLabel={t("diagnostics.loading")}
                    >
                        {diagnostics.isError ? (
                            <tr>
                                <TableStateCell colSpan={columns.length}>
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
                            rows.map((row) =>
                                row.kind === "FAILURE" ? (
                                    <tr key={row.code}>
                                        <td>{row.code}</td>
                                        <td>{row.occurrences}</td>
                                    </tr>
                                ) : (
                                    <tr key={row.caseExecutionId}>
                                        <td>
                                            <Button
                                                tone="secondary"
                                                aria-label={t("diagnostics.viewCase", { id: row.caseExecutionId })}
                                                onClick={() => onSelectCase(row.caseExecutionId)}
                                            >
                                                {row.caseExecutionId}
                                            </Button>
                                        </td>
                                        <td>{t(`status.${row.firstOutcome}`)}</td>
                                        <td>{row.attemptCount}</td>
                                    </tr>
                                ),
                            )
                        ) : (
                            <tr>
                                <TableStateCell colSpan={columns.length}>
                                    {t(
                                        diagnostics.params.q || view.filteredCount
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
    );
}
