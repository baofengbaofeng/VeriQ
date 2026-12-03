import { ErrorState } from "../../components/ErrorState";
import { useCollectionPage } from "../../components/collection-page";
import { tx, useAppLocale } from "../../i18n/locale";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { type FileEntry } from "@veriq/contracts";
import { Section } from "@veriq/ui";
import { Button, Sheet } from "../../components";
import { DataTable } from "../../components/table-view";
import { type ResourceAdapter, type Resource } from "./adapters";
import { Monaco } from "./Monaco";
import { useEditorTranslationOptions } from "./i18n";
import { ResourceTableValue } from "./ResourceTableValue";

/**
 * The generated file list queries only the current page's paths, byte sizes, and digests from the API; raw source
 * is read and verified only when the user opens a file.
 */
export function GeneratedSources({
    resourceId,
    versionId,
    workspaceId,
    adapter,
    signal,
    allowTableExport,
}: {
    resourceId: string;
    versionId: string;
    workspaceId: string;
    adapter: ResourceAdapter;
    signal: AbortSignal;
    allowTableExport: boolean;
}) {
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const [file, setFile] = useState<FileEntry>();
    const files = useCollectionPage({
        queryKey: ["workspace", workspaceId, "compiled-files", resourceId, versionId],
        queryFn: ({ pageParam, signal: qs }) =>
            adapter.sourcePage(resourceId, versionId, pageParam, AbortSignal.any([signal, qs])),
    });
    const rows = files.data?.items ?? [];
    const label = tx("保留文件 / Retained file");
    return (
        <>
            <DataTable
                label={label}
                view={{ ...files.view, rows }}
                searchLabel={tx("Search files")}
                busy={files.isFetching || files.isError}
                beforeDownload={
                    <Button
                        size="regular"
                        tone="secondary"
                        className="vq-workspace-table-tool"
                        onClick={() => {
                            files.view.setSearch("");
                            files.view.setPage(1);
                        }}
                    >
                        {tx("See all")}
                    </Button>
                }
                exportAllowed={allowTableExport}
                exportColumns={[
                    { label: tx("File path"), value: (row) => row.path },
                    { label: tx("Size (bytes)"), value: (row) => row.sizeBytes },
                    { label: "SHA-256", value: (row) => row.sha256 },
                ]}
            >
                {files.isFetching && <p role="status">{t("loading")}</p>}
                {files.error && <ErrorState error={files.error} retry={() => void files.refetch()} />}
                <div className="table-scroll vq-resource-table-scroll">
                    <table aria-label={label} className="vq-generated-files-table">
                        <thead>
                            <tr>
                                <th scope="col">{tx("File path")}</th>
                                <th scope="col">{tx("Size (bytes)")}</th>
                                <th scope="col">SHA-256</th>
                                <th scope="col" className="vq-resource-actions-column">
                                    {tx("Actions")}
                                </th>
                            </tr>
                        </thead>
                        <tbody>
                            {!rows.length && !files.isFetching && !files.isError && (
                                <tr>
                                    <td colSpan={4} className="vq-table-empty">
                                        {tx("No generated files.")}
                                    </td>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.path}>
                                    <td>
                                        <code title={row.path}>{row.path}</code>
                                    </td>
                                    <td>{row.sizeBytes}</td>
                                    <td>
                                        <code className="vq-generated-file-hash" title={row.sha256}>
                                            {row.sha256}
                                        </code>
                                    </td>
                                    <td className="vq-resource-actions-column">
                                        <Button
                                            tone="secondary"
                                            size="compact"
                                            className="vq-icon-button"
                                            aria-label={tx("View source")}
                                            title={tx("View source")}
                                            onClick={() => setFile(row)}
                                        >
                                            <svg
                                                aria-hidden="true"
                                                width="16"
                                                height="16"
                                                viewBox="0 0 24 24"
                                                fill="none"
                                                stroke="currentColor"
                                                strokeWidth="1.5"
                                            >
                                                <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
                                                <circle cx="12" cy="12" r="3" />
                                            </svg>
                                        </Button>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </DataTable>
            <Sheet
                open={!!file}
                onOpenChange={(open) => {
                    if (!open) setFile(undefined);
                }}
                title={tx("View source")}
                description={file?.path}
                size="third"
                resizable
            >
                {file && (
                    <GeneratedSource
                        key={file.path}
                        file={file}
                        resourceId={resourceId}
                        versionId={versionId}
                        workspaceId={workspaceId}
                        adapter={adapter}
                        signal={signal}
                    />
                )}
            </Sheet>
        </>
    );
}

function GeneratedSource({
    file,
    resourceId,
    versionId,
    workspaceId,
    adapter,
    signal,
}: {
    file: FileEntry;
    resourceId: string;
    versionId: string;
    workspaceId: string;
    adapter: ResourceAdapter;
    signal: AbortSignal;
}) {
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const source = useQuery({
        queryKey: ["workspace", workspaceId, "compiled-source", resourceId, versionId, file.path, file.sha256],
        queryFn: ({ signal: qs }) => adapter.source(resourceId, versionId, file, AbortSignal.any([signal, qs])),
    });
    return (
        <div className="vq-generated-source-viewer">
            {source.isFetching && <p role="status">{t("loading")}</p>}
            {source.error && <ErrorState error={source.error} retry={() => void source.refetch()} />}
            {source.data !== undefined && (
                <Monaco
                    value={source.data}
                    language="typescript"
                    readOnly
                    automaticTabNavigation
                    label="Generated TypeScript read only"
                />
            )}
        </div>
    );
}

export function Impact({
    resource,
    adapter,
    workspaceId,
    signal,
    allowTableExport,
}: {
    resource: Resource;
    adapter: ResourceAdapter;
    workspaceId: string;
    signal: AbortSignal;
    allowTableExport: boolean;
}) {
    useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const dependents = useCollectionPage({
        queryKey: ["workspace", workspaceId, "dependents", resource.id],
        queryFn: ({ pageParam, signal: qs }) =>
            adapter.dependents(resource.id, pageParam, AbortSignal.any([signal, qs])),
    });
    const items = dependents.data?.items ?? [];
    const label = tx("引用影响 / Reference impact");
    return (
        <Section title={label}>
            <DataTable
                label={label}
                view={{ ...dependents.view, rows: items }}
                searchLabel={tx("Search references")}
                busy={dependents.isFetching || dependents.isError}
                exportAllowed={allowTableExport}
                beforeDownload={
                    <Button
                        size="regular"
                        tone="secondary"
                        className="vq-workspace-table-tool"
                        onClick={() => {
                            dependents.view.setSearch("");
                            dependents.view.setPage(1);
                        }}
                    >
                        {tx("See all")}
                    </Button>
                }
                exportColumns={[
                    { label: t("columnName"), value: (row) => row.name },
                    { label: t("columnKey"), value: (row) => row.key },
                    { label: t("columnKind"), value: (row) => t(`kinds.${row.kind}`) },
                    { label: t("columnStatus"), value: (row) => t(`statuses.${row.status}`) },
                ]}
            >
                {dependents.isPending && <p role="status">{tx("正在加载 / Loading…")}</p>}
                {dependents.error && <ErrorState error={dependents.error} retry={() => void dependents.refetch()} />}
                <div className="table-scroll vq-resource-table-scroll">
                    <table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{t("columnName")}</th>
                                <th scope="col">{t("columnKey")}</th>
                                <th scope="col">{t("columnKind")}</th>
                                <th scope="col">{t("columnStatus")}</th>
                            </tr>
                        </thead>
                        <tbody>
                            {dependents.isSuccess && !items.length && (
                                <tr>
                                    <td colSpan={4} className="vq-table-empty">
                                        {tx("没有已发布资源引用此资源 / No published dependents.")}
                                    </td>
                                </tr>
                            )}
                            {items.map((r) => (
                                <tr key={r.id}>
                                    <td>
                                        <ResourceTableValue value={r.name} label={t("columnName")} />
                                    </td>
                                    <td>
                                        <ResourceTableValue value={r.key} label={t("columnKey")} />
                                    </td>
                                    <td>{t(`kinds.${r.kind}`)}</td>
                                    <td>
                                        <span className="vq-state" data-status={r.status}>
                                            {t(`statuses.${r.status}`)}
                                        </span>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </DataTable>
        </Section>
    );
}
