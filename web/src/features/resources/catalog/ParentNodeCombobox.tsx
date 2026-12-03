/**
 * Parent-node candidates reuse the data-row working copy; after expansion the backend queries in pages of one
 * hundred, and incremental load/less only maintains the pages already requested.
 */
import { useEffect, useId, useState } from "react";
import type { DataRowV2 } from "@veriq/contracts";
import { SearchCombobox } from "../../../components/SearchCombobox";
import { tx } from "../../../i18n/locale";
import type { TemporaryPage, useTemporaryTable } from "../../temporary-tables/temporary-table";

type IndexedRow = { row: DataRowV2; index: number };
type SharedRows = ReturnType<typeof useTemporaryTable<IndexedRow>>["shared"];

export function ParentNodeCombobox({
    id: suppliedId,
    value,
    shared,
    disabled,
    onChange,
}: {
    id?: string;
    value: string | null;
    shared: SharedRows;
    disabled: boolean;
    onChange(value: string | null): void;
}) {
    const generatedId = useId();
    const id = suppliedId ?? generatedId;
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState({ term: "", pages: 1 });
    const searching = search.trim() !== query.term;
    useEffect(() => {
        if (!searching) return;
        const timer = window.setTimeout(() => setQuery({ term: search.trim(), pages: 1 }), 300);
        return () => window.clearTimeout(timer);
    }, [search, searching]);
    const ready = shared.ready;
    const available = ready?.lifetime === shared.lifetime && ready?.source === shared.source;
    const key = JSON.stringify([ready?.context.id, ready?.context.revision, query.term]);
    const [result, setResult] = useState<{ key: string; pages: Record<number, TemporaryPage<IndexedRow>> }>();
    const [failure, setFailure] = useState<Error>();
    const [fetching, setFetching] = useState(false);
    useEffect(() => {
        setFetching(false);
        setFailure(undefined);
        if (!open || disabled || !available || !ready || searching) return;
        if (result?.key === key && result.pages[query.pages]) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, ready.lifetime.controller.signal]);
        setFetching(true);
        void ready.lifetime.transport
            .query<IndexedRow>(ready.context.id, ready.context.revision, query.pages, 100, query.term, signal)
            .then((data) => {
                if (signal.aborted) return;
                setResult((current) => ({
                    key,
                    pages: { ...(current?.key === key ? current.pages : {}), [query.pages]: data },
                }));
            })
            .catch((error: unknown) => {
                if (!signal.aborted)
                    setFailure(error instanceof Error ? error : new Error("Unable to query the table."));
            })
            .finally(() => {
                if (!signal.aborted) setFetching(false);
            });
        return () => controller.abort();
    }, [open, disabled, available, ready, searching, key, query.pages, query.term, result]);
    const pages = result?.key === key ? result.pages : undefined;
    const rows = [
        ...new Map(
            Array.from({ length: query.pages }, (_, index) => pages?.[index + 1]?.items ?? [])
                .flat()
                .map((item) => [item.id, item.value]),
        ).values(),
    ];
    const error = shared.error ?? failure;
    const busy = !error && (!available || searching || fetching || !pages?.[query.pages]);
    return (
        <SearchCombobox
            id={id}
            value={value ?? ""}
            label={value ?? tx("Root node")}
            options={
                !available || searching
                    ? []
                    : [
                          ...(!search.trim() ? [{ id: "", label: tx("Root node") }] : []),
                          ...rows.map(({ row }) => ({ id: row.key, label: row.key })),
                      ]
            }
            search={search}
            onSearch={setSearch}
            onOpenChange={setOpen}
            onReset={() => {
                setSearch("");
                setQuery({ term: "", pages: 1 });
            }}
            onChange={(key) => onChange(key || null)}
            more={query.pages < (pages?.[1]?.totalPages ?? 0)}
            less={query.pages > 1}
            onMore={() => setQuery((current) => ({ ...current, pages: current.pages + 1 }))}
            onLess={() => setQuery((current) => ({ ...current, pages: current.pages - 1 }))}
            busy={busy}
            error={error}
            errorContent={
                error && (
                    <div className="vq-workspace-combobox-status" role="alert">
                        <p>{error.message}</p>
                        <button
                            type="button"
                            onClick={() => {
                                if (shared.error) shared.retry();
                                else
                                    setResult((current) => ({
                                        key,
                                        pages: current?.key === key ? { ...current.pages } : {},
                                    }));
                            }}
                        >
                            {tx("Retry")}
                        </button>
                    </div>
                )
            }
            placeholder={tx("Parent node")}
            toggleLabel={tx("Parent node")}
            loadingLabel={tx("Loading…")}
            emptyLabel={tx("No matching rows.")}
            disabled={disabled}
            portal
        />
    );
}
