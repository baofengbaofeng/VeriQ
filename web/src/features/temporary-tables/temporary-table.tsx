/**
 * 临时表格先同步用户工作副本，再由可信后端查询当前页；前端只保留输入状态和后端选中的记录。
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { request, requestSerialized } from "../../transport/api";
import { boundedTables } from "./temporary-table-leases";
import { latestTask } from "../../lib/latest-task";
import type { CollectionQuery } from "../../lib/page-query";
import type { DatasetV2, DataFieldV2, DataRowV2 } from "@veriq/contracts";
import { Button } from "../../components/Button";
import { tx } from "../../i18n/locale";
import { useWorkspace } from "../workspaces/WorkspaceContext";

export type TemporaryTableKind =
    | "V1_UNDECLARED_FIELDS"
    | "FORM_ROWS"
    | "DATASET_FIELDS"
    | "DATASET_ROWS"
    | "IMPORT_MAPPING"
    | "MESSAGE_TABLE"
    | "EDITOR_CHOICES";
export type EditorChoiceField = NonNullable<
    CollectionQuery<"/api/v1/workspaces/{workspaceId}/table-queries/{queryId}">["choiceField"]
>;
export type EditorChoiceFilter = { choiceField: EditorChoiceField; stepIndex?: number; exactChoice?: string };
export type TemporaryRow<Row> = { id: string; value: Row };
/**
 * 传输可以使用已持有的完整 JSON 行快照，宿主在应用替换前仍需校验实际内容、范围、修订和容量预算。
 */
export type TemporaryTableRows = TemporaryRow<unknown>[] | string;
export type DatasetDraftSource = { resourceId: string; revision: number };
export type TemporaryContext = { id: string; revision: number; expiresAt: string };
export type TemporaryPage<Row> = {
    items: TemporaryRow<Row>[];
    page: number;
    size: number;
    total: number;
    totalPages: number;
    revision: number;
};

/**
 * Web 默认通过服务端查询；桌面本地视图注入主进程适配器，同一界面不会以 renderer 本地筛选作为后备。
 */
export interface TemporaryTableTransport {
    readonly acceptsRowSnapshot?: true;
    preflight(
        dataset: Pick<DatasetV2, "schemaVersion" | "shape" | "fields"> & {
            source: { kind: "STATIC"; rows: DataRowV2[] };
        },
        columns: { header: string; field: string; type: DataFieldV2["type"] }[],
        signal: AbortSignal,
    ): Promise<{ issues: { row: number; field: string; code: string }[] }>;
    create(
        kind: TemporaryTableKind,
        rows: TemporaryTableRows,
        signal: AbortSignal,
        draft?: DatasetDraftSource,
    ): Promise<TemporaryContext>;
    replace(id: string, revision: number, rows: TemporaryTableRows, signal: AbortSignal): Promise<TemporaryContext>;
    query<Row>(
        id: string,
        revision: number,
        page: number,
        size: number,
        q: string,
        signal: AbortSignal,
        selector?: Partial<EditorChoiceFilter> & { rowType?: string },
    ): Promise<TemporaryPage<Row>>;
    close(id: string): Promise<void>;
}

const TemporaryScope = createContext<
    | {
          workspaceId: string;
          transport?: TemporaryTableTransport;
      }
    | undefined
>(undefined);

/**
 * 共享业务视图显式传递已授权的工作区或本地查询适配器，独立编辑抽屉与桌面入口也能保持相同查询边界。
 */
export function TemporaryTableScope({
    workspaceId,
    transport,
    children,
}: {
    workspaceId: string;
    transport?: TemporaryTableTransport;
    children: ReactNode;
}) {
    const value = useMemo(() => ({ workspaceId, transport }), [workspaceId, transport]);
    return <TemporaryScope.Provider value={value}>{children}</TemporaryScope.Provider>;
}

