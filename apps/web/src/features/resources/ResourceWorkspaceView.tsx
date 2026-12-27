import { AddIcon } from "../../components/Button";
import { PageLoading } from "../../components/PageLoading";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { IconLink, TableActionCell, TableActionHeader } from "../../components/TableActions";
import { StatusTag, type StatusTone } from "../../components/StatusTag";
import { FormDialog } from "../../components/FormDialog";
import { ErrorState, requestErrorMessage } from "../../components/ErrorState";
import { canExportWorkspaceTable } from "../workspaces/workspace-access";
import { useCollectionPage } from "../../components/collection-page";
import { TemporaryTableScope } from "../temporary-tables/temporary-table";
import { ResourceSelectItem, ResourceSelect } from "./ResourceSelect";
import { tx, useAppLocale } from "../../i18n/locale";
import { useId, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useReactTable, getCoreRowModel, flexRender, type ColumnDef } from "@tanstack/react-table";
import { useTranslation } from "react-i18next";
import { validateSchema, type ResourceKind } from "@veriq/contracts";
import { DialogActions, Section } from "@veriq/ui";
import type { Workspace } from "../workspaces/adapters";
import { ApiError } from "../../transport/api";
import { Button, Field, Sheet, Tooltip } from "../../components";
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
import type { ResourceAdapter, Resource } from "./adapters";
import { resourceDetailHref } from "./resource-routes";
import type { DatasetListPosition } from "./datasets/dataset-routes";
import {
    datasetCreationFormats,
    defaultDatasetCreationFormat,
    newDocument,
    resourceKinds,
    type DatasetCreationFormat,
} from "./ResourceForms";
import { assertionTypes, assertionSeverities } from "./assertions/choices";
import { useEditorTranslationOptions } from "./i18n";
import "./resources.css";
import "./resource-console.css";
import { datasetDialogSelect, DatasetCopyForm } from "./datasets/DatasetCopyForm";
import { ResourceTableValue } from "./ResourceTableValue";
import { DraftLoader } from "./ResourceEditorView";
import {
    editableRole,
    ResourceLifetime,
    resourceNamePattern,
    resourceStatusTones,
    resourceTitle,
    usesLocalizedHeading,
} from "./editor-support";

const resourceStatuses = ["DRAFT", "PUBLISHED", "ARCHIVED"] as const;

const datasetFormats = Object.values(datasetCreationFormats).map(({ source, shape }) => `${source}_${shape}` as const);

type SummaryColumn = TableExportColumn<Resource> & { id: string; render?: (row: Resource) => ReactNode };

