import { PageLoading } from "../../components/PageLoading";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { IconLink, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { StatusTag } from "../../components/StatusTag";
import { FormDialog } from "../../components/FormDialog";
import { ErrorState, requestErrorMessage } from "../../components/ErrorState";
import { canExportWorkspaceTable } from "../workspaces/workspace-access";
import { useCollectionPage } from "../../components/collection-page";
import { TemporaryTableScope } from "../temporary-tables/temporary-table";
import { ResourceSelectItem, ResourceSelect } from "./ResourceSelect";
import { tx, useAppLocale } from "../../i18n/locale";
import { useId, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useReactTable, getCoreRowModel, flexRender, type ColumnDef } from "@tanstack/react-table";
import { useTranslation } from "react-i18next";
import { validateSchema, type ResourceKind } from "@veriq/contracts";
import { DialogActions, Section } from "@veriq/ui";
import { type Workspace } from "../workspaces/adapters";
import { ApiError } from "../../transport/api";
import { Button, Field, Select, SelectItem, Sheet, Tooltip } from "../../components";
import adminIcons from "../../styles/admin-icons.svg?no-inline";
import { TableFilters } from "../../components/TableFilters";
import { useOperationFeedback } from "../../components/operation-feedback";
import {
    TableViewport,
    Table,
    TableStateCell,
    DataTable,
    TableBody,
    type TableExportColumn,
} from "../../components/table-view";
import { type ResourceAdapter, type Resource } from "./adapters";
import { resourceDetailHref } from "./resource-routes";
import { type DatasetListPosition } from "./datasets/dataset-routes";
import {
    datasetCreationFormats,
    defaultDatasetCreationFormat,
    newDocument,
    resourceKinds,
    type DatasetCreationFormat,
} from "./ResourceForms";
import { useEditorTranslationOptions } from "./i18n";
import "./resources.css";
import "./resource-console.css";
import { datasetDialogSelect, DatasetCopyForm } from "./datasets/DatasetCopyForm";
import { ResourceTableValue } from "./ResourceTableValue";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { DraftLoader } from "./ResourceEditorView";
import {
    editableRole,
    ResourceLifetime,
    resourceStatusTones,
    resourceTitle,
    usesLocalizedHeading,
} from "./editor-support";

const allResourceStatuses = "ALL";

const resourceStatuses = ["DRAFT", "PUBLISHED", "ARCHIVED"] as const;

type ResourceWorkspaceViewProps = {
    workspace: Workspace;
    adapter: ResourceAdapter;
    signal?: AbortSignal;
    library?: boolean;
    workspaceControls?: React.ReactNode;
    fixedKind?: ResourceKind;
    webConsole?: boolean;
    datasetPosition?: DatasetListPosition;
    onListPositionChange?: (position: DatasetListPosition) => void;
    openDataset?: (id: string, position: DatasetListPosition) => void;
};

/**
 * Reads the resource table per workspace and manages creation and editing. Web-specific pages bind the current kind,
 * while the element catalog and desktop entries keep using inline creation and ID entries.
 * After the creation result is confirmed, open a fresh edit drawer and return focus to the list entry on exit; the
 * desktop reuses the host's existing drawer position and page layout.
 */
export function ResourceWorkspaceView(props: ResourceWorkspaceViewProps) {
    return (
        <TemporaryTableScope workspaceId={props.workspace.id} transport={props.adapter.temporaryTables}>
            <ResourceLifetime parent={props.signal} fallback={props.webConsole ? <PageLoading /> : undefined}>
                {(signal) => <ResourceWorkspaceContent {...props} signal={signal} />}
            </ResourceLifetime>
        </TemporaryTableScope>
    );
}

function ResourceWorkspaceContent({
    workspaceControls,
    library = workspaceControls !== undefined,
    workspace,
    adapter,
    signal,
    fixedKind,
    webConsole = false,
    datasetPosition,
    onListPositionChange,
    openDataset,
}: ResourceWorkspaceViewProps & { signal: AbortSignal }) {
    const formatTime = useTableTimestamp();
    const { language } = useAppLocale();
    const client = useQueryClient(),
        { t } = useTranslation(undefined, useEditorTranslationOptions);
    const { showSuccess, showFailure, showPending } = useOperationFeedback();
    const [creating, setCreating] = useState(false);
    const catalog = webConsole && fixedKind === "ELEMENT_CATALOG";
    const datasetToolbar = webConsole && fixedKind === "DATASET";
    const modernToolbar = webConsole && !!fixedKind;
    const createInDialog = library && modernToolbar;
    const creatingPage = creating && !createInDialog;
    const suiteList = webConsole && fixedKind === "SUITE" && !creatingPage;
    const caseList = webConsole && fixedKind === "CASE" && !creatingPage;
    const managedList = suiteList || caseList;
    const validateCreateFields = modernToolbar && !datasetToolbar && !suiteList;
    const heading = useRef<HTMLHeadingElement>(null);
    const newResource = useRef<HTMLButtonElement>(null);
    const copyDatasetButton = useRef<HTMLButtonElement>(null);
    const createRequest = useRef(false);
    const copyRequest = useRef(false);
    const listReadAllowed = useRef(true);
    const [readDeniedAt, setReadDeniedAt] = useState(0);
    const createdDataset = useRef<Resource | null>(null);
    const copiedResource = useRef<Resource | null>(null);
    const writeScope = useRef({ workspace, adapter, signal });
    // Workspace archiving or role changes may keep the same page instance, so operation confirmation and copy-drawer
    // close must read the latest committed page permission.
    useLayoutEffect(() => {
        writeScope.current = { workspace, adapter, signal };
    }, [workspace, adapter, signal]);
    function canWrite(kind: ResourceKind) {
        const current = writeScope.current;
        return (
            !signal.aborted &&
            current.signal === signal &&
            current.workspace.id === workspace.id &&
            current.adapter === adapter &&
            listReadAllowed.current &&
            !current.adapter.readOnly &&
            editableRole(current.workspace, kind)
        );
    }
    // Returning actively restores focus to the create button; right after a successful submission, open the edit
    // drawer, avoiding a second focus grab after the drawer takes over.
    const returnToList = useRef(false);
    useLayoutEffect(() => {
        if (!creatingPage && returnToList.current) {
            returnToList.current = false;
            newResource.current?.focus();
        }
    }, [creatingPage]);
    const keyFieldId = useId();
    const nameFieldId = useId();
    const kindFieldId = useId();
    const formatFieldId = useId();
    const [invalidCreateFields, setInvalidCreateFields] = useState({ key: false, name: false });
    const kindFilterId = useId();
    const statusFilterId = useId();
    const [filterKind, setFilterKind] = useState<ResourceKind | "">(""),
        [datasetFormat, setDatasetFormat] = useState<DatasetCreationFormat>(defaultDatasetCreationFormat),
        [selectedCreateKind, setSelectedCreateKind] = useState<ResourceKind>("CASE"),
        [key, setKey] = useState(""),
        [name, setName] = useState(""),
        [copying, setCopying] = useState(false),
        [copyBusy, setCopyBusy] = useState(false),
        [selected, setSelected] = useState<Resource | null>(null),
        [statusFilter, setStatusFilter] = useState<string>(
            resourceStatuses.find((status) => status === datasetPosition?.status) ?? "",
        ),
        [busy, setBusy] = useState(false);
    // Only the aggregate entry allows filtering and switching the creation kind; a dedicated page's query key and
    // submission body both use the fixed kind provided by the route directly.
    const kind = fixedKind ?? filterKind;
    const createKind = fixedKind ?? selectedCreateKind;
    const resources = useCollectionPage({
        sorting: {
            table: fixedKind ? `resources.${fixedKind}` : "resources",
            fields: {
                status: t("columnStatus"),
                ...(!adapter.readOnly && { createdAt: tx("Created") }),
                ...(managedList && { version: t("suiteList.latestVersion"), updatedAt: t("suiteList.draftUpdatedAt") }),
                ...(catalog && { updatedAt: t("catalogList.lastSaved") }),
                ...(datasetToolbar && { updatedAt: t("datasetList.lastSaved") }),
            },
        },
        queryKey: ["workspace", workspace.id, "resources", kind, statusFilter],
        initial: datasetPosition,
        queryFn: ({ pageParam, signal: request }) =>
            adapter.list(
                {
                    ...pageParam,
                    kind: kind || undefined,
                    status: resourceStatuses.find((status) => status === statusFilter),
                },
                AbortSignal.any([signal, request]),
            ),
    });
    const deniedError = resources.error instanceof ApiError && [401, 403, 404].includes(resources.error.status);
    const accessDenied = deniedError || (readDeniedAt > 0 && resources.dataUpdatedAt <= readDeniedAt);
    // After losing read permission, immediately remove the old list and edit entries; switching query keys must not
    // restore permission from old caches, and a successful server re-read must be awaited.
    useLayoutEffect(() => {
        listReadAllowed.current = !accessDenied;
        if (deniedError) {
            setReadDeniedAt(resources.errorUpdatedAt);
            client.removeQueries({ queryKey: ["workspace", workspace.id], type: "inactive" });
        }
        if (accessDenied) {
            setCreating(false);
            setSelected(null);
        }
    }, [accessDenied, client, deniedError, resources.errorUpdatedAt, workspace.id]);
    const view = {
        ...resources.view,
        page: accessDenied ? 1 : resources.view.page,
        pageCount: accessDenied ? 1 : resources.view.pageCount,
        filteredCount: accessDenied ? 0 : resources.view.filteredCount,
        setSearch: (value: string) => resources.view.setSearch(Array.from(value).slice(0, 254).join("")),
        rows: accessDenied ? [] : (resources.data?.items ?? []),
    };
    useEffect(() => {
        if (catalog && resources.isSuccess && !resources.isFetching && view.page > view.pageCount)
            view.setPage(view.pageCount);
    }, [catalog, resources.isSuccess, resources.isFetching, view.page, view.pageCount, view.setPage]);
    const listPosition = useMemo<DatasetListPosition>(
        () => ({
            workspaceId: workspace.id,
            status: statusFilter,
            search: view.search,
            page: view.page,
            pageSize: view.pageSize,
        }),
        [statusFilter, view.page, view.pageSize, view.search, workspace.id],
    );
    useEffect(() => {
        if (!accessDenied) onListPositionChange?.(listPosition);
    }, [accessDenied, listPosition, onListPositionChange]);
    const selectStatus = (value: string) => {
        setStatusFilter(value);
        view.setPage(1);
    };
    const refresh = () => client.invalidateQueries({ queryKey: ["workspace", workspace.id] });
    const datasetColumns = useMemo(() => {
        // The table and CSV share the same summary wording and formatting rules, so downloads always match the
        // visible columns and follow the UI's language and time zone.
        const locale = language === "zh" ? "zh-CN" : "en";
        const number = new Intl.NumberFormat(locale);
        return {
            format: {
                label: t("datasetList.format"),
                value: ({ datasetSummary }: Resource) =>
                    datasetSummary ? t(`datasetList.formats.${datasetSummary.format}`) : undefined,
            },
            size: {
                label: t("datasetList.size"),
                value: ({ datasetSummary }: Resource) => {
                    if (!datasetSummary) return undefined;
                    const { fieldCount, entryCount, format } = datasetSummary;
                    const fields = t("datasetList.fields", { count: fieldCount, number: number.format(fieldCount) });
                    // Dynamic sources show the declared field count and a dynamic marker; static sources show the
                    // count of table rows or tree nodes, including zero.
                    const entries =
                        entryCount === undefined
                            ? t("datasetList.dynamic")
                            : t(format === "STATIC_TREE" ? "datasetList.nodes" : "datasetList.rows", {
                                  count: entryCount,
                                  number: number.format(entryCount),
                              });
                    return `${fields} · ${entries}`;
                },
            },
            lastSaved: {
                label: t("datasetList.lastSaved"),
                value: ({ datasetSummary }: Resource) =>
                    datasetSummary ? formatTime(datasetSummary.lastSavedAt) : undefined,
            },
            pending: t("datasetList.pending"),
        };
    }, [language, t, formatTime]);
    const catalogColumns = useMemo(() => {
        const locale = language === "zh" ? "zh-CN" : "en";
        const number = new Intl.NumberFormat(locale);
        return {
            elements: {
                label: t("catalogList.elements"),
                value: ({ catalogSummary }: Resource) =>
                    catalogSummary ? number.format(catalogSummary.elementCount) : undefined,
            },
            references: {
                label: t("catalogList.references"),
                value: ({ catalogSummary }: Resource) =>
                    catalogSummary ? number.format(catalogSummary.referenceCount) : undefined,
            },
            modifiedBy: {
                label: t("catalogList.modifiedBy"),
                value: ({ catalogSummary }: Resource) => catalogSummary?.lastModifiedBy.displayName,
            },
            lastSaved: {
                label: t("catalogList.lastSaved"),
                value: ({ catalogSummary }: Resource) =>
                    catalogSummary ? formatTime(catalogSummary.lastSavedAt) : undefined,
            },
        };
    }, [language, t, formatTime]);
    const orderedColumns = useMemo(() => {
        const locale = language === "zh" ? "zh-CN" : "en";
        const number = new Intl.NumberFormat(locale);
        const summary = (resource: Resource) => (caseList ? resource.caseSummary : resource.suiteSummary);
        return {
            summary,
            draftCount: {
                label: caseList ? tx("Case draft step count") : t("suiteList.draftCaseCount"),
                value: (resource: Resource) => {
                    const count = caseList
                        ? resource.caseSummary?.draftStepCount
                        : resource.suiteSummary?.draftCaseCount;
                    return count === undefined ? undefined : number.format(count);
                },
            },
            latestVersion: {
                label: t("suiteList.latestVersion"),
                value: (resource: Resource) => {
                    const version = summary(resource)?.latestPublishedVersion;
                    return version ? `v${version.versionNo}` : undefined;
                },
            },
            draftUpdatedAt: {
                label: t("suiteList.draftUpdatedAt"),
                value: (resource: Resource) => {
                    const value = summary(resource)?.draftUpdatedAt;
                    return value ? formatTime(value) : undefined;
                },
            },
            unpublishedChanges: {
                label: t("orderedList.unpublishedChanges"),
                value: (resource: Resource) => {
                    const changes = summary(resource)?.hasUnpublishedChanges;
                    return changes === undefined ? undefined : t(changes ? "orderedList.yes" : "orderedList.no");
                },
            },
            versionHint: (
                version: { publishedAt: string; stepCount: number } | { publishedAt: string; caseCount: number },
            ) =>
                "stepCount" in version
                    ? tx("Case version summary", {
                          publishedAt: formatTime(version.publishedAt),
                          count: number.format(version.stepCount),
                      })
                    : t("suiteList.versionHint", {
                          publishedAt: formatTime(version.publishedAt),
                          caseCount: number.format(version.caseCount),
                      }),
        };
    }, [caseList, language, t, formatTime]);
    const columns = useMemo<ColumnDef<Resource>[]>(() => {
        const firstKey = library ? "name" : "key";
        const secondKey = library ? "key" : "name";
        const datasetActions = fixedKind === "DATASET" || (webConsole && !!fixedKind);
        const cols: ColumnDef<Resource>[] = [
            {
                header: t(library ? "columnName" : "columnKey"),
                accessorKey: firstKey,
                cell: (info) => {
                    const value = String(info.getValue());
                    const open = datasetActions ? undefined : () => setSelected(info.row.original);
                    if (webConsole)
                        return (
                            <ResourceTableValue
                                value={value}
                                label={t(library ? "columnName" : "columnKey")}
                                open={open}
                            />
                        );
                    return open ? (
                        <Button tone="secondary" onClick={open}>
                            {value}
                        </Button>
                    ) : (
                        value
                    );
                },
            },
            {
                header: t(library ? "columnKey" : "columnName"),
                accessorKey: secondKey,
                cell: (info) => {
                    const value = String(info.getValue());
                    return webConsole ? (
                        <ResourceTableValue value={value} label={t(library ? "columnKey" : "columnName")} />
                    ) : (
                        value
                    );
                },
            },
        ];
        if (!fixedKind)
            cols.push({
                header: t("columnKind"),
                accessorKey: "kind",
                cell: (info) => (webConsole || library ? t(`kinds.${info.row.original.kind}`) : info.row.original.kind),
            });
        if (catalog)
            cols.push(
                {
                    id: "catalogElementCount",
                    header: catalogColumns.elements.label,
                    cell: ({ row }) => catalogColumns.elements.value(row.original),
                },
                {
                    id: "catalogReferenceCount",
                    header: catalogColumns.references.label,
                    cell: ({ row }) => catalogColumns.references.value(row.original),
                },
            );
        if (datasetToolbar)
            cols.push(
                {
                    id: "datasetFormat",
                    header: datasetColumns.format.label,
                    cell: ({ row }) => datasetColumns.format.value(row.original),
                },
                {
                    id: "datasetSize",
                    header: datasetColumns.size.label,
                    cell: ({ row }) => datasetColumns.size.value(row.original),
                },
            );
        if (managedList)
            cols.push(
                {
                    id: caseList ? "draftStepCount" : "suiteDraftCaseCount",
                    header: orderedColumns.draftCount.label,
                    cell: ({ row }) => orderedColumns.draftCount.value(row.original),
                },
                {
                    id: caseList ? "caseLatestVersion" : "suiteLatestVersion",
                    header: orderedColumns.latestVersion.label,
                    cell: ({ row }) => {
                        const version = orderedColumns.summary(row.original)?.latestPublishedVersion;
                        if (!version) return null;
                        return (
                            <Tooltip content={orderedColumns.versionHint(version)}>
                                <span tabIndex={0}>{orderedColumns.latestVersion.value(row.original)}</span>
                            </Tooltip>
                        );
                    },
                },
            );
        cols.push({
            header: t("columnStatus"),
            accessorKey: "status",
            cell: (info) =>
                webConsole || library ? (
                    <>
                        <StatusTag tone={resourceStatusTones[info.row.original.status]}>
                            {t(`statuses.${info.row.original.status}`)}
                        </StatusTag>
                        {datasetToolbar && info.row.original.datasetSummary?.hasUnpublishedChanges && (
                            <span className="vq-dataset-pending">{datasetColumns.pending}</span>
                        )}
                    </>
                ) : (
                    info.row.original.status
                ),
        });
        if (managedList)
            cols.push({
                id: "hasUnpublishedChanges",
                header: orderedColumns.unpublishedChanges.label,
                cell: ({ row }) => orderedColumns.unpublishedChanges.value(row.original),
            });
        if (datasetToolbar)
            cols.push({
                id: "datasetLastSaved",
                header: datasetColumns.lastSaved.label,
                cell: ({ row }) => {
                    const text = datasetColumns.lastSaved.value(row.original);
                    const savedAt = row.original.datasetSummary?.lastSavedAt;
                    return savedAt ? <time dateTime={savedAt}>{text}</time> : text;
                },
            });
        if (managedList)
            cols.push({
                id: caseList ? "caseDraftUpdatedAt" : "suiteDraftUpdatedAt",
                header: orderedColumns.draftUpdatedAt.label,
                cell: ({ row }) => {
                    const updatedAt = orderedColumns.summary(row.original)?.draftUpdatedAt;
                    return updatedAt ? (
                        <time dateTime={updatedAt}>{orderedColumns.draftUpdatedAt.value(row.original)}</time>
                    ) : null;
                },
            });
        if (catalog)
            cols.push(
                {
                    id: "catalogModifiedBy",
                    header: catalogColumns.modifiedBy.label,
                    cell: ({ row }) => catalogColumns.modifiedBy.value(row.original),
                },
                {
                    id: "catalogLastSaved",
                    header: catalogColumns.lastSaved.label,
                    cell: ({ row }) => {
                        const savedAt = row.original.catalogSummary?.lastSavedAt;
                        const text = catalogColumns.lastSaved.value(row.original);
                        return savedAt ? <time dateTime={savedAt}>{text}</time> : text;
                    },
                },
            );
        if (datasetActions)
            cols.push({
                id: "actions",
                cell: ({ row }) => {
                    const resource = row.original;
                    if (openDataset) {
                        const editable =
                            !adapter.readOnly &&
                            resource.status !== "ARCHIVED" &&
                            editableRole(workspace, resource.kind);
                        const label = t(editable ? "manageResourceLabel" : "detailsLabel", {
                            name: resource.name,
                            key: resource.key,
                        });
                        return (
                            <Tooltip content={editable ? t("manageResource") : tx("Details")}>
                                <IconLink
                                    to={resourceDetailHref(resource.kind, resource.workspaceId, resource.id)}
                                    state={listPosition}
                                    aria-label={label}
                                >
                                    <svg aria-hidden="true" width="16" height="16">
                                        <use href={`${adminIcons}#${editable ? "settings" : "view"}`} />
                                    </svg>
                                </IconLink>
                            </Tooltip>
                        );
                    }
                    return (
                        <Button
                            tone={webConsole ? "ghost" : "secondary"}
                            aria-label={t("detailsLabel", { name: resource.name, key: resource.key })}
                            onClick={(event) => {
                                // Actively focus the actual trigger on click, ensuring browsers without automatic
                                // button focusing can also return to the same row after the drawer closes.
                                event.currentTarget.focus({ preventScroll: true });
                                setSelected(resource);
                            }}
                        >
                            {tx("Details")}
                        </Button>
                    );
                },
            });
        return cols;
    }, [
        catalog,
        catalogColumns,
        datasetColumns,
        datasetToolbar,
        fixedKind,
        adapter.readOnly,
        workspace,
        library,
        listPosition,
        openDataset,
        orderedColumns,
        caseList,
        managedList,
        t,
        webConsole,
    ]);
    const table = useReactTable({
        data: view.rows,
        columns,
        manualPagination: true,
        getCoreRowModel: getCoreRowModel(),
        // The resource ID preserves each row's identity in the list, so after refresh and re-sorting, closing the edit
        // drawer still returns to the row that originally triggered the action.
        getRowId: (resource) => resource.id,
    });
    const filter = (
        <label htmlFor={kindFilterId}>
            {tx("筛选类型 / Filter kind")}
            <ResourceSelect
                id={kindFilterId}
                value={filterKind}
                onValueChange={(selection) => setFilterKind(selection as ResourceKind | "")}
            >
                <ResourceSelectItem value="">{tx("全部 / All")}</ResourceSelectItem>
                {resourceKinds.map((k) => (
                    <ResourceSelectItem key={k} value={k}>
                        {library ? t(`kinds.${k}`) : k}
                    </ResourceSelectItem>
                ))}
            </ResourceSelect>
        </label>
    );
    const listFilters = (
        <div className="vq-resource-filters">
            {!fixedKind && filter}
            <label htmlFor={statusFilterId}>
                {t("filterStatus")}
                <Select
                    id={statusFilterId}
                    aria-label={t("filterStatus")}
                    appearance="default-dropdown"
                    value={statusFilter || allResourceStatuses}
                    onValueChange={(value) => selectStatus(value === allResourceStatuses ? "" : value)}
                >
                    <SelectItem value={allResourceStatuses}>{tx("全部 / All")}</SelectItem>
                    {resourceStatuses.map((status) => (
                        <SelectItem key={status} value={status}>
                            {t(`statuses.${status}`)}
                        </SelectItem>
                    ))}
                </Select>
            </label>
        </div>
    );
    const rows = (
        <>
            {resources.error && <ErrorState error={resources.error} retry={() => void resources.refetch()} />}
            {!accessDenied && (resources.isPending || resources.isSuccess || view.filteredCount > 0) && (
                <TableViewport
                    as="section"
                    className="vq-resource-table-scroll"
                    aria-label={t("resourceTable")}
                    tabIndex={webConsole ? 0 : undefined}
                >
                    <Table>
                        <thead>
                            {table.getHeaderGroups().map((group) => (
                                <tr key={group.id}>
                                    {group.headers.map((h) =>
                                        h.column.id === "actions" ? (
                                            <TableActionHeader key={h.id} />
                                        ) : (
                                            <th
                                                key={h.id}
                                                scope="col"
                                                data-column-id={h.column.id}
                                                className={
                                                    ["name", "key", "catalogModifiedBy"].includes(h.column.id)
                                                        ? undefined
                                                        : "vq-table-compact"
                                                }
                                            >
                                                {flexRender(h.column.columnDef.header, h.getContext())}
                                            </th>
                                        ),
                                    )}
                                </tr>
                            ))}
                        </thead>
                        <TableBody
                            columns={table.getVisibleLeafColumns().length}
                            loading={resources.isFetching && !view.rows.length}
                            loadingLabel={t("loading")}
                        >
                            {view.filteredCount === 0 && (
                                <tr>
                                    <TableStateCell colSpan={table.getVisibleLeafColumns().length}>
                                        {t(view.search || statusFilter ? "noMatches" : "empty")}
                                    </TableStateCell>
                                </tr>
                            )}
                            {table.getRowModel().rows.map((row) => (
                                <tr key={row.id}>
                                    {row.getVisibleCells().map((cell) => {
                                        const Cell = cell.column.id === "actions" ? TableActionCell : "td";
                                        return (
                                            <Cell key={cell.id} data-column-id={cell.column.id}>
                                                {flexRender(cell.column.columnDef.cell, cell.getContext())}
                                            </Cell>
                                        );
                                    })}
                                </tr>
                            ))}
                        </TableBody>
                    </Table>
                </TableViewport>
            )}
        </>
    );
    const nameColumn = { label: t("columnName"), value: ({ name }: Resource) => name };
    const keyColumn = { label: t("columnKey"), value: ({ key }: Resource) => key };
    const exportColumns: TableExportColumn<Resource>[] = library ? [nameColumn, keyColumn] : [keyColumn, nameColumn];
    if (!fixedKind)
        exportColumns.push({
            label: t("columnKind"),
            value: ({ kind }) => (webConsole || library ? t(`kinds.${kind}`) : kind),
        });
    if (catalog) exportColumns.push(catalogColumns.elements, catalogColumns.references);
    if (datasetToolbar) exportColumns.push(datasetColumns.format, datasetColumns.size);
    if (managedList) exportColumns.push(orderedColumns.draftCount, orderedColumns.latestVersion);
    exportColumns.push({
        label: t("columnStatus"),
        value: (resource) => {
            const { status, datasetSummary } = resource;
            const label = webConsole || library ? t(`statuses.${status}`) : status;
            if (datasetToolbar && datasetSummary?.hasUnpublishedChanges) return `${label} · ${datasetColumns.pending}`;
            return label;
        },
    });
    if (managedList) exportColumns.push(orderedColumns.unpublishedChanges);
    if (catalog) exportColumns.push(catalogColumns.modifiedBy, catalogColumns.lastSaved);
    if (datasetToolbar) exportColumns.push(datasetColumns.lastSaved);
    if (managedList) exportColumns.push(orderedColumns.draftUpdatedAt);
    const kindField = (
        <Field htmlFor={kindFieldId} label={tx("类型 / Kind")} required>
            <ResourceSelect
                id={kindFieldId}
                required
                value={selectedCreateKind}
                onValueChange={(selection) => setSelectedCreateKind(selection as ResourceKind)}
            >
                {resourceKinds.map((k) => (
                    <ResourceSelectItem key={k} value={k}>
                        {library ? t(`kinds.${k}`) : k}
                    </ResourceSelectItem>
                ))}
            </ResourceSelect>
        </Field>
    );
    const datasetFormatField = createKind === "DATASET" && (
        <Field htmlFor={formatFieldId} label={tx("Dataset format")} hint={t("datasetFormatHint")} required>
            <ResourceSelect
                id={formatFieldId}
                required
                value={datasetFormat}
                disabled={createInDialog && busy}
                contentClassName={createInDialog ? datasetDialogSelect : undefined}
                onValueChange={(selection) => setDatasetFormat(selection as DatasetCreationFormat)}
            >
                {Object.entries(datasetCreationFormats).map(([value, { label }]) => (
                    <ResourceSelectItem key={value} value={value}>
                        {tx(label)}
                    </ResourceSelectItem>
                ))}
            </ResourceSelect>
        </Field>
    );
    const canCopyDataset =
        !adapter.readOnly && editableRole(workspace, "DATASET") && (!fixedKind || fixedKind === "DATASET");
    const copyButton = canCopyDataset && (
        <Button ref={copyDatasetButton} tone="secondary" aria-haspopup="dialog" onClick={() => setCopying(true)}>
            {t("copyDataset")}
        </Button>
    );
    const nameField = (
        <Field
            htmlFor={nameFieldId}
            label={t("columnName")}
            hint={catalog ? tx("Catalog name hint") : t(datasetToolbar ? "datasetNameHint" : "nameHint")}
            invalid={validateCreateFields && invalidCreateFields.name}
            required
        >
            <input
                id={nameFieldId}
                aria-label={t("columnName")}
                required
                pattern={nonBlankTextPattern(160)}
                disabled={createInDialog && busy}
                value={name}
                onFocus={() => setInvalidCreateFields((current) => ({ ...current, name: false }))}
                onChange={(e) => setName(e.target.value)}
            />
        </Field>
    );
    const keyField = (
        <Field
            htmlFor={keyFieldId}
            label={tx("Key")}
            hint={
                validateCreateFields
                    ? tx("Catalog key hint")
                    : datasetToolbar
                      ? t("datasetKeyHint")
                      : createInDialog
                        ? tx("Resource key format")
                        : undefined
            }
            longHint={createInDialog ? undefined : tx("Resource key format")}
            invalid={validateCreateFields && invalidCreateFields.key}
            required
        >
            <input
                id={keyFieldId}
                aria-label={tx("Key")}
                required
                disabled={createInDialog && busy}
                pattern={
                    validateCreateFields
                        ? String.raw`[A-Za-z_][A-Za-z0-9_.\-]{0,159}`
                        : String.raw`[A-Za-z_][A-Za-z0-9_\-]{0,159}`
                }
                value={key}
                onFocus={() => setInvalidCreateFields((current) => ({ ...current, key: false }))}
                onChange={(e) => setKey(e.target.value)}
            />
        </Field>
    );
    const submit = (
        <Button
            type="submit"
            size={webConsole ? "regular" : undefined}
            disabled={busy || accessDenied || !editableRole(workspace, createKind)}
        >
            {t("create")}
        </Button>
    );
    const resetCreateFields = () => {
        setInvalidCreateFields({ key: false, name: false });
        setKey("");
        setName("");
        setDatasetFormat(defaultDatasetCreationFormat);
    };
    const leave = () => {
        if (createRequest.current) return;
        returnToList.current = !createInDialog;
        setCreating(false);
        resetCreateFields();
    };
    /**
     * * After result confirmation, recheck directory permission and the resource's owning space, then open the
     * editor via the dedicated page or shared drawer, preventing an old operation from jumping to a workspace that
     * was left behind.
     */
    function announceDraft(resource: Resource, kind: ResourceKind, opener: RefObject<HTMLElement>, message: string) {
        showSuccess(message, () => {
            if (resource.workspaceId !== workspace.id || !canWrite(kind)) return;
            if (openDataset) {
                openDataset(resource.id, listPosition);
                return;
            }
            opener.current?.focus({ preventScroll: true });
            setSelected(resource);
        });
    }
    function setCopyPending(pending: boolean) {
        copyRequest.current = pending;
        setCopyBusy(pending);
    }
    // Pages, dialogs, and desktop forms share one submission path; synchronously reject duplicate writes until the
    // current request completes, delivering only the already-returned new resource.
    const form = (
        <form
            className={
                createInDialog
                    ? "vq-workspace-form vq-workspace-compact-form"
                    : library
                      ? "vq-library-form"
                      : "vq-create"
            }
            aria-busy={createInDialog && busy ? true : undefined}
            noValidate={validateCreateFields}
            onSubmit={(e) => {
                e.preventDefault();
                if (createRequest.current || !canWrite(createKind)) return;
                if (validateCreateFields) {
                    const invalid = {
                        key: !!validateSchema("Key", key).length,
                        name: !name.trim() || Array.from(name).length > 160,
                    };
                    setInvalidCreateFields(invalid);
                    if (invalid.key || invalid.name) return;
                }
                const pending =
                    webConsole && !datasetToolbar
                        ? showPending(tx(catalog ? "Creating element catalog…" : "Creating resource…"), {
                              trigger: (e.nativeEvent as SubmitEvent).submitter as HTMLElement,
                              dismissible: false,
                              onClose() {},
                          })
                        : undefined;
                createRequest.current = true;
                setBusy(true);
                void adapter
                    .create(
                        {
                            kind: createKind,
                            key,
                            name,
                            content: newDocument(createKind, key, name, datasetFormat),
                        },
                        signal,
                    )
                    .then((resource) => {
                        signal.throwIfAborted();
                        if (pending) {
                            pending.complete("success", t("created"), undefined, () => {
                                if (
                                    resource.workspaceId !== workspace.id ||
                                    resource.kind !== createKind ||
                                    !canWrite(createKind)
                                )
                                    return;
                                setCreating(false);
                                resetCreateFields();
                                openDataset?.(resource.id, listPosition);
                            });
                        } else {
                            if (createInDialog) createdDataset.current = resource;
                            else announceDraft(resource, createKind, newResource, t("created"));
                            setCreating(false);
                            resetCreateFields();
                        }
                        void refresh();
                    })
                    .catch((e) => {
                        if (!signal.aborted) {
                            if (pending) pending.complete("failure", requestErrorMessage(e));
                            else showFailure(requestErrorMessage(e));
                        } else pending?.dismiss();
                    })
                    .finally(() => {
                        createRequest.current = false;
                        if (!signal.aborted) setBusy(false);
                    });
            }}
        >
            {createInDialog ? (
                <>
                    {nameField}
                    {datasetFormatField}
                    {keyField}
                    <DialogActions>
                        <Button tone="secondary" size="regular" disabled={busy} onClick={leave}>
                            {tx("Cancel")}
                        </Button>
                        {submit}
                    </DialogActions>
                </>
            ) : library ? (
                <>
                    <section className="vq-library-fields">
                        <h2>{tx("Basic information")}</h2>
                        <div>
                            {nameField}
                            {!fixedKind && kindField}
                            {datasetFormatField}
                            <div className="vq-resource-key">{keyField}</div>
                        </div>
                    </section>
                    <div className="vq-create-actions">
                        <Button
                            tone="secondary"
                            size={webConsole ? "regular" : undefined}
                            disabled={busy}
                            onClick={leave}
                        >
                            {tx("Back to list")}
                        </Button>
                        {submit}
                    </div>
                </>
            ) : (
                <>
                    {datasetFormatField}
                    {keyField}
                    {nameField}
                    {submit}
                </>
            )}
        </form>
    );
    const title = t(resourceTitle(fixedKind));
    const createLabel = catalog
        ? tx("New element catalog")
        : fixedKind && fixedKind !== "ELEMENT_CATALOG"
          ? t(`newByKind.${fixedKind}`)
          : tx("New resource");
    const createTitle = usesLocalizedHeading(fixedKind) ? createLabel : tx("New resource");
    const createSurfaceProps = {
        open: creating,
        title: createLabel,
        onOpenChange: (open: boolean) => {
            if (!open && !createRequest.current) leave();
        },
        onAfterClose: () => {
            if (signal.aborted) return;
            newResource.current?.focus({ preventScroll: true });
            const resource = createdDataset.current;
            createdDataset.current = null;
            if (resource) announceDraft(resource, createKind, newResource, t("created"));
        },
    };
    const createButton = !adapter.readOnly && (
        <Button
            ref={newResource}
            disabled={accessDenied || !editableRole(workspace, fixedKind ?? "CASE")}
            aria-haspopup={createInDialog ? "dialog" : undefined}
            aria-label={catalog ? createLabel : undefined}
            tooltip={catalog ? createLabel : undefined}
            onClick={() => {
                if (!fixedKind) setSelectedCreateKind(kind && editableRole(workspace, kind) ? kind : "CASE");
                setCreating(true);
            }}
        >
            <span aria-hidden="true">＋</span> {createLabel}
        </Button>
    );
    const resourceTable = (
        <DataTable
            label={t("resourceTable")}
            view={view}
            searchLabel={t("searchResources")}
            searchMaxLength={508}
            paginationLabel={t("resourcePages")}
            filters={modernToolbar ? undefined : listFilters}
            beforeDownload={
                modernToolbar && (
                    <TableFilters
                        filters={[
                            {
                                label: t("columnStatus"),
                                value: statusFilter,
                                choices: [
                                    ["", tx("全部 / All")],
                                    ...resourceStatuses.map((status) => [status, t(`statuses.${status}`)] as const),
                                ],
                                onChange: selectStatus,
                            },
                        ]}
                        onReset={() => {
                            setStatusFilter("");
                            view.setSearch("");
                        }}
                    />
                )
            }
            busy={resources.isFetching || resources.isError}
            exportAllowed={canExportWorkspaceTable(workspace)}
            exportColumns={exportColumns}
        >
            {rows}
        </DataTable>
    );
    const copyForm = copying && (
        <DatasetCopyForm
            target={workspace.id}
            adapter={adapter}
            parent={signal}
            webConsole={webConsole}
            centered={createInDialog}
            canCopy={() => canWrite("DATASET")}
            onBusyChange={createInDialog ? setCopyPending : undefined}
            onCopied={(resource) => {
                copiedResource.current = resource;
                setCopying(false);
                void refresh();
            }}
        />
    );
    return (
        <div className="vq-resources" data-console={webConsole || undefined}>
            {webConsole && <PageLoading pending={resources.isPending} initialOnly />}
            {library ? (
                <>
                    <div
                        className={
                            modernToolbar && !creatingPage ? "vq-page-heading vq-create-actions" : "vq-page-heading"
                        }
                    >
                        <h1
                            ref={heading}
                            tabIndex={-1}
                            className={modernToolbar && !creatingPage ? "vq-visually-hidden" : undefined}
                        >
                            {creatingPage ? createTitle : title}
                        </h1>
                        {creatingPage && workspaceControls && (
                            <div className="vq-workspace-context">{workspaceControls}</div>
                        )}
                        {!creatingPage &&
                            (fixedKind === "DATASET" && canCopyDataset ? (
                                <div className="vq-create-actions">
                                    {copyButton}
                                    {createButton}
                                </div>
                            ) : (
                                createButton
                            ))}
                    </div>
                    {creatingPage ? (
                        form
                    ) : (
                        <>
                            {(workspaceControls || (!fixedKind && copyButton)) && (
                                <div className="vq-library-toolbar">
                                    {workspaceControls}
                                    {!fixedKind && copyButton}
                                </div>
                            )}
                            <section className="vq-library-table">{resourceTable}</section>
                        </>
                    )}
                </>
            ) : (
                <>
                    {resourceTable}
                    {copyButton}
                    {!adapter.readOnly && <Section title={t("create")}>{form}</Section>}
                </>
            )}
            {createInDialog && (
                <FormDialog
                    {...createSurfaceProps}
                    description={tx("Name the resource to create its first draft.")}
                    busy={busy}
                >
                    {form}
                </FormDialog>
            )}
            {createInDialog ? (
                <FormDialog
                    open={canCopyDataset && copying}
                    title={t("copyDataset")}
                    description={tx("Choose the source for the new dataset copy.")}
                    busy={copyBusy}
                    onOpenChange={(open) => {
                        if (!open && !copyRequest.current) setCopying(false);
                    }}
                    onAfterClose={() => {
                        if (signal.aborted) return;
                        const opener = copyDatasetButton.current ?? heading.current;
                        opener?.focus({ preventScroll: true });
                        const resource = copiedResource.current;
                        copiedResource.current = null;
                        // A copy-permission change also closes the dialog, so clear copy state uniformly after
                        // closing, preventing the previous form from opening automatically when permission returns.
                        setCopying(false);
                        if (resource) announceDraft(resource, "DATASET", copyDatasetButton, t("copied"));
                    }}
                >
                    {canCopyDataset && copyForm}
                </FormDialog>
            ) : (
                canCopyDataset && (
                    <Sheet
                        open={copying}
                        onOpenChange={setCopying}
                        title={t("copyDataset")}
                        size={webConsole ? "narrow" : "default"}
                        resizable={webConsole}
                        onAfterClose={() => {
                            // The copy dialog returns focus and releases its modal scope before opening the target
                            // draft, so continuous keyboard use is not interrupted by the exiting drawer reclaiming
                            // focus.
                            const resource = copiedResource.current;
                            copiedResource.current = null;
                            if (resource?.workspaceId === workspace.id && canWrite("DATASET")) setSelected(resource);
                        }}
                    >
                        {copyForm}
                    </Sheet>
                )
            )}
            <Sheet
                open={!!selected}
                fallbackFocus={library ? newResource : undefined}
                onOpenChange={(open) => {
                    if (!open) setSelected(null);
                }}
                title={selected?.name ?? t("resources")}
                size={webConsole ? "narrow" : "wide"}
                resizable={webConsole}
            >
                {selected && (
                    <DraftLoader
                        key={selected.id}
                        resource={selected}
                        adapter={adapter}
                        workspace={workspace}
                        signal={signal}
                        refresh={refresh}
                        onResource={setSelected}
                        webConsole={webConsole}
                    />
                )}
            </Sheet>
        </div>
    );
}
