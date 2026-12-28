/**
 * The query key includes the workspace, search conditions, and page number; entering a new page reads only that page,
 * while returning to an existing page can use the cache under the same conditions.
 */
import { useTableSort, type SortSpec } from "./table-sort";
import { useState } from "react";
import { hashKey, useQuery, useQueries, type QueryKey, type UseQueryOptions } from "@tanstack/react-query";
import { TablePagination, TableSearch, type TableDataView } from "./table-view";
import { defaultTablePageSize, type PageQuery } from "../lib/page-query";

type Metadata = { page: number; size: number; total: number; totalPages: number };
type Options<Result extends Metadata> = {
    sorting?: SortSpec;
    authorizeExport?: (signal: AbortSignal) => Promise<boolean>;
    queryKey: QueryKey;
    queryFn: (args: { pageParam: PageQuery; signal: AbortSignal; unpaged: boolean }) => Promise<Result>;
    unpaged?: boolean;
    initial?: { page: number; pageSize: number; search: string };
    search?: string;
    enabled?: boolean;
    subscribed?: boolean;
    gcTime?: number;
    placeholderData?: UseQueryOptions<Result>["placeholderData"];
    refetchOnMount?: UseQueryOptions<Result>["refetchOnMount"];
    refetchOnWindowFocus?: UseQueryOptions<Result>["refetchOnWindowFocus"];
    refetchOnReconnect?: UseQueryOptions<Result>["refetchOnReconnect"];
    refetchInterval?: UseQueryOptions<Result>["refetchInterval"];
};

/**
 * After searching or changing the page size, read from the first page; an out-of-range page keeps the actual hit total
 * returned by the server so the user can jump directly back to a valid page.
 */
export function useCollectionPage<Result extends Metadata>({
    queryKey,
    queryFn,
    authorizeExport,
    initial,
    search,
    sorting,
    unpaged = false,
    ...options
}: Options<Result>) {
    const sort = useTableSort(sorting);
    const scope = hashKey([queryKey, search, sorting?.table, sort.value]);
    const [state, setState] = useState({
        scope,
        page: initial?.page ?? 1,
        size: initial?.pageSize ?? defaultTablePageSize,
        q: initial?.search ?? "",
    });
    if (scope !== state.scope) setState({ ...state, scope, page: 1 });
    const page = scope === state.scope ? state.page : 1;
    const params = {
        ...(sort.value && { sort: sort.value }),
        page,
        size: state.size,
        q: (search ?? state.q).trim() || undefined,
    };
    const query = useQuery<Result>({
        ...options,
        queryKey: [...queryKey, unpaged ? { q: params.q, sort: params.sort, unpaged } : params],
        queryFn: ({ signal }) => queryFn({ pageParam: params, signal, unpaged }),
    });
    // Exports re-read the same authorized query without replacing the displayed page or populating its cache.
    const view = {
        unpaged,
        readFailed: query.isError,
        exportSource:
            options.enabled === false
                ? undefined
                : {
                      key: hashKey([scope, params.q]),
                      authorize: authorizeExport,
                      read: (page: number, size: number, signal: AbortSignal) =>
                          queryFn({ pageParam: { ...params, page, size }, signal, unpaged: false }),
                  },
        sort: sorting && sort,
        page,
        pageCount: Math.max(1, query.data?.totalPages ?? state.page),
        search: search ?? state.q,
        pageSize: state.size,
        filteredCount: query.data?.total ?? 0,
        setSearch: (q: string) => setState((s) => ({ ...s, q, page: 1 })),
        setPageSize: (size: number) => setState((s) => ({ ...s, size, page: 1 })),
        setPage: (page: number) => setState((s) => ({ ...s, page: Math.max(1, page) })),
    };
    return { ...query, params, view };
}

/**
 * Selectors and conversation history share the same pagination controls; the search box submits the retrieval
 * conditions, and page buttons request only the authorized records of the selected page.
 */
export type CollectionView = Omit<TableDataView<unknown>, "rows">;
export function CollectionControls({
    view,
    label,
    busy = false,
}: {
    view: Omit<TableDataView<unknown>, "rows">;
    label: string;
    busy?: boolean;
}) {
    return (
        <div>
            <TableSearch label={label} value={view.search} onChange={view.setSearch} maxLength={254} />
            <TablePagination view={view} label={label} busy={busy} />
        </div>
    );
}

/**
 * Single- and multi-select forms keep already-selected items outside the current page and fetch only the missing exact
 * identifiers, avoiding a page-by-page search just to display one value.
 */
export function useSelectedOptions<Row>(
    key: QueryKey,
    ids: readonly string[],
    rows: readonly Row[],
    idFor: (row: Row) => string,
    read: (id: string, signal: AbortSignal) => Promise<Row | undefined>,
) {
    const missing = [...new Set(ids)].filter((id) => id && !rows.some((row) => idFor(row) === id));
    const details = useQueries({
        queries: missing.map((id) => ({
            queryKey: [...key, "selected", id],
            queryFn: async ({ signal }: { signal: AbortSignal }) => (await read(id, signal)) ?? null,
            retry: false,
        })),
    });
    return [...rows, ...details.flatMap((result) => (result.isSuccess && result.data ? [result.data] : []))];
}
