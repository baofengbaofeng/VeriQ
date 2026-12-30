/**
 * The temporary table first syncs the user's working copy, then a trusted backend queries the current page; the
 * frontend keeps only input state and the records selected by the backend.
 */
import { useTableSort, type SortSpec } from "../../components/table-sort";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { request, requestSerialized } from "../../transport/api";
import { boundedTables } from "./temporary-table-leases";
import { latestTask } from "../../lib/latest-task";
import type { CollectionQuery } from "../../lib/page-query";
import type { DatasetV2, DataFieldV2, DataRowV2 } from "@veriq/contracts";
import { Button } from "../../components/Button";
import { requestErrorMessage, retryTable } from "../../components/ErrorState";
import { Spinner } from "../../components/Spinner";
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
 * The transport may use a complete JSON row snapshot it already holds; before applying a replacement, the host
 * still validates the actual content, scope, revision, and capacity budget.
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
 * Web queries through the server by default; the desktop local view injects the main-process adapter, and the
 * same UI never falls back to renderer-local filtering.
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
        selector?: Partial<EditorChoiceFilter> & { rowType?: string; sort?: string },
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
 * The shared business view explicitly passes the authorized workspace or local query adapter, so standalone edit
 * drawers and desktop entry points keep the same query boundary.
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
                    ...(selector?.sort ? { sort: selector.sort } : {}),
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
 * Import preflight and table queries share the same trusted data source; with no workspace selected they remain
 * unavailable and never fall back to running business preflight in the browser.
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
 * Uploads are processed serially by revision; condition changes query only the backend's current page, and working
 * copy changes never determine visible records through browser filtering or slicing.
 */
export function useTemporaryTable<Row>(
    rows: readonly Row[],
    options: {
        kind: TemporaryTableKind;
        enabled?: boolean;
        rowId?: (row: Row, index: number) => string;
        rowType?: string;
        sorting?: SortSpec;
        initialPageSize?: 10 | 100;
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
    // Frontend serialization serves only to sync the current input working copy; search fields, record matching,
    // and page membership are all decided by the backend, and the input cache must not back local queries.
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
    const [size, setSize] = useState<number>(options.initialPageSize ?? 10);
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
    const sort = useTableSort(options.sorting);
    const key = JSON.stringify([page, size, term, rowType, sort.value]);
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
                rowType || sort.value ? { rowType, sort: sort.value } : undefined,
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
    }, [lifetime, ready, source, key, page, size, term, rowType, sort.value, revealLast]);
    const current = !error && result && result.lifetime === lifetime && result.key === key ? result.data : undefined;
    // Input values may immediately override the pending-edit state of the same stable record, but which rows belong
    // to the current page is always decided by identifiers returned by the backend.
    const visible: Row[] = [];
    for (const row of current?.items ?? []) {
        if (pendingValues.has(row.id)) visible.push(pendingValues.get(row.id) as Row);
        // A stable ID deleted during sync must not fall back to the old body or array index; accept a complete
        // backend record only when the source identity is unchanged, avoiding accidental edits to shifted rows.
        else if (result?.source === source) visible.push(row.value);
    }
    // Temporary context sync and paged reads complete separately. Until the result matching the current page and
    // working copy arrives, keep showing loading and keep the edit entry disabled.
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
            sort: options.sorting && {
                ...sort,
                update: (...args: Parameters<typeof sort.update>) => {
                    setPage(1);
                    setRevealLast(false);
                    sort.update(...args);
                },
            },
            exportSource:
                ready && lifetime && !busy && !error
                    ? {
                          key: JSON.stringify([ready.context.id, ready.context.revision, key]),
                          read: async (number: number, limit: number, signal: AbortSignal) => {
                              const { id, revision } = ready.context;
                              const batch = await lifetime.transport.query<Row>(
                                  id,
                                  revision,
                                  number,
                                  limit,
                                  term,
                                  AbortSignal.any([signal, lifetime.controller.signal]),
                                  rowType || sort.value ? { rowType, sort: sort.value } : undefined,
                              );
                              if (batch.revision !== revision) throw new Error("Temporary table revision changed");
                              return {
                                  ...batch,
                                  items: batch.items.map(({ id, value }) => pendingValues.get(id) ?? value),
                              };
                          },
                      }
                    : undefined,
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
 * Failures of the temporary working copy appear directly inside their owning table; a retry only rebuilds the query
 * session, without saving drafts or changing other business tables' conditions.
 */
export function TemporaryTableStatus({
    state,
    retryTone = "secondary",
    retryLabel = tx("Retry"),
    retryFocusId,
    keepInputFocus = false,
}: {
    state: { error?: Error; busy: boolean; retry(): void };
    retryTone?: "secondary" | "ghost";
    retryLabel?: string;
    retryFocusId?: string;
    /**
     * Avoid dismissing the surrounding combobox when pressing Retry.
     */
    keepInputFocus?: boolean;
}) {
    return state.error ? (
        <div role="alert">
            <p>{requestErrorMessage(state.error)}</p>
            <Button
                tone={retryTone}
                disabled={state.busy}
                onMouseDown={keepInputFocus ? (event) => event.preventDefault() : undefined}
                onClick={(event) => {
                    const target = retryFocusId && event.currentTarget.ownerDocument.getElementById(retryFocusId);
                    if (!target) return retryTable(event.currentTarget, state.retry);
                    target.focus();
                    state.retry();
                }}
            >
                {retryLabel}
            </Button>
        </div>
    ) : state.busy ? (
        <Spinner label={tx("正在加载 / Loading…")} size="compact" />
    ) : null;
}
