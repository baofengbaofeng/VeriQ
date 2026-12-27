import { versionSummary } from "../../components/OptionSummary";
import { ErrorState } from "../../components/ErrorState";
import { Spinner } from "../../components/Spinner";
import { useQueries } from "@tanstack/react-query";
import { tx, useAppLocale } from "../../i18n/locale";
import { useId, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ResourceDocumentV1 } from "@veriq/contracts";
import { SettingsPanel, SettingsTabList } from "../../components/SettingsTabs";
import { useTabAlignedWidth } from "./useTabAlignedWidth";
import { Field } from "../../components";
import type { ResourceAdapter, Resource } from "./adapters";
import { SourceDiff } from "../../components/SourceEditor";
import { SearchCombobox } from "../../components/SearchCombobox";
import { usePagedOptions } from "../../components/PagedSearchCombobox";
import { useEditorTranslationOptions } from "./i18n";
import { GeneratedSources } from "./GeneratedSources";
import { pretty } from "./editor-support";

/**
 * * The published-version selector first reads the resource's lightweight summaries, downloading the corresponding
 * immutable body only when the user chooses a base or comparison version.
 */
export function VersionHistory({
    resource,
    adapter,
    workspaceId,
    signal,
    content,
    active,
    allowTableExport = false,
}: {
    resource: Resource;
    adapter: ResourceAdapter;
    workspaceId: string;
    signal: AbortSignal;
    content: ResourceDocumentV1;
    active: boolean;
    allowTableExport?: boolean;
}) {
    useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions),
        [versionId, setVersionId] = useState(resource.latestVersionId ?? ""),
        [other, setOther] = useState("draft");
    useEffect(() => {
        if (!versionId && resource.latestVersionId) setVersionId(resource.latestVersionId);
    }, [resource.latestVersionId, versionId]);
    const [tab, setTab] = useState<"diff" | "source">("diff");
    const [pickerOpen, setPickerOpen] = useState(false);
    const tabsId = useId();
    const baseId = useId(),
        compareId = useId();
    const versions = usePagedOptions({
        queryKey: ["workspace", workspaceId, "history-version-options", resource.id],
        read: (params, signal) => adapter.versionOptions({ ...params, resourceId: resource.id }, signal),
        enabled: active,
        rowId: (item) => item.id,
        signal,
    });
    const versionBusy = versions.busy;
    const versionError = versions.error;
    const selectedIds = [...new Set([versionId, tab === "diff" && other !== "draft" ? other : ""].filter(Boolean))];
    const details = useQueries({
        queries: selectedIds.map((id) => ({
            queryKey: ["workspace", workspaceId, resource.id, "version", id],
            enabled: active,
            queryFn: ({ signal: qs }: { signal: AbortSignal }) =>
                adapter.version(resource.id, id, AbortSignal.any([signal, qs])),
        })),
    });
    const selected = details[selectedIds.indexOf(versionId)]?.data;
    const compared = other === "draft" ? content : details[selectedIds.indexOf(other)]?.data?.content;
    const originalText = useMemo(() => (selected ? pretty(selected.content) : ""), [selected]);
    const comparedText = useMemo(() => (selected && compared ? pretty(compared) : ""), [selected, compared]);
    const versionOptions = versions.searching ? [] : versions.rows;
    const items = [...versionOptions];
    const versionNumber = (id: string) => items.find((item) => item.id === id)?.versionNo ?? "…";
    const versionColumns = (id: string, number: number | string) => [`v${number}`, id];
    for (const { data } of details) {
        if (data && !items.some((v) => v.id === data.id))
            items.push({
                id: data.id,
                versionNo: data.versionNo,
                sha256: data.sha256,
                resourceId: resource.id,
                resourceName: resource.name,
                resourceKey: resource.key,
                kind: resource.kind,
            });
    }
    const noPublishedVersions =
        !items.length && !selectedIds.length && !versions.search && !versionBusy && !versionError;
    const noVersionsLabel = tx("尚无发布版本 / No published versions.");
    const showPickers = items.length > 0 || !!versions.search;
    const sourceRow = useTabAlignedWidth(
        active && tab === "source" && showPickers ? `${tabsId}-source-tab` : undefined,
    );
    const versionControls = (
        <>
            {versionBusy && !items.length && <Spinner label={t("loading")} />}
            {details.map(
                (query, i) =>
                    query.error && (
                        <ErrorState key={selectedIds[i]} error={query.error} retry={() => void query.refetch()} />
                    ),
            )}
            {versionError && (!showPickers || !pickerOpen) && (
                <ErrorState error={versionError} retry={versions.retry} />
            )}
            {showPickers && (
                <div className="vq-version-comparison" ref={tab === "source" ? sourceRow : undefined}>
                    {[
                        {
                            id: baseId,
                            label: tx("基础版本 / Base version"),
                            value: versionId,
                            emptyValue: "",
                            emptyLabel: tx("选择 / Select"),
                            change: setVersionId,
                        },
                        {
                            id: compareId,
                            label: tx("比较版本 / Compare with"),
                            value: other,
                            emptyValue: "draft",
                            emptyLabel: tx("当前草稿 / Current draft"),
                            change: setOther,
                        },
                    ]
                        .filter((picker) => tab === "diff" || picker.id === baseId)
                        .map((picker) => (
                            <Field key={picker.id} label={picker.label} htmlFor={picker.id}>
                                <SearchCombobox
                                    id={picker.id}
                                    value={picker.value}
                                    portal
                                    columnHeaders={[tx("Version"), tx("Version ID")]}
                                    selectionSummary={versionSummary}
                                    selectedColumns={
                                        picker.value !== picker.emptyValue
                                            ? versionColumns(picker.value, versionNumber(picker.value))
                                            : undefined
                                    }
                                    label={
                                        picker.value === picker.emptyValue
                                            ? picker.emptyLabel
                                            : versionColumns(picker.value, versionNumber(picker.value)).join(" ")
                                    }
                                    options={[
                                        { id: picker.emptyValue, label: picker.emptyLabel },
                                        ...versionOptions.map((item) => {
                                            const columns = versionColumns(item.id, item.versionNo);
                                            return { id: item.id, label: columns.join(" "), columns };
                                        }),
                                    ]}
                                    search={versions.search}
                                    onSearch={versions.setSearch}
                                    onReset={versions.reset}
                                    onOpenChange={setPickerOpen}
                                    onChange={picker.change}
                                    more={versions.more}
                                    loadingMore={versions.loadingMore}
                                    less={versions.less}
                                    onMore={versions.loadMore}
                                    onLess={versions.loadLess}
                                    busy={versionBusy}
                                    error={versionError}
                                    errorContent={
                                        versionError && <ErrorState error={versionError} retry={versions.retry} />
                                    }
                                    singleLineOptions
                                    placeholder={tx("Search versions")}
                                    toggleLabel={picker.label}
                                    loadingLabel={t("loading")}
                                    emptyLabel={tx("No matching versions.")}
                                />
                            </Field>
                        ))}
                </div>
            )}
        </>
    );
    return (
        <div className="vq-resource-version-sections vq-resource-settings-panel">
            <div className="vq-resource-settings-layout">
                <SettingsTabList
                    tabs={[
                        { id: "diff", label: t("versions"), icon: "nav-history" },
                        { id: "source", label: t("source"), icon: "code" },
                    ]}
                    selected={tab}
                    activate={setTab}
                    prefix={tabsId}
                    label={tx("Dataset tab versions")}
                    variant="default"
                />
                <SettingsPanel tab="diff" selected={tab} prefix={tabsId} className="vq-resource-diff-panel">
                    {active && tab === "diff" && (
                        <>
                            {versionControls}
                            {noPublishedVersions && (
                                <div className="vq-version-empty-diff">
                                    <SourceDiff original="" modified="" />
                                    <span role="status">{noVersionsLabel}</span>
                                </div>
                            )}
                            {selected && compared && <SourceDiff original={originalText} modified={comparedText} />}
                        </>
                    )}
                </SettingsPanel>
                <SettingsPanel tab="source" selected={tab} prefix={tabsId} className="vq-resource-source-panel">
                    {active && tab === "source" && (
                        <>
                            {versionControls}
                            {versionId || noPublishedVersions ? (
                                <GeneratedSources
                                    key={versionId}
                                    resourceId={resource.id}
                                    versionId={versionId}
                                    workspaceId={workspaceId}
                                    adapter={adapter}
                                    signal={signal}
                                    allowTableExport={allowTableExport}
                                />
                            ) : (
                                items.length > 0 && <p>{t("noSource")}</p>
                            )}
                        </>
                    )}
                </SettingsPanel>
            </div>
        </div>
    );
}
