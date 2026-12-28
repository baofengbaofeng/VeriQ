import { NavigationIcon } from "../components/NavigationIcon";
import { clearRequestIntents } from "../lib/request-intent";
import { requirePresent } from "@veriq/contracts/required";
import { useQuery } from "@tanstack/react-query";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
    createRoutesFromElements,
    matchRoutes,
    MemoryRouter,
    Navigate,
    Route,
    Routes,
    useLocation,
    useNavigate,
} from "react-router-dom";
import { Auth } from "../features/accounts/auth-context";
import { accountApi } from "../features/accounts/adapters";
import { AgentWindowProvider, useAgentWindow } from "../features/agent/agent-window";
import type { AgentPanelResume } from "../features/agent/AgentWorkspaceView";
import { AgentRail } from "../features/agent/sessions/AgentRail";
import { InboxProvider } from "../features/notifications/InboxProvider";
import { NewInboxNotices } from "../features/notifications/NewInboxNotices";
import { WorkspaceProvider, useWorkspace } from "../features/workspaces/WorkspaceContext";
import { WorkspaceDirectory, useWorkspaceDirectory, WorkspaceStatus } from "../features/workspaces/WorkspaceDirectory";
import { WorkspaceControls } from "../features/workspaces/WorkspaceControls";
import { ReportPage } from "../features/reports/ReportPage";
import { PageLoading, PageLoadingArea } from "../components/PageLoading";
import { Button } from "../components/Button";
import { SheetLayoutProvider } from "../components/sheet-layout";
import { useOperationFeedback } from "../components/operation-feedback";
import { tx, useAppLocale } from "../i18n/locale";
import { AgentPanel } from "./agent-forms/AgentPanel";
import { isScopedFormPath } from "./agent-forms/form-destination";
import { AgentFormPageScope } from "./agent-forms/WebAgentFormHost";
import { resourceListPathForDetail } from "./workspace-route";
import { AppShell, PageBreadcrumb, UserMenu } from "./layout";
import { PreferenceNotice } from "./AccountPreferences";
import { employeePages } from "./ConsoleApp";
import { DesktopHost, type DesktopBindings } from "./desktop-host";
import { ConsoleRenderBoundary } from "./StatusPage";
import { PageGuide } from "./guides/PageGuide";
import logo from "../../../../assets/branding/veriq-logo.svg";
import "./desktop-console.css";

type Host = Pick<DesktopBindings, "guide" | "retention" | "settings"> & {
    user: { id: string };
    owner: string;
    workspaceId: string | undefined;
    select: (id: string) => Promise<unknown>;
    adapters: (id: string) => Required<Pick<DesktopBindings, "conversation" | "reports">>;
    tools: () => void;
    logout: () => Promise<void>;
    refresh: () => Promise<void>;
    save: (path: string) => Promise<void>;
};

const destinations = createRoutesFromElements(employeePages());

export function DesktopConsole(host: Host) {
    // The native tools clear their own cache when the host reports a new workspace.
    return (
        <WorkspaceProvider>
            <OnlineAccount {...host} />
        </WorkspaceProvider>
    );
}

function OnlineAccount(host: Host) {
    const account = useQuery({
        queryKey: ["desktop-account", host.owner],
        queryFn: ({ signal }) => accountApi.account(signal),
        refetchOnMount: "always",
    });
    const [initial] = useState(host.workspaceId);
    const pref = "veriq.mode." + host.owner;
    const [docked, setDocked] = useState(() => localStorage.getItem(pref) !== "web");
    const refresh = async () => {
        await host.refresh();
        await account.refetch({ throwOnError: true });
    };
    if (account.isPending || !account.isFetchedAfterMount) return <PageLoading />;
    if (!account.isSuccess || account.data?.id !== host.user.id || account.data.disabled)
        return (
            <div className="vq-desktop-retry" role="alert">
                {tx("Unable to verify the current employee.")}
                <Button onClick={() => void account.refetch()}>{tx("Retry")}</Button>
                <Button onClick={host.settings}>{tx("Desktop settings")}</Button>
                <Button onClick={host.tools}>{tx("Desktop tools")}</Button>
            </div>
        );
    return (
        <MemoryRouter initialEntries={[docked ? "/agent" : "/account"]}>
            <ConsoleRenderBoundary>
                <Auth.Provider value={{ user: account.data, refresh, setupComplete: () => {} }}>
                    <WorkspaceDirectory
                        initialWorkspace={initial}
                        isScopedFormPath={isScopedFormPath}
                        resourceListPathForDetail={resourceListPathForDetail}
                    >
                        <AgentWindowProvider>
                            <Connected
                                host={host}
                                docked={docked}
                                change={(next) => {
                                    setDocked(next);
                                    localStorage.setItem(pref, next ? "agent" : "web");
                                }}
                            />
                        </AgentWindowProvider>
                    </WorkspaceDirectory>
                </Auth.Provider>
            </ConsoleRenderBoundary>
        </MemoryRouter>
    );
}

