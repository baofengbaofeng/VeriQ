import { ErrorState } from "../../components/ErrorState";
import { Spinner } from "../../components/Spinner";
import { useQueries } from "@tanstack/react-query";
import { tx, useAppLocale } from "../../i18n/locale";
import { useId, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { type ResourceDocumentV1 } from "@veriq/contracts";
import { Section } from "@veriq/ui";
import { Field } from "../../components";
import { type ResourceAdapter, type Resource } from "./adapters";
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
    allowTableExport = false,
}: {
    resource: Resource;
    adapter: ResourceAdapter;
    workspaceId: string;
    signal: AbortSignal;
    content: ResourceDocumentV1;
    allowTableExport?: boolean;
}) {
    useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions),
        [versionId, setVersionId] = useState(resource.latestVersionId ?? ""),
        [other, setOther] = useState("draft");
    useEffect(() => {
        if (!versionId && resource.latestVersionId) setVersionId(resource.latestVersionId);
    }, [resource.latestVersionId, versionId]);
    const baseId = useId(),
        compareId = useId();
    const versions = usePagedOptions({
        queryKey: ["workspace", workspaceId, "history-version-options", resource.id],
        read: (params, signal) => adapter.versionOptions({ ...params, resourceId: resource.id }, signal),
        rowId: (item) => item.id,
        signal,
    });
    const versionBusy = versions.busy;
    const versionError = versions.error;
    const selectedIds = [...new Set([versionId, other === "draft" ? "" : other].filter(Boolean))];
    const details = useQueries({
        queries: selectedIds.map((id) => ({
            queryKey: ["workspace", workspaceId, resource.id, "version", id],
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
    return (
        <>
            <Section title={t("versions")}>
                {versionBusy && !items.length && <Spinner label={t("loading")} />}
                {details.map(
                    (query, i) =>
                        query.error && (
                            <ErrorState key={selectedIds[i]} error={query.error} retry={() => void query.refetch()} />
                        ),
                )}
                {versionError && <ErrorState error={versionError} retry={versions.retry} />}
                {!items.length && !versionBusy && !versionError && <p>{tx("尚无发布版本 / No published versions.")}</p>}
                {!!items.length && (
                    <>
                        <div className="vq-version-comparison">
                            {[
                                {
                                    id: baseId,
                                    label: tx("基础版本 / Base version"),
                                    value: versionId,
                                    emptyValue: "",
                                    emptyLabel: tx("选择 / Select"),
                                    change: (id: string) => {
                                        setVersionId(id);
                                    },
                                },
                                {
                                    id: compareId,
                                    label: tx("比较版本 / Compare with"),
                                    value: other,
                                    emptyValue: "draft",
                                    emptyLabel: tx("当前草稿 / Current draft"),
                                    change: setOther,
                                },
                            ].map((picker) => (
                                <Field key={picker.id} label={picker.label} htmlFor={picker.id}>
                                    <SearchCombobox
                                        id={picker.id}
                                        value={picker.value}
                                        label={
                                            picker.value === picker.emptyValue
                                                ? picker.emptyLabel
                                                : [`v${versionNumber(picker.value)}`, picker.value].join(" · ")
                                        }
                                        options={[
                                            { id: picker.emptyValue, label: picker.emptyLabel },
                                            ...versionOptions.map((item) => ({
                                                id: item.id,
                                                label: `v${item.versionNo} · ${item.id}`,
                                            })),
                                        ]}
                                        search={versions.search}
                                        onSearch={versions.setSearch}
                                        onReset={versions.reset}
                                        onChange={picker.change}
                                        more={versions.more}
                                        less={versions.less}
                                        onMore={versions.loadMore}
                                        onLess={versions.loadLess}
                                        busy={versionBusy}
                                        error={versionError}
                                        errorContent={
                                            versionError && <ErrorState error={versionError} retry={versions.retry} />
                                        }
                                        placeholder={tx("Search versions")}
                                        toggleLabel={picker.label}
                                        loadingLabel={t("loading")}
                                        emptyLabel={tx("No matching versions.")}
                                    />
                                </Field>
                            ))}
                        </div>
                        {selected && compared && <SourceDiff original={originalText} modified={comparedText} />}
                    </>
                )}
            </Section>
            <Section title={t("source")}>
                {!selected && <p>{t("noSource")}</p>}
                {selected && (
                    <GeneratedSources
                        key={versionId}
                        resourceId={resource.id}
                        versionId={versionId}
                        workspaceId={workspaceId}
                        adapter={adapter}
                        signal={signal}
                        allowTableExport={allowTableExport}
                    />
                )}
            </Section>
        </>
    );
}
