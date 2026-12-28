import { useTableTimestamp } from "../../i18n/display-time-zone";
import type { PlatformComponents } from "@veriq/contracts";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { Button } from "../../components/Button";
import { ErrorState } from "../../components/ErrorState";
import { TableFilters } from "../../components/TableFilters";
import { Tooltip } from "../../components/Tooltip";
import { useCollectionPage } from "../../components/collection-page";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { request } from "../../transport/api";
import { useRequestLifetime } from "../../transport/request-lifetime";

type Page = PlatformComponents["schemas"]["SystemLogPageEnvelope"]["data"];
type Collection = PlatformComponents["schemas"]["SystemLogCollectionEnvelope"]["data"];
type Scope = {
    workspaceId: string;
    runId: string;
    signal?: AbortSignal;
    allowTableExport: boolean;
    canCollect: boolean;
    active: boolean;
    onConfiguredChange: (visible: boolean, focused: boolean) => void;
};

export function ReportSystemLogs({
    workspaceId,
    runId,
    signal,
    allowTableExport,
    canCollect,
    active,
    onConfiguredChange,
}: Scope) {
    const { hash } = useLocation();
    const section = useRef<HTMLElement>(null);
    useAppLocale();
    const action = useAction();
    const scope = useRequestLifetime(signal)?.signal;
    const path = `/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}/system-logs`;
    const [levels, setLevels] = useState<string[]>([]);
    const [availableLevels, setAvailableLevels] = useState<string[]>([]);
    const logs = useCollectionPage<Page>({
        sorting: {
            table: "logs",
            fields: { level: tx("System log level"), eventAt: tx("Audit time"), createdAt: tx("Created") },
        },
        queryKey: ["workspace", workspaceId, "system-logs", runId, levels],
        enabled: !!scope,
        gcTime: 0,
        queryFn: ({ pageParam, signal: current }) => {
            const params = new URLSearchParams(pageQueryString(pageParam));
            for (const level of levels) params.append("levels", level);
            return request<Page>(
                `${path}?${params}`,
                "GET",
                undefined,
                scope ? AbortSignal.any([scope, current]) : current,
            );
        },
    });
    // Once visible, keep the tab and search field mounted across retries and page changes.
    const [hasLogPanel, setHasLogPanel] = useState(false);
    const visible = logs.isSuccess ? logs.data.sourceConfigured : logs.isError || hasLogPanel;
    useEffect(() => {
        if (logs.data?.availableLevels) setAvailableLevels(logs.data.availableLevels);
    }, [logs.data]);
    useLayoutEffect(() => {
        if (visible === hasLogPanel) return;
        onConfiguredChange(visible, !!section.current?.contains(document.activeElement));
        setHasLogPanel(visible);
    }, [visible, hasLogPanel, onConfiguredChange]);
    useEffect(() => {
        if (active && hasLogPanel && hash === "#system-logs") section.current?.scrollIntoView({ block: "start" });
    }, [active, hasLogPanel, hash]);
    const rows = logs.isSuccess && visible ? logs.data.items : [];
    const view = { ...logs.view, rows };
    const title = tx("System logs");
    const timestamp = useTableTimestamp();
    if (!hasLogPanel || !scope) return null;
    const collect = (trigger: HTMLElement) => {
        if (!canCollect || action.busy || scope.aborted) return;
        void action.submit(
            async (complete) => {
                const { matched, saved, failedSources } = await request<Collection>(
                    `${path}/collect`,
                    "POST",
                    {},
                    scope,
                );
                void logs.refetch();
                const message =
                    failedSources === 1
                        ? "Matched {{matched}} logs and saved {{saved}}. 1 source failed."
                        : failedSources
                          ? "Matched {{matched}} logs and saved {{saved}}. {{count}} sources failed."
                          : "Matched {{matched}} logs and saved {{saved}}.";
                complete(tx(message, { matched, saved, count: failedSources }));
            },
            { signal: scope, waitingFrom: trigger, dismissible: false },
        );
    };
    return (
        <section ref={section} id="system-logs" aria-label={title}>
            <DataTable
                label={title}
                view={view}
                searchLabel={tx("Search system logs")}
                busy={logs.isFetching}
                exportAllowed={allowTableExport && logs.isSuccess && active && !!scope && !scope.aborted}
                exportColumns={[
                    { label: tx("Audit time"), value: (row) => timestamp(row.eventAt) },
                    { label: tx("System log level"), value: (row) => row.level },
                    { label: tx("System log service"), value: (row) => row.service },
                    { label: tx("Log source"), value: (row) => row.sourceName },
                    { label: tx("System log message"), value: (row) => row.message },
                ]}
                actions={
                    canCollect &&
                    logs.isSuccess && (
                        <Button
                            tone="primary"
                            size="regular"
                            disabled={action.busy}
                            onClick={(event) => collect(event.currentTarget)}
                        >
                            {tx("Recollect system logs")}
                        </Button>
                    )
                }
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: tx("System log level"),
                                multiple: true,
                                value: levels,
                                choices: [...new Set([...availableLevels, ...levels])].map((level) => [level, level]),
                                onChange: (values) => {
                                    setLevels(values);
                                    view.setPage(1);
                                },
                            },
                        ]}
                        onReset={() => {
                            setLevels([]);
                            view.setSearch("");
                        }}
                    />
                }
            >
                <TableViewport as="section" aria-label={tx("System log table")} tabIndex={0}>
                    <Table aria-label={title}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Audit time")}
                                </th>
                                <th scope="col" className="vq-table-compact">
                                    {tx("System log level")}
                                </th>
                                <th scope="col">{tx("System log service")}</th>
                                <th scope="col">{tx("Log source")}</th>
                                <th scope="col">{tx("System log message")}</th>
                            </tr>
                        </thead>
                        <TableBody columns={5} loading={logs.isFetching && !rows.length}>
                            {!rows.length && (
                                <tr>
                                    <TableStateCell colSpan={5}>
                                        {logs.error ? (
                                            <ErrorState error={logs.error} retry={() => void logs.refetch()} />
                                        ) : (
                                            tx(
                                                logs.params.q || levels.length || view.filteredCount
                                                    ? "No matching system logs."
                                                    : "No system logs.",
                                            )
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.id}>
                                    <td>
                                        <time dateTime={row.eventAt}>{timestamp(row.eventAt)}</time>
                                    </td>
                                    <td>{row.level}</td>
                                    <td>{row.service}</td>
                                    <td>{row.sourceName}</td>
                                    <td className="vq-table-summary vq-system-log-summary">
                                        <Tooltip
                                            focusable
                                            side="bottom"
                                            content={<span className="vq-system-log-tooltip">{row.message}</span>}
                                        >
                                            <span className="vq-system-log-message">{row.message}</span>
                                        </Tooltip>
                                    </td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </section>
    );
}
