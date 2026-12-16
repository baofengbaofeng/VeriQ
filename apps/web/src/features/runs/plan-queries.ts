import { pageQueryString, type Page, type PageQuery } from "../../lib/page-query";
import { useCollectionPage } from "../../components/collection-page";
import { tx } from "../../i18n/locale";
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PlatformComponents } from "@veriq/contracts";
import { request } from "../../transport/api";

type S = PlatformComponents["schemas"];
type Plan = S["ExecutionPlanDTO"];
export function readPlanPage(
    workspaceId: string,
    params: PageQuery & { archived?: boolean; overlapPolicy?: string; purpose?: "TOKEN"; ids?: string },
    signal: AbortSignal,
) {
    return request<Page<Plan>>(
        `/workspaces/${workspaceId}/execution-plans${pageQueryString(params)}`,
        "GET",
        undefined,
        signal,
    );
}

export function usePlanList(
    workspaceId: string,
    signal: AbortSignal,
    { archived, overlapPolicy, enabled = true }: { archived?: boolean; overlapPolicy?: string; enabled?: boolean } = {},
) {
    return useCollectionPage({
        sorting: {
            table: "plans",
            fields: {
                revision: tx("Revision"),
                archived: tx("Status"),
                policy: tx("Overlap policy"),
                createdAt: tx("Created"),
            },
        },
        queryKey: ["workspace", workspaceId, "plans", archived, overlapPolicy],
        queryFn: ({ pageParam, signal: qs }) =>
            readPlanPage(workspaceId, { ...pageParam, archived, overlapPolicy }, AbortSignal.any([signal, qs])),
        enabled,
    });
}

export function useTokenPlanNames(
    workspaceId: string,
    tokens: readonly S["ServiceTokenMetadata"][] | undefined,
    signal: AbortSignal,
    enabled: boolean,
) {
    const ids = useMemo(() => [...new Set(tokens?.flatMap((token) => token.planIds))].sort(), [tokens]);
    const result = useQuery({
        queryKey: ["workspace", workspaceId, "plans", "token-plan-names", ids],
        enabled: enabled && ids.length > 0,
        queryFn: async ({ signal: querySignal }) => {
            const names = new Map<string, string>();
            const active = AbortSignal.any([signal, querySignal]);
            for (let start = 0; start < ids.length; start += 50) {
                const batch = ids.slice(start, start + 50);
                const result = await readPlanPage(workspaceId, { size: batch.length, ids: batch.join(",") }, active);
                for (const row of result.items) names.set(row.id, row.name);
            }
            return names;
        },
        retry: false,
    });
    return result.isSuccess && !result.isFetching ? result.data : undefined;
}
