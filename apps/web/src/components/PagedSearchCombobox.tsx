import { useCallback, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useQueries, type QueryKey } from "@tanstack/react-query";
import type { PageQuery } from "../lib/page-query";
import { ErrorState } from "./ErrorState";
import { SearchCombobox } from "./SearchCombobox";
import { useSelectedOptions } from "./collection-page";

type OptionsPage<Row> = { items: readonly Row[]; totalPages: number };
type OptionsSource<Row> = {
    queryKey: QueryKey;
    read: (params: PageQuery, signal: AbortSignal) => Promise<OptionsPage<Row>>;
    rowId: (row: Row) => string;
    signal?: AbortSignal;
    enabled?: boolean;
    pageSize?: number;
    debounceMs?: number;
    staleTime?: number;
    gcTime?: number;
};

/**
 * Request each explicitly loaded page from the server and retain its order when combining results.
 */
export function usePagedOptions<Row>({
    queryKey,
    read,
    rowId,
    signal,
    enabled = true,
    pageSize = 100,
    debounceMs = 250,
    staleTime,
    gcTime,
}: OptionsSource<Row>) {
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState({ term: "", pages: 1 });
    const term = search.trim();
    const searching = term !== query.term;
    useEffect(() => {
        if (!searching) return;
        const timer = setTimeout(() => setQuery({ term, pages: 1 }), debounceMs);
        return () => clearTimeout(timer);
    }, [searching, term, debounceMs]);
    const batches = useQueries({
        queries: Array.from({ length: query.pages }, (_, index) => {
            const params = { page: index + 1, size: pageSize, q: query.term || undefined };
            return {
                queryKey: [...queryKey, params],
                queryFn: ({ signal: request }: { signal: AbortSignal }) =>
                    read(params, signal ? AbortSignal.any([signal, request]) : request),
                enabled: enabled && !searching,
                staleTime,
                gcTime,
            };
        }),
    });
    const rows = [
        ...new Map(batches.flatMap((batch) => batch.data?.items ?? []).map((row) => [rowId(row), row])).values(),
    ];
    const totalPages = batches[0]?.data?.totalPages ?? 0;
    // Retain the existing actions until the requested page arrives, including on the last page.
    const loadingMore = enabled && !searching && query.pages > 1 && !!batches.at(-1)?.isLoading;
    const visiblePages = loadingMore ? query.pages - 1 : query.pages;
    const error = searching ? undefined : batches.find((batch) => batch.error)?.error;
    const reset = useCallback(() => {
        setSearch("");
        setQuery({ term: "", pages: 1 });
    }, []);
    return {
        rows,
        search,
        setSearch,
        term,
        searching,
        loadingMore,
        more: !error && visiblePages < totalPages,
        less: visiblePages > 1,
        loadMore: () =>
            setQuery((current) => (current.pages < totalPages ? { ...current, pages: current.pages + 1 } : current)),
        loadLess: () => setQuery((current) => ({ ...current, pages: Math.max(1, current.pages - 1) })),
        busy: enabled && (searching || batches.some((batch) => batch.isPending || batch.isFetching)),
        error,
        reset,
        retry: () => {
            for (const batch of batches) if (batch.error) void batch.refetch();
        },
    };
}

type ComboboxPresentation = Pick<
    ComponentProps<typeof SearchCombobox>,
    | "id"
    | "value"
    | "disabled"
    | "required"
    | "portal"
    | "minPopupWidth"
    | "fitPopupToContent"
    | "popupBoundary"
    | "singleLineOptions"
    | "placeholder"
    | "toggleLabel"
    | "loadingLabel"
    | "aria-describedby"
    | "aria-invalid"
    | "onFocus"
    | "selectionSummary"
    | "multiple"
>;
type PagedComboboxProps<Row> = ComboboxPresentation &
    OptionsSource<Row> &
    (
        | { rowLabel: (row: Row) => string; rowColumns?: never; columnHeaders?: never }
        | {
              rowLabel?: (row: Row) => string;
              columnHeaders: readonly string[];
              rowColumns: (row: Row) => readonly string[];
          }
    ) & {
        rowTooltip?: (row: Row) => string;
        renderColumn?: (row: Row, column: number) => ReactNode;
        onChange: (id: string, row?: Row) => void;
        readSelected?: (id: string, signal: AbortSignal) => Promise<Row | undefined>;
        isOptionDisabled?: (row: Row) => boolean;
        fallbackLabel: string;
        fallbackColumns?: readonly string[];
        fallbackTooltip?: string;
        emptyLabel: string | ((term: string) => string);
        emptyOption?: { label: string; when: "always" | "unfiltered" | "unfiltered-with-results" };
        eager?: boolean;
        sourceError?: Error | null;
        sourceLoading?: boolean;
        retrySource?: () => void;
        renderError?: (error: Error, retry: () => void) => ReactNode;
    };

