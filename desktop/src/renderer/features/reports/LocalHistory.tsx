import { useState } from "react";
import { DataTable, useCollectionPage, type Page } from "@veriq/web/desktop";
import type { HistoryRow } from "../../../shared/bridge";
import { desktopErrorMessage, desktopStateLabel } from "../../../shared/desktop-errors";
import type { HistoryQuery } from "../../../shared/local-query";

const bridge = window.veriq;

/**
 * 分页和筛选交给后台。查询条件跟随窗口，只有打开本机报告时才轮询，结果直接使用后台返回的页和总数。
 */
export function useLocalHistory(localWorkspace: string, active: boolean) {
    const [historyState, setHistoryState] = useState<HistoryQuery["state"]>();
    const [uploadState, setUploadState] = useState<HistoryQuery["uploadState"]>();
    const historyPage = useCollectionPage({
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
    history: ReturnType<typeof useLocalHistory>;
    label: string;
    cancelLabel: string;
    emptyLabel: string;
    language: "zh" | "en";
    selectRun(runId: string): void;
    cancelRun(runId: string): void;
}

/**
 * 本地执行历史展示后台返回的当前页，打开详情和取消使用同一个运行编号，并由工作台处理异步操作的反馈。
 */
export function LocalHistory({ history, label, cancelLabel, emptyLabel, language, selectRun, cancelRun }: Props) {
    const { historyPage, historyState, setHistoryState, uploadState, setUploadState } = history;
    return (
        <>
            <h2>历史记录 / Historical runs</h2>
            <DataTable
                label={label}
                searchLabel={language === "zh" ? "搜索历史记录" : "Search history"}
                view={{ ...historyPage.view, rows: historyPage.data?.items ?? [] }}
                busy={historyPage.isFetching}
                beforeDownload={
                    <details>
                        <summary>{language === "zh" ? "筛选" : "Filter"}</summary>
                        <label>
                            {language === "zh" ? "运行状态" : "Run state"}
                            <select
                                value={historyState ?? ""}
                                onChange={(e) =>
                                    setHistoryState((e.target.value as HistoryQuery["state"]) || undefined)
                                }
                            >
                                <option value="">{language === "zh" ? "全部" : "All"}</option>
                                {(["RUNNING", "FINISHED", "QUARANTINED"] as const).map((value) => (
                                    <option key={value} value={value}>
                                        {desktopStateLabel(value)}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <label>
                            {language === "zh" ? "回传状态" : "Upload state"}
                            <select
                                value={uploadState ?? ""}
                                onChange={(e) =>
                                    setUploadState((e.target.value as HistoryQuery["uploadState"]) || undefined)
                                }
                            >
                                <option value="">{language === "zh" ? "全部" : "All"}</option>
                                {(["PENDING", "COMPLETE"] as const).map((value) => (
                                    <option key={value} value={value}>
                                        {desktopStateLabel(value)}
                                    </option>
                                ))}
                            </select>
                        </label>
                    </details>
                }
            >
                <table>
                    <thead>
                        <tr>
                            <th>Run</th>
                            <th>{language === "zh" ? "运行状态" : "Run state"}</th>
                            <th>{language === "zh" ? "回传状态" : "Upload state"}</th>
                            <th>{language === "zh" ? "操作" : "Actions"}</th>
                        </tr>
                    </thead>
                    <tbody>
                        {historyPage.data?.items.map((item) => (
                            <tr key={item.id}>
                                <td>
                                    <button type="button" onClick={() => selectRun(item.id)}>
                                        {item.id}
                                    </button>
                                </td>
                                <td>{desktopStateLabel(item.state)}</td>
                                <td>
                                    {desktopStateLabel(item.uploadState)}
                                    {item.uploadError && (
                                        <strong>{desktopErrorMessage(item.uploadError, language)}</strong>
                                    )}
                                </td>
                                <td>
                                    {item.state === "RUNNING" && (
                                        <button type="button" onClick={() => cancelRun(item.id)}>
                                            {cancelLabel}
                                        </button>
                                    )}
                                </td>
                            </tr>
                        ))}
                        {historyPage.data && !historyPage.data.items.length && (
                            <tr>
                                <td className="vq-table-empty" colSpan={4}>
                                    {emptyLabel}
                                </td>
                            </tr>
                        )}
                    </tbody>
                </table>
            </DataTable>
            {historyPage.error && <p role="alert">{historyPage.error.message}</p>}
        </>
    );
}
