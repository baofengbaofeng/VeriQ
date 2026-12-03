import { ErrorState } from "../../components/ErrorState";
import { tx, useAppLocale } from "../../i18n/locale";
import { useContext, useLayoutEffect, useMemo, useRef } from "react";
import { Navigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ResourceKind } from "@veriq/contracts";
import { type Workspace } from "../workspaces/adapters";
import { ApiError } from "../../transport/api";
import { Auth } from "../accounts/auth-context";
import { Panel } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { CloudResourceAdapter, type Resource } from "./adapters";
import { resourcePages } from "./resource-routes";
import "./resources.css";
import "./resource-console.css";
import { DraftLoader } from "./ResourceEditorView";
import { ResourceLifetime } from "./editor-support";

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
    useLayoutEffect(() => {
        const target = heading.current;
        if (!target) return;
        const document = target.ownerDocument;
        const active = document.activeElement;
        // 工作区授权返回后，只有页面仍停留在默认焦点或路由留下的主内容区时，才把焦点交给详情页标题。
        if (!active || active === document.body || active === target.closest("main")) {
            target.focus({ preventScroll: true });
        }
    }, []);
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
