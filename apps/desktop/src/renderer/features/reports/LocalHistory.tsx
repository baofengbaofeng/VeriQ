import { ConfirmDialog, Tooltip, UuidText } from "@veriq/ui";
import { useState } from "react";
import {
    tx,
    Button,
    DataTable,
    StatusTag,
    TableFilters,
    Table,
    TableActionCell,
    TableActionHeader,
    TableBody,
    TableStateCell,
    TableViewport,
    useCollectionPage,
    useTableTimestamp,
    type Page,
} from "@veriq/web/desktop";
import type { HistoryRow } from "../../../shared/bridge";
import { desktopErrorMessage, desktopStateLabel } from "../../../shared/desktop-errors";
import type { HistoryQuery } from "../../../shared/local-query";
import { readLocal } from "../../ipc/local-query";

/**
 * Pagination and filtering are delegated to the backend. Query conditions follow the window, polling happens only while
 * a local report is open, and results directly use the page and total returned by the backend.
 */
function useLocalHistory(localWorkspace: string, active: boolean, language: "zh" | "en") {
    const [historyState, setHistoryState] = useState<HistoryQuery["state"]>();
    const [uploadState, setUploadState] = useState<HistoryQuery["uploadState"]>();
    const historyPage = useCollectionPage({
        sorting: {
            table: "localHistory",
            fields: {
                state: language === "zh" ? "运行状态" : "Run state",
                uploadState: language === "zh" ? "回传状态" : "Upload state",
                createdAt: tx("Created"),
            },
        },
        queryKey: ["desktop-history", localWorkspace, historyState, uploadState],
        enabled: !!localWorkspace && active,
        refetchInterval: 2000,
        queryFn: ({ pageParam, signal }) =>
            readLocal<Page<HistoryRow>>(
                {
                    operation: "historyPage",
                    workspaceId: localWorkspace,
                    query: {
                        ...pageParam,
                        ...(historyState ? { state: historyState } : {}),
                        ...(uploadState ? { uploadState } : {}),
                    },
                },
                signal,
            ),
    });
    return { historyPage, historyState, setHistoryState, uploadState, setUploadState };
}

interface Props {
    workspace: string;
    active: boolean;
    label: string;
    cancelLabel: string;
    emptyLabel: string;
    language: "zh" | "en";
    selectRun(runId: string): void;
    cancelRun(runId: string): void;
}

/**
 * Local execution history shows the current page returned by the backend; opening details and cancelling use the same
 * run identifier, and the workbench handles feedback for asynchronous operations.
 */