/**
 * Pair server pagination with the shared keyboard, popup and selection behavior.
 */
export function PagedSearchCombobox<Row>({
    queryKey,
    read,
    rowId,
    rowLabel,
    rowColumns,
    renderColumn,
    rowTooltip,
    readSelected,
    isOptionDisabled,
    signal,
    enabled = true,
    pageSize,
    debounceMs,
    staleTime,
    gcTime,
    fallbackLabel,
    fallbackColumns,
    fallbackTooltip,
    emptyLabel,
    emptyOption,
    eager = false,
    sourceError,
    sourceLoading = false,
    retrySource,
    renderError,
    onChange,
    ...presentation
}: PagedComboboxProps<Row>) {
    const [open, setOpen] = useState(false);
    const page = usePagedOptions({
        queryKey,
        read,
        rowId,
        signal,
        enabled: enabled && (eager || open),
        pageSize,
        debounceMs,
        staleTime,
        gcTime,
    });
    const available = useSelectedOptions(
        queryKey,
        readSelected ? (presentation.multiple?.selected.map(({ id }) => id) ?? [presentation.value]) : [],
        page.rows,
        rowId,
        (id, request) =>
            readSelected?.(id, signal ? AbortSignal.any([signal, request]) : request) ?? Promise.resolve(undefined),
    );
    // A searchable input needs a plain value even when its options are split into columns.
    const labelFor = (row: Row, columns = rowColumns?.(row)) =>
        rowLabel ? rowLabel(row) : (columns ?? []).filter(Boolean).join(" ");
    const selected = available.find((row) => rowId(row) === presentation.value);
    const busy = sourceLoading || page.busy;
    const options: ComponentProps<typeof SearchCombobox>["options"] =
        !enabled || page.searching
            ? []
            : page.rows.map((row) => {
                  const columns = rowColumns?.(row);
                  return {
                      id: rowId(row),
                      label: labelFor(row, columns),
                      columns,
                      renderColumn: renderColumn && ((column) => renderColumn(row, column)),
                      tooltip: rowTooltip?.(row),
                      disabled: isOptionDisabled?.(row),
                  };
              });
    if (
        emptyOption &&
        (!busy || options.length > 0) &&
        (emptyOption.when === "always" ||
            (enabled && !page.term && !page.searching && (emptyOption.when === "unfiltered" || options.length > 0)))
    )
        options.unshift({ id: "", label: emptyOption.label });
    const error = sourceError ?? page.error;
    const retry = sourceError ? retrySource : page.retry;
    return (
        <SearchCombobox
            {...presentation}
            multiple={
                presentation.multiple && {
                    ...presentation.multiple,
                    selected: presentation.multiple.selected.map((option) => {
                        const row = available.find((candidate) => rowId(candidate) === option.id);
                        return row ? { ...option, label: labelFor(row) } : option;
                    }),
                }
            }
            onChange={(id) =>
                onChange(
                    id,
                    available.find((row) => rowId(row) === id),
                )
            }
            label={selected ? labelFor(selected) : fallbackLabel}
            selectedColumns={selected ? rowColumns?.(selected) : fallbackColumns}
            labelTooltip={selected ? rowTooltip?.(selected) : fallbackTooltip}
            options={options}
            search={page.search}
            onSearch={page.setSearch}
            onOpenChange={setOpen}
            onReset={page.reset}
            more={page.more}
            loadingMore={page.loadingMore}
            less={page.less}
            onMore={page.loadMore}
            onLess={page.loadLess}
            busy={busy}
            error={error}
            errorContent={
                error && (renderError && retry ? renderError(error, retry) : <ErrorState error={error} retry={retry} />)
            }
            emptyLabel={typeof emptyLabel === "string" ? emptyLabel : emptyLabel(page.term)}
        />
    );
}
