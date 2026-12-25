/**
 * The session selector and wide-screen sidebar accumulate backend pages the user requested in batches of one hundred,
 * with active and archived maintaining separate load ranges.
 */
import { useQueries, type QueryKey } from "@tanstack/react-query";
import { useCollectionPage } from "../../../components/collection-page";
import type { PageQuery } from "../../../lib/page-query";
import type { AgentSchemas } from "../adapters";

type SessionPage = AgentSchemas["AgentSessionDTOPageEnvelope"]["data"];
export function useSessionPages({
    queryKey,
    queryFn,
    search,
}: {
    queryKey: QueryKey;
    queryFn: (args: { pageParam: PageQuery; signal: AbortSignal }) => Promise<SessionPage>;
    search: string;
}) {
    const current = useCollectionPage({
        queryKey,
        queryFn,
        search,
        refetchOnMount: "always",
        initial: { page: 1, pageSize: 100, search: "" },
    });
    const loadedParams = Array.from({ length: current.params.page }, (_, index) => ({
        ...current.params,
        page: index + 1,
    }));
    const previous = useQueries({
        queries: loadedParams.slice(0, -1).map((params) => ({
            queryKey: [...queryKey, params],
            queryFn: ({ signal }: { signal: AbortSignal }) => queryFn({ pageParam: params, signal }),
        })),
    });
    const batches = [...previous, current];
    const metadata = current.data ?? previous.find((batch) => batch.data)?.data;
    return {
        ...current,
        loadingMore: current.params.page > 1 && current.isLoading,
        loadedParams,
        data: metadata && {
            ...metadata,
            items: [
                ...new Map(batches.flatMap((batch) => batch.data?.items ?? []).map((item) => [item.id, item])).values(),
            ],
        },
        error: batches.find((batch) => batch.error)?.error,
        isFetching: batches.some((batch) => batch.isFetching),
        refetch: () => Promise.all(batches.map((batch) => batch.refetch())),
    };
}