export function LocalHistory({
    workspace,
    active,
    label,
    cancelLabel,
    emptyLabel,
    language,
    selectRun,
    cancelRun,
}: Props) {
    const { historyPage, historyState, setHistoryState, uploadState, setUploadState } = useLocalHistory(
        workspace,
        active,
        language,
    );
    const formatDate = useTableTimestamp();
    const zh = language === "zh";
    const connected = active && !!workspace;
    const data = connected && !historyPage.isError && historyPage.isFetchedAfterMount ? historyPage.data : undefined;
    const rows = data?.items ?? [];
    const showUploadError = rows.some((item) => item.uploadError);
    const columns = showUploadError ? 6 : 5;
    const filtered = historyState || uploadState || historyPage.params.q;
    const message = !connected
        ? zh
            ? "尚未连接本机工作区"
            : "No local workspace connected"
        : filtered
          ? zh
              ? "未找到匹配的执行记录"
              : "No matching runs"
          : emptyLabel;
    const choices = (states: string[]): [string, string][] => [
        ["", language === "zh" ? "全部" : "All"],
        ...states.map((state): [string, string] => [state, desktopStateLabel(state, language)]),
    ];
    return (
        <>
            <h2>{zh ? "本机执行与回传" : "Local runs and uploads"}</h2>
            <DataTable
                label={label}
                searchLabel={language === "zh" ? "搜索历史记录" : "Search history"}
                view={{ ...historyPage.view, rows, filteredCount: data?.total ?? 0 }}
                busy={historyPage.isFetching}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: language === "zh" ? "运行状态" : "Run state",
                                value: historyState ?? "",
                                choices: choices(["RUNNING", "FINISHED", "QUARANTINED"]),
                                onChange: (value) => setHistoryState((value || undefined) as HistoryQuery["state"]),
                            },
                            {
                                label: language === "zh" ? "回传状态" : "Upload state",
                                value: uploadState ?? "",
                                choices: choices(["PENDING", "COMPLETE"]),
                                onChange: (value) =>
                                    setUploadState((value || undefined) as HistoryQuery["uploadState"]),
                            },
                        ]}
                        onReset={() => {
                            setHistoryState(undefined);
                            setUploadState(undefined);
                            historyPage.view.setSearch("");
                        }}
                    />
                }
            >
                <TableViewport>
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col" className={showUploadError ? "vq-table-compact" : undefined}>
                                    {zh ? "执行" : "Run"}
                                </th>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Created")}
                                </th>
                                <th scope="col" className="vq-table-compact vq-table-center">
                                    {zh ? "运行状态" : "Run state"}
                                </th>
                                <th scope="col" className="vq-table-compact vq-table-center">
                                    {zh ? "回传状态" : "Upload state"}
                                </th>
                                {showUploadError && <th scope="col">{zh ? "回传错误" : "Upload error"}</th>}
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={columns} loading={historyPage.isFetching && !rows.length}>
                            {rows.map((item) => (
                                <tr key={item.id}>
                                    <td>
                                        <Tooltip content={item.id} disableHoverableContent>
                                            <Button tone="ghost" onClick={() => selectRun(item.id)}>
                                                <UuidText withTooltip={false}>{item.id}</UuidText>
                                            </Button>
                                        </Tooltip>
                                    </td>
                                    <td>
                                        <time dateTime={item.createdAt}>{formatDate(item.createdAt)}</time>
                                    </td>
                                    <td>
                                        <StatusTag
                                            tone={
                                                item.state === "QUARANTINED"
                                                    ? "danger"
                                                    : item.state === "RUNNING"
                                                      ? "accent"
                                                      : "neutral"
                                            }
                                        >
                                            {desktopStateLabel(item.state, language)}
                                        </StatusTag>
                                    </td>
                                    <td>
                                        <StatusTag
                                            tone={
                                                item.uploadError
                                                    ? "danger"
                                                    : item.uploadState === "COMPLETE"
                                                      ? "success"
                                                      : "warning"
                                            }
                                        >
                                            {desktopStateLabel(item.uploadState, language)}
                                        </StatusTag>
                                    </td>
                                    {showUploadError && (
                                        <td className="desktop-history-error">
                                            {item.uploadError && desktopErrorMessage(item.uploadError, language)}
                                        </td>
                                    )}
                                    <TableActionCell>
                                        {item.state === "RUNNING" && item.phaseAllowsCancel !== false && (
                                            <ConfirmDialog
                                                title={cancelLabel}
                                                trigger={<Button tone="danger">{cancelLabel}</Button>}
                                                cancelLabel={zh ? "继续执行" : "Keep running"}
                                                confirmLabel={zh ? "确认取消" : "Confirm cancellation"}
                                                confirmAfterClose
                                                onConfirm={() => cancelRun(item.id)}
                                            >
                                                {zh ? "确认请求取消本机执行 " : "Request cancellation of local run "}
                                                <span data-vq-identifier>{item.id}</span>
                                                {zh ? "？" : "?"}
                                            </ConfirmDialog>
                                        )}
                                    </TableActionCell>
                                </tr>
                            ))}
                            {!historyPage.isFetching && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={columns}>
                                        {connected && historyPage.error ? (
                                            <span className="desktop-history-retry">
                                                <span role="alert">
                                                    {desktopErrorMessage(historyPage.error, language)}
                                                </span>
                                                <Button
                                                    tone="secondary"
                                                    onClick={(event) => {
                                                        event.currentTarget
                                                            .closest(".vq-data-table")
                                                            ?.querySelector<HTMLInputElement>('input[type="search"]')
                                                            ?.focus();
                                                        void historyPage.refetch();
                                                    }}
                                                >
                                                    {tx("Retry")}
                                                </Button>
                                            </span>
                                        ) : (
                                            <span>{message}</span>
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </>
    );
}
