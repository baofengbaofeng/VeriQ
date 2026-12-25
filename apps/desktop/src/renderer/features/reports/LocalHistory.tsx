import { UuidText } from "@veriq/ui";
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
    type Page,
} from "@veriq/web/desktop";
import type { HistoryRow } from "../../../shared/bridge";
import { desktopErrorMessage, desktopStateLabel } from "../../../shared/desktop-errors";
import type { HistoryQuery } from "../../../shared/local-query";

const bridge = window.veriq;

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
        queryFn: ({ pageParam }) =>
            bridge.local({
                operation: "historyPage",
                workspaceId: localWorkspace,
                query: {
                    ...pageParam,
                    ...(historyState ? { state: historyState } : {}),
                    ...(uploadState ? { uploadState } : {}),
                },
            }) as Promise<Page<HistoryRow>>,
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
    const choices = (states: string[]): [string, string][] => [
        ["", language === "zh" ? "全部" : "All"],
        ...states.map((state): [string, string] => [state, desktopStateLabel(state, language)]),
    ];
    return (
        <>
            <h2>{language === "zh" ? "历史记录" : "Historical runs"}</h2>
            <DataTable
                label={label}
                searchLabel={language === "zh" ? "搜索历史记录" : "Search history"}
                view={{ ...historyPage.view, rows: historyPage.data?.items ?? [] }}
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
                    <Table>
                        <thead>
                            <tr>
                                <th>{language === "zh" ? "执行" : "Run"}</th>
                                <th>{language === "zh" ? "运行状态" : "Run state"}</th>
                                <th>{language === "zh" ? "回传状态" : "Upload state"}</th>
                                <TableActionHeader />
                            </tr>
                        </thead>
                        <TableBody columns={4} loading={historyPage.isFetching && !historyPage.data?.items.length}>
                            {historyPage.data?.items.map((item) => (
                                <tr key={item.id}>
                                    <td>
                                        <button type="button" data-vq-identifier onClick={() => selectRun(item.id)}>
                                            <UuidText>{item.id}</UuidText>
                                        </button>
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
                                        {item.uploadError && (
                                            <strong>{desktopErrorMessage(item.uploadError, language)}</strong>
                                        )}
                                    </td>
                                    <TableActionCell>
                                        {item.state === "RUNNING" && item.phaseAllowsCancel !== false && (
                                            <Button tone="danger" onClick={() => cancelRun(item.id)}>
                                                {cancelLabel}
                                            </Button>
                                        )}
                                    </TableActionCell>
                                </tr>
                            ))}
                            {!historyPage.isFetching && !historyPage.data?.items.length && (
                                <tr>
                                    <TableStateCell colSpan={4}>
                                        <span>
                                            {!workspace
                                                ? language === "zh"
                                                    ? "尚未连接本机工作区"
                                                    : "No local workspace connected"
                                                : historyPage.error
                                                  ? desktopErrorMessage(historyPage.error, language)
                                                  : emptyLabel}
                                        </span>
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            {historyPage.error && !!historyPage.data?.items.length && (
                <p role="alert">{desktopErrorMessage(historyPage.error, language)}</p>
            )}
        </>
    );
}
