/**
 * The fixed-version selector requests only one page of summaries for the current resource kind; it reads the body
 * through the authorized API only when restoring an old selection or when actually editing.
 */
import { createContext, useContext, useId, useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import type { ResourceKind } from "@veriq/contracts";
import { Button } from "../../components/Button";
import { CollectionControls, useCollectionPage } from "../../components/collection-page";
import { tx } from "../../i18n/locale";
import { Field } from "../../components";
import { PagedSearchCombobox } from "../../components/PagedSearchCombobox";
import type { ResourceAdapter } from "./adapters";
import { ResourceSelectField, ResourceSelectItem } from "./ResourceSelect";

type Scope = {
    workspaceId: string;
    adapter: Pick<ResourceAdapter, "versionOptions" | "versionOption" | "httpConnections">;
    signal: AbortSignal;
    filters?: { excludeArchived?: boolean };
    searchable?: boolean;
    canPreviewFiles?: boolean;
    onBindingPendingChange?: (pending: boolean) => void;
};
const Context = createContext<Scope | undefined>(undefined);
export function VersionSelectionScope({
    children,
    workspaceId,
    adapter,
    signal,
    filters,
    searchable,
    canPreviewFiles,
    onBindingPendingChange,
}: Scope & { children: ReactNode }) {
    const scope = useMemo(
        () => ({ workspaceId, adapter, signal, filters, searchable, canPreviewFiles, onBindingPendingChange }),
        [workspaceId, adapter, signal, filters, searchable, canPreviewFiles, onBindingPendingChange],
    );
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

type VersionProps = {
    label: string;
    kind: ResourceKind;
    value: string;
    onChange: (id: string) => void;
    required?: boolean;
    hideLabel?: boolean;
    hint?: string;
    invalid?: boolean;
    showVersionId?: boolean;
};
export function VersionSelection(props: VersionProps) {
    const scope = useVersionSource();
    return scope.searchable ? <SearchVersion {...props} /> : <VersionList {...props} />;
}
function SearchVersion({
    label,
    kind,
    value,
    onChange,
    required,
    hideLabel,
    hint,
    invalid,
    showVersionId,
}: VersionProps) {
    const { workspaceId, adapter, signal, filters } = useVersionSource();
    const id = useId();
    const pinned = value === "00000000-0000-0000-0000-000000000000" ? "" : value;
    return (
        <Field htmlFor={id} label={label} required={required} hideLabel={hideLabel} hint={hint} invalid={invalid}>
            <PagedSearchCombobox
                id={id}
                value={pinned}
                onChange={onChange}
                signal={signal}
                queryKey={["workspace", workspaceId, "case-pinned-versions", kind, filters]}
                read={(params, request) => adapter.versionOptions({ ...params, kind, ...filters }, request)}
                readSelected={async (id, request) => {
                    const selected = await adapter.versionOption(id, request);
                    return selected.kind === kind ? selected : undefined;
                }}
                rowId={(row) => row.id}
                rowLabel={(row) => `${row.resourceName} · v${row.versionNo}`}
                selectionSummary={([primary, version, ...details]) => ({ primary, version, details })}
                columnHeaders={
                    showVersionId ? [tx("Name"), tx("Version"), tx("Version ID")] : [tx("Name"), tx("Version")]
                }
                rowColumns={(row) =>
                    showVersionId
                        ? [row.resourceName, `v${row.versionNo}`, row.id]
                        : [row.resourceName, `v${row.versionNo}`]
                }
                rowTooltip={(row) => `${row.resourceName} · v${row.versionNo} · ${row.id}`}
                fallbackLabel={pinned}
                emptyLabel={tx("No published versions available.")}
                placeholder={tx("选择固定版本 / Select pinned version")}
                toggleLabel={label}
                emptyOption={!required && pinned ? { label: tx("Clear"), when: "always" } : undefined}
                required={required}
                aria-invalid={invalid}
                loadingLabel={tx("Loading versions…")}
                portal
                minPopupWidth={showVersionId ? 560 : undefined}
                singleLineOptions
            />
        </Field>
    );
}
function VersionList({ label, kind, value, onChange, required, hideLabel, hint, invalid }: VersionProps) {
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
                hideLabel={hideLabel}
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
                <Button
                    tone="secondary"
                    type="button"
                    disabled={options.isFetching}
                    onClick={() => void options.refetch()}
                >
                    {tx("Retry")}
                </Button>
            )}
        </>
    );
}
