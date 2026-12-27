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
/**
 * Keeps the filtered page accessible while a temporary table is rebuilt. Retry returns
 * focus to the current tool tab because the recovery action disappears on success.
 */
export function ChoiceControls({ state, label }: { state: ReturnType<typeof useWorkingChoices>; label: string }) {
    const retry = () => {
        const panel = document.activeElement?.closest(".recording-toolbox");
        panel?.querySelector<HTMLButtonElement>('.recording-tabs [aria-current="page"]')?.focus();
        state.retry();
    };
    return (
        <>
            {(state.view.pageCount > 1 || state.view.search) && (
                <CollectionControls
                    view={{ ...state.view, filteredCount: state.view.filteredCount ?? 0 }}
                    label={label}
                    busy={state.busy}
                />
            )}
            <TemporaryTableStatus state={{ busy: state.busy, retry, ...(state.error ? { error: state.error } : {}) }} />
        </>
    );
}
