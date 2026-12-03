/**
 * 查询键包含空间、搜索条件与页码，进入新页只读取该页，返回已有页面时可使用同条件下的缓存。
 */
import { useState } from "react";
import { hashKey, useQuery, useQueries, type QueryKey, type UseQueryOptions } from "@tanstack/react-query";
import { TablePagination, TableSearch, type TableDataView } from "./table-view";
import type { PageQuery } from "../lib/page-query";

type Metadata = { page: number; size: number; total: number; totalPages: number };
type Options<Result extends Metadata> = {
    queryKey: QueryKey;
    queryFn: (args: { pageParam: PageQuery; signal: AbortSignal }) => Promise<Result>;
    initial?: { page: number; pageSize: number; search: string };
    search?: string;
    enabled?: boolean;
    subscribed?: boolean;
    gcTime?: number;
    refetchOnMount?: UseQueryOptions<Result>["refetchOnMount"];
    refetchOnWindowFocus?: UseQueryOptions<Result>["refetchOnWindowFocus"];
    refetchOnReconnect?: UseQueryOptions<Result>["refetchOnReconnect"];
    refetchInterval?: UseQueryOptions<Result>["refetchInterval"];
};

/**
 * 搜索或更改每页数量后从第一页读取，越界页保留服务端返回的实际命中总数，供用户直接跳回有效页。
 */
export function useCollectionPage<Result extends Metadata>({
    queryKey,
    queryFn,
    initial,
    search,
    ...options
}: Options<Result>) {
    const scope = hashKey([queryKey, search]);
    const [state, setState] = useState({
        scope,
        page: initial?.page ?? 1,
        size: initial?.pageSize ?? 25,
        q: initial?.search ?? "",
    });
    if (scope !== state.scope) setState({ ...state, scope, page: 1 });
    const page = scope === state.scope ? state.page : 1;
    const params = { page, size: state.size, q: (search ?? state.q).trim() || undefined };
    const query = useQuery<Result>({
        ...options,
        queryKey: [...queryKey, params],
        queryFn: ({ signal }) => queryFn({ pageParam: params, signal }),
    });
    const view = {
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
 * 选择器和对话历史共用相同的分页控件，搜索框提交检索条件，页码按钮仅请求所选页的授权记录。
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
 * 单选和多选表单保留当前页之外的已选项，只补读缺少的确切标识，避免为回显一个值而逐页查找。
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