// The directory chooses a candidate. No workspace page or conversation loads before the host confirms membership.
function Connected({ host, docked, change }: { host: Host; docked: boolean; change: (value: boolean) => void }) {
    useAppLocale();
    const { selected } = useWorkspace();
    const directory = useWorkspaceDirectory();
    const [bound, setBound] = useState(host.workspaceId);
    const [failed, setFailed] = useState<number>();
    const [retry, setRetry] = useState(0);
    const retryBinding = useRef<HTMLButtonElement>(null);
    useLayoutEffect(() => {
        if (failed === retry && !directory.error && !directory.loading) retryBinding.current?.focus();
    }, [failed, retry, directory.error, directory.loading]);
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const target = useAgentWindow()?.request;
    const shortcut = target?.target.kind === "draft" ? target.sequence : 0;
    const { showFailure } = useOperationFeedback();
    useEffect(() => {
        if (!docked && pathname === "/agent") void navigate("/account", { replace: true });
    }, [docked, pathname, navigate]);
    const adapters = useMemo(() => (selected ? host.adapters(selected) : undefined), [host.adapters, selected]);
    const resume = useMemo<{ current: AgentPanelResume | undefined }>(
        () => ({ current: undefined, selected, shortcut }),
        [selected, shortcut],
    );
    const select = host.select;
    useEffect(() => {
        if (!selected || selected === bound) return;
        let current = true;
        setFailed(undefined);
        void select(selected).then(
            () => {
                if (current) setBound(selected);
            },
            () => {
                if (current) setFailed(retry);
            },
        );
        return () => {
            current = false;
        };
    }, [selected, select, bound, retry]);
    const changeAgentMode = (enabled: boolean) => {
        if (enabled === docked) return;
        if (enabled) void navigate("/agent");
        else if (pathname === "/agent") void navigate("/account");
        change(enabled);
    };
    const logout = () =>
        void host
            .logout()
            .then(clearRequestIntents)
            .catch(() => showFailure(tx("Unable to sign out. Please retry.")));
    const Guide = host.guide;
    if (selected && selected !== bound)
        return failed === retry ? (
            <div className="vq-desktop-retry">
                {directory.error || directory.loading ? (
                    <WorkspaceStatus />
                ) : (
                    <>
                        <p role="alert">{tx("Unable to load Workspace data. Please retry.")}</p>
                        <Button ref={retryBinding} onClick={() => setRetry(retry + 1)}>
                            {tx("Retry Workspaces")}
                        </Button>
                    </>
                )}
                <Button onClick={host.tools}>{tx("Desktop tools")}</Button>
            </div>
        ) : (
            <PageLoading />
        );
    const pages = (
        <AgentFormPageScope>
            <Routes>
                {employeePages(<ReportPage nativeAdapter={adapters?.reports} />)}
                <Route path="/local-retention" element={host.retention} />
                <Route path="*" element={<Navigate replace to="/account" />} />
            </Routes>
        </AgentFormPageScope>
    );
    return (
        <DesktopHost.Provider
            value={{
                ...adapters,
                changeAgentMode,
                tools: host.tools,
                settings: host.settings,
                guide: Guide,
                resume,
                retention: host.retention,
                docked,
            }}
        >
            <InboxProvider liveUpdates={pathname === "/reports" ? "poll" : "stream"}>
                <div
                    className="vq-desktop-online"
                    onClickCapture={(event) => {
                        const link = event.target instanceof Element ? event.target.closest("a") : null;
                        const href = link?.getAttribute("href");
                        if (!href || !link) return;
                        if (link.hasAttribute("download") && href.startsWith("/api/v1/")) {
                            event.preventDefault();
                            void host.save(href.slice(7)).catch(() => showFailure(tx("Download failed")));
                        } else if (
                            !event.defaultPrevented &&
                            href.startsWith("/") &&
                            !href.startsWith("//") &&
                            (link.target === "_blank" || link.closest(".vq-agent-md"))
                        ) {
                            event.preventDefault();
                            const url = new URL(href, "https://veriq.invalid");
                            if (url.origin !== "https://veriq.invalid" || !matchRoutes(destinations, url.pathname))
                                return;
                            if (url.searchParams.has("workspaceId") && url.searchParams.get("workspaceId") !== selected)
                                return;
                            if (url.searchParams.has("fromAgentForm")) return;
                            void navigate(url.pathname + url.search + url.hash);
                        }
                    }}
                >
                    {docked ? (
                        <AgentLayout onLogout={logout}>{pages}</AgentLayout>
                    ) : (
                        <AppShell onLogout={logout}>{pages}</AppShell>
                    )}
                </div>
            </InboxProvider>
        </DesktopHost.Provider>
    );
}

