import {
    CollectionControls,
    useCollectionPage,
    type ResourceAdapter,
    type ResourceVersionDetail,
} from "@veriq/web/desktop";
import type { ResourceKind } from "@veriq/contracts";
import { useQuery } from "@tanstack/react-query";
import type { PublishedVersion } from "./workspace-data";

/**
 * Exact restoration of a fixed version reads only the selected identifier. After a workspace switch or selection, the
 * old query and current selection hold different cache keys.
 */
export function publishedVersion(value: ResourceVersionDetail): PublishedVersion {
    return {
        id: value.id,
        resourceId: value.resourceId,
        kind: value.kind,
        versionNo: value.versionNo,
        name: value.resourceName,
        content: value.content as PublishedVersion["content"],
    };
}
export function usePinnedVersion(adapter: ResourceAdapter, workspaceId: string, id: string) {
    return useQuery({
        queryKey: ["workspace", workspaceId, "recording-version", id],
        enabled: !!id,
        queryFn: async ({ signal }) => publishedVersion(await adapter.versionOption(id, signal)),
    });
}
export function VersionPicker({
    adapter,
    workspaceId,
    kind,
    value,
    label,
    onChange,
    testid,
    required = false,
}: {
    adapter: ResourceAdapter;
    workspaceId: string;
    kind: ResourceKind;
    value: string;
    label: string;
    onChange: (id: string) => void;
    testid?: string | undefined;
    required?: boolean;
}) {
    const page = useCollectionPage({
        queryKey: ["workspace", workspaceId, "recording-options", kind],
        queryFn: ({ pageParam, signal }) =>
            adapter.versionOptions({ ...pageParam, kind, excludeArchived: true }, signal),
    });
    const retained = usePinnedVersion(adapter, workspaceId, value);
    const items = page.data?.items ?? [];
    return (
        <>
            <label>
                {required && (
                    <span className="field-required" aria-hidden="true">
                        *
                    </span>
                )}
                {label}
                <select
                    required={required}
                    value={value}
                    data-testid={testid}
                    onChange={(e) => onChange(e.target.value)}
                >
                    <option value="">选择版本 / Choose version</option>
                    {value && !items.some((row) => row.id === value) && (
                        <option value={value}>{retained.data?.name ?? value}</option>
                    )}
                    {items.map((row) => (
                        <option value={row.id} key={row.id}>
                            {row.resourceName} · v{row.versionNo}
                        </option>
                    ))}
                </select>
            </label>
            <CollectionControls label={label} view={page.view} busy={page.isFetching} />
            {page.error && <p role="alert">{page.error.message}</p>}
        </>
    );
}
