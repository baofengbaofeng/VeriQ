import { useAppLocale } from "../../i18n/locale";
import { useCallback, useContext, useMemo } from "react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import type { ResourceKind } from "@veriq/contracts";
import type { Workspace } from "../workspaces/adapters";
import { Auth } from "../accounts/auth-context";
import { Panel } from "../../components/ui";
import { useWorkspaceDirectory, WorkspaceStatus } from "../workspaces/WorkspaceDirectory";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { CloudResourceAdapter } from "./adapters";
import { resourceDetailHref } from "./resource-routes";
import { restoreDatasetListPosition, type DatasetListPosition } from "./datasets/dataset-routes";
import { useEditorTranslationOptions } from "./i18n";
import { ResourceWorkspaceView } from "./ResourceWorkspaceView";
import { resourceTitle } from "./editor-support";

/**
 * * The resource entry is either typed by the route or offers an aggregate filter; switching menus or workspaces
 * rebuilds the view, and old forms and in-flight operations exit with the previous view.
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
        <Panel title={t(resourceTitle(fixedKind))} hideTitle={!!fixedKind}>
            <WorkspaceStatus />
            {view}
        </Panel>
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
        { pathname, search, hash, state } = useLocation();
    const rememberListPosition = useCallback(
        (position: DatasetListPosition) => {
            const previous = restoreDatasetListPosition(state, position.workspaceId);
            if (
                (previous?.search ?? "") === position.search &&
                (previous?.status ?? "") === position.status &&
                (previous?.datasetFormats?.join(",") ?? "") === (position.datasetFormats?.join(",") ?? "") &&
                (previous?.assertionTypes?.join(",") ?? "") === (position.assertionTypes?.join(",") ?? "") &&
                (previous?.severities?.join(",") ?? "") === (position.severities?.join(",") ?? "") &&
                (previous?.page ?? 1) === position.page &&
                (previous?.pageSize ?? 10) === position.pageSize
            )
                return;
            // The list's history entry is also needed when Back bypasses the detail page's breadcrumb.
            void navigate({ pathname, search, hash }, { replace: true, state: position, preventScrollReset: true });
        },
        [hash, navigate, pathname, search, state],
    );
    return (
        <ResourceWorkspaceView
            workspace={workspace}
            adapter={adapter}
            signal={signal}
            fixedKind={fixedKind}
            library={library}
            webConsole
            datasetPosition={fixedKind ? restoreDatasetListPosition(state, workspace.id) : undefined}
            onListPositionChange={fixedKind ? rememberListPosition : undefined}
            openDataset={
                fixedKind
                    ? (id, position) =>
                          void navigate(resourceDetailHref(fixedKind, workspace.id, id), {
                              state: position,
                          })
                    : undefined
            }
        />
    );
}