function tagColumn<T extends string>(
    id: string,
    label: string,
    values: (row: Resource) => readonly T[] | undefined,
    text: (value: T) => string,
    tone: (value: T) => StatusTone,
): SummaryColumn {
    return {
        id,
        label,
        value: (row) => values(row)?.map(text).join(" · "),
        render: (row) =>
            values(row)?.map((value) => (
                <StatusTag key={value} tone={tone(value)}>
                    {text(value)}
                </StatusTag>
            )),
    };
}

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
    const fixtureList = webConsole && fixedKind === "FIXTURE";
    const assertionList = webConsole && fixedKind === "ASSERTION";
    const datasetToolbar = webConsole && fixedKind === "DATASET";
    const versionedSummary = fixtureList
        ? "fixtureSummary"
        : assertionList
          ? "assertionSummary"
          : datasetToolbar
            ? "datasetSummary"
            : undefined;
    const columnPrefix = fixtureList ? "fixture" : assertionList ? "assertion" : datasetToolbar ? "dataset" : "catalog";
    const nameFirst = library && !versionedSummary;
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
    const [selectedTypes, setSelectedTypes] = useState<string[]>(() =>
        assertionList ? assertionTypes.filter((type) => datasetPosition?.assertionTypes?.includes(type)) : [],
    );
    const [selectedLevels, setSelectedLevels] = useState<string[]>(() =>
        assertionList ? assertionSeverities.filter((level) => datasetPosition?.severities?.includes(level)) : [],
    );
    const [selectedFormats, setSelectedFormats] = useState<string[]>(() =>
        datasetToolbar ? datasetFormats.filter((format) => datasetPosition?.datasetFormats?.includes(format)) : [],
    );
    const directoryFilters = useMemo(
        () => ({
            ...(selectedFormats.length && {
                datasetFormats: datasetFormats.filter((format) => selectedFormats.includes(format)),
            }),
            ...(selectedTypes.length && {
                assertionTypes: assertionTypes.filter((type) => selectedTypes.includes(type)),
            }),
            ...(selectedLevels.length && {
                severities: assertionSeverities.filter((level) => selectedLevels.includes(level)),
            }),
        }),
        [selectedFormats, selectedTypes, selectedLevels],
    );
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
                ...(versionedSummary && {
                    version: t("fixtureList.latestVersion"),
                    updatedAt: t("catalogList.lastSaved"),
                }),
            },
        },
        queryKey: ["workspace", workspace.id, "resources", kind, statusFilter, directoryFilters],
        initial: datasetPosition,
        queryFn: ({ pageParam, signal: request }) =>
            adapter.list(
                {
                    ...pageParam,
                    ...directoryFilters,
                    kind: kind || undefined,
                    status: resourceStatuses.find((status) => status === statusFilter),
                },
                AbortSignal.any([signal, request]),
            ),
    });
    const deniedError = resources.error instanceof ApiError && [401, 403, 404].includes(resources.error.status);
    const accessDenied = deniedError || (readDeniedAt > 0 && resources.dataUpdatedAt <= readDeniedAt);
    const canCopyDataset =
        !accessDenied &&
        !adapter.readOnly &&
        editableRole(workspace, "DATASET") &&
        (!fixedKind || fixedKind === "DATASET");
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
        if (!canCopyDataset) {
            setCopying(false);
            copiedResource.current = null;
        }
    }, [accessDenied, canCopyDataset, client, deniedError, resources.errorUpdatedAt, workspace.id]);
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
            ...directoryFilters,
            search: view.search,
            page: view.page,
            pageSize: view.pageSize,
        }),
        [directoryFilters, statusFilter, view.page, view.pageSize, view.search, workspace.id],
    );
    useEffect(() => {
        if (!accessDenied) onListPositionChange?.(listPosition);
    }, [accessDenied, listPosition, onListPositionChange]);
    const selectStatus = (value: string) => {
        setStatusFilter(value);
        view.setPage(1);
    };
    const refresh = () => client.invalidateQueries({ queryKey: ["workspace", workspace.id] });
    const summaryColumns = useMemo<SummaryColumn[]>(() => {
        if (!versionedSummary) return [];
        const summary = (row: Resource) => row[versionedSummary];
        const shared = [
            {
                id: columnPrefix + "References",
                label: t("fixtureList.references"),
                value: (row: Resource) => summary(row)?.referenceCount,
            },
            {
                id: columnPrefix + "Version",
                label: t("fixtureList.latestVersion"),
                value: (row: Resource) => {
                    const version = summary(row)?.latestVersionNo;
                    return version ? `V${version}` : undefined;
                },
            },
        ];
        if (datasetToolbar) {
            const number = new Intl.NumberFormat(language === "zh" ? "zh-CN" : "en");
            return [
                tagColumn(
                    "datasetFormat",
                    t("datasetList.format"),
                    (row) => (row.datasetSummary ? [row.datasetSummary.format] : undefined),
                    (format) => t(`datasetList.formats.${format}`),
                    () => "accent",
                ),
                {
                    id: "datasetFields",
                    label: t("datasetList.fields"),
                    value: (row) => row.datasetSummary?.fieldCount,
                },
                {
                    id: "datasetSize",
                    label: t("datasetList.size"),
                    value: ({ datasetSummary }) => {
                        if (!datasetSummary) return undefined;
                        const { entryCount, format } = datasetSummary;
                        if (entryCount === undefined) return t("datasetList.dynamic");
                        return t(format === "STATIC_TREE" ? "datasetList.nodes" : "datasetList.rows", {
                            count: entryCount,
                            number: number.format(entryCount),
                        });
                    },
                },
                ...shared,
            ];
        }
        if (assertionList) {
            const tones = { BLOCK: "danger", CONTINUE_FAIL: "warning", WARN: "neutral" } as const;
            return [
                {
                    id: "assertionCount",
                    label: t("assertionList.count"),
                    value: (row) => row.assertionSummary?.assertionCount,
                },
                {
                    id: "assertionParameters",
                    label: t("assertionList.parameters"),
                    value: (row) => row.assertionSummary?.parameterCount,
                },
                tagColumn(
                    "assertionTypes",
                    t("assertionList.types"),
                    (row) => row.assertionSummary?.assertionTypes,
                    (type) => t(`assertionList.type.${type}`),
                    () => "accent",
                ),
                tagColumn(
                    "assertionSeverities",
                    t("assertionList.severity"),
                    (row) => row.assertionSummary?.severities,
                    (level) => t(`assertionList.level.${level}`),
                    (level) => tones[level],
                ),
                ...shared,
            ];
        }
        const locale = language === "zh" ? "zh-CN" : "en";
        const units = [
            [86400, "day"],
            [3600, "hour"],
            [60, "minute"],
            [1, "second"],
        ] as const;
        const durations = units.map(([seconds, unit]) => ({
            seconds,
            formatter: new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "long" }),
        }));
        return [
            {
                id: "fixtureLifetime",
                label: t("fixtureList.lifetime"),
                value: ({ fixtureSummary }: Resource) => {
                    if (!fixtureSummary) return undefined;
                    const ttl = fixtureSummary.ttlSeconds;
                    const unit = durations.find(({ seconds }) => ttl % seconds === 0);
                    return unit?.formatter.format(ttl / unit.seconds);
                },
            },
            {
                id: "fixtureInputs",
                label: t("fixtureList.inputs"),
                value: ({ fixtureSummary }: Resource) => fixtureSummary?.inputParameterCount,
            },
            {
                id: "fixtureOutputs",
                label: t("fixtureList.outputs"),
                value: ({ fixtureSummary }: Resource) => fixtureSummary?.outputParameterCount,
            },
            ...shared,
        ];
    }, [versionedSummary, columnPrefix, datasetToolbar, assertionList, language, t]);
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
        };
    }, [language, t]);
    const savedColumns = useMemo(() => {
        const summary = (row: Resource) => row[versionedSummary ?? "catalogSummary"];
        return {
            modifiedBy: {
                label: t("catalogList.modifiedBy"),
                value: (row: Resource) => summary(row)?.lastModifiedBy.displayName,
            },
            lastSaved: {
                label: t("catalogList.lastSaved"),
                timestamp: (row: Resource) => summary(row)?.lastSavedAt,
                value: (row: Resource) => {
                    const savedAt = summary(row)?.lastSavedAt;
                    return savedAt ? formatTime(savedAt) : undefined;
                },
            },
        };
    }, [versionedSummary, t, formatTime]);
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
    // Only route links need the workspace to label their action. A fresh desktop status snapshot must not
    // recreate all inline cell renderers and detach the button that opened a resource drawer.
    const linkWorkspace = openDataset ? workspace : undefined;
    const columns = useMemo<ColumnDef<Resource>[]>(() => {
        const firstKey = nameFirst ? "name" : "key";
        const secondKey = nameFirst ? "key" : "name";
        const datasetActions = fixedKind === "DATASET" || (webConsole && !!fixedKind);
        const cols: ColumnDef<Resource>[] = [
            {
                header: t(nameFirst ? "columnName" : "columnKey"),
                accessorKey: firstKey,
                cell: (info) => {
                    const value = String(info.getValue());
                    const open = datasetActions ? undefined : () => setSelected(info.row.original);
                    if (webConsole)
                        return (
                            <ResourceTableValue
                                value={value}
                                label={t(nameFirst ? "columnName" : "columnKey")}
                                open={open}
                            />
                        );
                    return open ? (
                        <Button
                            tone="secondary"
                            aria-haspopup="dialog"
                            onClick={(event) => {
                                event.currentTarget.focus({ preventScroll: true });
                                open();
                            }}
                        >
                            {value}
                        </Button>
                    ) : (
                        value
                    );
                },
            },
            {
                header: t(nameFirst ? "columnKey" : "columnName"),
                accessorKey: secondKey,
                cell: (info) => {
                    const value = String(info.getValue());
                    return webConsole ? (
                        <ResourceTableValue value={value} label={t(nameFirst ? "columnKey" : "columnName")} />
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
                cell: (info) => t(`kinds.${info.row.original.kind}`),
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
                            <Tooltip focusable content={orderedColumns.versionHint(version)}>
                                <span>{orderedColumns.latestVersion.value(row.original)}</span>
                            </Tooltip>
                        );
                    },
                },
            );
        for (const column of summaryColumns)
            cols.push({
                id: column.id,
                header: column.label,
                cell: ({ row }) => (column.render ? column.render(row.original) : column.value(row.original)),
            });
        cols.push({
            header: t("columnStatus"),
            accessorKey: "status",
            cell: (info) => (
                <>
                    <StatusTag tone={resourceStatusTones[info.row.original.status]}>
                        {t(`statuses.${info.row.original.status}`)}
                    </StatusTag>
                    {versionedSummary && info.row.original[versionedSummary]?.hasUnpublishedChanges && (
                        <StatusTag tone="warning">{t("datasetList.pending")}</StatusTag>
                    )}
                </>
            ),
        });
        if (managedList)
            cols.push({
                id: "hasUnpublishedChanges",
                header: orderedColumns.unpublishedChanges.label,
                cell: ({ row }) => {
                    const changes = orderedColumns.summary(row.original)?.hasUnpublishedChanges;
                    if (changes === undefined) return null;
                    return (
                        <StatusTag tone={changes ? "warning" : "neutral"}>
                            {orderedColumns.unpublishedChanges.value(row.original)}
                        </StatusTag>
                    );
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
        if (catalog || versionedSummary)
            cols.push(
                {
                    id: columnPrefix + "ModifiedBy",
                    header: savedColumns.modifiedBy.label,
                    cell: ({ row }) => savedColumns.modifiedBy.value(row.original),
                },
                {
                    id: columnPrefix + "LastSaved",
                    header: savedColumns.lastSaved.label,
                    cell: ({ row }) => {
                        const savedAt = savedColumns.lastSaved.timestamp(row.original);
                        const text = savedColumns.lastSaved.value(row.original);
                        return savedAt ? <time dateTime={savedAt}>{text}</time> : text;
                    },
                },
            );
        if (datasetActions)
            cols.push({
                id: "actions",
                cell: ({ row }) => {
                    const resource = row.original;
                    if (openDataset && linkWorkspace) {
                        const editable =
                            !adapter.readOnly &&
                            resource.status !== "ARCHIVED" &&
                            editableRole(linkWorkspace, resource.kind);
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
        columnPrefix,
        versionedSummary,
        summaryColumns,
        nameFirst,
        savedColumns,
        fixedKind,
        adapter.readOnly,
        linkWorkspace,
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
                                                    [
                                                        "name",
                                                        "key",
                                                        "catalogModifiedBy",
                                                        "fixtureModifiedBy",
                                                        "assertionModifiedBy",
                                                    ].includes(h.column.id)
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
                                        {t(
                                            view.search ||
                                                filterKind ||
                                                statusFilter ||
                                                selectedTypes.length ||
                                                selectedLevels.length ||
                                                selectedFormats.length
                                                ? "noMatches"
                                                : "empty",
                                        )}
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
    const exportColumns: TableExportColumn<Resource>[] = nameFirst ? [nameColumn, keyColumn] : [keyColumn, nameColumn];
    if (!fixedKind)
        exportColumns.push({
            label: t("columnKind"),
            value: ({ kind }) => t(`kinds.${kind}`),
        });
    if (catalog) exportColumns.push(catalogColumns.elements, catalogColumns.references);
    exportColumns.push(...summaryColumns);
    if (managedList) exportColumns.push(orderedColumns.draftCount, orderedColumns.latestVersion);
    exportColumns.push({
        label: t("columnStatus"),
        value: (resource) => {
            const { status } = resource;
            const label = t(`statuses.${status}`);
            if (versionedSummary && resource[versionedSummary]?.hasUnpublishedChanges)
                return `${label} · ${t("datasetList.pending")}`;
            return label;
        },
    });
    if (managedList) exportColumns.push(orderedColumns.unpublishedChanges);
    if (catalog || versionedSummary) exportColumns.push(savedColumns.modifiedBy, savedColumns.lastSaved);
    if (managedList) exportColumns.push(orderedColumns.draftUpdatedAt);
    const kindField = (
        <Field htmlFor={kindFieldId} label={tx("类型 / Kind")} required>
            <ResourceSelect
                id={kindFieldId}
                required
                disabled={busy}
                value={selectedCreateKind}
                onValueChange={(selection) => setSelectedCreateKind(selection as ResourceKind)}
            >
                {resourceKinds.map((k) => (
                    <ResourceSelectItem key={k} value={k}>
                        {t(`kinds.${k}`)}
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
                disabled={busy}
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
                pattern={resourceNamePattern.source}
                disabled={busy}
                value={name}
                onFocus={() => setInvalidCreateFields((current) => ({ ...current, name: false }))}
                onChange={(e) => {
                    setName(e.target.value);
                    if (invalidCreateFields.name) setInvalidCreateFields((current) => ({ ...current, name: false }));
                }}
            />
        </Field>
    );
    const keyField = (
        <Field
            htmlFor={keyFieldId}
            label={tx("Key")}
            hint={
                validateCreateFields
                    ? tx("Resource key format")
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
                disabled={busy}
                pattern={String.raw`[A-Z_][A-Z0-9_.\-]{0,159}`}
                maxLength={160}
                value={key}
                onFocus={() => setInvalidCreateFields((current) => ({ ...current, key: false }))}
                onChange={(e) => {
                    setKey(e.target.value.toUpperCase());
                    if (invalidCreateFields.key) setInvalidCreateFields((current) => ({ ...current, key: false }));
                }}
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
            aria-busy={busy || undefined}
            noValidate={validateCreateFields}
            onSubmit={(e) => {
                e.preventDefault();
                if (createRequest.current || !canWrite(createKind)) return;
                if (validateCreateFields) {
                    const invalid = {
                        key: !!validateSchema("Key", key).length,
                        name: !resourceNamePattern.test(name),
                    };
                    if (invalid.key || invalid.name) {
                        // Focus first so the field's focus handler cannot clear this submission's feedback.
                        const first = Array.from(e.currentTarget.elements).find(
                            ({ id }) => (invalid.name && id === nameFieldId) || (invalid.key && id === keyFieldId),
                        );
                        if (first instanceof HTMLElement) first.focus();
                        setInvalidCreateFields(invalid);
                        return;
                    }
                }
                const pending = !datasetToolbar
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
                                if (openDataset) openDataset(resource.id, listPosition);
                                else setSelected(resource);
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
                    <div className="vq-create-fields">
                        {!fixedKind && kindField}
                        {datasetFormatField}
                        {keyField}
                        {nameField}
                    </div>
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
            <AddIcon /> {createLabel}
        </Button>
    );
    const resourceTable = (
        <DataTable
            label={t("resourceTable")}
            view={view}
            searchLabel={t("searchResources")}
            actions={
                !library
                    ? copyButton
                    : createInDialog &&
                      !adapter.readOnly && (
                          <div className="vq-page-heading vq-create-actions">
                              {datasetToolbar && canCopyDataset && copyButton}
                              {createButton}
                          </div>
                      )
            }
            searchMaxLength={508}
            paginationLabel={t("resourcePages")}
            beforeDownload={
                <TableFilters
                    filters={[
                        ...(!fixedKind
                            ? [
                                  {
                                      label: t("columnKind"),
                                      value: filterKind,
                                      choices: [
                                          ["", tx("全部 / All")] as const,
                                          ...resourceKinds.map((value) => [value, t(`kinds.${value}`)] as const),
                                      ],
                                      onChange: (value: string) => setFilterKind(value as ResourceKind | ""),
                                  },
                              ]
                            : []),
                        {
                            label: t("columnStatus"),
                            value: statusFilter,
                            choices: [
                                ["", tx("全部 / All")],
                                ...resourceStatuses.map((status) => [status, t(`statuses.${status}`)] as const),
                            ],
                            onChange: selectStatus,
                        },
                        ...(datasetToolbar
                            ? [
                                  {
                                      label: t("datasetList.format"),
                                      multiple: true as const,
                                      choices: datasetFormats.map(
                                          (format) => [format, t(`datasetList.formats.${format}`)] as const,
                                      ),
                                      value: selectedFormats,
                                      onChange: setSelectedFormats,
                                  },
                              ]
                            : []),
                        ...(assertionList
                            ? [
                                  {
                                      label: t("assertionList.types"),
                                      multiple: true as const,
                                      choices: assertionTypes.map(
                                          (type) => [type, t(`assertionList.type.${type}`)] as const,
                                      ),
                                      value: selectedTypes,
                                      onChange: setSelectedTypes,
                                  },
                                  {
                                      label: t("assertionList.severity"),
                                      multiple: true as const,
                                      choices: assertionSeverities.map(
                                          (level) => [level, t(`assertionList.level.${level}`)] as const,
                                      ),
                                      value: selectedLevels,
                                      onChange: setSelectedLevels,
                                  },
                              ]
                            : []),
                    ]}
                    onReset={() => {
                        setFilterKind("");
                        setStatusFilter("");
                        setSelectedFormats([]);
                        setSelectedTypes([]);
                        setSelectedLevels([]);
                        view.setSearch("");
                    }}
                />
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
                    {modernToolbar && !creatingPage ? (
                        <h1 className="vq-visually-hidden" ref={heading} tabIndex={-1}>
                            {title}
                        </h1>
                    ) : (
                        <div className="vq-page-heading">
                            <h1 ref={heading} tabIndex={-1}>
                                {creatingPage ? createTitle : title}
                            </h1>
                            {creatingPage && workspaceControls && (
                                <div className="vq-workspace-context">{workspaceControls}</div>
                            )}
                            {!creatingPage && createButton}
                        </div>
                    )}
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
                resizable={webConsole}
            >
                {selected && (
                    <DraftLoader
                        key={selected.id}
                        inResourceDrawer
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
