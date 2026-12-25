import { UuidText } from "@veriq/ui";
import { useQueries } from "@tanstack/react-query";
import { CloudResourceAdapter } from "../resources/adapters";
import { runtimeApi } from "../runtimes/adapters";
import { Tooltip } from "../../components/Tooltip";
import { tx } from "../../i18n/locale";

export function usePlanNames(workspaceId: string, versionIds: string[], runtimeIds: string[], signal: AbortSignal) {
    const resources = new CloudResourceAdapter(workspaceId);
    const versions = useQueries({
        queries: versionIds.map((id) => ({
            queryKey: ["workspace", workspaceId, "pinned-version", id],
            queryFn: ({ signal: querySignal }: { signal: AbortSignal }) =>
                resources.versionOption(id, AbortSignal.any([signal, querySignal])),
            retry: false,
        })),
    });
    const runtimes = useQueries({
        queries: runtimeIds.map((id) => ({
            queryKey: ["workspace", workspaceId, "runtime", "selected", id],
            queryFn: ({ signal: querySignal }: { signal: AbortSignal }) =>
                runtimeApi.detail(workspaceId, id, AbortSignal.any([signal, querySignal])),
            retry: false,
        })),
    });
    return {
        versions: new Map(
            versions.map(({ data, isPending }, i) => [
                versionIds[i],
                data ? `${data.resourceName} · v${data.versionNo}` : isPending ? tx("Loading page") : undefined,
            ]),
        ),
        runtimes: new Map(
            runtimes.map(({ data, isPending }, i) => [
                runtimeIds[i],
                data?.name ?? (isPending ? tx("Loading page") : undefined),
            ]),
        ),
    };
}

export function PlanReference({ id, name }: { id: string; name?: string }) {
    return (
        <Tooltip focusable content={<code>{id}</code>}>
            <span>{name || <UuidText withTooltip={false}>{id}</UuidText>}</span>
        </Tooltip>
    );
}
