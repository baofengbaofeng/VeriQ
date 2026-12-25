import { useId } from "react";
import {
    PagedSearchCombobox,
    useAppLocale,
    type ResourceVersionOption,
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
    const { language } = useAppLocale();
    const controlId = useId();
    const placeholder = language === "zh" ? "选择版本" : "Choose version";
    return (
        <div className="vq-field" data-testid={testid}>
            <label htmlFor={controlId}>
                {required && (
                    <span className="field-required" aria-hidden="true">
                        *
                    </span>
                )}
                {label}
            </label>
            <PagedSearchCombobox<ResourceVersionOption>
                id={controlId}
                required={required}
                value={value}
                placeholder={placeholder}
                toggleLabel={label}
                portal
                queryKey={["workspace", workspaceId, "recording-options", kind]}
                read={(params, signal) => adapter.versionOptions({ ...params, kind, excludeArchived: true }, signal)}
                readSelected={(id, signal) => adapter.versionOption(id, signal)}
                rowId={(row) => row.id}
                rowLabel={(row) => `${row.resourceName} · v${row.versionNo}`}
                rowTooltip={(row) => `${row.id} · ${row.resourceName}`}
                fallbackLabel={value.slice(-12)}
                emptyLabel={language === "zh" ? "没有匹配的已发布版本" : "No matching published versions"}
                emptyOption={{ label: placeholder, when: "unfiltered" }}
                loadingLabel={language === "zh" ? "正在加载…" : "Loading…"}
                onChange={onChange}
            />
        </div>
    );
}
