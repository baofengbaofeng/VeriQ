import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { useCollectionPage, type CollectionView } from "../../components/collection-page";
/**
 * The server shell maintains a single member-space directory for the current login. The selected item's
 * cancellation signal and query cache are still provided by the existing scope, so ordinary page changes keep the
 * selection, while switching accounts destroys the directory and target authorization results with the Provider.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { matchPath, useLocation, useNavigate } from "react-router-dom";
import { Auth } from "../accounts/auth-context";
import { workspaceApi, type Workspace } from "./adapters";
import { Button } from "../../components";
import { tx } from "../../i18n/locale";
import { Notice } from "../../components/ui";
import { ApiError } from "../../transport/api";
import { useWorkspace } from "./WorkspaceContext";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const linkedRoutes = [
    "/reports",
    "/reports/audit",
    "/execution-plans",
    "/quality/dashboard",
    "/quality/manual-tests",
    "/quality/test-defects",
    "/resources/requirements",
];

function readWorkspacePreference(key: string) {
    if (!key) return "";
    try {
        const stored = sessionStorage.getItem(key) ?? "";
        return uuid.test(stored) ? stored : "";
    } catch {
        return "";
    }
}

function writeWorkspacePreference(key: string, id: string) {
    if (!key) return;
    try {
        if (id) sessionStorage.setItem(key, id);
        else sessionStorage.removeItem(key);
    } catch {
        // The current selection still works when browser storage is unavailable.
    }
}

type Directory = {
    items: Workspace[];
    workspace?: Workspace;
    requested: string;
    loading: boolean;
    error: Error | null;
    view?: CollectionView;
    retry: (() => void) | null;
    choose: (id: string) => void;
    selectAuthorized: (workspace: Workspace) => void;
    created: (workspace: Workspace) => void;
};
const DirectoryContext = createContext<Directory | null>(null);

/**
 * Web pages read space objects confirmed by the members API from the same directory, while the desktop can still
 * pass its own adapter directly to shared business views.
 */
export function useWorkspaceDirectory() {
    const value = useContext(DirectoryContext);
    if (!value) throw new Error("Workspace directory is unavailable");
    return value;
}

/**
 * Ordinary selection reuses the already-loaded directory page; a deep link separately fetches the target's
 * details, avoiding mounting an old space's business view before membership is established.
 */
