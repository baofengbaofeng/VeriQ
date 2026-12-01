/**
 * 消息先定位后端最新页，只有用户向上滚动时读取更早的页，保持历史正文和排序由服务端负责。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { useCollectionPage } from "../../collection-page";
import type { Page } from "../../page-query";
import type { AgentSchemas } from "./adapters";

type TurnPage = Page<AgentSchemas["AgentTurnDTO"]>;
type Options = Parameters<typeof useCollectionPage<TurnPage>>[0];
export function useConversationHistory(options: Options) {
    const current = useCollectionPage({ ...options, initial: { page: 1, pageSize: 100, search: "" } });
    const [earliest, setEarliest] = useState<number>();
    const saved = useRef<TurnPage>();
    if (current.data) saved.current = current.data;
    const anchor = useRef<{ element: HTMLElement; height: number; top: number }>();
    const totalPages = current.data?.totalPages;
    useEffect(() => {
        if (totalPages !== undefined && current.params.page !== Math.max(1, totalPages))
            current.view.setPage(Math.max(1, totalPages));
        else if (totalPages !== undefined) setEarliest((value) => value ?? current.params.page);
    }, [totalPages, current.params.page, current.view.setPage]);
    const previous = useQueries({
        queries: Array.from(
            { length: Math.max(0, current.params.page - (earliest ?? current.params.page)) },
            (_, index) => {
                const params = { page: earliest! + index, size: 100 };
                return {
                    queryKey: [...options.queryKey, { ...params, q: undefined }],
                    queryFn: ({ signal }: { signal: AbortSignal }) => options.queryFn({ pageParam: params, signal }),
                };
            },
        ),
    });
    const loadingEarlier = previous.some((batch) => batch.isFetching);
    const data = current.data ?? saved.current;
    const items = [
        ...new Map(
            [...previous.flatMap((batch) => batch.data?.items ?? []), ...(data?.items ?? [])].map((turn) => [
                turn.id,
                turn,
            ]),
        ).values(),
    ];
    useLayoutEffect(() => {
        if (loadingEarlier || !anchor.current) return;
        const { element, height, top } = anchor.current;
        anchor.current = undefined;
        element.scrollTop = top + element.scrollHeight - height;
    });
    return {
        ...current,
        data: data && { ...data, items },
        error: current.error ?? previous.find((batch) => batch.error)?.error,
        atLatest: totalPages !== undefined && current.params.page === Math.max(1, totalPages),
        loadingEarlier,
        refetch: async () => {
            const results = await Promise.all([...previous, current].map((batch) => batch.refetch()));
            return results.at(-1)!;
        },
        loadEarlier: (element: HTMLElement | null) => {
            const first = earliest ?? current.params.page;
            if (
                !element ||
                element.scrollTop > 16 ||
                first <= 1 ||
                current.isFetching ||
                loadingEarlier ||
                anchor.current
            )
                return;
            anchor.current = { element, height: element.scrollHeight, top: element.scrollTop };
            setEarliest(first - 1);
        },
    };
}
