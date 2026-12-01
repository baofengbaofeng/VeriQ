import { VersionSelectionScope } from "./version-selection";
import { useQueries } from "@tanstack/react-query";
import { useCollectionPage, useSelectedOptions } from "../../collection-page";
import type { PageQuery } from "../../page-query";
import { TemporaryTableScope } from "../../temporary-table";
/**
 * 资源页：Workspace 下列表、创建、草稿编辑、校验作业轮询与发布；可被桌面复用编辑器视图。归档资源默认只读；桌面宿主可嵌
 * 入同一编辑器且归档资源只读。
 * CloudResourceAdapter(selected)；桌面可注入 LocalResourceAdapter。
 */

import { ResourceSelectItem, ResourceSelect } from "./ResourceSelect";
import { tx, useAppLocale } from "../../locale";
import {
    Fragment,
    useId,
    useContext,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
    type MouseEvent,
    type ReactNode,
    type RefObject,
} from "react";
import { Link, Navigate, useInRouterContext, useLocation, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FormProvider, useForm, useWatch } from "react-hook-form";
import { useReactTable, getCoreRowModel, flexRender, type ColumnDef } from "@tanstack/react-table";
import { useTranslation } from "react-i18next";
import * as Dialog from "@radix-ui/react-dialog";
import {
    validateSchema,
    type DatasetV2,
    type FileEntry,
    type ResourceDocumentV1,
    type ResourceKind,
} from "@veriq/contracts";
import { Section } from "@veriq/ui";
import { ConfirmDialog } from "../../locale-ui";
import { api, ApiError, inheritAgentFormSignal, type Workspace } from "../../api";
import { Auth } from "../../auth-context";
import { Panel } from "../../ui";
import { Button, Field, Select, SelectItem, Sheet, Tooltip } from "../../components";
import adminIcons from "../../admin-icons.svg?no-inline";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { SettingsPanel, SettingsTabList } from "../workspaces/SettingsTabs";
import { WorkspaceTableFilters } from "../workspaces/WorkspaceTableFilters";
import { useOperationFeedback, type PendingOperation } from "../../operation-feedback";
import { useRequestLifetime } from "../../request-lifetime";
import { canExportWorkspaceTable, DataTable } from "../../table-view";
import {
    CloudResourceAdapter,
    type ResourceAdapter,
    type Resource,
    type Draft,
    type Receipt,
    type Job,
} from "./adapters";
import { formJson } from "./dataset-import";
import { ImportRows } from "./DatasetImportRows";
import { resourceDetailHref, resourcePages } from "./resource-routes";
import { restoreDatasetListPosition, type DatasetListPosition } from "./dataset-routes";
import {
    ResourceForms,
    datasetCreationFormats,
    defaultDatasetCreationFormat,
    newDocument,
    resourceKinds,
    type DatasetCreationFormat,
} from "./ResourceForms";
import { Monaco, MonacoDiff } from "./Monaco";
import { SearchCombobox } from "../../components/SearchCombobox";
import { FormDialog } from "../../components/FormDialog";
import { useEditorTranslationOptions } from "./i18n";
import type { EditorValues, VersionOption } from "./fields";
import "./resources.css";
import "./resource-console.css";
const clean = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const pretty = (value: unknown) => JSON.stringify(value, null, 2);
type ValidationCandidate = Pick<
    Receipt,
    "workspaceId" | "resourceId" | "jobId" | "revision" | "sourceHash" | "engineVersion"
> & { documentHash: string; generation: number };
/**
 * * 自动发布只接收本次编译代次的回执，等待期间一旦草稿快照或权限发生变化，拒绝当前请求并停止发布。
 */
type PublicationWaiter = {
    generation: number;
    revision: Draft["revision"];
    documentHash: Draft["documentHash"];
    resolve: (receipt: Receipt) => void;
    reject: (reason: unknown) => void;
};
const receiptMatchesCandidate = (receipt: Receipt, candidate: ValidationCandidate) =>
    receipt.workspaceId === candidate.workspaceId &&
    receipt.resourceId === candidate.resourceId &&
    receipt.jobId === candidate.jobId &&
    receipt.revision === candidate.revision &&
    receipt.sourceHash === candidate.sourceHash &&
    receipt.engineVersion === candidate.engineVersion;
const allResourceStatuses = "ALL";
const resourceStatuses = ["DRAFT", "PUBLISHED", "ARCHIVED"] as const;
const datasetDialogSelect = "vq-dataset-dialog-select";
const schemas: Record<ResourceKind, string> = {
    CASE: "CaseDslV1",
    ELEMENT_CATALOG: "ElementCatalogV1",
    ASSERTION_TEMPLATE: "AssertionTemplateV1",
    DATASET: "DatasetDocument",
    FLOW: "FlowV1",
    FIXTURE: "FixtureV1",
    SUITE: "SuiteV1",
    ENVIRONMENT: "EnvironmentV1",
};
const editableRole = (workspace: Workspace, kind: ResourceKind) =>
    !workspace.archived &&
    (kind === "ENVIRONMENT"
        ? ["OWNER", "ADMIN"].includes(workspace.role)
        : ["OWNER", "ADMIN", "EDITOR"].includes(workspace.role));
/**
 * * 只挂载持有当前信号的视图，开发模式重放或父边界变更后重新提交查询，旧请求始终保留已关闭的信号。
 */
function ResourceLifetime({
    parent,
    fallback,
    children,
}: {
    parent?: AbortSignal;
    fallback?: ReactNode;
    children: (signal: AbortSignal) => ReactNode;
}) {
    const lifetime = useRequestLifetime(parent);
    return lifetime ? <Fragment key={lifetime.generation}>{children(lifetime.signal)}</Fragment> : fallback;
}
/**
 * * 资源入口由路由固定类型或提供聚合筛选，切换菜单及工作区时重新建立视图，旧表单和在途操作随原视图退出。
 */
export function ResourcePage({ fixedKind }: { fixedKind?: ResourceKind }) {
    useAppLocale();
    const { user } = useContext(Auth),
        { workspace } = useWorkspaceDirectory(),
        { t } = useTranslation(undefined, useEditorTranslationOptions);
    if (!user) return <Navigate to="/login" />;
    const library = true;
    const view = workspace && (
        <CloudWorkspace
            key={`${user.id}:${workspace.id}:${fixedKind ?? "all"}`}
            workspace={workspace}
            library={library}
            fixedKind={fixedKind}
        />
    );
    if (workspace && library)
        return (
            <section className="panel">
                <WorkspaceStatus />
                {view}
            </section>
        );
    return (
        <Panel title={t(resourceTitle(fixedKind))}>
            <WorkspaceStatus />
            {view}
        </Panel>
    );
}

const datasetIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * * 独立数据集详情沿用管理台的工作区授权。在目录验证分享链接的工作区之前，不读取资源头也不挂载旧空间的草稿。
 */
export function CatalogDetailPage() {
    return <DatasetDetailPage catalog />;
}
export function ResourceDetailPage({ kind }: { kind: ResourceKind }) {
    return <DatasetDetailPage resourceKind={kind} />;
}
export function DatasetDetailPage({
    catalog = false,
    resourceKind,
}: {
    catalog?: boolean;
    resourceKind?: ResourceKind;
}) {
    useAppLocale();
    const { user } = useContext(Auth);
    const { datasetId: routeDatasetId = "", catalogId = "", resourceId = "" } = useParams();
    const kind = resourceKind ?? (catalog ? "ELEMENT_CATALOG" : "DATASET");
    const datasetId = resourceKind ? resourceId : catalog ? catalogId : routeDatasetId;
    const detailTitle = resourcePages[kind].detail;
    const { workspace, requested } = useWorkspaceDirectory();
    const { signal } = useWorkspace();
    if (!user) return <Navigate to="/login" />;
    if (!datasetIdPattern.test(datasetId))
        return (
            <Panel title={detailTitle}>
                <p role="alert">
                    {tx(
                        resourceKind
                            ? "Resource not found."
                            : catalog
                              ? "Element catalog not found."
                              : "Dataset not found.",
                    )}
                </p>
            </Panel>
        );
    if (!workspace || workspace.id !== requested)
        return (
            <Panel title={detailTitle}>
                <WorkspaceStatus />
            </Panel>
        );
    return (
        <ResourceLifetime parent={signal} fallback={<Panel title={detailTitle}>{tx("Loading…")}</Panel>}>
            {(lifetime) => (
                <DatasetDetail
                    key={`${workspace.id}:${datasetId}`}
                    workspace={workspace}
                    kind={kind}
                    id={datasetId.toLowerCase()}
                    signal={lifetime}
                />
            )}
        </ResourceLifetime>
    );
}

/**
 * * 详情元数据的资源标识、类型或工作区不匹配时单独识别身份错误，后台回读失败也不得保留先前缓存的可编辑视图。
 */
class ResourceDetailIdentityError extends Error {}

function DatasetDetail({
    workspace,
    id,
    signal,
    kind,
}: {
    workspace: Workspace;
    id: string;
    signal: AbortSignal;
    kind: ResourceKind;
}) {
    const client = useQueryClient();
    const adapter = useMemo(() => new CloudResourceAdapter(workspace.id), [workspace.id]);
    const queryKey = ["workspace", workspace.id, "resource", id, kind];
    const notFound =
        kind === "ELEMENT_CATALOG"
            ? "Element catalog not found."
            : kind === "DATASET"
              ? "Dataset not found."
              : "Resource not found.";
    const matchesDetail = (resource: Resource) =>
        resource.kind === kind && resource.id === id && resource.workspaceId === workspace.id;
    const header = useQuery({
        queryKey,
        queryFn: async ({ signal: querySignal }) => {
            const resource = await adapter.resource(id, AbortSignal.any([signal, querySignal]));
            // 只有路径指定的资源类型、标识和工作区都匹配时才读取草稿，即使元数据读取本身已经通过成员鉴权。
            if (!matchesDetail(resource)) throw new ResourceDetailIdentityError(notFound);
            return resource;
        },
    });
    const heading = useRef<HTMLHeadingElement>(null);
    useLayoutEffect(() => heading.current?.focus({ preventScroll: true }), []);
    const resource = header.data && matchesDetail(header.data) ? header.data : undefined;
    const error = header.data && !resource ? new ResourceDetailIdentityError(notFound) : header.error;
    const denied =
        error instanceof ResourceDetailIdentityError ||
        (error instanceof ApiError && [401, 403, 404].includes(error.status));
    const feedback = error && <ErrorState error={error} retry={() => void header.refetch()} />;
    return (
        <section className="panel">
            <div className="vq-resources" data-console>
                <div className="vq-page-heading">
                    <h1 ref={heading} tabIndex={-1}>
                        {resource && !denied ? resource.name : tx(resourcePages[kind].detail)}
                    </h1>
                </div>
                {!resource || denied ? (
                    (feedback ?? <p role="status">{tx("Loading…")}</p>)
                ) : (
                    <>
                        <DraftLoader
                            workspace={workspace}
                            resource={resource}
                            adapter={adapter}
                            signal={signal}
                            refresh={() => client.invalidateQueries({ queryKey: ["workspace", workspace.id] })}
                            onResource={(next) => client.setQueryData(queryKey, next)}
                            webConsole
                            standalone
                        />
                        {feedback}
                    </>
                )}
            </div>
        </section>
    );
}