export function WorkspaceDirectory({
    children,
    initialWorkspace,
    isScopedFormPath,
    resourceListPathForDetail,
}: {
    children: ReactNode;
    initialWorkspace?: string;
    isScopedFormPath: (pathname: string) => boolean;
    resourceListPathForDetail: (pathname: string) => string | undefined;
}) {
    const { user } = useContext(Auth);
    const { selected, select } = useWorkspace();
    const client = useQueryClient();
    const location = useLocation();
    const navigate = useNavigate();
    const preferenceKey = user ? `veriq.workspace.${user.id}` : "";
    const [remembered, setRemembered] = useState(() => initialWorkspace ?? readWorkspacePreference(preferenceKey));
    const superseded = useRef<string>();
    const previousPath = useRef(location.pathname);
    const params = new URLSearchParams(location.search);
    const raw = params.get("workspaceId") ?? "";
    const credentialTab = params.get("tab") === "auth-credentials" && !!matchPath("/workspaces", location.pathname);
    const resourceList = resourceListPathForDetail(location.pathname);
    const formTarget = params.get("fromAgentForm") === "1" && isScopedFormPath(location.pathname);
    const reportTarget =
        params.has("workspaceId") && ["/reports", "/reports/audit"].some((path) => matchPath(path, location.pathname));
    const qualityTarget =
        params.has("workspaceId") &&
        ["/quality/dashboard", "/resources/requirements"].some((path) => matchPath(path, location.pathname));
    const invalidTarget =
        (formTarget || resourceList || reportTarget || qualityTarget || (credentialTab && params.has("workspaceId"))) &&
        !uuid.test(raw);
    const linked =
        formTarget || resourceList || credentialTab || linkedRoutes.some((path) => matchPath(path, location.pathname));
    // Authorize explicit links by ID, including report lists without a run. The current
    // directory page cannot establish membership or provide a safe fallback on denial.
    const requested =
        linked && !invalidTarget && superseded.current !== location.key && uuid.test(raw) ? raw.toLowerCase() : "";
    const directory = useCollectionPage({
        queryKey: ["workspaces", user?.id],
        queryFn: ({ pageParam, signal }) => workspaceApi.workspaces(pageParam, signal),
        initial: { page: 1, pageSize: 100, search: "" },
        enabled: !!user,
    });
    const { refetch } = directory;
    useEffect(() => {
        if (previousPath.current !== location.pathname && user) void refetch();
        previousPath.current = location.pathname;
    }, [location.pathname, refetch, user]);
    const items = directory.isSuccess ? directory.data.items : [];
    // Reopen the tab's last selection only after the directory or detail API confirms it for this employee.
    const restoring = !selected && !requested && !invalidTarget ? remembered : "";
    const entryId = selected || restoring;
    const listed = items.find((item) => item.id === entryId);
    const target = useQuery({
        queryKey: ["workspace-link", user?.id, location.key, requested],
        queryFn: ({ signal }) => workspaceApi.workspace(requested, signal),
        enabled: !!user && !!requested,
        refetchOnMount: "always",
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
    });
    const retained = useQuery({
        queryKey: ["directory-entry", user?.id, entryId],
        queryFn: ({ signal }) => workspaceApi.workspace(entryId, signal),
        enabled: !!user && !!entryId && !listed && !requested && !invalidTarget,
    });
    const authorized =
        target.isSuccess && target.isFetchedAfterMount && target.fetchStatus === "idle" ? target.data : undefined;
    const entry = listed ?? (retained.isSuccess ? retained.data : undefined);
    const inaccessible = retained.error instanceof ApiError && [403, 404].includes(retained.error.status);
    const first = items[0]?.id;
    useLayoutEffect(() => {
        if (requested) {
            if (superseded.current !== location.key && authorized?.id === requested) {
                client.setQueryData(["directory-entry", user?.id, requested], authorized);
                select(requested);
            }
        } else if (!invalidTarget && !selected) {
            if (restoring && entry?.id === restoring) {
                select(restoring);
            } else if (!restoring || inaccessible) {
                if (restoring) {
                    writeWorkspacePreference(preferenceKey, "");
                    setRemembered("");
                }
                if (first) select(first);
            }
        }
    }, [
        requested,
        location.key,
        authorized,
        select,
        selected,
        first,
        user?.id,
        client,
        invalidTarget,
        restoring,
        entry,
        inaccessible,
        preferenceKey,
    ]);
    let workspace = selected ? entry : undefined;
    if (requested) workspace = selected === requested ? authorized : undefined;
    // An invalid target for credential and dataset details must not fall back to the directory's first item,
    // avoiding briefly showing data from an unrelated workspace when a shared link is refreshed.
    if (invalidTarget) workspace = undefined;
    const workspaceId = workspace?.id;
    useEffect(() => {
        if (workspaceId && workspaceId === selected) writeWorkspacePreference(preferenceKey, workspaceId);
    }, [preferenceKey, selected, workspaceId]);

    // Mark this history entry's selection intent as superseded before updating the scope and clearing target
    // parameters; a slow response must not reclaim the selection before the address replacement commits.
    function choose(id: string) {
        const targetKeys = credentialTab
            ? ["workspaceId", "fromAgentForm"]
            : [
                  "workspaceId",
                  "runId",
                  "planId",
                  "requirementDocumentId",
                  "domain",
                  "defectId",
                  "manualExecutionId",
                  "documentId",
                  "caseExecutionId",
                  "failureCode",
                  "fromAgentForm",
              ];
        if (resourceList) {
            if (id === requested) return;
            superseded.current = location.key;
            void navigate(resourceList, {
                replace: true,
            });
        } else if (linked && targetKeys.some((key) => params.has(key))) {
            superseded.current = location.key;
            for (const key of targetKeys) params.delete(key);
            void navigate(
                { pathname: location.pathname, search: params.toString(), hash: location.hash },
                { replace: true },
            );
        }
        select(id);
    }
    // Notification jumps first verify the target through the workspace detail API, then write the same authorized
    // object into the directory, avoiding showing an old space when the target lies on an unloaded directory page.
    function selectAuthorized(item: Workspace) {
        client.setQueryData(["directory-entry", user?.id, item.id], item);
        choose(item.id);
    }
    function created(item: Workspace) {
        selectAuthorized(item);
        void client.invalidateQueries({ queryKey: ["workspaces", user?.id] });
    }
    const lookup = requested ? target : retained;
    const invalidTargetError = invalidTarget ? new Error(tx("Invalid Workspace link.")) : null;
    function retry() {
        if (lookup.error) void lookup.refetch();
        if (directory.error) void directory.refetch();
    }
    return (
        <DirectoryContext.Provider
            value={{
                workspace,
                requested,
                items,
                choose,
                selectAuthorized,
                created,
                loading: !!user && !workspace && (directory.isPending || lookup.fetchStatus !== "idle"),
                error:
                    invalidTargetError ?? (requested || (!listed && entryId) ? lookup.error : null) ?? directory.error,
                view: directory.view,
                retry: invalidTarget ? null : retry,
            }}
        >
            {children}
        </DirectoryContext.Provider>
    );
}

