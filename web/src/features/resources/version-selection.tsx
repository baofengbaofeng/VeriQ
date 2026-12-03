/**
 * 固定版本选择器仅请求当前资源类型的一页摘要，只有恢复旧选中项或实际编辑时才通过授权接口读取正文。
 */
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ResourceKind } from "@veriq/contracts";
import { CollectionControls, useCollectionPage } from "../../components/collection-page";
import { tx } from "../../i18n/locale";
import type { ResourceAdapter } from "./adapters";
import { ResourceSelectField, ResourceSelectItem } from "./ResourceSelect";

type Scope = {
    workspaceId: string;
    adapter: Pick<ResourceAdapter, "versionOptions" | "versionOption">;
    signal: AbortSignal;
    filters?: { excludeArchived?: boolean };
};
const Context = createContext<Scope | undefined>(undefined);
export function VersionSelectionScope({
    children,
    workspaceId,
    adapter,
    signal,
    filters,
}: Scope & { children: ReactNode }) {
    const scope = useMemo(() => ({ workspaceId, adapter, signal, filters }), [workspaceId, adapter, signal, filters]);
    return <Context.Provider value={scope}>{children}</Context.Provider>;
}

/**
 * 行与表单共同使用编辑器的生命周期和工作区标识，切换版本来源后发出的请求继续使用对应的授权范围。
 */
export function useVersionSource() {
    const scope = useContext(Context);
    if (!scope) throw new Error("VERSION_SELECTION_SCOPE_REQUIRED");
    return scope;
}

export function VersionSelection({
    label,
    kind,
    value,
    onChange,
    required,
}: {
    label: string;
    kind: ResourceKind;
    value: string;
    onChange: (id: string) => void;
    required?: boolean;
}) {
    const { workspaceId, adapter, signal, filters } = useVersionSource();
    const options = useCollectionPage({
        queryKey: ["workspace", workspaceId, "version-options", kind, filters],
        queryFn: ({ pageParam, signal: query }) =>
            adapter.versionOptions({ ...pageParam, kind, ...filters }, AbortSignal.any([signal, query])),
    });
    const rows = options.data?.items ?? [];
    const selected = useQuery({
        queryKey: ["workspace", workspaceId, "version-option", value],
        queryFn: ({ signal: query }) => adapter.versionOption(value, AbortSignal.any([signal, query])),
        enabled: !!value && !rows.some((row) => row.id === value),
    });
    const retained =
        selected.data && selected.data.kind === kind && !rows.some((row) => row.id === value)
            ? selected.data
            : undefined;
    return (
        <>
            <ResourceSelectField
                label={label}
                required={required}
                value={value}
                onValueChange={onChange}
                placeholder={tx("选择固定版本 / Select pinned version")}
            >
                <ResourceSelectItem value="">{tx("选择固定版本 / Select pinned version")}</ResourceSelectItem>
                {retained && (
                    <ResourceSelectItem value={retained.id}>
                        {retained.resourceName} · v{retained.versionNo} · {retained.id}
                    </ResourceSelectItem>
                )}
                {value && !retained && !rows.some((row) => row.id === value) && (
                    <ResourceSelectItem value={value}>{value}</ResourceSelectItem>
                )}
                {rows.map((row) => (
                    <ResourceSelectItem key={row.id} value={row.id}>
                        {row.resourceName} · v{row.versionNo} · {row.id}
                    </ResourceSelectItem>
                ))}
            </ResourceSelectField>
            <CollectionControls view={options.view} label={label} busy={options.isFetching} />
            {options.error && (
                <button type="button" onClick={() => void options.refetch()}>
                    {tx("Retry")}
                </button>
            )}
        </>
    );
}