function CloudWorkspace({
    library = false,
    workspace,
    fixedKind,
}: {
    workspace: Workspace;
    library?: boolean;
    fixedKind?: ResourceKind;
}) {
    useAppLocale();
    const adapter = useMemo(() => new CloudResourceAdapter(workspace.id), [workspace.id]),
        { signal } = useWorkspace(),
        navigate = useNavigate(),
        { state } = useLocation();
    const datasets = !!fixedKind;
    return (
        <ResourceWorkspaceView
            workspace={workspace}
            adapter={adapter}
            signal={signal}
            fixedKind={fixedKind}
            library={library}
            webConsole
            datasetPosition={datasets ? restoreDatasetListPosition(state, workspace.id) : undefined}
            openDataset={
                datasets
                    ? (id, position) =>
                          void navigate(resourceDetailHref(fixedKind!, workspace.id, id), {
                              state: position,
                          })
                    : undefined
            }
        />
    );
}
/**
 * * 已选和未选工作区时复用同一个标题映射，执行环境保留侧栏采用的名称，普通资源页沿用各自的类型名称。
 */
function resourceTitle(kind?: ResourceKind) {
    return kind === "ENVIRONMENT" ? "environments" : kind ? `kinds.${kind}` : "resources";
}
// 夹具和断言用同一个面向用户的名称贯穿创建页与详情标题，保存和草稿校验继续读取契约枚举值。
const usesLocalizedHeading = (kind?: ResourceKind) => kind === "FIXTURE" || kind === "ASSERTION_TEMPLATE";
type ResourceWorkspaceViewProps = {
    workspace: Workspace;
    adapter: ResourceAdapter;
    signal?: AbortSignal;
    library?: boolean;
    workspaceControls?: React.ReactNode;
    fixedKind?: ResourceKind;
    webConsole?: boolean;
    datasetPosition?: DatasetListPosition;
    openDataset?: (id: string, position: DatasetListPosition) => void;
};

/**
 * 按工作区读取资源表并管理创建和编辑。Web 专页绑定当前类型，元素目录和桌面入口继续使用行内创建与标识入口。
 * 确认创建结果后打开新的编辑抽屉，退出时将焦点还给列表入口；桌面沿用宿主已有的抽屉档位与页面布局。
 */
