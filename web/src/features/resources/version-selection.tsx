/**
 * The fixed-version selector requests only one page of summaries for the current resource kind; it reads the body
 * through the authorized API only when restoring an old selection or when actually editing.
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
 * The row and form share the editor's lifetime and workspace ID; requests issued after switching the version source
 * continue to use the corresponding authorization scope.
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
    hint,
    invalid,
}: {
    label: string;
    kind: ResourceKind;
    value: string;
    onChange: (id: string) => void;
    required?: boolean;
    hint?: string;
    invalid?: boolean;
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
                hint={hint}
                invalid={invalid}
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
