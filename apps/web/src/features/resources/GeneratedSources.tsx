import { Tooltip } from "../../components/Tooltip";
import { Spinner } from "../../components/Spinner";
import { StatusTag } from "../../components/StatusTag";
import { IconLink, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { TableFilters, TableResetButton } from "../../components/TableFilters";
import { IconButton } from "../../components/Button";
import { ErrorState } from "../../components/ErrorState";
import { useCollectionPage } from "../../components/collection-page";
import { tx, useAppLocale } from "../../i18n/locale";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { FileEntry } from "@veriq/contracts";
import { Sheet } from "../../components";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import type { ResourceAdapter, Resource } from "./adapters";
import { SourceEditor } from "../../components/SourceEditor";
import { useEditorTranslationOptions } from "./i18n";
import { ResourceTableValue } from "./ResourceTableValue";
import { resourceKinds } from "./ResourceForms";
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
    const { t, i18n } = useTranslation(undefined, useEditorTranslationOptions);
    const [file, setFile] = useState<FileEntry>();
    const files = useCollectionPage({
        sorting: { table: "sources", fields: { sizeBytes: tx("Size (KB)") } },
        enabled: !!versionId,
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
                view={versionId ? { ...files.view, rows } : undefined}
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
                    { label: tx("Size (KB)"), value: (row) => row.sizeBytes / 1024 },
                    { label: "SHA-256", value: (row) => row.sha256 },
                ]}
            >
                {files.error && <ErrorState error={files.error} retry={() => void files.refetch()} />}
                <TableViewport className="vq-resource-table-scroll">
                    <Table aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("File path")}</th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Size (KB)")}
                                </th>
                                <th scope="col">SHA-256</th>
                                <TableActionHeader scope="col" />
                            </tr>
                        </thead>
                        <TableBody columns={4} loading={files.isFetching && !rows.length} loadingLabel={t("loading")}>
                            {!rows.length && !files.isFetching && !files.isError && (
                                <tr>
                                    <TableStateCell colSpan={4}>
                                        {versionId
                                            ? tx("No generated files.")
                                            : tx("尚无发布版本 / No published versions.")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {rows.map((row) => (
                                <tr key={row.path}>
                                    <td>
                                        <Tooltip content={row.path}>
                                            <code>{row.path}</code>
                                        </Tooltip>
                                    </td>
                                    <td>
                                        {(row.sizeBytes / 1024).toLocaleString(i18n.language, {
                                            maximumFractionDigits: 3,
                                        })}
                                    </td>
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
                    language="javascript"
                    readOnly
                    automaticTabNavigation
                    label="Generated JavaScript read only"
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
    active,
}: {
    resource: Resource;
    adapter: ResourceAdapter;
    workspaceId: string;
    signal: AbortSignal;
    allowTableExport: boolean;
    active: boolean;
}) {
    useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const [kinds, setKinds] = useState<string[]>([]);
    const [status, setStatus] = useState<Resource["status"] | "">("");
    const dependents = useCollectionPage({
        sorting: {
            table: "dependents",
            fields: {
                status: t("columnStatus"),
                kind: t("columnKind"),
                ...(!adapter.readOnly && { createdAt: tx("Created") }),
            },
        },
        queryKey: ["workspace", workspaceId, "dependents", resource.id, kinds, status],
        queryFn: ({ pageParam, signal: qs }) =>
            adapter.dependents(
                resource.id,
                { ...pageParam, kinds: kinds.join(",") || undefined, status: status || undefined },
                AbortSignal.any([signal, qs]),
            ),
        enabled: active,
    });
    const items = dependents.data?.items ?? [];
    const label = tx("引用影响 / Reference impact");
    return (
        <DataTable
            label={label}
            view={{ ...dependents.view, rows: items }}
            searchLabel={tx("Search references")}
            busy={dependents.isFetching || dependents.isError}
            exportAllowed={allowTableExport}
            beforeDownload={
                <TableFilters
                    filters={[
                        {
                            label: t("columnKind"),
                            multiple: true,
                            choices: resourceKinds.map((kind) => [kind, t(`kinds.${kind}`)] as const),
                            value: kinds,
                            onChange: setKinds,
                        },
                        {
                            label: t("columnStatus"),
                            choices: [
                                ["", tx("All")],
                                ...Object.keys(resourceStatusTones).map(
                                    (value) => [value, t(`statuses.${value}`)] as const,
                                ),
                            ],
                            value: status,
                            onChange: (value) => setStatus(value as Resource["status"] | ""),
                        },
                    ]}
                    onReset={() => {
                        setKinds([]);
                        setStatus("");
                        dependents.view.setSearch("");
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
                            <th scope="col" className="vq-table-center vq-table-compact">
                                {t("columnStatus")}
                            </th>
                        </tr>
                    </thead>
                    <TableBody columns={4} loading={dependents.isFetching && !items.length}>
                        {dependents.isSuccess && !items.length && (
                            <tr>
                                <TableStateCell colSpan={4}>
                                    {kinds.length || status || dependents.params.q
                                        ? tx("No matching references.")
                                        : tx("没有已发布资源引用此资源 / No published dependents.")}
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
    );
}

const browserNames = { chromium: "Chromium", firefox: "Firefox", webkit: "WebKit" } as const;

/**
 * Plans pin a published suite version and can still reference it after archival.
 */
export function SuitePlanImpact({
    resourceId,
    workspaceId,
    read,
    signal,
    allowTableExport,
    active,
}: {
    resourceId: string;
    workspaceId: string;
    read: NonNullable<ResourceAdapter["suitePlans"]>;
    signal: AbortSignal;
    allowTableExport: boolean;
    active: boolean;
}) {
    const { language } = useAppLocale();
    const [status, setStatus] = useState("");
    const plans = useCollectionPage({
        sorting: {
            table: "linkedPlans",
            fields: { archived: tx("Status"), policy: tx("Overlap policy"), createdAt: tx("Created") },
        },
        queryKey: ["workspace", workspaceId, "suite-plan-impact", resourceId, status],
        enabled: active,
        queryFn: ({ pageParam, signal: qs }) =>
            read(
                resourceId,
                { ...pageParam, archived: status ? status === "archived" : undefined },
                AbortSignal.any([signal, qs]),
            ),
    });
    const label = tx("引用影响 / Reference impact");
    const stateLabel = (archived: boolean) => tx(archived ? "归档 / Archived" : "Active plan");
    const rows = plans.data?.items ?? [];
    type Plan = (typeof rows)[number];
    const browsers = (plan: Plan) =>
        plan.browsers.map((browser) => browserNames[browser]).join(language === "zh" ? "、" : ", ");
    const environment = (plan: Plan) =>
        plan.environmentVersion
            ? `${plan.environmentVersion.resourceName} · v${plan.environmentVersion.versionNo}`
            : plan.environmentVersionId;
    return (
        <DataTable
            label={label}
            view={{ ...plans.view, rows }}
            searchLabel={tx("Search execution plans")}
            busy={plans.isFetching || plans.isError}
            exportAllowed={allowTableExport}
            beforeDownload={
                <TableFilters
                    filters={[
                        {
                            label: tx("Status"),
                            value: status,
                            choices: [
                                ["", tx("Table show all")],
                                ["active", stateLabel(false)],
                                ["archived", stateLabel(true)],
                            ],
                            onChange: setStatus,
                        },
                    ]}
                    onReset={() => {
                        setStatus("");
                        plans.view.setSearch("");
                    }}
                />
            }
            exportColumns={[
                { label: tx("Plan name"), value: (row) => row.name },
                {
                    label: tx("Suite version"),
                    value: (row) => (row.suiteVersionNo ? `v${row.suiteVersionNo}` : row.suiteVersionId),
                },
                { label: tx("Environment version"), value: environment },
                { label: tx("浏览器 / Browsers"), value: browsers },
                { label: tx("Overlap policy"), value: (row) => tx(`Overlap: ${row.overlapPolicy}`) },
                { label: tx("Status"), value: (row) => stateLabel(row.archived) },
            ]}
        >
            {plans.error && <ErrorState error={plans.error} retry={() => void plans.refetch()} />}
            <TableViewport className="vq-resource-table-scroll">
                <Table aria-label={label}>
                    <thead>
                        <tr>
                            <th scope="col">{tx("Plan name")}</th>
                            <th scope="col" className="vq-table-compact">
                                {tx("Suite version")}
                            </th>
                            <th scope="col">{tx("Environment version")}</th>
                            <th scope="col">{tx("浏览器 / Browsers")}</th>
                            <th scope="col" className="vq-table-compact">
                                {tx("Overlap policy")}
                            </th>
                            <th scope="col" className="vq-table-center vq-table-compact">
                                {tx("Status")}
                            </th>
                            <TableActionHeader />
                        </tr>
                    </thead>
                    <TableBody columns={7} loading={plans.isFetching && !rows.length}>
                        {plans.isSuccess && !rows.length && (
                            <tr>
                                <TableStateCell colSpan={7}>{tx("No matching execution plans.")}</TableStateCell>
                            </tr>
                        )}
                        {rows.map((plan) => (
                            <tr key={plan.id}>
                                <td>{plan.name}</td>
                                <td className="vq-suite-impact-version">
                                    {plan.suiteVersionNo ? (
                                        <Tooltip focusable content={plan.suiteVersionId}>
                                            <span>v{plan.suiteVersionNo}</span>
                                        </Tooltip>
                                    ) : (
                                        <ResourceTableValue value={plan.suiteVersionId} label={tx("Suite version")} />
                                    )}
                                </td>
                                <td>
                                    {plan.environmentVersion ? (
                                        <Tooltip focusable content={plan.environmentVersionId}>
                                            <span>{environment(plan)}</span>
                                        </Tooltip>
                                    ) : (
                                        <ResourceTableValue
                                            value={plan.environmentVersionId}
                                            label={tx("Environment version")}
                                        />
                                    )}
                                </td>
                                <td>{browsers(plan)}</td>
                                <td>{tx(`Overlap: ${plan.overlapPolicy}`)}</td>
                                <td>
                                    <StatusTag tone={plan.archived ? "neutral" : "success"}>
                                        {stateLabel(plan.archived)}
                                    </StatusTag>
                                </td>
                                <TableActionCell>
                                    <Tooltip content={tx("View plan")}>
                                        <IconLink
                                            to={
                                                `/execution-plans?workspaceId=${encodeURIComponent(workspaceId)}` +
                                                `&planId=${encodeURIComponent(plan.id)}`
                                            }
                                            aria-label={`${tx("View plan")} · ${plan.name}`}
                                        >
                                            <svg aria-hidden="true" width="16" height="16">
                                                <use href={`${icons}#view`} />
                                            </svg>
                                        </IconLink>
                                    </Tooltip>
                                </TableActionCell>
                            </tr>
                        ))}
                    </TableBody>
                </Table>
            </TableViewport>
        </DataTable>
    );
}
