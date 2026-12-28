import { useState } from "react";
import {
    Button,
    DataTable,
    StatusTag,
    Table,
    TableBody,
    TableStateCell,
    TableViewport,
    tx,
    useAppLocale,
    useCollectionPage,
    useTableTimestamp,
    type Page,
} from "@veriq/web/desktop";
import type { PlatformComponents } from "@veriq/contracts";
import { desktopErrorMessage } from "../../../shared/desktop-errors";
import { readLocal } from "../../ipc/local-query";

type Entry = PlatformComponents["schemas"]["DesktopAuditEvent"] & { delivery: "pending" | "delivered" };
const labels = { success: "Succeeded", failure: "Failed", denied: "Denied", aborted: "Aborted" } as const;
const tones = { success: "success", failure: "danger", denied: "warning", aborted: "neutral" } as const;

function operationText(action: Entry["action"]) {
    const key = "Audit action " + action;
    const name = tx(key);
    return (
        <>
            {name !== key && name !== action && `${name} · `}
            <code data-vq-identifier>{action}</code>
        </>
    );
}

/**
 * The local audit list is isolated by the current platform and signed-in account, and the query is mounted only after
 * expansion, requesting the current page from the Tauri host.
 */
export function LocalOperationAudit({ identity, signal }: { identity: string; signal: AbortSignal }) {
    useAppLocale();
    const [open, setOpen] = useState(false);
    return (
        <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
            <summary>{tx("Local operation audit")}</summary>
            {open && <LocalAuditTable identity={identity} signal={signal} />}
        </details>
    );
}

function LocalAuditTable({ identity, signal }: { identity: string; signal: AbortSignal }) {
    const { language } = useAppLocale();
    const page = useCollectionPage({
        sorting: {
            table: "localAudit",
            fields: { createdAt: tx("Audit time"), outcome: tx("Outcome"), delivered: tx("Delivery") },
        },
        queryKey: ["desktop-operation-audit", identity],
        queryFn: ({ pageParam, signal: requestSignal }) =>
            readLocal<Page<Entry>>(
                { operation: "operationAuditPage", query: pageParam },
                AbortSignal.any([signal, requestSignal]),
            ),
        refetchOnMount: "always",
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
    });
    const data = page.isFetchedAfterMount && !page.error ? page.data : undefined;
    const rows = data?.items ?? [];
    const label = tx("Local operation audit");
    const timestamp = useTableTimestamp();
    return (
        <DataTable
            label={label}
            searchLabel={language === "zh" ? "搜索操作代码" : "Search operation codes"}
            view={{ ...page.view, rows, filteredCount: data?.total ?? 0 }}
            busy={page.isFetching}
            actions={
                <Button tone="secondary" type="button" disabled={page.isFetching} onClick={() => void page.refetch()}>
                    {tx("Refresh")}
                </Button>
            }
        >
            <TableViewport>
                <Table aria-label={label}>
                    <thead>
                        <tr>
                            <th scope="col" className="vq-table-compact">
                                {tx("Audit time")}
                            </th>
                            <th scope="col">{tx("Audit operation")}</th>
                            <th scope="col" className="vq-table-compact vq-table-center">
                                {tx("Outcome")}
                            </th>
                            <th scope="col" className="vq-table-compact vq-table-center">
                                {tx("Delivery")}
                            </th>
                        </tr>
                    </thead>
                    <TableBody
                        columns={4}
                        loading={page.isFetching && !rows.length}
                        loadingLabel={tx("Loading VeriQ…")}
                    >
                        {rows.map((entry) => (
                            <tr key={entry.id}>
                                <td>
                                    <time dateTime={entry.occurredAt}>{timestamp(entry.occurredAt)}</time>
                                </td>
                                <td>{operationText(entry.action)}</td>
                                <td>
                                    <StatusTag tone={tones[entry.outcome]}>{tx(labels[entry.outcome])}</StatusTag>
                                </td>
                                <td>
                                    <StatusTag tone={entry.delivery === "delivered" ? "success" : "warning"}>
                                        {tx(entry.delivery === "delivered" ? "Delivered" : "Pending delivery")}
                                    </StatusTag>
                                </td>
                            </tr>
                        ))}
                        {rows.length === 0 && (
                            <tr>
                                <TableStateCell colSpan={4}>
                                    {page.error ? (
                                        <span role="alert">{desktopErrorMessage(page.error, language)}</span>
                                    ) : (
                                        tx("No data")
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
