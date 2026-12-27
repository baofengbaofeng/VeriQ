import { requirePresent } from "@veriq/contracts/required";
import { useQueries } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Button, tx, CollectionControls, latestTask, useCollectionPage, type Page } from "@veriq/web/desktop";
import type { ChoiceSelector, RecordingChoiceQuery, RecordingChoiceSource } from "../../../shared/local-query";

/**
 * A host-resolved choice keeps its source ID across filters. Ambiguous locator candidates
 * may remain visible for diagnosis while the disabled flag prevents selection.
 */
export type ChoiceRow = { id: string; label: string; disabled?: boolean };
type Reader = {
    key: string;
    sourceKey?: string;
    renew?: () => void;
    page: (selector: ChoiceSelector | undefined, query: RecordingChoiceQuery) => Promise<Page<ChoiceRow>>;
    select: (versionId: string, rowId: string) => Promise<void>;
};
/**
 * Shares the current workspace reader with step editors. A dataset-specific reader can
 * override this context when its choices belong to a pinned dataset version.
 */
export const RecordingChoiceContext = createContext<Reader | undefined>(undefined);

/**
 * After the host receives a frozen option source it issues a context, and editing or unmounting closes the old version;
 * a late creation receipt still carries the identifier and is cleaned up immediately.
 */
export function useChoiceSource(workspaceId: string, source: RecordingChoiceSource | undefined) {
    // The source identity binds the workspace and the original source reference; retry changes only the request
    // generation, retaining the paginated cache key and preventing old-workspace receipts from entering the new view.
    const identity = useMemo(() => ({ workspaceId, source, key: crypto.randomUUID() }), [workspaceId, source]);
    const [ready, setReady] = useState<{ identity: typeof identity; retry: number; reader: Reader }>();
    const unavailable = useMemo<Reader>(() => {
        const stale = async (): Promise<never> => {
            throw new Error("STALE_TABLE_QUERY");
        };
        return { key: "", sourceKey: identity.key, page: stale, select: stale };
    }, [identity]);
    const [failure, setFailure] = useState<{ identity: typeof identity; retry: number; message: string }>();
    const [retry, setRetry] = useState(0);
    const request = useMemo(() => ({ identity, retry }), [identity, retry]);
    type Task = { run: () => Promise<void>; failed: (error: unknown) => void };
    const worker = useRef<{ workspaceId: string; task: ReturnType<typeof latestTask<Task>> }>();
    useEffect(() => {
        const current = latestTask<Task>({
            run: (task) => task.run(),
            failed: (task, error) => task.failed(error),
            busy: () => {},
        });
        worker.current = { workspaceId, task: current };
        return () => {
            if (worker.current?.task === current) worker.current = undefined;
            current.close();
        };
    }, [workspaceId]);
    useEffect(() => {
        const { workspaceId, source, key: sourceKey } = request.identity;
        const current = worker.current;
        if (!source || current?.workspaceId !== workspaceId) return;
        let closed = false,
            id: string | undefined;
        const close = (value: string) =>
            void window.veriq.localTable({ workspaceId, action: "close", id: value }).catch(() => {});
        current.task.submit({
            run: async () => {
                if (closed) return;
                const value = await window.veriq.localTable({ workspaceId, action: "source", source });
                const ctx = value as { id: string; revision: number };
                if (closed) {
                    close(ctx.id);
                    return;
                }
                id = ctx.id;

                const reader: Reader = {
                    key: ctx.id,
                    sourceKey,
                    renew: () => {
                        if (closed) return;
                        closed = true;
                        setRetry((value) => value + 1);
                    },
                    page: async (selector, query) => {
                        if (closed) throw new Error("STALE_TABLE_QUERY");
                        const result = (await window.veriq.localTable({
                            workspaceId,
                            id: ctx.id,
                            revision: ctx.revision,
                            action: "choices",
                            query,
                            ...(selector ? { selector } : {}),
                        })) as Page<ChoiceRow>;
                        if (closed) throw new Error("STALE_TABLE_QUERY");
                        return result;
                    },
                    select: async (versionId, rowId) => {
                        if (closed) throw new Error("STALE_TABLE_QUERY");
                        await window.veriq.localTable({
                            workspaceId,
                            id: ctx.id,
                            revision: ctx.revision,
                            action: "choice",
                            versionId,
                            rowId,
                        });
                        if (closed) throw new Error("STALE_TABLE_QUERY");
                    },
                };
                setFailure(undefined);
                setReady({ ...request, reader });
            },
            failed: (error) => {
                if (!closed) setFailure({ identity: request.identity, retry: request.retry, message: String(error) });
            },
        });
        return () => {
            closed = true;
            if (id) close(id);
        };
    }, [request]);
    return {
        reader: !source
            ? undefined
            : ready?.identity === identity && ready.retry === retry
              ? ready.reader
              : unavailable,
        error: source && failure?.identity === identity && failure.retry === retry ? failure.message : undefined,
        retry: () => setRetry((i) => i + 1),
    };
}
/**
 * Identifies a lost host reader that requires a new snapshot. Other failures can retry
 * the original query without replacing its reviewed source or resetting the search.
 */
