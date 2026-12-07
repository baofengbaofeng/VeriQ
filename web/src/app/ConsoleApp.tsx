import { additionalResourceKinds, resourcePages } from "../features/resources/resource-routes";
/**
 * The Web entry first probes the installation state, then reads the current session and account, injects a stable
 * refresh entry into Auth, and mounts feature routes per user identity, so startup, retry, and sign-out share explicit
 * asynchronous result publication boundaries.
 * Each route that needs workspace scope uses user.id as the Provider key, so an identity switch clears queries and
 * subscriptions.
 */

import { tx, useAppLocale } from "../i18n/locale";
import { ExecutionPlansPage } from "../features/runs/ExecutionPlansPage";
import { AgentWindowProvider } from "../features/agent/agent-window";
import { AiPage } from "../features/ai/AiPage";
import { aiGenerationAnalysisPath, aiHistoryPath } from "../features/ai/ai-routes";
import { RequirementsPage } from "../features/resources/RequirementsPage";
import { ManualTestsPage } from "../features/quality/manual/ManualTestsPage";
import { TestDefectsPage } from "../features/quality/defects/TestDefectsPage";
import { QualityDashboardPage } from "../features/quality/dashboard/QualityDashboardPage";
import { McpOperationReviewPage, mcpOperationReviewPath } from "../features/mcp/McpOperationReviewPage";
import { ReportPage } from "../features/reports/ReportPage";
import { reportDiagnosticTarget } from "../features/reports/report-location";
import { OperationAuditPage } from "../features/audit/OperationAudit";
import { useState, useEffect, useCallback, useRef } from "react";
import { useLocation, Link, Navigate, Outlet, Route, Routes } from "react-router-dom";
import { accountApi, type User } from "../features/accounts/adapters";
import { ApiError } from "../transport/api";
import { Auth } from "../features/accounts/auth-context";
import { AuthLayout } from "./auth-layout";
import { Panel } from "../components/ui";
import { SignIn, Setup, ResetRequest, ResetConfirm } from "../features/accounts/auth";
import { Account } from "../features/accounts/account";
import { AdminUsers } from "../features/accounts/users";
import { WorkspaceProvider } from "../features/workspaces/WorkspaceContext";
import { AcceptInvitation } from "../features/workspaces/WorkspacePage";
import { WorkspaceSettingsPage } from "./WorkspaceSettingsPage";
import { RuntimePage } from "../features/runtimes/RuntimePage";
import { CatalogDetailPage, DatasetDetailPage, ResourceDetailPage } from "../features/resources/ResourceDetailPage";
import { ResourcePage } from "../features/resources/ResourcePage";
import { isScopedFormPath } from "./agent-forms/form-destination";
import { catalogDetailRoute } from "../features/resources/catalog/catalog-routes";
import { datasetDetailRoute, datasetListPath } from "../features/resources/datasets/dataset-routes";
import { EnvironmentPage } from "../features/resources/environments/EnvironmentPage";
import { LanguageDropdown } from "../i18n/locale-ui";
import { resourceListPathForDetail } from "./workspace-route";
import { WorkspaceDirectory } from "../features/workspaces/WorkspaceDirectory";
import { AppShell, PageBreadcrumb } from "./layout";
import { PageLoading } from "../components/PageLoading";
import { InboxProvider } from "../features/notifications/InboxProvider";
import { NotificationsPage } from "../features/notifications/NotificationsPage";
import { useOperationFeedback } from "../components/operation-feedback";
import { ConsoleAudit } from "./ConsoleAudit";