function cloudTransport(workspaceId: string): TemporaryTableTransport {
    const base = `/workspaces/${workspaceId}/table-queries`;
    return {
        acceptsRowSnapshot: true,
        preflight: (dataset, columns, signal) =>
            request(`${base}/import-preview`, "POST", { dataset, columns }, signal),
        create: async (kind, rows, signal, draft) => {
            if (draft && kind === "DATASET_ROWS") {
                try {
                    return await request<TemporaryContext>(base, "POST", { kind, draft }, signal);
                } catch (error) {
                    if (
                        !(
                            error instanceof Error &&
                            "code" in error &&
                            ["STALE_REVISION", "INVALID_REQUEST"].includes(String(error.code))
                        )
                    )
                        throw error;
                }
            }
            return typeof rows === "string"
                ? requestSerialized<TemporaryContext>(
                      base,
                      "POST",
                      `{"kind":${JSON.stringify(kind)},"rows":${rows}}`,
                      signal,
                  )
                : request<TemporaryContext>(base, "POST", { kind, rows }, signal);
        },
        replace: (id, revision, rows, signal) =>
            typeof rows === "string"
                ? requestSerialized(
                      `${base}/${id}`,
                      "PUT",
                      `{"revision":${JSON.stringify(revision)},"rows":${rows}}`,
                      signal,
                  )
                : request(`${base}/${id}`, "PUT", { revision, rows }, signal),
        query: (id, revision, page, size, q, signal, selector) =>
            request(
                `${base}/${id}?${new URLSearchParams({
                    revision: String(revision),
                    page: String(page),
                    size: String(size),
                    ...(q ? { q } : {}),
                    ...(selector?.choiceField ? { choiceField: selector.choiceField } : {}),
                    ...(selector?.rowType ? { rowType: selector.rowType } : {}),
                    ...(selector?.stepIndex !== undefined ? { stepIndex: String(selector.stepIndex) } : {}),
                    ...(selector?.exactChoice !== undefined ? { exactChoice: selector.exactChoice } : {}),
                })}`,
                "GET",
                undefined,
                signal,
            ),
        close: (id) => request(`${base}/${id}`, "DELETE"),
    };
}

/**
 * 导入预检和表格查询共用同一可信数据源，未选中工作区时保持不可调用，不退回浏览器执行业务预检。
 */
export function useTemporaryTableTransport() {
    const inherited = useContext(TemporaryScope);
    const workspace = useWorkspace();
    const workspaceId = inherited?.workspaceId ?? workspace.selected;
    const scope = inherited?.transport ?? workspace.signal ?? inherited;
    return useMemo(() => {
        const transport = inherited?.transport ?? (workspaceId ? cloudTransport(workspaceId) : undefined);
        return transport && boundedTables(transport, scope, workspaceId);
    }, [inherited?.transport, scope, workspaceId]);
}

type Lifetime = {
    kind: TemporaryTableKind;
    transport: TemporaryTableTransport;
    controller: AbortController;
    context?: TemporaryContext;
    desired: number;
    retry: number;
    worker?: ReturnType<typeof latestTask<{ source: string; version: number; retry: number }>>;
    closed: boolean;
    epoch: number;
};
type TableSource<Row> = {
    lifetime?: Lifetime;
    source: string;
    pendingValues: Map<string, Row>;
    ready?: { lifetime: Lifetime; source: string; context: TemporaryContext };
    error?: Error;
    retry(): void;
};

/**
 * 上传按修订串行处理；条件变化只查询后端当前页，工作副本变化不会通过浏览器筛选或切片决定可见记录。
 */
