import type { PlatformComponents } from "@veriq/contracts";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { Button } from "../../components/Button";
import { ErrorState } from "../../components/ErrorState";
import { useCollectionPage } from "../../components/collection-page";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { tx, useAppLocale } from "../../i18n/locale";
import { pageQueryString } from "../../lib/page-query";
import { request } from "../../transport/api";
import { useRequestLifetime } from "../../transport/request-lifetime";

type Page = PlatformComponents["schemas"]["SystemLogPageEnvelope"]["data"];
type Collection = PlatformComponents["schemas"]["SystemLogCollectionEnvelope"]["data"];
type Scope = { workspaceId: string; runId: string; signal?: AbortSignal; canCollect: boolean };

export function ReportSystemLogs(props: Scope) {
    useAppLocale();
    const { hash } = useLocation();
    const linked = hash === "#system-logs";
    const [opened, setOpened] = useState(linked);
    const summary = useRef<HTMLElement>(null);
    useEffect(() => {
        if (!linked) return;
        setOpened(true);
        summary.current?.focus();
    }, [linked]);
    return (
        <details id="system-logs" open={opened} onToggle={(event) => setOpened(event.currentTarget.open)}>
            <summary ref={summary}>{tx("System logs")}</summary>
            {opened && <SystemLogTable {...props} />}
        </details>
    );
}

function SystemLogTable({ workspaceId, runId, signal, canCollect }: Scope) {
    const { language } = useAppLocale();
    const action = useAction();
    const scope = useRequestLifetime(signal)?.signal;
    const path = `/workspaces/${encodeURIComponent(workspaceId)}/runs/${encodeURIComponent(runId)}/system-logs`;
    const logs = useCollectionPage<Page>({
        queryKey: ["workspace", workspaceId, "system-logs", runId],
        enabled: !!scope,
        gcTime: 0,
        queryFn: ({ pageParam, signal: current }) =>
            request<Page>(
                path + pageQueryString(pageParam),
                "GET",
                undefined,
                scope ? AbortSignal.any([scope, current]) : current,
            ),
    });
    const rows = logs.isSuccess ? logs.data.items : [];
    const view = { ...logs.view, rows, filteredCount: logs.isError ? 0 : logs.view.filteredCount };
    const title = tx("System logs");
    const date = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
    const collect = (trigger: HTMLElement) => {
        if (!canCollect || action.busy || !scope) return;
        void action.submit(
            async (complete) => {
                const { matched, saved, failedSources } = await request<Collection>(
                    `${path}/collect`,
                    "POST",
                    {},
                    scope,
                );
                void logs.refetch();
                complete(
                    failedSources
                        ? tx("Matched {{matched}} logs and saved {{saved}}. {{count}} sources failed.", {
                              matched,
                              saved,
                              count: failedSources,
                          })
                        : tx("Matched {{matched}} logs and saved {{saved}}.", { matched, saved }),
                );
            },
            { signal: scope, waitingFrom: trigger, dismissible: false },
        );
    };
    return (
        <section aria-label={title}>
            <DataTable
                label={title}
                view={view}
                searchLabel={tx("Search system logs")}
                busy={logs.isFetching}
                actions={
                    canCollect && (
                        <Button disabled={!scope || action.busy} onClick={(event) => collect(event.currentTarget)}>
                            {tx("Collect system logs")}
                        </Button>
                    )
                }
                beforeDownload={
                    <Button tone="secondary" onClick={() => view.setSearch("")}>
                        {tx("Table show all")}
                    </Button>
                }
            >
                {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the table can scroll horizontally. */}
                <TableViewport as="section" aria-label={tx("System log table")} tabIndex={0}>
                    <Table aria-label={title}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Time (UTC)")}</th>
                                <th scope="col">{tx("System log level")}</th>
                                <th scope="col">{tx("System log service")}</th>
                                <th scope="col">{tx("Log source")}</th>
                                <th scope="col">{tx("System log message")}</th>
                            </tr>
                        </thead>
                        <TableBody columns={5} loading={!scope || (logs.isFetching && !rows.length)}>
                            {!rows.length && (
                                <tr>
                                    <TableStateCell colSpan={5}>
                                        {logs.error ? (
                                            <ErrorState error={logs.error} retry={() => void logs.refetch()} />
                                        ) : (
                                            tx(
                                                logs.params.q || view.filteredCount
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
                                        <time dateTime={row.eventAt}>{date.format(new Date(row.eventAt))}</time>
                                    </td>
                                    <td>{row.level}</td>
                                    <td>{row.service}</td>
                                    <td>{row.sourceName ?? "—"}</td>
                                    <td className="vq-system-log-message">{row.message}</td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </section>
    );
}