export function expiredChoiceSource(error: unknown) {
    return /\bTABLE_QUERY_(EXPIRED|NOT_FOUND)\b/.test(String(error));
}
/**
 * Requests one page and checks off-page selections by exact ID within the same scope.
 * The caller can distinguish a pending check, an unavailable reader and an absent ID
 * before deciding whether to show a saved binding as unresolved.
 */
export function useSourcePage(
    selector?: ChoiceSelector,
    explicit?: Reader,
    enabled = true,
    selected: readonly (string | undefined)[] = [],
) {
    const inherited = useContext(RecordingChoiceContext);
    const reader = explicit ?? (selector ? inherited : undefined);
    const page = useCollectionPage({
        queryKey: ["recording-choices", reader?.sourceKey ?? reader?.key, selector],
        gcTime: 0,
        enabled: !!reader?.key && enabled,
        queryFn: ({ pageParam }) => requirePresent(reader).page(selector, pageParam),
    });
    // A draft edit renews the reader and resets paging. An off-page selection must be checked against the
    // new host scope before the step editor can present it as a declared source.
    const data = reader?.key ? page.data : undefined;
    const visible = new Set(data?.items.map((item) => item.id));
    const missing = new Set<string>();
    if (enabled && data && (page.params.q || page.params.page > 1 || data.totalPages > 1)) {
        for (const id of selected) if (id && !visible.has(id)) missing.add(id);
    }
    const lookups = [...missing];
    const checked = useQueries({
        queries: lookups.map((id) => ({
            queryKey: ["recording-selected", reader?.key, selector, id],
            gcTime: 0,
            retry: false,
            queryFn: async () => {
                const result = await requirePresent(reader).page(selector, { page: 1, size: 1, exactChoice: id });
                return result.items.some((row) => row.id === id && !row.disabled) ? id : null;
            },
        })),
    });
    for (const result of checked) if (result.data) visible.add(result.data);
    const checkState = (id: string) => {
        const result = checked[lookups.indexOf(id)];
        if (page.error || result?.error) return "unavailable" as const;
        if (!data || result?.isPending) return "checking" as const;
    };
    const previous = useRef<Reader>();
    useEffect(() => {
        // Renewal retains the logical source key and current search. Re-read the page
        // through the replacement handle even when the cache still holds the old page.
        const old = previous.current;
        previous.current = reader;
        if (
            enabled &&
            reader?.key &&
            reader.sourceKey &&
            old?.sourceKey === reader.sourceKey &&
            old.key !== reader.key &&
            !page.isFetching
        )
            void page.refetch();
    }, [reader, enabled, page.refetch, page.isFetching]);
    const failed = checked.filter((result) => result.isError);
    const retryQuery = () => {
        if (
            reader?.renew &&
            (expiredChoiceSource(page.error) || failed.some((result) => expiredChoiceSource(result.error)))
        ) {
            reader.renew();
            return;
        }
        if (page.error) void page.refetch();
        for (const result of failed) void result.refetch();
    };
    return {
        ...page,
        data,
        optionIds: [...visible],
        available: !!reader?.key,
        checkState,
        retryQuery,
        canRetry: !!page.error || failed.length > 0,
    };
}
/**
 * Keeps search controls available after a zero-result filter and exposes recovery for
 * both page errors and failed checks of selections outside the visible page.
 */
export function SourceControls({ page, label }: { page: ReturnType<typeof useSourcePage>; label: string }) {
    const hasControls = page.view.pageCount > 1 || !!page.view.search;
    return (
        <>
            {hasControls && (
                <CollectionControls view={page.view} label={label} busy={!page.available || page.isFetching} />
            )}
            {page.available && page.canRetry && (
                <Button
                    tone="secondary"
                    type="button"
                    aria-label={label + " · " + tx("Retry")}
                    onClick={(event) => {
                        // The retry button disappears. Stay at this source's search, even in a long step.
                        const trigger = event.currentTarget;
                        const search = hasControls
                            ? trigger.previousElementSibling?.querySelector<HTMLInputElement>('input[type="search"]')
                            : undefined;
                        (search ?? trigger.closest("details")?.querySelector("summary"))?.focus();
                        page.retryQuery();
                    }}
                >
                    {tx("Retry")}
                </Button>
            )}
        </>
    );
}