export function useTemporaryTable<Row>(
    rows: readonly Row[],
    options: {
        kind: TemporaryTableKind;
        enabled?: boolean;
        rowId?: (row: Row, index: number) => string;
        rowType?: string;
        initialPageSize?: 25 | 100;
        shared?: TableSource<Row>;
        draftSource?: DatasetDraftSource;
    },
) {
    const transport = useTemporaryTableTransport();
    const owned = !options.shared;
    const ownedLifetime = useMemo<Lifetime | undefined>(
        () =>
            owned && transport && options.enabled !== false
                ? {
                      kind: options.kind,
                      transport,
                      controller: new AbortController(),
                      desired: 0,
                      retry: 0,
                      closed: false,
                      epoch: 0,
                  }
                : undefined,
        [transport, options.kind, options.enabled, owned],
    );
    const lifetime = options.enabled === false ? undefined : (options.shared?.lifetime ?? ownedLifetime);
    // 前端序列化只用于同步当前输入工作副本，搜索字段、记录匹配和页码成员均由后端决定，输入缓存不能作为本地查询后备。
    const { source, pendingValues } = useMemo(() => {
        if (options.shared) return options.shared;
        const snapshots = rows.map((value, index) => ({ id: options.rowId?.(value, index) ?? String(index), value }));
        return {
            source: JSON.stringify(snapshots),
            pendingValues: new Map(snapshots.map((row) => [row.id, row.value])),
        };
    }, [rows, options.rowId, options.shared]);
    const initialSnapshot = useRef({ source, draft: options.draftSource });
    const [localReady, setReady] = useState<{ lifetime: Lifetime; source: string; context: TemporaryContext }>();
    const ready = options.shared ? options.shared.ready : localReady;
    const [result, setResult] = useState<{
        lifetime: Lifetime;
        key: string;
        source: string;
        data: TemporaryPage<Row>;
    }>();
    const [search, setSearchState] = useState("");
    const [term, setTerm] = useState("");
    const [page, setPage] = useState(1);
    const [size, setSize] = useState<number>(options.initialPageSize ?? 25);
    const [revealLast, setRevealLast] = useState(false);
    const [retryCount, setRetryCount] = useState(0);
    const [syncing, setSyncing] = useState(false);
    const [loading, setLoading] = useState(false);
    const [localError, setError] = useState<Error>();
    const error = localError ?? options.shared?.error;
    useEffect(() => {
        const timer = window.setTimeout(() => setTerm(search.trim()), 300);
        return () => window.clearTimeout(timer);
    }, [search]);
    useEffect(() => {
        if (!owned) return;
        if (lifetime) {
            lifetime.closed = false;
            lifetime.controller = new AbortController();
            lifetime.context = undefined;
            lifetime.epoch++;
            const epoch = lifetime.epoch;
            const active = () => !lifetime.closed && lifetime.epoch === epoch;
            lifetime.worker = latestTask({
                run: async ({ source, version, retry }) => {
                    if (!active() || lifetime.retry !== retry) return;
                    const currentRows = lifetime.transport.acceptsRowSnapshot
                        ? source
                        : (JSON.parse(source) as TemporaryRow<unknown>[]);
                    const context = lifetime.context
                        ? await lifetime.transport.replace(
                              lifetime.context.id,
                              lifetime.context.revision,
                              currentRows,
                              lifetime.controller.signal,
                          )
                        : await lifetime.transport.create(
                              lifetime.kind,
                              currentRows,
                              lifetime.controller.signal,
                              source === initialSnapshot.current.source ? initialSnapshot.current.draft : undefined,
                          );
                    if (!active() || lifetime.retry !== retry) {
                        await lifetime.transport.close(context.id);
                        return;
                    }
                    lifetime.context = context;
                    if (lifetime.desired === version) setReady({ lifetime, source, context });
                },
                failed: ({ version }, failure) => {
                    if (active() && lifetime.desired === version)
                        setError(
                            failure instanceof Error
                                ? failure
                                : new Error("Unable to synchronize the temporary table."),
                        );
                },
                busy: (count) => {
                    if (active()) setSyncing(count > 0);
                },
            });
        }
        setPage(1);
        setSearchState("");
        setTerm("");
        setReady(undefined);
        setResult(undefined);
        setError(undefined);
        return () => {
            if (!lifetime) return;
            lifetime.closed = true;
            lifetime.epoch++;
            lifetime.controller.abort();
            lifetime.worker?.close();
            const context = lifetime.context;
            if (context)
                void lifetime.transport.close(context.id).catch(() => console.warn("Temporary table cleanup failed."));
        };
    }, [lifetime, owned]);
    useEffect(() => {
        if (!owned) {
            setError(undefined);
            return;
        }
        if (!lifetime) return;
        const version = ++lifetime.desired;
        lifetime.retry = retryCount;
        setError(undefined);
        lifetime.worker?.submit({ source, version, retry: retryCount });
    }, [lifetime, source, retryCount, owned]);
    const rowType = options.rowType;
    const key = JSON.stringify([page, size, term, rowType]);
    useEffect(() => {
        if (!lifetime || !ready || ready.lifetime !== lifetime || ready.source !== source) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, lifetime.controller.signal]);
        setLoading(true);
        setError(undefined);
        void lifetime.transport
            .query<Row>(
                ready.context.id,
                ready.context.revision,
                page,
                size,
                term,
                signal,
                rowType ? { rowType } : undefined,
            )
            .then((data) => {
                if (signal.aborted) return;
                setResult({ lifetime, key, source, data });
                if (revealLast || page > Math.max(1, data.totalPages)) {
                    setPage(Math.max(1, data.totalPages));
                    setRevealLast(false);
                }
            })
            .catch((failure: unknown) => {
                if (!signal.aborted)
                    setError(failure instanceof Error ? failure : new Error("Unable to query the table."));
            })
            .finally(() => {
                if (!signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [lifetime, ready, source, key, page, size, term, rowType, revealLast]);
    const current = !error && result && result.lifetime === lifetime && result.key === key ? result.data : undefined;
    // 输入值可立即覆盖同一稳定记录的待提交编辑态，但哪些行属于当前页始终由后端返回的标识决定。
    const visible: Row[] = [];
    for (const row of current?.items ?? []) {
        if (pendingValues.has(row.id)) visible.push(pendingValues.get(row.id) as Row);
        // 同步期间已删除的稳定标识不能回退到旧正文或数组索引，只有源身份未变化时才接纳完整的后端记录，
        // 避免误改移位后的行。
        else if (result?.source === source) visible.push(row.value);
    }
    // 临时上下文同步和分页读取分别完成。在当前页与工作副本匹配的结果到达前，仍显示正在读取并保持编辑入口禁用。
    const busy =
        options.enabled !== false &&
        !error &&
        (!current ||
            result?.source !== source ||
            ready?.source !== source ||
            syncing ||
            loading ||
            search.trim() !== term);
    const setSearch = (value: string) => {
        setSearchState(value);
        setPage(1);
    };
    const retry = () => {
        if (options.shared) {
            options.shared.retry();
            return;
        }
        if (lifetime) {
            const old = lifetime.context;
            lifetime.context = undefined;
            if (old) void lifetime.transport.close(old.id).catch(() => console.warn("Temporary table cleanup failed."));
        }
        setRetryCount((value) => value + 1);
    };
    return {
        shared: { lifetime, source, pendingValues, ready, error, retry } satisfies TableSource<Row>,
        view: {
            rows: visible,
            search,
            setSearch,
            page,
            pageCount: Math.max(1, current?.totalPages ?? 1),
            pageSize: size,
            setPageSize: (value: number) => {
                setSize(value);
                setPage(1);
            },
            setPage: (value: number) => setPage(Math.max(1, value)),
            filteredCount: current?.total,
            revealPage: (value: number) => {
                setTerm("");
                setSearch("");
                setPage(Math.max(1, value));
            },
            revealLastPage: () => {
                setTerm("");
                setSearch("");
                setRevealLast(true);
            },
        },
        busy,
        error,
        retry,
    };
}

/**
 * 临时工作副本的失败直接呈现在所属表格内，重试只重建查询会话，不保存草稿或改变其它业务表的条件。
 */
export function TemporaryTableStatus({ state }: { state: { error?: Error; busy: boolean; retry(): void } }) {
    return state.error ? (
        <div role="alert">
            <p>{state.error.message}</p>
            <Button tone="secondary" disabled={state.busy} onClick={state.retry}>
                {tx("Retry")}
            </Button>
        </div>
    ) : state.busy ? (
        <p className="vq-table-loading" role="status">
            {tx("正在加载 / Loading…")}
        </p>
    ) : null;
}
