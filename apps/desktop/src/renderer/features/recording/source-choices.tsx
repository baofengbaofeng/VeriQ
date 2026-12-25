import { requirePresent } from "@veriq/contracts/required";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
    Button,
    tx,
    CollectionControls,
    latestTask,
    useCollectionPage,
    type Page,
    type PageQuery,
} from "@veriq/web/desktop";
import type { ChoiceSelector, RecordingChoiceSource } from "../../../shared/local-query";

export type ChoiceRow = { id: string; label: string; disabled?: boolean };
type Reader = {
    key: string;
    sourceKey?: string;
    renew?: () => void;
    page: (selector: ChoiceSelector | undefined, query: PageQuery) => Promise<Page<ChoiceRow>>;
    select: (versionId: string, rowId: string) => Promise<void>;
};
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
export function expiredChoiceSource(error: unknown) {
    return /\bTABLE_QUERY_(EXPIRED|NOT_FOUND)\b/.test(String(error));
}
export function useSourcePage(selector?: ChoiceSelector, explicit?: Reader, enabled = true) {
    const inherited = useContext(RecordingChoiceContext);
    const reader = explicit ?? (selector ? inherited : undefined);
    const page = useCollectionPage({
        queryKey: ["recording-choices", reader?.sourceKey ?? reader?.key, selector],
        gcTime: 0,
        enabled: !!reader?.key && enabled,
        queryFn: ({ pageParam }) => requirePresent(reader).page(selector, pageParam),
    });
    const previous = useRef<Reader>();
    useEffect(() => {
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
    const retryQuery = () => {
        if (reader?.renew && expiredChoiceSource(page.error)) reader.renew();
        else void page.refetch();
    };
    return { ...page, data: reader?.key ? page.data : undefined, available: !!reader?.key, retryQuery };
}
export function SourceControls({ page, label }: { page: ReturnType<typeof useSourcePage>; label: string }) {
    return (
        <>
            {(page.view.pageCount > 1 || page.view.search) && (
                <CollectionControls view={page.view} label={label} busy={!page.available || page.isFetching} />
            )}
            {page.available && page.error && (
                <Button tone="secondary" type="button" onClick={page.retryQuery}>
                    {tx("Retry")}
                </Button>
            )}
        </>
    );
}
