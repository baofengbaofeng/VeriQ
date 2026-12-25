/**
 * Messages first locate the backend's latest page, reading earlier pages only when the user scrolls up, keeping
 * history bodies and ordering the responsibility of the server.
 */
import { requirePresent } from "@veriq/contracts/required";
import { useEffect, useRef, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { useCollectionPage } from "../../../components/collection-page";
import type { Page } from "../../../lib/page-query";
import type { AgentSchemas } from "../adapters";

type TurnPage = Page<AgentSchemas["AgentTurnDTO"]>;
type Options = Parameters<typeof useCollectionPage<TurnPage>>[0];
export function useConversationHistory(options: Options) {
    const current = useCollectionPage({ ...options, initial: { page: 1, pageSize: 100, search: "" } });
    const [earliest, setEarliest] = useState<number>();
    const saved = useRef<TurnPage>();
    if (current.data) saved.current = current.data;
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
                const params = { page: requirePresent(earliest) + index, size: 100 };
                return {
                    queryKey: [...options.queryKey, { ...params, q: undefined }],
                    queryFn: ({ signal }: { signal: AbortSignal }) =>
                        options.queryFn({ pageParam: params, signal, unpaged: false }),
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
    return {
        ...current,
        data: data && { ...data, items },
        error: current.error ?? previous.find((batch) => batch.error)?.error,
        atLatest: totalPages !== undefined && current.params.page === Math.max(1, totalPages),
        loadingEarlier,
        refetch: async () => {
            const results = await Promise.all([...previous, current].map((batch) => batch.refetch()));
            return requirePresent(results.at(-1));
        },
        loadEarlier: (element: HTMLElement | null) => {
            const first = earliest ?? current.params.page;
            if (!element || element.scrollTop > 16 || first <= 1 || current.isFetching || loadingEarlier) return false;
            setEarliest(first - 1);
            return true;
        },
    };
}