export function ResourceWorkspaceView(props: ResourceWorkspaceViewProps) {
    return (
        <TemporaryTableScope workspaceId={props.workspace.id} transport={props.adapter.temporaryTables}>
            <ResourceLifetime parent={props.signal}>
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
    openDataset,
}: ResourceWorkspaceViewProps & { signal: AbortSignal }) {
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
    const heading = useRef<HTMLHeadingElement>(null);
    const newResource = useRef<HTMLButtonElement>(null);
    const copyDatasetButton = useRef<HTMLButtonElement>(null);
    const createName = useRef<HTMLInputElement>(null);
    const createRequest = useRef(false);
    const copyRequest = useRef(false);
    const listReadAllowed = useRef(true);
    const [readDeniedAt, setReadDeniedAt] = useState(0);
    const createdDataset = useRef<Resource | null>(null);
    const copiedResource = useRef<Resource | null>(null);
    const writeScope = useRef({ workspace, adapter, signal });
    // 工作区归档或角色变化可能保留同一个页面实例，操作确认及复制抽屉关闭时必须读取最新提交的页面权限。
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
    // 主动返回时焦点交回新建按钮；提交成功紧接着打开编辑抽屉，避免在抽屉接管焦点后再次争抢。
    const returnToList = useRef(false);
    useLayoutEffect(() => {
        if (creatingPage) heading.current?.focus();
        else if (returnToList.current) {
            returnToList.current = false;
            newResource.current?.focus();
        }
    }, [creatingPage]);
    const keyFieldId = useId();
    const nameFieldId = useId();
    const kindFieldId = useId();
    const formatFieldId = useId();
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
    // 只有聚合入口允许筛选和切换新建类型；专页的查询键及提交正文均直接使用路由提供的固定类型。
    const kind = fixedKind ?? filterKind;
    const createKind = fixedKind ?? selectedCreateKind;
    const resources = useCollectionPage({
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
    // 失去读取权限后立即移除旧列表及编辑入口，切换查询键也不能借旧缓存恢复权限，须等待服务端重新读取成功。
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
    const selectStatus = (value: string) => {
        setStatusFilter(value);
        view.setPage(1);
    };
    const refresh = () => client.invalidateQueries({ queryKey: ["workspace", workspace.id] });
    const datasetColumns = useMemo(() => {
        // 表格和 CSV 共享同一套摘要文案与格式化规则，使下载始终与可见列对应，并沿用界面的语言和时区。
        const locale = language === "zh" ? "zh-CN" : "en";
        const number = new Intl.NumberFormat(locale);
        const missing = "—";
        return {
            format: {
                label: t("datasetList.format"),
                value: ({ datasetSummary }: Resource) =>
                    datasetSummary ? t(`datasetList.formats.${datasetSummary.format}`) : missing,
            },
            size: {
                label: t("datasetList.size"),
                value: ({ datasetSummary }: Resource) => {
                    if (!datasetSummary) return missing;
                    const { fieldCount, entryCount, format } = datasetSummary;
                    const fields = t("datasetList.fields", { count: fieldCount, number: number.format(fieldCount) });
                    // 动态来源显示声明字段数和动态标记，静态来源按表行或树节点显示数量，零条也使用相应计数。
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
                    datasetSummary
                        ? new Date(datasetSummary.lastSavedAt).toLocaleString(locale, { timeZone: "Asia/Shanghai" })
                        : missing,
            },
            pending: t("datasetList.pending"),
        };
    }, [language, t]);
    const catalogColumns = useMemo(() => {
        const locale = language === "zh" ? "zh-CN" : "en";
        const number = new Intl.NumberFormat(locale);
        return {
            elements: {
                label: t("catalogList.elements"),
                value: ({ catalogSummary }: Resource) =>
                    catalogSummary ? number.format(catalogSummary.elementCount) : "—",
            },
            references: {
                label: t("catalogList.references"),
                value: ({ catalogSummary }: Resource) =>
                    catalogSummary ? number.format(catalogSummary.referenceCount) : "—",
            },
            modifiedBy: {
                label: t("catalogList.modifiedBy"),
                value: ({ catalogSummary }: Resource) => catalogSummary?.lastModifiedBy.displayName ?? "—",
            },
            lastSaved: {
                label: t("catalogList.lastSaved"),
                value: ({ catalogSummary }: Resource) =>
                    catalogSummary
                        ? new Date(catalogSummary.lastSavedAt).toLocaleString(locale, { timeZone: "Asia/Shanghai" })
                        : "—",
            },
        };
    }, [language, t]);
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
        cols.push({
            header: t("columnStatus"),
            accessorKey: "status",
            cell: (info) =>
                webConsole || library ? (
                    <>
                        <span className="vq-state" data-status={info.row.original.status}>
                            {t(`statuses.${info.row.original.status}`)}
                        </span>
                        {datasetToolbar && info.row.original.datasetSummary?.hasUnpublishedChanges && (
                            <span className="vq-dataset-pending">{datasetColumns.pending}</span>
                        )}
                    </>
                ) : (
                    info.row.original.status
                ),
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
                header: catalog
                    ? () => <span className="vq-resource-actions-label">{tx("Actions")}</span>
                    : tx("Actions"),
                cell: ({ row }) => {
                    const resource = row.original;
                    if (openDataset)
                        return (
                            <Link
                                className="vq-dataset-details-link"
                                to={resourceDetailHref(resource.kind, resource.workspaceId, resource.id)}
                                state={listPosition}
                                aria-label={t("detailsLabel", { name: resource.name, key: resource.key })}
                            >
                                {tx("Details")}
                            </Link>
                        );
                    return (
                        <Button
                            tone={webConsole ? "ghost" : "secondary"}
                            size={webConsole ? "compact" : undefined}
                            aria-label={t("detailsLabel", { name: resource.name, key: resource.key })}
                            onClick={(event) => {
                                // 点击时主动聚焦实际触发键，确保没有自动聚焦按钮的浏览器也能在抽屉关闭后回到同一行。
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
        library,
        listPosition,
        openDataset,
        t,
        webConsole,
    ]);
    const table = useReactTable({
        data: view.rows,
        columns,
        getCoreRowModel: getCoreRowModel(),
        // 资源标识维持列表中每行的身份，刷新与重新排序后，关闭编辑抽屉仍能回到原来触发操作的那一行。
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
    // 首次读取成功后显示列标题，后台刷新失败时保留已有的可见缓存行，空态依据已经成功读取的结果呈现。
    const rows = (
        <>
            {resources.isPending && <p role="status">{t("loading")}</p>}
            {resources.error && <ErrorState error={resources.error} retry={() => void resources.refetch()} />}
            {!accessDenied && (resources.isSuccess || view.filteredCount > 0) && (
                <section
                    className="table-scroll vq-resource-table-scroll"
                    aria-label={t("resourceTable")}
                    tabIndex={webConsole ? 0 : undefined}
                >
                    <table>
                        <thead>
                            {table.getHeaderGroups().map((group) => (
                                <tr key={group.id}>
                                    {group.headers.map((h) => (
                                        <th
                                            key={h.id}
                                            scope="col"
                                            className={
                                                catalog && h.column.id === "actions"
                                                    ? "vq-resource-actions-column"
                                                    : undefined
                                            }
                                        >
                                            {flexRender(h.column.columnDef.header, h.getContext())}
                                        </th>
                                    ))}
                                </tr>
                            ))}
                        </thead>
                        <tbody>
                            {view.filteredCount === 0 && (
                                <tr>
                                    <td className="vq-table-empty" colSpan={table.getVisibleLeafColumns().length}>
                                        {t(view.search || statusFilter ? "noMatches" : "empty")}
                                    </td>
                                </tr>
                            )}
                            {table.getRowModel().rows.map((row) => (
                                <tr key={row.id}>
                                    {row.getVisibleCells().map((cell) => (
                                        <td
                                            key={cell.id}
                                            className={
                                                catalog && cell.column.id === "actions"
                                                    ? "vq-resource-actions-column"
                                                    : undefined
                                            }
                                        >
                                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </section>
            )}
        </>
    );
    const nameColumn = { label: t("columnName"), value: ({ name }: Resource) => name };
    const keyColumn = { label: t("columnKey"), value: ({ key }: Resource) => key };
    const exportColumns = library ? [nameColumn, keyColumn] : [keyColumn, nameColumn];
    if (!fixedKind)
        exportColumns.push({
            label: t("columnKind"),
            value: ({ kind }) => (webConsole || library ? t(`kinds.${kind}`) : kind),
        });
    if (catalog) exportColumns.push(catalogColumns.elements, catalogColumns.references);
    if (datasetToolbar) exportColumns.push(datasetColumns.format, datasetColumns.size);
    exportColumns.push({
        label: t("columnStatus"),
        value: ({ status, datasetSummary }) => {
            const label = webConsole || library ? t(`statuses.${status}`) : status;
            return datasetToolbar && datasetSummary?.hasUnpublishedChanges
                ? `${label} · ${datasetColumns.pending}`
                : label;
        },
    });
    if (catalog) exportColumns.push(catalogColumns.modifiedBy, catalogColumns.lastSaved);
    if (datasetToolbar) exportColumns.push(datasetColumns.lastSaved);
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
        <Button
            ref={copyDatasetButton}
            tone="secondary"
            size={webConsole ? "compact" : undefined}
            aria-haspopup="dialog"
            onClick={() => setCopying(true)}
        >
            {t("copyDataset")}
        </Button>
    );
    const nameField = (
        <Field
            htmlFor={nameFieldId}
            label={t("columnName")}
            hint={catalog ? tx("Catalog name hint") : t(datasetToolbar ? "datasetNameHint" : "nameHint")}
            required
        >
            <input
                id={nameFieldId}
                aria-label={t("columnName")}
                ref={createName}
                required
                disabled={createInDialog && busy}
                value={name}
                onChange={(e) => setName(e.target.value)}
            />
        </Field>
    );
    const keyField = (
        <Field
            htmlFor={keyFieldId}
            label={tx("Key")}
            hint={catalog ? tx("Catalog key hint") : datasetToolbar ? t("datasetKeyHint") : undefined}
            longHint={createInDialog ? undefined : tx("Resource key format")}
            required
        >
            <input
                id={keyFieldId}
                aria-label={tx("Key")}
                required
                disabled={createInDialog && busy}
                pattern={catalog ? String.raw`[A-Za-z_][A-Za-z0-9_.\-]*` : String.raw`[A-Za-z_][A-Za-z0-9_\-]*`}
                value={key}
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
     * * 结果确认后重新检查目录权限及资源所属空间，再由专页或共享抽屉打开编辑器，防止旧操作跳到已离开的工作区。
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
    // 页面、弹窗和桌面表单共用提交路径，当前请求完成前同步拒绝重复写入，只交付已经返回的新资源。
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
            noValidate={catalog}
            onSubmit={(e) => {
                e.preventDefault();
                if (createRequest.current || !canWrite(createKind)) return;
                if (catalog && validateSchema("Key", key).length) {
                    showFailure(tx("Catalog key validation"));
                    return;
                }
                if (catalog && (!name.trim() || Array.from(name).length > 160)) {
                    showFailure(tx("Catalog name validation"));
                    return;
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
                            if (pending) pending.complete("failure", resourceErrorMessage(e));
                            else showFailure(resourceErrorMessage(e));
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
                    <div className="vq-workspace-form-actions">
                        <Dialog.Close asChild>
                            <Button tone="secondary" size="regular" disabled={busy}>
                                {tx("Cancel")}
                            </Button>
                        </Dialog.Close>
                        {submit}
                    </div>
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
    const createButton = !adapter.readOnly && (
        <Button
            ref={newResource}
            size={webConsole ? "compact" : undefined}
            disabled={accessDenied || !editableRole(workspace, fixedKind ?? "CASE")}
            aria-haspopup={createInDialog ? "dialog" : undefined}
            aria-label={catalog ? createLabel : undefined}
            title={catalog ? createLabel : undefined}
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
                    <WorkspaceTableFilters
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
            exportAllowed={canExportWorkspaceTable(workspace.role)}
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
            {library ? (
                <>
                    <div className="vq-page-heading">
                        <h1 ref={heading} tabIndex={-1}>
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
                <DatasetActionDialog
                    open={creating}
                    title={createLabel}
                    busy={busy}
                    initialFocus={createName}
                    onClose={leave}
                    onAfterClose={() => {
                        if (signal.aborted) return;
                        newResource.current?.focus({ preventScroll: true });
                        // 创建窗口先释放模态焦点，再显示操作结果，确认后由当前入口在正确的工作区打开刚创建的草稿。
                        const resource = createdDataset.current;
                        createdDataset.current = null;
                        if (resource) announceDraft(resource, createKind, newResource, t("created"));
                    }}
                >
                    {form}
                </DatasetActionDialog>
            )}
            {createInDialog ? (
                <DatasetActionDialog
                    open={canCopyDataset && copying}
                    title={t("copyDataset")}
                    busy={copyBusy}
                    onClose={() => {
                        if (!copyRequest.current) setCopying(false);
                    }}
                    onAfterClose={() => {
                        if (signal.aborted) return;
                        const opener = copyDatasetButton.current ?? heading.current;
                        opener?.focus({ preventScroll: true });
                        const resource = copiedResource.current;
                        copiedResource.current = null;
                        // 复制权限变化也会关闭对话框，因此关闭后统一清除复制状态，防止重新获权时自动打开先前的表单。
                        setCopying(false);
                        if (resource) announceDraft(resource, "DATASET", copyDatasetButton, t("copied"));
                    }}
                >
                    {canCopyDataset && copyForm}
                </DatasetActionDialog>
            ) : (
                canCopyDataset && (
                    <Sheet
                        open={copying}
                        onOpenChange={setCopying}
                        title={t("copyDataset")}
                        size={webConsole ? "third" : "default"}
                        resizable={webConsole}
                        onAfterClose={() => {
                            // 复制窗先归还焦点并释放模态范围，再打开目标草稿，连续使用键盘时不会被退出的抽屉抢回焦点。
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
                size={webConsole ? "third" : "wide"}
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

/**
 * * 资源名称与标识在单行内截断，键盘可从文本按钮打开完整值；主要名称已有详情动作时仍直接进入编辑器。
 */
function ResourceTableValue({ value, label, open }: { value: string; label: string; open?: () => void }) {
    const [element, setElement] = useState<HTMLElement | null>(null);
    const [truncated, setTruncated] = useState(false);
    // 只为确实截断的静态值添加打开全文的按钮，普通数据集名称仍是文本；改宽或切换字号时重新检查溢出。
    useLayoutEffect(() => {
        if (open || !element || element.textContent !== value) return;
        const update = () => setTruncated(element.scrollWidth > element.clientWidth);
        const resize = new ResizeObserver(update);
        update();
        resize.observe(element);
        return () => resize.disconnect();
    }, [element, open, value]);
    if (!open && !truncated)
        return (
            <span ref={setElement} className="vq-resource-table-value">
                {value}
            </span>
        );
    const trigger = (
        <Button
            ref={open ? undefined : setElement}
            tone="ghost"
            size="compact"
            className="vq-resource-table-value"
            title={value}
            onClick={open}
        >
            {value}
        </Button>
    );
    if (open) return trigger;
    return (
        <Dialog.Root>
            <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
            <Dialog.Portal>
                <Dialog.Overlay className="vq-overlay" />
                <Dialog.Content className="vq-dialog vq-resource-value-dialog">
                    <Dialog.Title>{label}</Dialog.Title>
                    <Dialog.Description>{value}</Dialog.Description>
                    <Dialog.Close asChild>
                        <Button size="compact" tone="secondary">
                            {tx("Close")}
                        </Button>
                    </Dialog.Close>
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
/**
 * * 数据集列表上的新建和复制复用居中布局及关闭行为，子表单各自负责请求状态和关闭后应当恢复的焦点。
 */
function DatasetActionDialog({
    open,
    title,
    busy,
    initialFocus,
    onClose,
    onAfterClose,
    children,
}: {
    open: boolean;
    title: string;
    busy: boolean;
    initialFocus?: RefObject<HTMLElement>;
    onClose: () => void;
    onAfterClose: () => void;
    children: ReactNode;
}) {
    return (
        <Dialog.Root
            open={open}
            onOpenChange={(nextOpen) => {
                if (!nextOpen) onClose();
            }}
        >
            <Dialog.Portal>
                <Dialog.Overlay className="vq-overlay vq-workspace-overlay" />
                <Dialog.Content
                    className="vq-dialog vq-workspace-dialog"
                    aria-describedby={undefined}
                    onOpenAutoFocus={(event) => {
                        if (!initialFocus?.current) return;
                        event.preventDefault();
                        initialFocus.current.focus();
                    }}
                    onEscapeKeyDown={(event) => {
                        if (busy) event.preventDefault();
                    }}
                    onPointerDownOutside={(event) => event.preventDefault()}
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        onAfterClose();
                    }}
                >
                    <div className="vq-card-heading">
                        <Dialog.Title>{title}</Dialog.Title>
                        <Dialog.Close className="vq-sheet-close" aria-label={tx("Close")} disabled={busy}>
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16">
                                <path d="m4 4 8 8m0-8-8 8" stroke="currentColor" strokeWidth="1.5" />
                            </svg>
                        </Dialog.Close>
                    </div>
                    {children}
                </Dialog.Content>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

/**
 * 工作区列表按当前会话分页读取，只列出能够下载的来源工作区；版本查询和复制写入仍绑定目标适配器。
 * 搜索结果不含正文，提交时使用所选发布版本标识，由服务端重新检查两个工作区的授权。
 */
type DatasetCopyFormProps = {
    target: string;
    adapter: ResourceAdapter;
    parent: AbortSignal;
    webConsole: boolean;
    centered: boolean;
    canCopy: () => boolean;
    onBusyChange?: (busy: boolean) => void;
    onCopied: (resource: Resource) => void;
};

function DatasetCopyForm({ parent, ...props }: DatasetCopyFormProps) {
    return (
        <ResourceLifetime parent={parent}>
            {(signal) => <DatasetCopyFields {...props} signal={signal} />}
        </ResourceLifetime>
    );
}

/**
 * 仅合并用户主动加载的后端页，选中项另行精确回读，避免搜索和收起批次丢失选中内容。
 */
function PagedResourceCombobox<Row>({
    id,
    value,
    onChange,
    queryKey,
    read,
    readSelected,
    rowId,
    rowLabel,
    signal,
    disabled,
    enabled = true,
    placeholder,
    toggleLabel,
    emptyLabel,
    "aria-describedby": describedBy,
}: {
    id: string;
    value: string;
    onChange: (value: string) => void;
    queryKey: readonly unknown[];
    read: (params: PageQuery, signal: AbortSignal) => Promise<{ items: Row[]; totalPages: number }>;
    readSelected: (id: string, signal: AbortSignal) => Promise<Row | undefined>;
    rowId: (row: Row) => string;
    rowLabel: (row: Row) => string;
    signal: AbortSignal;
    disabled: boolean;
    enabled?: boolean;
    placeholder: string;
    toggleLabel: string;
    emptyLabel: string;
    "aria-describedby"?: string;
}) {
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState({ search: "", pages: 1 });
    const searching = search.trim() !== query.search;
    useEffect(() => {
        if (!searching) return;
        const timer = setTimeout(() => setQuery({ search: search.trim(), pages: 1 }), 250);
        return () => clearTimeout(timer);
    }, [search, searching]);
    const batches = useQueries({
        queries: Array.from({ length: query.pages }, (_, index) => {
            const params = { page: index + 1, size: 100, q: query.search || undefined };
            return {
                queryKey: [...queryKey, params],
                queryFn: ({ signal: qs }: { signal: AbortSignal }) => read(params, AbortSignal.any([signal, qs])),
                enabled,
                gcTime: 0,
            };
        }),
    });
    const rows = [
        ...new Map(batches.flatMap((batch) => batch.data?.items ?? []).map((row) => [rowId(row), row])).values(),
    ];
    const available = useSelectedOptions([...queryKey, "selected"], [value], rows, rowId, (id, qs) =>
        readSelected(id, AbortSignal.any([signal, qs])),
    );
    const selected = available.find((row) => rowId(row) === value);
    const error = batches.find((batch) => batch.error)?.error;
    return (
        <SearchCombobox
            id={id}
            value={value}
            label={selected ? rowLabel(selected) : value || tx("选择 / Select")}
            options={[
                ...(!search.trim() && rows.length ? [{ id: "", label: tx("选择 / Select") }] : []),
                ...(searching ? [] : rows).map((row) => ({ id: rowId(row), label: rowLabel(row) })),
            ]}
            search={search}
            onSearch={setSearch}
            onReset={() => {
                setSearch("");
                setQuery({ search: "", pages: 1 });
            }}
            onChange={onChange}
            more={query.pages < (batches[0]?.data?.totalPages ?? 0)}
            less={query.pages > 1}
            onMore={() => setQuery((current) => ({ ...current, pages: current.pages + 1 }))}
            onLess={() => setQuery((current) => ({ ...current, pages: current.pages - 1 }))}
            busy={enabled && (searching || batches.some((batch) => batch.isFetching))}
            error={error}
            errorContent={
                error && (
                    <ErrorState
                        error={error}
                        retry={() => {
                            for (const batch of batches) if (batch.error) void batch.refetch();
                        }}
                    />
                )
            }
            disabled={disabled}
            placeholder={placeholder}
            toggleLabel={toggleLabel}
            loadingLabel={t("loading")}
            emptyLabel={emptyLabel}
            required
            aria-describedby={describedBy}
        />
    );
}

function DatasetCopyFields({
    target,
    adapter,
    signal,
    webConsole,
    centered,
    canCopy,
    onBusyChange,
    onCopied,
}: Omit<DatasetCopyFormProps, "parent"> & { signal: AbortSignal }) {
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const { showSuccess, showFailure } = useOperationFeedback();
    const sourceId = useId();
    const versionId = useId();
    const keyId = useId();
    const nameId = useId();
    const [source, setSource] = useState("");
    const [version, setVersion] = useState("");
    const [busy, setBusy] = useState(false);
    const request = useRef(false);
    const submit = (
        <Button type="submit" size={webConsole ? "regular" : undefined} disabled={busy || !version}>
            {t("copySubmit")}
        </Button>
    );
    return (
        <form
            className={
                centered
                    ? "vq-workspace-form vq-workspace-compact-form"
                    : webConsole
                      ? "vq-create vq-resource-copy"
                      : "vq-create"
            }
            aria-busy={centered && busy ? true : undefined}
            onSubmit={async (event) => {
                event.preventDefault();
                if (request.current || !source || !version || !canCopy()) return;
                const fields = new FormData(event.currentTarget);
                // 同步记录请求后再更新按钮状态，防止事件批处理前重复提交或通过退出键关闭仍在写入的复制窗。
                request.current = true;
                onBusyChange?.(true);
                setBusy(true);
                try {
                    const resource = await adapter.copyDataset(
                        {
                            sourceWorkspaceId: source,
                            sourceDatasetVersionId: version,
                            key: String(fields.get("key")),
                            name: String(fields.get("name")),
                        },
                        signal,
                    );
                    signal.throwIfAborted();
                    if (centered) onCopied(resource);
                    else {
                        showSuccess(t("copied"), () => {
                            if (!signal.aborted && canCopy()) onCopied(resource);
                        });
                    }
                } catch (reason) {
                    if (!signal.aborted) showFailure(resourceErrorMessage(reason));
                } finally {
                    request.current = false;
                    onBusyChange?.(false);
                    if (!signal.aborted) setBusy(false);
                }
            }}
        >
            <Field htmlFor={sourceId} label={t("copySource")} hint={t("copySourceHint")} required>
                <PagedResourceCombobox
                    id={sourceId}
                    disabled={busy}
                    signal={signal}
                    queryKey={["workspace", target, "dataset-copy-workspaces"]}
                    read={(params, qs) =>
                        api.workspaces({ ...params, role: "OWNER,ADMIN,EDITOR,EXECUTOR", excludeId: target }, qs)
                    }
                    readSelected={(id, qs) => api.workspace(id, qs)}
                    rowId={(row) => row.id}
                    rowLabel={(row) => row.name}
                    placeholder={tx("Search Workspaces")}
                    toggleLabel={t("copySource")}
                    emptyLabel={tx("No matching workspaces.")}
                    value={source}
                    onChange={(selection) => {
                        setSource(selection);
                        setVersion("");
                    }}
                />
            </Field>
            <Field htmlFor={versionId} label={t("copyVersion")} hint={t("copyVersionHint")} required>
                <PagedResourceCombobox
                    key={source}
                    id={versionId}
                    disabled={busy || !source}
                    enabled={!!source}
                    signal={signal}
                    queryKey={["workspace", target, "dataset-copy-versions", source]}
                    read={(params, qs) => adapter.listDatasetCopySources(source, params, qs)}
                    readSelected={async (id, qs) => {
                        const selected = await new CloudResourceAdapter(source).versionOption(id, qs);
                        return selected.kind === "DATASET"
                            ? {
                                  resourceId: selected.resourceId,
                                  key: selected.resourceKey,
                                  name: selected.resourceName,
                                  versionId: selected.id,
                                  versionNo: selected.versionNo,
                              }
                            : undefined;
                    }}
                    rowId={(row) => row.versionId}
                    rowLabel={(row) => `${row.name} · ${row.key} · v${row.versionNo}`}
                    placeholder={tx("Search versions")}
                    toggleLabel={t("copyVersion")}
                    emptyLabel={t("copyNoVersions")}
                    value={version}
                    onChange={setVersion}
                />
            </Field>
            <Field
                htmlFor={keyId}
                label={t("columnKey")}
                hint={centered ? t("copyKeyHint") : undefined}
                longHint={centered ? undefined : t("copyKeyHint")}
                required
            >
                <input
                    id={keyId}
                    name="key"
                    aria-label={t("columnKey")}
                    required
                    disabled={busy}
                    maxLength={160}
                    pattern="[A-Za-z_][A-Za-z0-9_.\-]*"
                />
            </Field>
            <Field htmlFor={nameId} label={t("columnName")} hint={t("copyNameHint")} required>
                <input id={nameId} name="name" aria-label={t("columnName")} required disabled={busy} maxLength={160} />
            </Field>
            {centered ? (
                <div className="vq-workspace-form-actions">
                    <Dialog.Close asChild>
                        <Button tone="secondary" size="regular" disabled={busy}>
                            {tx("Cancel")}
                        </Button>
                    </Dialog.Close>
                    {submit}
                </div>
            ) : (
                submit
            )}
        </form>
    );
}

type DraftLoaderProps = {
    resource: Resource;
    adapter: ResourceAdapter;
    workspace: Workspace;
    signal: AbortSignal;
    refresh: () => Promise<unknown>;
    onResource: (r: Resource) => void;
    webConsole: boolean;
    standalone?: boolean;
};

function DraftLoader(props: DraftLoaderProps) {
    return (
        <ResourceLifetime parent={props.signal} fallback={<p role="status">{tx("正在加载草稿 / Loading draft…")}</p>}>
            {(signal) => <DraftQuery {...props} signal={signal} />}
        </ResourceLifetime>
    );
}

function DraftQuery(props: DraftLoaderProps) {
    useAppLocale();
    const draft = useQuery({
        queryKey: ["workspace", props.workspace.id, "draft", props.resource.id],
        queryFn: ({ signal: querySignal }) =>
            props.adapter.draft(props.resource.id, AbortSignal.any([props.signal, querySignal])),
    });
    const denied = draft.error instanceof ApiError && [401, 403, 404].includes(draft.error.status);
    const feedback = draft.error && <ErrorState error={draft.error} retry={() => void draft.refetch()} />;
    if (!draft.data || denied) return feedback ?? <p role="status">{tx("正在加载草稿 / Loading draft…")}</p>;
    // 后台回读暂时失败时保留已有编辑器和刚输入的内容，重试区域置于编辑器之后，恢复回读也不会重置草稿。
    return (
        <>
            <ResourceEditorView {...props} initial={draft.data} />
            <div>{feedback}</div>
        </>
    );
}
type ResourceEditorViewProps = {
    resource: Resource;
    adapter: ResourceAdapter;
    workspace: Workspace;
    signal?: AbortSignal;
    initial: Draft;
    refresh: () => Promise<unknown>;
    onResource: (r: Resource) => void;
    webConsole?: boolean;
    standalone?: boolean;
};

/**
 * 单资源编辑器统一管理图形表单、JSON、修订恢复和版本历史，只有已保存的同一份草稿与匹配回执可参与发布。
 * AI 及桌面宿主仍通过 ResourceAdapter 获取草稿、不可变版本和只读生成源码，管理台样式可单独启用。
 */
export function ResourceEditorView(props: ResourceEditorViewProps) {
    return (
        <ResourceLifetime parent={props.signal} fallback={<p role="status">{tx("正在加载草稿 / Loading draft…")}</p>}>
            {(signal) => (
                <TemporaryTableScope workspaceId={props.workspace.id} transport={props.adapter.temporaryTables}>
                    <ScopedResourceEditor {...props} signal={signal} />
                </TemporaryTableScope>
            )}
        </ResourceLifetime>
    );
}

function ScopedResourceEditor({
    resource,
    adapter,
    workspace,
    signal,
    initial,
    refresh,
    onResource,
    webConsole = false,
    standalone = false,
}: ResourceEditorViewProps & { signal: AbortSignal }) {
    const hasRouter = useInRouterContext();
    const { language } = useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    const { showSuccess, showFailure, showPending } = useOperationFeedback();
    const dataset = resource.kind === "DATASET";
    const standaloneDatasetSource = dataset && standalone;
    const standaloneCatalog = standalone && resource.kind === "ELEMENT_CATALOG";
    const standaloneSourceEditor = standalone;
    const [defaultValues] = useState(() => ({ content: formJson(initial.content) }));
    const form = useForm<EditorValues>({
        defaultValues,
        shouldUnregister: false,
    });
    const watched = useWatch({ control: form.control, name: "content" });
    const content = useMemo(() => clean(watched) as ResourceDocumentV1, [watched]);
    const serialized = useMemo(() => pretty(content), [content]);
    const [initialText] = useState(serialized);

    const [saved, setSaved] = useState(initial),
        [mode, setMode] = useState<"form" | "json">("form"),
        [datasetTab, setDatasetTab] = useState<"form" | "json" | "import" | "versions" | "settings">("form"),
        [formLifetime, setFormLifetime] = useState(0),
        [datasetImportGeneration, setDatasetImportGeneration] = useState(0),
        [buffer, setBuffer] = useState(initialText),
        [jsonBaseline, setJsonBaseline] = useState(initialText),
        [error, setError] = useState<Error | null>(null),
        [busy, setBusy] = useState(false),
        [conflict, setConflict] = useState<Draft | null>(null),
        [validation, setValidation] = useState<ValidationCandidate | null>(null),
        [receipt, setReceipt] = useState<Receipt | null>(null),
        [receiptError, setReceiptError] = useState<Error | null>(null),
        [receiptRetry, setReceiptRetry] = useState(0),
        [rename, setRename] = useState(resource.name),
        [archivePrompt, setArchivePrompt] = useState(false);
    const archiveButton = useRef<HTMLButtonElement>(null);
    const archiveConfirmed = useRef(false);
    const validationGeneration = useRef(0),
        receiptRequest = useRef<AbortController | null>(null);
    const validationDialog = useRef<PendingOperation | null>(null);
    const publicationRequest = useRef<AbortController | null>(null);
    const publicationWaiter = useRef<PublicationWaiter | null>(null);
    const importSaveButton = useRef<HTMLButtonElement>(null);
    const reportedValidation = useRef<number>();
    const reportedReceiptError = useRef<{ generation: number; attempt: number }>();
    useEffect(() => () => validationDialog.current?.dismiss(), []);
    const invalidateValidation = () => {
        const generation = ++validationGeneration.current;
        publicationWaiter.current?.reject(new Error("VALIDATION_NOT_COMPLETED"));
        receiptRequest.current?.abort();
        receiptRequest.current = null;
        validationDialog.current?.dismiss();
        validationDialog.current = null;
        setValidation(null);
        setReceipt(null);
        setReceiptError(null);
        return generation;
    };
    const savedSerialized = useMemo(
        () => (saved.content === initial.content ? initialText : pretty(saved.content)),
        [saved.content, initial.content, initialText],
    );
    const jsonDirty = buffer !== jsonBaseline,
        dirty = serialized !== savedSerialized,
        writable = !adapter.readOnly && resource.status !== "ARCHIVED" && editableRole(workspace, resource.kind);
    const canPublish = writable && ["OWNER", "ADMIN"].includes(workspace.role);
    const publicationState = useRef({ canPublish, draft: saved, clean: !dirty && !jsonDirty });
    // 发布跨越多个异步响应，以最新提交的权限和草稿状态阻断旧请求，同时让变化立即结束当前等待。
    useLayoutEffect(() => {
        const clean = !dirty && !jsonDirty;
        publicationState.current = { canPublish, draft: saved, clean };
        const waiting = publicationWaiter.current;
        if (!waiting) return;
        if (!canPublish) waiting.reject(new Error(t("readonly")));
        else if (!clean || saved.revision !== waiting.revision || saved.documentHash !== waiting.documentHash) {
            waiting.reject(new ApiError("STALE_REVISION", "Draft changed before publication", 409, ""));
        }
    }, [canPublish, saved, dirty, jsonDirty, t]);
    const jobId = validation?.jobId ?? "";
    const candidateIsCurrent =
        !!validation &&
        validation.generation === validationGeneration.current &&
        validation.workspaceId === workspace.id &&
        validation.resourceId === resource.id &&
        validation.revision === saved.revision &&
        validation.documentHash === saved.documentHash &&
        !dirty &&
        !jsonDirty;
    const currentReceipt =
        receipt && validation && candidateIsCurrent && receiptMatchesCandidate(receipt, validation) ? receipt : null;
    // 内容快照仅在实际编辑时改变，校验无需再解析一份完整的 JSON，界面状态变化不会重复处理大草稿。
    const issues = useMemo(() => validateSchema(schemas[resource.kind], content.document), [resource.kind, content]);
    // 字段提示只精确读取当前草稿引用的数据集版本，保持每个已选引用的授权边界，不加载整个工作区的资源或版本正文。
    const referenceIds =
        content.kind === "CASE"
            ? [
                  ...new Set(
                      [
                          content.document.datasetVersionId,
                          ...Object.values(content.document.datasetBindings ?? {}),
                      ].filter((id): id is string => !!id),
                  ),
              ]
            : [];
    const references = useQueries({
        queries: referenceIds.map((id) => ({
            queryKey: ["workspace", workspace.id, "version-option", id],
            queryFn: ({ signal: query }: { signal: AbortSignal }) =>
                adapter.versionOption(id, AbortSignal.any([query, signal])),
        })),
    });
    const selectedVersions: VersionOption[] = references.flatMap(({ data }) =>
        data
            ? [
                  {
                      id: data.id,
                      name: data.resourceName,
                      kind: data.kind,
                      versionNo: data.versionNo,
                      content: data.content as ResourceDocumentV1,
                  },
              ]
            : [],
    );
    const {
        data: finishedJob,
        error: jobError,
        isPending: jobPending,
        isFetching: jobFetching,
        refetch: reloadJob,
    } = useQuery({
        queryKey: ["workspace", workspace.id, "validation-job", jobId],
        queryFn: ({ signal: querySignal }) => adapter.job(jobId, AbortSignal.any([signal, querySignal])),
        enabled: !!jobId,
        refetchOnWindowFocus: !standaloneSourceEditor,
        refetchOnReconnect: !standaloneSourceEditor,
        refetchInterval: (query) =>
            query.state.data?.state === "FINISHED" || (standaloneSourceEditor && query.state.status === "error")
                ? false
                : 1000,
    });
    // 独立详情仅在同一个结果窗口渲染作业状态，读取失败暂停轮询，等待用户重试对应作业后再等待回执。
    useEffect(() => {
        const dialog = validationDialog.current;
        if (!dialog || !validation || !candidateIsCurrent || signal.aborted) return;
        const waiting = publicationWaiter.current;
        const publication = waiting?.generation === validation.generation ? waiting : null;
        const sameJob = finishedJob?.id === validation.jobId ? finishedJob : null;
        if (publication && finishedJob && !sameJob) {
            publication.reject(new Error("VALIDATION_JOB_MISMATCH"));
            return;
        }
        if (jobError && !jobFetching) {
            if (publication) {
                publication.reject(jobError);
                return;
            }
            dialog.complete("failure", resourceErrorMessage(jobError), {
                message: t("queued"),
                onRetry: () => void reloadJob(),
            });
        } else if (sameJob) {
            dialog.update(<ValidationState job={sameJob} receipt={null} awaitingReceipt />);
        }
    }, [validation, candidateIsCurrent, signal, finishedJob, jobError, jobFetching, reloadJob, t]);
    // 成功弹窗依赖已核对的回执；收到失败或取消的终态时仅发布一次结果，仍保留作业诊断供用户检查。
    useEffect(() => {
        if (
            !validation ||
            !candidateIsCurrent ||
            signal.aborted ||
            reportedValidation.current === validation.generation ||
            finishedJob?.id !== validation.jobId ||
            finishedJob.state !== "FINISHED"
        )
            return;
        if (finishedJob.outcome !== "PASSED") {
            reportedValidation.current = validation.generation;
            const message = t(finishedJob.outcome === "CANCELLED" ? "validationCancelled" : "validationFailed");
            if (standaloneSourceEditor) {
                validationDialog.current?.complete(
                    "failure",
                    <>
                        <p>{message}</p>
                        <ValidationState job={finishedJob} receipt={null} />
                    </>,
                );
            } else showFailure(finishedJob.errorCode ?? message);
            const waiting = publicationWaiter.current;
            if (waiting?.generation === validation.generation) waiting.reject(new Error(message));
            return;
        }
        // 失败回执读取只在用户明确重试时重新发起，切换中英文或刷新同一终态都不会重复弹出失败对话框。
        const failed = reportedReceiptError.current;
        if (failed?.generation === validation.generation && failed.attempt === receiptRetry) return;
        const controller = new AbortController(),
            receiptSignal = AbortSignal.any([signal, controller.signal]);
        const generation = validation.generation;
        let active = true;
        receiptRequest.current = controller;
        void adapter
            .receipt(validation.jobId, receiptSignal)
            .then((r) => {
                if (!active || receiptSignal.aborted || validationGeneration.current !== generation) return;
                if (!receiptMatchesCandidate(r, validation)) throw new Error("VALIDATION_RECEIPT_MISMATCH");
                setReceipt(r);
                reportedValidation.current = generation;
                setReceiptError(null);
                const waiting = publicationWaiter.current;
                if (waiting?.generation === generation) waiting.resolve(r);
                else if (standaloneSourceEditor) {
                    validationDialog.current?.complete("success", t("success"));
                } else showSuccess(t("success"));
            })
            .catch((reason: unknown) => {
                if (!active || receiptSignal.aborted || validationGeneration.current !== generation) return;
                const waiting = publicationWaiter.current;
                if (waiting?.generation === generation) {
                    waiting.reject(reason);
                    return;
                }
                reportedReceiptError.current = { generation, attempt: receiptRetry };
                const message = resourceErrorMessage(reason);
                if (standaloneSourceEditor) {
                    validationDialog.current?.complete(
                        "failure",
                        <>
                            <p>{t("validationReceiptFailed")}</p>
                            <p>{message}</p>
                            <ValidationState job={finishedJob} receipt={null} />
                        </>,
                        {
                            message: <ValidationState job={finishedJob} receipt={null} awaitingReceipt />,
                            onRetry: () => setReceiptRetry((attempt) => attempt + 1),
                        },
                    );
                } else {
                    setReceiptError(reason instanceof Error ? reason : new Error(message));
                    showFailure(message);
                }
            });
        return () => {
            active = false;
            controller.abort();
            if (receiptRequest.current === controller) receiptRequest.current = null;
        };
    }, [
        finishedJob,
        validation,
        candidateIsCurrent,
        signal,
        adapter,
        t,
        showFailure,
        showSuccess,
        receiptRetry,
        standaloneSourceEditor,
    ]);
    const run = (action: () => Promise<void>, feedback?: PendingOperation) => {
        setBusy(true);
        setError(null);
        const dismiss = () => feedback?.dismiss();
        signal.addEventListener("abort", dismiss, { once: true });
        void action()
            .catch(async (e) => {
                if (signal.aborted) return;
                let message = resourceErrorMessage(e);
                if (!feedback) showFailure(message);
                if (e instanceof ApiError && e.status === 409 && e.code === "STALE_REVISION") {
                    try {
                        const remote = await adapter.draft(resource.id, signal);
                        if (!signal.aborted) setConflict(remote);
                    } catch (readError) {
                        if (feedback) message += `\n${resourceErrorMessage(readError)}`;
                        else if (!signal.aborted) setError(readError as Error);
                    }
                }
                if (!signal.aborted) feedback?.complete("failure", message);
            })
            .finally(() => {
                signal.removeEventListener("abort", dismiss);
                if (!signal.aborted) setBusy(false);
            });
    };
    const guard = (requireSaved = false) => {
        if (jsonDirty) throw new Error(t("pendingJson"));
        if (issues.length) throw new Error(t("invalid"));
        if (requireSaved && dirty) throw new Error(t("dirty"));
    };
    const discardBuffer = () => {
        setBuffer(serialized);
        setJsonBaseline(serialized);
    };
    const restore = (remote: Draft) => {
        invalidateValidation();
        form.reset({ content: formJson(remote.content) });
        setFormLifetime((previous) => previous + 1);
        setSaved(remote);
        setBuffer(pretty(remote.content));
        setJsonBaseline(pretty(remote.content));
        setConflict(null);
    };
    const kindLabel =
        usesLocalizedHeading(resource.kind) || language === "zh" ? t(`kinds.${resource.kind}`) : resource.kind;
    const tabsId = useId();
    const renameId = useId();
    const staticDataset =
        content.kind === "DATASET" &&
        content.document.schemaVersion === "2.0" &&
        content.document.source.kind === "STATIC"
            ? (content.document as Extract<DatasetV2, { source: { kind: "STATIC" } }>)
            : undefined;
    const importDataset = standaloneDatasetSource ? staticDataset : undefined;
    const v2Dataset = content.kind === "DATASET" && content.document.schemaVersion === "2.0";
    // 远端草稿切换来源时回到有效的数据页签，源码按钮仅由当前页签决定，避免沿用离开源码时的模式。
    const selectedDatasetTab = datasetTab === "import" && !importDataset ? "form" : datasetTab;
    const showJsonDraftActions = standaloneSourceEditor && selectedDatasetTab === "json";
    const showDatasetRowActions = standaloneDatasetSource && v2Dataset && selectedDatasetTab === "form";
    const allowDatasetExport = canExportWorkspaceTable(workspace.role);
    const activateMode = (next: "form" | "json") => {
        if (next === "json" && !jsonDirty) discardBuffer();
        setMode(next);
    };
    // 离开数据页签时保留编辑模式，回到 JSON 后继续使用尚未应用的缓冲区，以及与模式关联的编辑器生命周期。
    function activateDatasetTab(next: typeof datasetTab) {
        if (next === "form" || next === "json") activateMode(next);
        setDatasetTab(next);
    }
    const importFields = importDataset && (
        <fieldset className="vq-editor-fields vq-dataset-import-fields" disabled={busy}>
            <ImportRows
                dataset={importDataset}
                readOnly={!writable}
                allowTableExport={allowDatasetExport}
                standalone
                apply={(rows, fields) => {
                    if (!writable || busy) return;
                    // 导入的字段和数据行同时写入草稿，再重建行控件，避免旧行的编辑状态套用到新导入的数据。
                    invalidateValidation();
                    form.setValue(
                        "content.document",
                        formJson({ ...importDataset, fields, source: { kind: "STATIC", rows } }),
                        { shouldDirty: true },
                    );
                    setDatasetImportGeneration((previous) => previous + 1);
                    showSuccess(tx("Import applied to the draft. Save the draft to keep the changes."), () =>
                        importSaveButton.current?.focus(),
                    );
                }}
            />
        </fieldset>
    );
    const jsonActionsDisabled = !writable || busy;
    const discardJson = () => {
        discardBuffer();
        if (showJsonDraftActions) showSuccess(t("jsonDiscarded"));
    };
    // 合法源码一次替换整个图形草稿，重建字段控件并清除旧校验回执，失败时保留原草稿和当前源码内容。
    const applyJson = () => {
        try {
            const next: unknown = JSON.parse(buffer);
            const problems = validateSchema("ResourceDocumentV1", next);
            if (problems.length) throw new Error(problems.map((p) => `${p.path}: ${p.message}`).join("\n"));
            if ((next as ResourceDocumentV1).kind !== resource.kind) throw new Error("RESOURCE_KIND_IMMUTABLE");
            invalidateValidation();
            form.reset({ content: formJson(next as ResourceDocumentV1) });
            setFormLifetime((previous) => previous + 1);
            setJsonBaseline(buffer);
            if (showJsonDraftActions) showSuccess(t("jsonApplied"));
        } catch (e) {
            showFailure(resourceErrorMessage(e));
        }
    };
    // 图标按钮的可访问名称和悬停提示共用已有译文，源码只读或有写入任务时仍使用原生按钮的禁用语义。
    const sourceAction = (label: string, icon: string, onClick: (event: MouseEvent<HTMLButtonElement>) => void) => (
        <Tooltip content={label}>
            <Button tone="ghost" size="compact" disabled={jsonActionsDisabled} aria-label={label} onClick={onClick}>
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${adminIcons}#${icon}`} />
                </svg>
            </Button>
        </Tooltip>
    );
    const jsonFields =
        mode === "json" ? (
            <fieldset className="vq-editor-fields" disabled={jsonActionsDisabled}>
                <Monaco
                    value={buffer}
                    onChange={setBuffer}
                    readOnly={!writable}
                    label="JSON source"
                    automaticTabNavigation={standaloneSourceEditor}
                    footer={
                        standaloneSourceEditor && (
                            <div className="vq-dataset-json-tools">
                                {sourceAction(t("discard"), "undo", discardJson)}
                                {sourceAction(t("apply"), "log-in", applyJson)}
                                {sourceAction(t("validate"), "code-check", compileDraft)}
                            </div>
                        )
                    }
                />
                {!standaloneSourceEditor && (
                    <div className="vq-actions">
                        <Button disabled={jsonActionsDisabled} onClick={applyJson}>
                            {t("apply")}
                        </Button>
                        <Button tone="secondary" disabled={jsonActionsDisabled} onClick={discardJson}>
                            {t("discard")}
                        </Button>
                    </div>
                )}
            </fieldset>
        ) : null;
    const draftFeedback = (
        <>
            {!writable && <p>{t("readonly")}</p>}
            {error && <ErrorState error={error} />}
            {references.map(
                (query, index) =>
                    query.error && (
                        <ErrorState key={referenceIds[index]} error={query.error} retry={() => void query.refetch()} />
                    ),
            )}
            {jsonDirty && <p role="alert">{t("pendingJson")}</p>}
            {issues.length > 0 && (
                <ul role="alert">
                    {diagnosticRows(issues).map(({ issue, key }) => (
                        <li key={key}>
                            {issue.path || "/"} · {issue.code}: {issue.message}
                        </li>
                    ))}
                </ul>
            )}
            {conflict && (
                <Section title={t("conflict")}>
                    <MonacoDiff original={pretty(conflict.content)} modified={serialized} />
                    <ConfirmDialog title={t("reload")} trigger={t("reload")} onConfirm={() => restore(conflict)}>
                        <p>{tx("远端内容将替换本地草稿 / Replace local content with the remote draft.")}</p>
                    </ConfirmDialog>
                    <Button
                        onClick={() => {
                            invalidateValidation();
                            setSaved(conflict);
                            setConflict(null);
                        }}
                    >
                        {t("keep")}
                    </Button>
                </Section>
            )}
        </>
    );
    // 关闭等待窗口只结束页面观察，编译和写入的执行与取消仍由服务端管理，当前候选的回执匹配也继续执行。
    const startFeedback = (message: string, trigger: HTMLButtonElement) =>
        showPending(message, { trigger, onClose() {} });
    // 图形编辑与源码入口共用同一编译流程，先校验草稿状态，再跟踪与当前文档摘要和修订匹配的回执。
    function compileDraft(event: MouseEvent<HTMLButtonElement>) {
        const feedback = standaloneSourceEditor
            ? startFeedback(t("preparingValidation"), event.currentTarget)
            : undefined;
        run(async () => {
            guard(true);
            await queueDraftValidation(invalidateValidation(), feedback, signal);
        }, feedback);
    }
    // 两种入口都用服务端预览锁定文档及编译输入，再把队列响应绑定到本地编译代次供统一轮询与核对。
    async function queueDraftValidation(
        generation: number,
        feedback: PendingOperation | undefined,
        request: AbortSignal,
    ) {
        validationDialog.current = feedback ?? null;
        const preview = await adapter.preview(resource.id, request);
        request.throwIfAborted();
        if (preview.revision !== saved.revision || preview.documentHash !== saved.documentHash)
            throw new ApiError("STALE_REVISION", "Draft changed before validation", 409, "");
        const queued = await adapter.validate(
            resource.id,
            { revision: saved.revision, sourceHash: preview.sourceHash },
            request,
        );
        request.throwIfAborted();
        if (validationGeneration.current !== generation) return;
        feedback?.update(t("queued"));
        setValidation({
            workspaceId: workspace.id,
            resourceId: resource.id,
            jobId: queued.id,
            revision: preview.revision,
            documentHash: preview.documentHash,
            sourceHash: preview.sourceHash,
            engineVersion: preview.engineVersion,
            generation,
            // 按发起编译时的入口决定回执展示，关闭等待窗口后切换页签也不会改变该次操作的显示范围。
        });
    }
    // 发布保持一个等待操作；同一轮询核对回执后重读预览，其他会话改动草稿或引擎时不送出发布请求。
    async function waitForPublicationReceipt(feedback: PendingOperation, request: AbortSignal) {
        request.throwIfAborted();
        const generation = invalidateValidation();
        const completion = new Promise<Receipt>((resolve, reject) => {
            publicationWaiter.current = {
                resolve,
                reject,
                generation,
                revision: saved.revision,
                documentHash: saved.documentHash,
            };
        });
        const abort = () => {
            const waiting = publicationWaiter.current;
            if (waiting?.generation === generation) waiting.reject(request.reason);
        };
        request.addEventListener("abort", abort, { once: true });
        try {
            const [, validated] = await Promise.all([queueDraftValidation(generation, feedback, request), completion]);
            request.throwIfAborted();
            feedback.update(t("publishing"));
            const latest = await adapter.preview(resource.id, request);
            request.throwIfAborted();
            if (
                validationGeneration.current !== generation ||
                latest.revision !== saved.revision ||
                latest.documentHash !== saved.documentHash ||
                latest.sourceHash !== validated.sourceHash ||
                latest.engineVersion !== validated.engineVersion
            ) {
                throw new ApiError("STALE_REVISION", "Draft changed before publication", 409, "");
            }
            return validated;
        } finally {
            request.removeEventListener("abort", abort);
            if (publicationWaiter.current?.generation === generation) publicationWaiter.current = null;
            if (validationDialog.current === feedback) validationDialog.current = null;
        }
    }
    // 同一次点击在编译与发布之间保留写入锁，关闭等待框可阻止后续提交，已发出的发布仍由服务端处理。
    function publishDraft(event: MouseEvent<HTMLButtonElement>) {
        if (!canPublish || busy || publicationRequest.current) return;
        const controller = new AbortController();
        publicationRequest.current = controller;
        const needsValidation = showJsonDraftActions && !currentReceipt;
        const feedback = standaloneSourceEditor
            ? showPending(t(needsValidation ? "preparingValidation" : "publishing"), {
                  trigger: event.currentTarget,
                  onClose: () => controller.abort(),
              })
            : undefined;
        const request = inheritAgentFormSignal(AbortSignal.any([signal, controller.signal]), signal);
        run(async () => {
            try {
                guard(true);
                const proof =
                    needsValidation && feedback ? await waitForPublicationReceipt(feedback, request) : currentReceipt;
                request.throwIfAborted();
                if (!proof) throw new Error("VALIDATION_NOT_COMPLETED");
                if (needsValidation) {
                    const state = publicationState.current;
                    if (!state.canPublish) throw new Error(t("readonly"));
                    if (
                        !state.clean ||
                        state.draft.revision !== saved.revision ||
                        state.draft.documentHash !== saved.documentHash
                    ) {
                        throw new ApiError("STALE_REVISION", "Draft changed before publication", 409, "");
                    }
                }
                const version = await adapter.publish(
                    resource.id,
                    { revision: saved.revision, validationReceiptId: proof.id },
                    signal,
                );
                signal.throwIfAborted();
                onResource({ ...resource, status: "PUBLISHED", latestVersionId: version.id });
                if (feedback) feedback.complete("success", t("published"));
                else showSuccess(t("published"));
                void refresh();
            } finally {
                publicationRequest.current = null;
            }
        }, feedback);
    }
    const draftButtons = (
        <>
            <Button
                size="compact"
                tone={showJsonDraftActions ? "secondary" : undefined}
                ref={selectedDatasetTab === "import" ? importSaveButton : undefined}
                disabled={!writable || busy}
                onClick={(event) => {
                    const feedback = standaloneSourceEditor
                        ? startFeedback(t("saving"), event.currentTarget)
                        : undefined;
                    run(async () => {
                        guard();
                        invalidateValidation();
                        const draft = await adapter.save(resource.id, { revision: saved.revision, content }, signal);
                        signal.throwIfAborted();
                        setSaved(draft);
                        if (feedback) feedback.complete("success", t("saved"));
                        else showSuccess(t("saved"));
                        // 列表与草稿的回读失败由查询区处理，写入回执已确认时不会再弹出相反的操作结果误导用户重试。
                        void refresh();
                    }, feedback);
                }}
            >
                {t("save")}
            </Button>
            {!showJsonDraftActions && (
                <Button size="compact" disabled={!writable || busy} onClick={compileDraft}>
                    {t("validate")}
                </Button>
            )}
            <Button
                size="compact"
                disabled={!canPublish || busy || (!showJsonDraftActions && !currentReceipt)}
                onClick={publishDraft}
            >
                {t("publish")}
            </Button>
        </>
    );
    const draftActions = (
        <>
            {!((standaloneCatalog && selectedDatasetTab === "form") || showDatasetRowActions) && (
                <div
                    className={
                        showJsonDraftActions
                            ? "vq-actions vq-dataset-json-actions"
                            : standaloneDatasetSource
                              ? "vq-actions vq-dataset-draft-actions"
                              : "vq-actions"
                    }
                >
                    {draftButtons}
                </div>
            )}
            {!standaloneSourceEditor && (
                <>
                    {candidateIsCurrent && !finishedJob && jobPending && <p role="status">{t("queued")}</p>}
                    {candidateIsCurrent && finishedJob && (
                        <ValidationState job={finishedJob} receipt={currentReceipt} />
                    )}
                    {jobError && <ErrorState error={jobError} retry={() => void reloadJob()} />}
                    {candidateIsCurrent && receiptError && (
                        <ErrorState error={receiptError} retry={() => setReceiptRetry((attempt) => attempt + 1)} />
                    )}
                </>
            )}
        </>
    );
    const visualFields = (
        <fieldset
            className="vq-editor-fields"
            disabled={busy || (!writable && !v2Dataset && resource.kind !== "ELEMENT_CATALOG")}
        >
            <VersionSelectionScope workspaceId={workspace.id} adapter={adapter} signal={signal}>
                <ResourceForms
                    key={formLifetime}
                    kind={resource.kind}
                    versions={selectedVersions}
                    preview={(data, query) =>
                        adapter.httpPreview(resource.id, data, query ? AbortSignal.any([query, signal]) : signal)
                    }
                    lockDatasetEdits={busy || !writable}
                    lockCatalogEdits={busy || !writable}
                    catalogActions={standaloneCatalog && selectedDatasetTab === "form" ? draftButtons : undefined}
                    datasetActions={showDatasetRowActions ? draftButtons : undefined}
                    datasetDraftSource={
                        webConsole && staticDataset && !dirty && !jsonDirty
                            ? { resourceId: resource.id, revision: saved.revision }
                            : undefined
                    }
                    allowDatasetExport={allowDatasetExport}
                    datasetImportGeneration={standaloneDatasetSource ? datasetImportGeneration : undefined}
                    authenticationSettings={
                        hasRouter &&
                        resource.kind === "ENVIRONMENT" &&
                        writable &&
                        adapter instanceof CloudResourceAdapter ? (
                            <Link to={`/workspaces?tab=auth-credentials&workspaceId=${workspace.id}`}>
                                {tx("Manage authentication and credentials")}
                            </Link>
                        ) : undefined
                    }
                />
            </VersionSelectionScope>
        </fieldset>
    );
    // 独立资源详情共用页签布局，字段持续挂载以保留未保存内容；仅当前内容页签显示草稿反馈和操作按钮。
    function renderDraft(editor: ReactNode, active = true) {
        return (
            <FormProvider {...form}>
                {active && draftFeedback}
                {editor}
                {active && draftActions}
            </FormProvider>
        );
    }
    const settings = (
        <Section title={tx("资源设置 / Resource settings")}>
            <div className="vq-field">
                <div className="vq-resource-settings-row">
                    <input
                        id={renameId}
                        aria-label={t("columnName")}
                        aria-describedby={`${renameId}-hint`}
                        value={rename}
                        disabled={!writable}
                        onChange={(e) => setRename(e.target.value)}
                    />
                    <Button
                        size={webConsole ? "compact" : undefined}
                        disabled={!writable || busy || !rename.trim()}
                        onClick={(event) => {
                            const feedback =
                                standalone && !dataset
                                    ? showPending(tx("Updating resource…"), {
                                          trigger: event.currentTarget,
                                          dismissible: false,
                                          onClose() {},
                                      })
                                    : undefined;
                            run(async () => {
                                const next = await adapter.update(resource.id, { name: rename }, signal);
                                signal.throwIfAborted();
                                onResource(next);
                                if (feedback) feedback.complete("success", t("renamed"));
                                else showSuccess(t("renamed"));
                                void refresh();
                            }, feedback);
                        }}
                    >
                        {tx("更新名称 / Rename")}
                    </Button>
                    {!adapter.readOnly && editableRole(workspace, resource.kind) && (
                        <Button
                            ref={archiveButton}
                            tone="secondary"
                            size={webConsole ? "compact" : undefined}
                            disabled={busy}
                            onClick={() => setArchivePrompt(true)}
                        >
                            {resource.status === "ARCHIVED" ? t("restore") : t("archive")}
                        </Button>
                    )}
                </div>
                <p className="vq-field-hint" id={`${renameId}-hint`}>
                    {t("renameHint")}
                </p>
            </div>
            <FormDialog
                open={archivePrompt}
                onOpenChange={setArchivePrompt}
                title={resource.status === "ARCHIVED" ? t("restore") : t("archive")}
                description={tx(
                    resource.status === "ARCHIVED" ? "Restore resource confirmation" : "Archive resource confirmation",
                    { name: resource.name },
                )}
                onAfterClose={() => {
                    if (!archiveConfirmed.current) return;
                    archiveConfirmed.current = false;
                    if (busy || signal.aborted || adapter.readOnly || !editableRole(workspace, resource.kind)) return;
                    const trigger = archiveButton.current;
                    const feedback =
                        standalone && !dataset && trigger
                            ? showPending(tx("Updating resource…"), {
                                  trigger,
                                  dismissible: false,
                                  onClose() {},
                              })
                            : undefined;
                    run(async () => {
                        const next = await adapter.update(
                            resource.id,
                            {
                                name: resource.name,
                                archived: resource.status !== "ARCHIVED",
                            },
                            signal,
                        );
                        signal.throwIfAborted();
                        onResource(next);
                        if (feedback)
                            feedback.complete("success", t(next.status === "ARCHIVED" ? "archived" : "restored"));
                        else showSuccess(t(next.status === "ARCHIVED" ? "archived" : "restored"));
                        void refresh();
                    }, feedback);
                }}
            >
                <div className="vq-workspace-form-actions">
                    <Button tone="secondary" onClick={() => setArchivePrompt(false)}>
                        {tx("Cancel")}
                    </Button>
                    <Button
                        onClick={() => {
                            archiveConfirmed.current = true;
                            setArchivePrompt(false);
                        }}
                    >
                        {resource.status === "ARCHIVED" ? t("restore") : t("archive")}
                    </Button>
                </div>
            </FormDialog>
        </Section>
    );
    const versions = (
        <VersionHistory
            key={resource.latestVersionId ?? "versions"}
            resource={resource}
            adapter={adapter}
            workspaceId={workspace.id}
            signal={signal}
            content={content}
            allowTableExport={allowDatasetExport}
        />
    );
    const impact = (
        <Impact
            resource={resource}
            adapter={adapter}
            workspaceId={workspace.id}
            signal={signal}
            allowTableExport={allowDatasetExport}
        />
    );
    return (
        <article
            className="vq-resource-editor"
            data-console={webConsole || undefined}
            data-standalone={standalone || undefined}
        >
            <div className="vq-actions vq-resource-editor-heading">
                {!standalone && (
                    <h2>
                        {resource.name} · {kindLabel}
                    </h2>
                )}
                <span>
                    {t("draftRevision", { revision: saved.revision })} · {t(`roles.${workspace.role}`)}
                </span>
            </div>
            {dataset || standalone ? (
                <>
                    <SettingsTabList
                        tabs={
                            [
                                {
                                    id: "form",
                                    label: tx(
                                        standaloneCatalog
                                            ? "Elements (Form)"
                                            : dataset
                                              ? "Data (Form)"
                                              : "Content (Form)",
                                    ),
                                    icon: "table",
                                },
                                {
                                    id: "json",
                                    label: tx(
                                        standaloneCatalog
                                            ? "Elements (JSON)"
                                            : dataset
                                              ? "Data (JSON)"
                                              : "Content (JSON)",
                                    ),
                                    icon: "code",
                                },
                                ...(importDataset
                                    ? [{ id: "import" as const, label: tx("Dataset import tab"), icon: "upload" }]
                                    : []),
                                { id: "versions", label: tx("Dataset tab versions"), icon: "reports" },
                                { id: "settings", label: tx("Settings & references"), icon: "settings" },
                            ] as const
                        }
                        selected={selectedDatasetTab}
                        prefix={tabsId}
                        activate={activateDatasetTab}
                        label={tx(
                            standaloneCatalog
                                ? "Element catalog editor"
                                : dataset
                                  ? "Dataset editor"
                                  : "Resource editor",
                        )}
                        className="vq-settings-tabs vq-dataset-tabs"
                    />
                    <div className="vq-dataset-panels">
                        <SettingsPanel tab="form" prefix={tabsId} selected={selectedDatasetTab}>
                            {renderDraft(visualFields, selectedDatasetTab === "form")}
                        </SettingsPanel>
                        <SettingsPanel tab="json" prefix={tabsId} selected={selectedDatasetTab}>
                            {renderDraft(jsonFields, selectedDatasetTab === "json")}
                        </SettingsPanel>
                        {importDataset && (
                            <SettingsPanel tab="import" prefix={tabsId} selected={selectedDatasetTab}>
                                {renderDraft(importFields, selectedDatasetTab === "import")}
                            </SettingsPanel>
                        )}
                        <SettingsPanel tab="versions" prefix={tabsId} selected={selectedDatasetTab}>
                            {versions}
                        </SettingsPanel>
                        <SettingsPanel tab="settings" prefix={tabsId} selected={selectedDatasetTab}>
                            {settings}
                            {impact}
                        </SettingsPanel>
                    </div>
                </>
            ) : (
                <>
                    {renderDraft(
                        <>
                            <div className="vq-actions">
                                <Button tone="secondary" onClick={() => activateMode("form")}>
                                    {t("form")}
                                </Button>
                                <Button tone="secondary" onClick={() => activateMode("json")}>
                                    {t("json")}
                                </Button>
                            </div>
                            {mode === "form" ? visualFields : jsonFields}
                        </>,
                    )}
                    {settings}
                    {versions}
                    {impact}
                </>
            )}
        </article>
    );
}
function ValidationState({
    job,
    receipt,
    awaitingReceipt = false,
    showReceiptDetails = true,
}: {
    job: Job;
    receipt: Receipt | null;
    awaitingReceipt?: boolean;
    showReceiptDetails?: boolean;
}) {
    useAppLocale();
    const { t } = useTranslation(undefined, useEditorTranslationOptions);
    // 等待原因仅在接口实际给出时显示，服务端编译排队时不把 Runtime 在线状态当成校验成功或失败的依据。
    const state = [
        t(`validationStates.${job.state}`),
        job.outcome && t(`validationOutcomes.${job.outcome}`),
        job.waitReason && t(`validationWaitReasons.${job.waitReason}`),
        job.errorCode,
    ].filter(Boolean);
    return (
        <section>
            <p role="status">{state.join(" · ")}</p>
            {job.diagnostics?.length ? (
                <ul aria-label={tx("Compiler diagnostics")}>
                    {diagnosticRows(job.diagnostics).map(({ issue, key }) => (
                        <li key={key}>
                            <code>{issue.code}</code>{" "}
                            {issue.pathStatus === "EXACT" ? (
                                <code>{issue.path || "/"}</code>
                            ) : (
                                tx("Source path withheld")
                            )}
                            : {issue.message}
                        </li>
                    ))}
                </ul>
            ) : null}
            {job.state === "FINISHED" && !receipt && (
                <p>
                    {awaitingReceipt
                        ? t("checkingValidationReceipt")
                        : tx("尚无成功校验回执 / No successful validation receipt.")}
                </p>
            )}
            {receipt && showReceiptDetails && (
                <p>
                    {receipt.id} · {receipt.engineVersion} · {receipt.sourceHash}
                </p>
            )}
        </section>
    );
}
/**
 * * 已发布版本的选择器先读资源内的轻量摘要，只在用户选择基础版或比较版时下载对应的不可变正文。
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
    const [versionSearch, setVersionSearch] = useState("");
    const [versionQuery, setVersionQuery] = useState({ search: "", pages: 1 });
    const searchingVersions = versionSearch.trim() !== versionQuery.search;
    useEffect(() => {
        if (!searchingVersions) return;
        const timer = setTimeout(() => setVersionQuery({ search: versionSearch.trim(), pages: 1 }), 250);
        return () => clearTimeout(timer);
    }, [versionSearch, searchingVersions]);
    const versionBatches = useQueries({
        queries: Array.from({ length: versionQuery.pages }, (_, index) => {
            const params = { page: index + 1, size: 100, q: versionQuery.search || undefined, resourceId: resource.id };
            return {
                queryKey: ["workspace", workspaceId, "history-version-options", resource.id, params],
                queryFn: ({ signal: qs }: { signal: AbortSignal }) =>
                    adapter.versionOptions(params, AbortSignal.any([signal, qs])),
            };
        }),
    });
    const versions = versionBatches[0]!;
    const versionBusy = searchingVersions || versionBatches.some((batch) => batch.isFetching);
    const versionError = versionBatches.find((batch) => batch.error)?.error;
    const resetVersionSearch = () => {
        setVersionSearch("");
        setVersionQuery({ search: "", pages: 1 });
    };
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
    const versionOptions = [
        ...new Map(versionBatches.flatMap((batch) => batch.data?.items ?? []).map((item) => [item.id, item])).values(),
    ];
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
                {versions.isPending && <p role="status">{t("loading")}</p>}
                {details.map(
                    (query, i) =>
                        query.error && (
                            <ErrorState key={selectedIds[i]} error={query.error} retry={() => void query.refetch()} />
                        ),
                )}
                {versionError && (
                    <ErrorState
                        error={versionError}
                        retry={() => void Promise.all(versionBatches.map((batch) => batch.refetch()))}
                    />
                )}
                {!items.length && versions.isSuccess && <p>{tx("尚无发布版本 / No published versions.")}</p>}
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
                                        search={versionSearch}
                                        onSearch={setVersionSearch}
                                        onReset={resetVersionSearch}
                                        onChange={picker.change}
                                        more={versionQuery.pages < (versions.data?.totalPages ?? 0)}
                                        less={versionQuery.pages > 1}
                                        onMore={() =>
                                            setVersionQuery((current) => ({ ...current, pages: current.pages + 1 }))
                                        }
                                        onLess={() =>
                                            setVersionQuery((current) => ({ ...current, pages: current.pages - 1 }))
                                        }
                                        busy={versionBusy}
                                        error={versionError}
                                        errorContent={
                                            versionError && (
                                                <ErrorState
                                                    error={versionError}
                                                    retry={() =>
                                                        void Promise.all(versionBatches.map((batch) => batch.refetch()))
                                                    }
                                                />
                                            )
                                        }
                                        placeholder={tx("Search versions")}
                                        toggleLabel={picker.label}
                                        loadingLabel={t("loading")}
                                        emptyLabel={tx("No matching versions.")}
                                    />
                                </Field>
                            ))}
                        </div>
                        {selected && compared && <MonacoDiff original={originalText} modified={comparedText} />}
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
/**
 * 生成文件只查询当前页元数据，用户查看时才读取并核验该文件的原始源码。
 */
function GeneratedSources({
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
function Impact({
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
/**
 * 资源查询失败时的告警与可选 retry 按钮，避免空白页吞掉 ApiError 信息。无 retry 时仅展示错误文本。
 * retry 由调用方绑定 refetch；本组件不直接触碰 adapter。
 */
export function ErrorState({ error, retry }: { error: Error; retry?: () => void }) {
    useAppLocale();
    return (
        <div role="alert">
            {resourceErrorMessage(error)}
            {retry && (
                <Button tone="secondary" onClick={retry}>
                    {tx("重试 / Retry")}
                </Button>
            )}
        </div>
    );
}

/**
 * * 查询告警和操作结果共用同一安全错误摘要，让服务端错误代号与请求标识在弹窗迁移后仍可以核对。
 */
function resourceErrorMessage(error: unknown) {
    if (error instanceof ApiError)
        return tx("{{value0}} · {{value1}} · Request {{value2}}", {
            value0: error.code,
            value1: tx(error.message),
            value2: error.requestId,
        });
    return error instanceof Error ? tx(error.message) : tx("Operation failed");
}

function diagnosticRows<T extends { code: string; path?: string; message: string }>(issues: T[]) {
    // 只读诊断没有可编辑行状态，路径、代码、消息及完整快照项组成语义身份，同一诊断重复出现时再附出现次数；这种 key 保留
    // 顺序和重复项，也无需伪造后端诊断 ID。
    const occurrences = new Map<string, number>();
    return issues.map((issue) => {
        const semantic = JSON.stringify(issue);
        const occurrence = occurrences.get(semantic) ?? 0;
        occurrences.set(semantic, occurrence + 1);
        return { issue, key: JSON.stringify([semantic, occurrence]) };
    });
}
