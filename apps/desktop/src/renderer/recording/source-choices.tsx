import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CollectionControls, latestTask, useCollectionPage, type Page, type PageQuery } from "@veriq/web/desktop";
import type { ChoiceSelector, RecordingChoiceSource } from "../../shared/local-query";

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
 * 宿主收到冻结的选项源后签发上下文，编辑或卸载会关闭旧版本；迟到的创建回执仍携带标识并立即清理。
 */
export function useChoiceSource(workspaceId: string, source: RecordingChoiceSource | undefined) {
    const scope = useMemo(() => ({ workspaceId, source, key: crypto.randomUUID() }), [workspaceId, source]);
    const [ready, setReady] = useState<{ scope: typeof scope; reader: Reader }>();
    const [failure, setFailure] = useState<{ scope: typeof scope; attempt: number; message: string }>();
    const [attempt, setAttempt] = useState(0);
    type Task = { run: () => Promise<void>; failed: (error: unknown) => void };
    const worker = useRef<{ workspaceId: string; queue: ReturnType<typeof latestTask<Task>> }>();
    useEffect(() => {
        const current = latestTask<Task>({
            run: (task) => task.run(),
            failed: (task, error) => task.failed(error),
            busy: () => {},
        });
        worker.current = { workspaceId, queue: current };
        return () => current.close();
    }, [workspaceId]);
    useEffect(() => {
        const { workspaceId, source, key: sourceKey } = scope;
        const current = worker.current;
        if (!source || current?.workspaceId !== workspaceId) return;
        let closed = false,
            id: string | undefined;
        const close = (value: string) =>
            void window.veriq.localTable({ workspaceId, action: "close", id: value }).catch(() => {});
        current.queue.submit({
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
                        if (!closed) setAttempt((value) => value + 1);
                    },
                    page: async (selector, query) =>
                        (await window.veriq.localTable({
                            workspaceId,
                            id: ctx.id,
                            revision: ctx.revision,
                            action: "choices",
                            query,
                            ...(selector ? { selector } : {}),
                        })) as Page<ChoiceRow>,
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
                setReady({ scope, reader });
            },
            failed: (error) => {
                if (!closed) setFailure({ scope, attempt, message: String(error) });
            },
        });
        return () => {
            closed = true;
            if (id) close(id);
        };
    }, [scope, attempt]);
    return {
        reader: ready?.scope === scope ? ready.reader : undefined,
        error: failure?.scope === scope && failure.attempt === attempt ? failure.message : undefined,
        retry: () => setAttempt((value) => value + 1),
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
        enabled: !!reader && enabled,
        queryFn: ({ pageParam }) => reader!.page(selector, pageParam),
    });
    const previous = useRef<Reader>();
    useEffect(() => {
        const old = previous.current;
        previous.current = reader;
        if (enabled && reader?.sourceKey && old?.sourceKey === reader.sourceKey && old.key !== reader.key)
            void page.refetch();
    }, [reader, enabled, page.refetch]);
    const retryQuery = () => {
        if (reader?.renew && expiredChoiceSource(page.error)) reader.renew();
        else void page.refetch();
    };
    return { ...page, retryQuery };
}
export function SourceControls({ page, label }: { page: ReturnType<typeof useSourcePage>; label: string }) {
    return (
        <>
            <CollectionControls view={page.view} label={label} busy={page.isFetching} />
            {page.error && (
                <button type="button" onClick={page.retryQuery}>
                    重试 / Retry
                </button>
            )}
        </>
    );
}