/**
 * Keep a disappearing retry within its current view, including the embedded Agent window.
 */
export function retryWorkspace(trigger: HTMLElement, retry: () => void) {
    const dialog = trigger.closest<HTMLElement>('[role="dialog"]');
    const target = dialog ?? document.querySelector<HTMLInputElement>(".vq-workspace-picker input");
    target?.focus({ preventScroll: true });
    retry();
}

/**
 * An invalid link has no authorization request to retry. Let the employee choose the scope explicitly.
 */
function openWorkspacePicker() {
    const picker = document.querySelector<HTMLInputElement>(".vq-workspace-picker input");
    if (picker) {
        picker.focus();
        picker.click();
        return;
    }
    // In the docked desktop layout the workspace list is already open in the rail.
    const rail = document.querySelector(".vq-desktop-rail");
    const folder = rail?.querySelector<HTMLElement>(".vq-desktop-folder");
    (folder ?? rail?.querySelector<HTMLElement>(".vq-workspace-icon"))?.focus();
}

/**
 * Fetch rejects transport failures with a browser-specific TypeError. Keep API diagnostics intact.
 */
function workspaceErrorMessage(error: Error) {
    const networkFailure =
        error instanceof TypeError &&
        ["Failed to fetch", "Load failed", "NetworkError when attempting to fetch resource."].includes(error.message);
    return networkFailure ? tx("Unable to load Workspace data. Please retry.") : error.message;
}

/**
 * Workspace pages share loading, failure, and empty-directory feedback, and a retry still targets the member
 * directory or target authorization request that actually failed.
 */
export function WorkspaceStatus({ inline = false }: { inline?: boolean } = {}) {
    const { workspace, loading, error, retry } = useWorkspaceDirectory();
    if (error)
        return (
            <div className="vq-workspace-query-error">
                <Notice error={workspaceErrorMessage(error)} />
                <Button
                    tone="secondary"
                    onClick={(event) => (retry ? retryWorkspace(event.currentTarget, retry) : openWorkspacePicker())}
                >
                    {retry ? tx("Retry Workspaces") : tx("Select Workspace")}
                </Button>
            </div>
        );
    if (loading) return inline ? <Spinner label={tx("Loading Workspaces…")} /> : <PageLoading />;
    if (!workspace) return <p>{tx("No Workspaces yet.")}</p>;
    return null;
}

/**
 * The card has already verified access by private round; read the current member details again before opening the
 * domain page. The embedded directory never syncs the workspace selection to the session or navigation shell.
 */
export function PinnedFormDirectory({
    id,
    signal,
    children,
}: {
    id: string;
    signal: AbortSignal;
    children: ReactNode;
}) {
    const member = useQuery({
        queryKey: ["agent-form-workspace", id],
        queryFn: ({ signal: querySignal }) => workspaceApi.workspace(id, AbortSignal.any([signal, querySignal])),
        retry: false,
    });
    const workspace = member.isSuccess && member.data.id === id && !signal.aborted ? member.data : undefined;
    return (
        <DirectoryContext.Provider
            value={{
                workspace,
                items: workspace ? [workspace] : [],
                requested: id,
                loading: member.isPending,
                error: member.error,
                choose: () => {},
                created: () => {},
                selectAuthorized: () => {},
                retry: () => {
                    void member.refetch();
                },
            }}
        >
            {workspace ? children : <WorkspaceStatus />}
        </DirectoryContext.Provider>
    );
}