export function ConsoleApp() {
    const { pathname, search, key: locationKey } = useLocation();
    const routeParams = new URLSearchParams(search);
    const diagnosticPage = pathname === "/reports" && routeParams.has("runId") && reportDiagnosticTarget(routeParams);
    useAppLocale();
    const { showFailure } = useOperationFeedback();
    const [user, setUser] = useState<User | null>(null),
        [ready, setReady] = useState(false),
        [initialized, setInitialized] = useState(false),
        [failure, setFailure] = useState("");
    const mounted = useRef(false),
        identityGeneration = useRef(0),
        loadGeneration = useRef(0),
        logoutIntent = useRef<number | null>(null);
    /**
     * Session probing and account reading share the identity generation assigned by the caller, and ownership is
     * checked after every await; an expired event clears the identity first, and neither a stale success nor a stale
     * exception can republish an invalidated account or failure state.
     */
    const readIdentity = useCallback(async (request: number): Promise<void> => {
        const current = () => mounted.current && identityGeneration.current === request;
        try {
            if (!current()) return;
            await accountApi.session();
            if (!current()) return;
            const account = await accountApi.account();
            if (current()) setUser(account);
        } catch (e) {
            if (!current()) return;
            if (e instanceof ApiError && e.status === 401) setUser(null);
            else throw e;
        }
    }, []);
    /**
     * The stable refresh entry rejects stale operation callbacks only while the logout intent still owns the current
     * identity generation, preventing them from stealing logout publication rights; after a real session expiry
     * invalidates the old intent, a later successful login can establish a new identity immediately without waiting
     * for the old logout response.
     */
    const refresh = useCallback(async (): Promise<void> => {
        if (logoutIntent.current === identityGeneration.current) return;
        loadGeneration.current += 1;
        await readIdentity(++identityGeneration.current);
    }, [readIdentity]);
    /**
     * Installation probing owns its generation independently of identity probing, so a normal 401 from this anonymous
     * session can still complete startup; a new refresh, sign-out, or unmount invalidates the old startup, preventing
     * a stale Retry from overwriting the current ready or failure state.
     */
    const load = useCallback(async (): Promise<void> => {
        const request = ++loadGeneration.current;
        const identityRequest = ++identityGeneration.current;
        const current = () => mounted.current && loadGeneration.current === request;
        try {
            if (!current()) return;
            setFailure("");
            const setup = await accountApi.setup();
            if (!current()) return;
            setInitialized(setup.initialized);
            await readIdentity(identityRequest);
            if (current()) setReady(true);
        } catch {
            if (current()) setFailure("Unable to connect to VeriQ.");
        }
    }, [readIdentity]);
    useEffect(() => {
        mounted.current = true;
        const expired = () => {
            identityGeneration.current += 1;
            setUser(null);
        };
        window.addEventListener("veriq:session-expired", expired);
        void load();
        return () => {
            mounted.current = false;
            identityGeneration.current += 1;
            loadGeneration.current += 1;
            window.removeEventListener("veriq:session-expired", expired);
        };
    }, [load]);
    /**
     * The logout intent revokes the publication right of the old identity read before sending the request, then
     * reuses the same generation to probe the actual logout result; only exceptions still owned by this logout can
     * display a failure, avoiding a stale catch interfering with a subsequent login.
     */
    const logout = useCallback(async (): Promise<void> => {
        const request = ++identityGeneration.current;
        logoutIntent.current = request;
        loadGeneration.current += 1;
        try {
            await accountApi.logout();
            if (mounted.current && identityGeneration.current === request) await readIdentity(request);
        } catch {
            if (mounted.current && identityGeneration.current === request)
                showFailure("Unable to sign out. Please retry.");
        } finally {
            if (logoutIntent.current === request) logoutIntent.current = null;
        }
    }, [readIdentity, showFailure]);
    if (failure)
        return (
            <main id="main-content" className="vq-standalone" tabIndex={-1}>
                <PageBreadcrumb currentLabel="VeriQ unavailable" />
                <LanguageDropdown />
                <Panel title={tx("VeriQ unavailable")}>
                    <p role="alert">{tx(failure)}</p>
                    <button type="button" onClick={() => void load()}>
                        {tx("Retry")}
                    </button>
                </Panel>
            </main>
        );
    if (!ready)
        return (
            <main id="main-content" className="vq-standalone vq-startup" tabIndex={-1}>
                <PageLoading quiet={pathname === "/reports"} />
            </main>
        );
    const shell = (invitation?: React.ReactNode) => {
        // Authentication pages: an independent full-screen split layout; guests do not mount the Workspace context or
        // the app shell, and login initialization and reset are centered consistently by AuthLayout.
        const authRoutes = (
            <Route element={<AuthLayout />}>
                <Route path="/setup" element={<Setup />} />
                <Route
                    path="/login"
                    element={user ? <Navigate to="/account" /> : initialized ? <SignIn /> : <Navigate to="/setup" />}
                />
                <Route path="/reset" element={<ResetRequest />} />
                <Route path="/reset/confirm" element={<ResetConfirm />} />
            </Route>
        );
        // Signed-in feature pages: keep the Workspace context and app shell, remount per user identity to clear
        // queries and subscriptions, and render invitations and fallback routes in the same group.
        const consoleRoutes = (
            <Route
                element={
                    <WorkspaceProvider key={user?.id ?? "anonymous"}>
                        <ConsoleAudit accountId={user?.id}>
                            <WorkspaceDirectory
                                isScopedFormPath={isScopedFormPath}
                                resourceListPathForDetail={resourceListPathForDetail}
                            >
                                <AgentWindowProvider>
                                    <InboxProvider liveUpdates={diagnosticPage ? "poll" : "stream"}>
                                        <AppShell onLogout={() => void logout()}>
                                            <Outlet />
                                        </AppShell>
                                    </InboxProvider>
                                </AgentWindowProvider>
                            </WorkspaceDirectory>
                        </ConsoleAudit>
                    </WorkspaceProvider>
                }
            >
                <Route path="/account" element={<Account />} />
                <Route path="/admin/users" element={<AdminUsers />} />
                <Route path="/admin/audit" element={<OperationAuditPage system />} />
                <Route path="/workspaces" element={<WorkspaceSettingsPage />} />
                <Route path="/runtimes" element={<RuntimePage />} />
                <Route path="/resources/element-catalogs" element={<ResourcePage fixedKind="ELEMENT_CATALOG" />} />
                <Route path={catalogDetailRoute} element={<CatalogDetailPage />} />
                {additionalResourceKinds.map((kind) => (
                    <Route
                        key={kind}
                        path={`${resourcePages[kind].path}/:resourceId`}
                        element={<ResourceDetailPage kind={kind} />}
                    />
                ))}
                <Route path={datasetListPath} element={<ResourcePage fixedKind="DATASET" />} />
                <Route path={datasetDetailRoute} element={<DatasetDetailPage />} />
                <Route path="/resources/fixtures" element={<ResourcePage fixedKind="FIXTURE" />} />
                <Route path="/resources/assertion" element={<ResourcePage fixedKind="ASSERTION" />} />
                <Route path="/resources/environments" element={<EnvironmentPage />} />
                <Route path="/resources/flows" element={<ResourcePage fixedKind="FLOW" />} />
                <Route path="/resources/cases" element={<ResourcePage fixedKind="CASE" />} />
                <Route path="/resources/requirements" element={<RequirementsPage />} />
                <Route path="/quality/dashboard" element={<QualityDashboardPage />} />
                <Route path="/quality/manual-tests" element={<ManualTestsPage />} />
                <Route path="/quality/test-defects" element={<TestDefectsPage />} />
                <Route path="/resources/suites" element={<ResourcePage fixedKind="SUITE" />} />
                <Route path={aiGenerationAnalysisPath} element={<AiPage section="generation-analysis" />} />
                <Route path={aiHistoryPath} element={<AiPage section="history" />} />
                <Route path="/reports" element={<ReportPage />} />
                <Route path="/reports/audit" element={<OperationAuditPage />} />
                <Route path={mcpOperationReviewPath} element={<McpOperationReviewPage />} />
                <Route path="/notifications" element={<NotificationsPage />} />
                <Route path="/execution-plans" element={<ExecutionPlansPage />} />
                <Route path="/invitations/accept" element={invitation} />
                <Route path="/" element={<Navigate to={user ? "/account" : initialized ? "/login" : "/setup"} />} />
                <Route
                    path="*"
                    element={
                        <Panel title={tx("Page not found")}>
                            <Link to="/">{tx("Return to VeriQ")}</Link>
                        </Panel>
                    }
                />
            </Route>
        );
        // The browser uses its own sign-in partition; sign in in place at the fixed form address, restoring only the
        // current internal page and accepting no nested redirect address.
        if (
            !user &&
            initialized &&
            (pathname === mcpOperationReviewPath ||
                (new URLSearchParams(search).get("fromAgentForm") === "1" &&
                    (isScopedFormPath(pathname) || pathname === "/notifications")))
        ) {
            return (
                <Routes>
                    <Route element={<AuthLayout signIn />}>
                        <Route path="*" element={<SignIn />} />
                    </Route>
                </Routes>
            );
        }
        return (
            <Routes>
                {authRoutes}
                {consoleRoutes}
            </Routes>
        );
    };
    return (
        <Auth.Provider value={{ user, refresh, setupComplete: () => setInitialized(true) }}>
            <AcceptInvitation
                entry={pathname.toLowerCase().replace(/\/$/, "") === "/invitations/accept" ? locationKey : undefined}
                render={shell}
            />
        </Auth.Provider>
    );
}
