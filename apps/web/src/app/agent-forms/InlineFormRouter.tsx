import { resourcePages } from "../../features/resources/resource-routes";
/**
 * Provide an independent location and history for workspace forms inside the existing browser route. The domain
 * page's navigation hooks operate only on local records, and the outer route and chat components stay mounted.
 */
import { useContext, useId, useMemo, useState } from "react";
import {
    Link,
    useLocation,
    Route,
    Routes,
    UNSAFE_NavigationContext,
    UNSAFE_RouteContext,
    createPath,
    parsePath,
    type Navigator,
    type To,
} from "react-router-dom";
import { tx } from "../../i18n/locale";
import { EnvironmentPage } from "../../features/resources/environments/EnvironmentPage";
import { InboxProvider } from "../../features/notifications/InboxProvider";
import { NotificationsPage } from "../../features/notifications/NotificationsPage";
import type { ReportAdapter } from "../../features/reports/adapters";
import { ReportPage } from "../../features/reports/ReportPage";
import { DatasetDetailPage, ResourceDetailPage } from "../../features/resources/ResourceDetailPage";
import { ResourcePage } from "../../features/resources/ResourcePage";
import { datasetDetailRoute, datasetListPath } from "../../features/resources/datasets/dataset-routes";
import { ExecutionPlansPage } from "../../features/runs/ExecutionPlansPage";
import { RuntimePage } from "../../features/runtimes/RuntimePage";
import { WorkspaceSettingsPage } from "../WorkspaceSettingsPage";
import { inlineFormPath } from "./inline-form-routes";
import type { WorkspaceFormReference } from "../../features/agent/forms/workspace-forms";

type PageEntry = { href: string; state: unknown; key: string };
const rootRoute = { outlet: null, matches: [], isDataRoute: false };

/**
 * The outer breadcrumb always reflects the real browser address; embedded details return to the original resource
 * list position, and filters and pagination stay in the local history.
 */
function DatasetFormDetail() {
    const location = useLocation();
    return (
        <>
            <nav aria-label={tx("Breadcrumb")}>
                <Link to={datasetListPath} state={location.state}>
                    {tx("Datasets")}
                </Link>
            </nav>
            <DatasetDetailPage />
        </>
    );
}

export function InlineFormRouter({
    href,
    reference,
    signal,
    nativeReportAdapter,
}: {
    href: string;
    reference: WorkspaceFormReference;
    signal: AbortSignal;
    nativeReportAdapter?: ReportAdapter;
}) {
    const baseNavigation = useContext(UNSAFE_NavigationContext);
    const anchor = useId();
    const [history, setHistory] = useState({ entries: [{ href, state: null, key: "0" } as PageEntry], index: 0 });
    const navigator = useMemo<Navigator>(() => {
        function move(to: To, state: unknown, replace: boolean) {
            if (signal.aborted) return;
            const next = inlineFormPath(reference, typeof to === "string" ? to : createPath(to));
            if (!next) return;
            const entry = { href: next, state, key: crypto.randomUUID() };
            setHistory((previous) => {
                const entries = previous.entries.slice(0, previous.index + (replace ? 0 : 1));
                entries.push(entry);
                return { entries, index: entries.length - 1 };
            });
        }
        return {
            createHref: () => `#${anchor}`,
            push: (to, state) => move(to, state, false),
            replace: (to, state) => move(to, state, true),
            go: (delta) => {
                if (!signal.aborted)
                    setHistory((previous) => ({
                        ...previous,
                        index: Math.max(0, Math.min(previous.entries.length - 1, previous.index + delta)),
                    }));
            },
        };
    }, [anchor, reference, signal]);
    const entry = history.entries[history.index];
    return (
        <div id={anchor}>
            <UNSAFE_NavigationContext.Provider value={{ ...baseNavigation, basename: "/", navigator }}>
                <UNSAFE_RouteContext.Provider value={rootRoute}>
                    <Routes location={{ ...parsePath(entry.href), key: entry.key, state: entry.state }}>
                        <Route path="/resources/environments" element={<EnvironmentPage />} />
                        <Route path="/resources/fixtures" element={<ResourcePage fixedKind="FIXTURE" />} />
                        <Route path={datasetListPath} element={<ResourcePage fixedKind="DATASET" />} />
                        <Route path={datasetDetailRoute} element={<DatasetFormDetail />} />
                        {(["FIXTURE", "ENVIRONMENT"] as const).map((kind) => (
                            <Route
                                key={kind}
                                path={`${resourcePages[kind].path}/:resourceId`}
                                element={
                                    <>
                                        <nav aria-label={tx("Breadcrumb")}>
                                            <Link to={resourcePages[kind].path} state={entry.state}>
                                                {tx(resourcePages[kind].label)}
                                            </Link>
                                        </nav>
                                        <ResourceDetailPage kind={kind} />
                                    </>
                                }
                            />
                        ))}
                        <Route
                            path="/workspaces"
                            element={<WorkspaceSettingsPage capability={reference.capability} />}
                        />
                        <Route
                            path="/execution-plans"
                            element={
                                reference.capability === "CI_PLAN_TOKENS" ? <ExecutionPlansPage tokenForm /> : null
                            }
                        />
                        <Route
                            path="/runtimes"
                            element={
                                reference.capability === "DEVICE_ACCESS" ? (
                                    <RuntimePage form="access" />
                                ) : reference.capability === "DEVICE_CREDENTIAL_DELIVERY" ? (
                                    <RuntimePage form="credential-delivery" />
                                ) : null
                            }
                        />
                        <Route
                            path="/notifications"
                            element={
                                <InboxProvider
                                    parentSignal={signal}
                                    liveUpdates={nativeReportAdapter ? "poll" : "stream"}
                                >
                                    <NotificationsPage />
                                </InboxProvider>
                            }
                        />
                        <Route
                            path="/reports"
                            element={
                                <>
                                    {reference.capability === "NOTIFICATION_INBOX" && (
                                        <Link to="/notifications">{tx("Back to notifications")}</Link>
                                    )}
                                    {reference.capability === "REPORT_EVIDENCE" &&
                                        new URLSearchParams(parsePath(entry.href).search).has("runId") && (
                                            <nav aria-label={tx("Breadcrumb")}>
                                                <Link to={href}>{tx("Reports")}</Link>
                                            </nav>
                                        )}
                                    <ReportPage
                                        reportAdapter={nativeReportAdapter}
                                        initialAuditOpen={reference.capability === "WORKSPACE_AUDIT"}
                                    />
                                </>
                            }
                        />
                    </Routes>
                </UNSAFE_RouteContext.Provider>
            </UNSAFE_NavigationContext.Provider>
        </div>
    );
}
