import { PageLoading } from "../../components/PageLoading";
import { ErrorState } from "../../components/ErrorState";
import { tx, useAppLocale } from "../../i18n/locale";
import { useContext, useMemo } from "react";
import { Navigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ResourceKind } from "@veriq/contracts";
import type { Workspace } from "../workspaces/adapters";
import { ApiError } from "../../transport/api";
import { Auth } from "../accounts/auth-context";
import { Panel } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { CloudResourceAdapter, type Resource } from "./adapters";
import { resourcePages, additionalResourceKinds } from "./resource-routes";
import "./resources.css";
import "./resource-console.css";
import { DraftLoader } from "./ResourceEditorView";
import { ResourceLifetime } from "./editor-support";

const datasetIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * * The standalone dataset detail reuses the admin console's workspace authorization. Before the directory verifies
 * the shared link's workspace, it neither reads the resource header nor mounts an old space's draft.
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
            <Panel title={detailTitle} hideTitle={kind === "CASE"}>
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
            <Panel title={detailTitle} hideTitle={kind === "CASE"}>
                <WorkspaceStatus />
            </Panel>
        );
    return (
        <ResourceLifetime parent={signal} fallback={<PageLoading />}>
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
 * * When the detail metadata's resource ID, kind, or workspace mismatches, recognize it as a separate identity
 * error; even if a background re-read fails, a previously cached editable view must not be retained.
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
            // Read the draft only when the path-specified resource kind, ID, and workspace all match, even if the
            // metadata read itself already passed member authorization.
            if (!matchesDetail(resource)) throw new ResourceDetailIdentityError(notFound);
            return resource;
        },
    });
    const resource = header.data && matchesDetail(header.data) ? header.data : undefined;
    const error = header.data && !resource ? new ResourceDetailIdentityError(notFound) : header.error;
    const denied =
        error instanceof ResourceDetailIdentityError ||
        (error instanceof ApiError && [401, 403, 404].includes(error.status));
    const feedback = error && <ErrorState error={error} retry={() => void header.refetch()} />;
    const heading = resource && !denied ? resource.name : tx(resourcePages[kind].detail);
    const authoring = additionalResourceKinds.some((entry) => entry === kind);
    return (
        <section className={authoring && kind !== "SUITE" ? "panel vq-case-detail" : "panel"}>
            <div className="vq-resources" data-console>
                {authoring ? (
                    <h1 className="vq-visually-hidden">{heading}</h1>
                ) : (
                    <div className="vq-page-heading">
                        <h1 tabIndex={-1}>{heading}</h1>
                    </div>
                )}
                {!resource || denied ? (
                    (feedback ?? <PageLoading />)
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
