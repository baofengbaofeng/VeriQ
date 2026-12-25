/**
 * Parent-node candidates reuse the data-row working copy; after expansion the backend queries in pages of one
 * hundred, and incremental load/less only maintains the pages already requested.
 */
import { useId } from "react";
import type { DataRowV2 } from "@veriq/contracts";
import { PagedSearchCombobox } from "../../../components/PagedSearchCombobox";
import { tx, useAppLocale } from "../../../i18n/locale";
import type { useTemporaryTable } from "../../temporary-tables/temporary-table";

type IndexedRow = { row: DataRowV2; index: number };
type SharedRows = ReturnType<typeof useTemporaryTable<IndexedRow>>["shared"];

export function ParentNodeCombobox({
    id: suppliedId,
    "aria-describedby": describedBy,
    value,
    shared,
    disabled,
    onChange,
}: {
    id?: string;
    "aria-describedby"?: string;
    value: string | null;
    shared: SharedRows;
    disabled: boolean;
    onChange(value: string | null): void;
}) {
    const generatedId = useId();
    useAppLocale();
    const ready = shared.ready;
    const available = !!ready && ready.lifetime === shared.lifetime && ready.source === shared.source;
    return (
        <PagedSearchCombobox
            id={suppliedId ?? generatedId}
            aria-describedby={describedBy}
            queryKey={["parent-node-options", ready?.context.id, ready?.context.revision]}
            signal={ready?.lifetime.controller.signal}
            read={({ page = 1, size = 100, q = "" }, signal) => {
                if (!ready) throw new Error("Unable to query the table.");
                return ready.lifetime.transport.query<IndexedRow>(
                    ready.context.id,
                    ready.context.revision,
                    page,
                    size,
                    q,
                    signal,
                );
            }}
            rowId={(row) => row.value.row.key}
            rowLabel={(row) => row.value.row.key}
            value={value ?? ""}
            fallbackLabel={value ?? tx("Root node")}
            emptyOption={{ label: tx("Root node"), when: "unfiltered" }}
            emptyLabel={tx("No matching rows.")}
            onChange={(key) => onChange(key || null)}
            placeholder={tx("Parent node")}
            toggleLabel={tx("Parent node")}
            loadingLabel={tx("Loading…")}
            debounceMs={300}
            enabled={available && !disabled}
            sourceError={shared.error}
            sourceLoading={!available && !shared.error}
            retrySource={shared.retry}
            disabled={disabled}
            portal
        />
    );
}
