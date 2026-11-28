import { useMemo } from "react";
import { CollectionControls, TemporaryTableStatus, useTemporaryTable } from "@veriq/web/desktop";

/**
 * 编辑器提交本地工作副本的标识、可选状态与显示列，主进程按同一版本确定搜索命中、稳定行序与页边界。
 */
const itemId = (item: { id: string }) => item.id;
export function useWorkingChoices(items: readonly { id: string; label: string; disabled?: boolean }[], enabled = true) {
    const rows = useMemo(
        () => items.map((item) => ({ ...item, cells: [{ text: item.id }, { text: item.label }] })),
        [items],
    );
    return useTemporaryTable(rows, { kind: "MESSAGE_TABLE", rowId: itemId, enabled });
}
export function ChoiceControls({ state, label }: { state: ReturnType<typeof useWorkingChoices>; label: string }) {
    return (
        <>
            <CollectionControls
                view={{ ...state.view, filteredCount: state.view.filteredCount ?? 0 }}
                label={label}
                busy={state.busy}
            />
            <TemporaryTableStatus
                state={{ busy: state.busy, retry: state.retry, ...(state.error ? { error: state.error } : {}) }}
            />
        </>
    );
}
