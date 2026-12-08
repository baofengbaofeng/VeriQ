import { Tooltip } from "../../components/Tooltip";
import { Spinner } from "../../components/Spinner";
import { StatusTag } from "../../components/StatusTag";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { TableResetButton } from "../../components/TableFilters";
import { IconButton } from "../../components/Button";
import { ErrorState } from "../../components/ErrorState";
import { useCollectionPage } from "../../components/collection-page";
import { tx, useAppLocale } from "../../i18n/locale";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { type FileEntry } from "@veriq/contracts";
import { Section } from "@veriq/ui";
import { Sheet } from "../../components";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { type ResourceAdapter, type Resource } from "./adapters";
import { SourceEditor } from "../../components/SourceEditor";
import { useEditorTranslationOptions } from "./i18n";
import { ResourceTableValue } from "./ResourceTableValue";
import { resourceStatusTones } from "./editor-support";
import icons from "../../styles/admin-icons.svg?no-inline";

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
                    <TableResetButton
                        onReset={() => {
                            files.view.setSearch("");
                            files.view.setPage(1);
                        }}
                    />
                }
                exportAllowed={allowTableExport}
                exportColumns={[
                    { label: tx("File path"), value: (row) => row.path },
                    { label: tx("Size (bytes)"), value: (row) => row.sizeBytes },
                    { label: "SHA-256", value: (row) => row.sha256 },
                ]}
            >
                {files.error && <ErrorState error={files.error} retry={() => void files.refetch()} />}
                <TableViewport className="vq-resource-table-scroll">
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("File path")}</th>
                                <th scope="col">{tx("Size (bytes)")}</th>
                                <th scope="col">SHA-256</th>
                                <TableActionHeader scope="col" />
                            </tr>
                        </thead>
                        <TableBody columns={4} loading={files.isFetching && !rows.length} loadingLabel={t("loading")}>
                            {!rows.length && !files.isFetching && !files.isError && (
                                <tr>
                                    <TableStateCell colSpan={4}>{tx("No generated files.")}</TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.path}>
                                    <td>
                                        <Tooltip content={row.path}>
                                            <code>{row.path}</code>
                                        </Tooltip>
                                    </td>
                                    <td>{row.sizeBytes}</td>
                                    <td>
                                        <Tooltip content={row.sha256}>
                                            <code className="vq-generated-file-hash">{row.sha256}</code>
                                        </Tooltip>
                                    </td>
                                    <TableActionCell>
                                        <IconButton
                                            tone="secondary"
                                            aria-label={tx("View source")}
                                            tooltip={tx("View source")}
                                            onClick={() => setFile(row)}
                                        >
                                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                                                <use href={`${icons}#view`} />
                                            </svg>
                                        </IconButton>
                                    </TableActionCell>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
            <Sheet
                open={!!file}
                onOpenChange={(open) => {
                    if (!open) setFile(undefined);
                }}
                title={tx("View source")}
                description={file?.path}
                size="narrow"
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
            {source.isFetching && <Spinner label={t("loading")} />}
            {source.error && <ErrorState error={source.error} retry={() => void source.refetch()} />}
            {source.data !== undefined && (
                <SourceEditor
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
                    <TableResetButton
                        onReset={() => {
                            dependents.view.setSearch("");
                            dependents.view.setPage(1);
                        }}
                    />
                }
                exportColumns={[
                    { label: t("columnName"), value: (row) => row.name },
                    { label: t("columnKey"), value: (row) => row.key },
                    { label: t("columnKind"), value: (row) => t(`kinds.${row.kind}`) },
                    { label: t("columnStatus"), value: (row) => t(`statuses.${row.status}`) },
                ]}
            >
                {dependents.error && <ErrorState error={dependents.error} retry={() => void dependents.refetch()} />}
                <TableViewport className="vq-resource-table-scroll">
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{t("columnName")}</th>
                                <th scope="col">{t("columnKey")}</th>
                                <th scope="col">{t("columnKind")}</th>
                                <th scope="col">{t("columnStatus")}</th>
                            </tr>
                        </thead>
                        <TableBody columns={4} loading={dependents.isFetching && !items.length}>
                            {dependents.isSuccess && !items.length && (
                                <tr>
                                    <TableStateCell colSpan={4}>
                                        {tx("没有已发布资源引用此资源 / No published dependents.")}
                                    </TableStateCell>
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
                                        <StatusTag tone={resourceStatusTones[r.status]}>
                                            {t(`statuses.${r.status}`)}
                                        </StatusTag>
                                    </td>
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </Section>
    );
}
