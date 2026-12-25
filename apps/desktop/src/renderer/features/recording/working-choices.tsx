import { useMemo } from "react";
import { CollectionControls, TemporaryTableStatus, useTemporaryTable } from "@veriq/web/desktop";

/**
 * The editor submits identifiers, selectable state, and display columns of the local working copy, and the Tauri host
 * determines search hits, stable row order, and page boundaries under the same version.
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
            {(state.view.pageCount > 1 || state.view.search) && (
                <CollectionControls
                    view={{ ...state.view, filteredCount: state.view.filteredCount ?? 0 }}
                    label={label}
                    busy={state.busy}
                />
            )}
            <TemporaryTableStatus
                state={{ busy: state.busy, retry: state.retry, ...(state.error ? { error: state.error } : {}) }}
            />
        </>
    );
}