function AgentLayout({ children, onLogout }: { children: ReactNode; onLogout: () => void }) {
    const desktop = requirePresent(useContext(DesktopHost));
    const { items, workspace, choose, view } = useWorkspaceDirectory();
    const { selected } = useWorkspace();
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const [rail, setRail] = useState<HTMLDivElement | null>(null);
    const body = useRef<HTMLElement>(null);
    const header = useRef<HTMLElement>(null);
    const rows = workspace && !items.some((item) => item.id === selected) ? [workspace, ...items] : items;
    const expanded = pathname !== "/agent";
    const [wide, setWide] = useState(false);
    const opener = useRef<HTMLElement | null>(null);
    const closePage = useRef<HTMLButtonElement>(null);
    useLayoutEffect(() => {
        if (expanded) {
            const origin = document.activeElement;
            if (origin instanceof HTMLElement && origin.closest(".vq-desktop-chat, .vq-desktop-rail")) {
                opener.current = origin;
                closePage.current?.focus({ preventScroll: true });
            }
        } else {
            if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
            opener.current = null;
        }
    }, [expanded]);
    useEffect(() => {
        if (!expanded) setWide(false);
    }, [expanded]);
    const Guide = desktop.guide;
    return (
        <div className="vq-desktop-agent" data-wide={expanded && wide}>
            <aside className="vq-sidebar vq-desktop-rail" data-collapsed="false" aria-label={tx("Workspaces")}>
                <div className="vq-desktop-brand">
                    <img src={logo} alt="" />
                    VeriQ
                    <WorkspaceControls visible={false} />
                </div>
                <div className="vq-desktop-tree">
                    {rows.map((item) => (
                        <div key={item.id}>
                            <button
                                type="button"
                                className="vq-desktop-folder"
                                aria-expanded={item.id === selected}
                                onClick={() => {
                                    if (item.id !== selected) {
                                        choose(item.id);
                                        void navigate("/agent");
                                    }
                                }}
                            >
                                <svg
                                    aria-hidden="true"
                                    width="16"
                                    height="16"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.6"
                                >
                                    <path
                                        d={"M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"}
                                    />
                                </svg>
                                <span>{item.name}</span>
                            </button>
                            {item.id === selected && <div ref={setRail} className="vq-desktop-sessions" />}
                        </div>
                    ))}
                    {view && view.pageCount > 1 && (
                        <div className="vq-desktop-controls">
                            <Button tone="ghost" disabled={view.page <= 1} onClick={() => view.setPage(view.page - 1)}>
                                {tx("Previous")}
                            </Button>
                            <span>
                                {view.page} / {view.pageCount}
                            </span>
                            <Button
                                tone="ghost"
                                disabled={view.page >= view.pageCount}
                                onClick={() => view.setPage(view.page + 1)}
                            >
                                {tx("Next")}
                            </Button>
                        </div>
                    )}
                </div>
                <div className="vq-desktop-controls">
                    <button type="button" className="vq-nav-item" onClick={desktop.tools}>
                        <NavigationIcon name="nav-device" />
                        <span>{tx("Desktop tools")}</span>
                    </button>
                </div>
                <div className="vq-sidebar-footer">
                    <UserMenu collapsed={false} onLogout={onLogout} />
                </div>
            </aside>
            <AgentRail.Provider value={rail}>
                <AgentPanel />
            </AgentRail.Provider>
            <NewInboxNotices />
            {expanded && (
                <SheetLayoutProvider body={body} header={header}>
                    <aside className="vq-desktop-page" aria-label={tx("Open page")}>
                        <header ref={header}>
                            {pathname === "/local-retention" ? (
                                <Guide article="settings-diagnostics" />
                            ) : (
                                <>
                                    <PageBreadcrumb showGuide={false} />
                                    <PageGuide iconOnly />
                                </>
                            )}
                            <Button tone="ghost" onClick={() => setWide(!wide)}>
                                {tx(wide ? "Split view" : "Expand page")}
                            </Button>
                            <Button ref={closePage} tone="ghost" onClick={() => void navigate("/agent")}>
                                {tx("Close page")}
                            </Button>
                        </header>
                        <main ref={body} className="vq-content vq-sheet-layout-body" id="main-content" tabIndex={-1}>
                            <div className="vq-content-inner">
                                {wide && <PreferenceNotice />}
                                <PageLoadingArea>{children}</PageLoadingArea>
                            </div>
                        </main>
                    </aside>
                </SheetLayoutProvider>
            )}
        </div>
    );
}
