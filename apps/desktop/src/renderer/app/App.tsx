import { signIn } from "../features/accounts/sign-in";
import { DeviceManagement, useDeviceManagement } from "../features/agent/DeviceManagement";
import { LocalHistory } from "../features/reports/LocalHistory";
import { DesktopSettings } from "../features/settings/DesktopSettings";
import { DesktopRolePolicy } from "../features/settings/DesktopRolePolicy";
import { desktopEnumLabel } from "../presentation/desktop-enums";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Tooltip } from "@veriq/ui";
import {
    AccountPreferences,
    PreferenceNotice,
    useApplicationTitle,
    useSavePreference,
    NavigationIcon,
    AuthCard,
    DesktopLogin,
    DesktopLanguageSelect,
    AuthFrame,
    DesktopConsole,
    Button,
    IconButton,
    useOperationFeedback,
    Spinner,
    ResourceWorkspaceView,
    SidebarLogo,
    StatusTag,
    PagedSearchCombobox,
    ThemeToggle,
    ReportWorkspaceView,
    reportDatabaseAccess,
    EvidenceConnections,
    tx,
    AiWorkspaceView,
    appI18n,
    canExportWorkspaceTable,
    canReadCloudEvidence,
    canPreviewStepFiles,
    hasWorkspacePermission,
    setAppLanguage,
    type Workspace,
} from "@veriq/web/desktop";
import type { DesktopState } from "../../shared/bridge";
import { DesktopAgentForms } from "../features/agent/AgentForms";
import { RetentionPanel } from "../features/settings/RetentionPanel";
import { RecordingResources } from "../features/recording/RecordingResources";
import { RecordingWorkspace, type RecordingExit } from "../features/recording/RecordingWorkspace";
import { desktopErrorCode, desktopErrorMessage, desktopStateLabel } from "../../shared/desktop-errors";
import { cloudAdapters, saveOriginal, DesktopLocalReports } from "../ipc/adapters";
import { LocalOperationAudit } from "../features/settings/LocalOperationAudit";
import { DesktopHelp } from "../features/help/DesktopHelp";

const tabs = ["overview", "resources", "recording", "reports", "ai", "conversation"] as const;
type Tab = (typeof tabs)[number];
const tabIcons: Record<Tab, string> = {
    overview: "nav-dashboard",
    resources: "nav-catalog",
    recording: "design",
    reports: "nav-report",
    ai: "agent-assistant",
    conversation: "robot",
};
const guides: Record<Tab, string> = {
    overview: "overview",
    resources: "cloud-resources",
    recording: "browser-test-design",
    reports: "reports-cloud",
    ai: "ai-assistance",
    conversation: "test-agent",
};
const bridge = window.veriq;

const labels = {
    zh: {
        tools: "本机工具",
        localRuns: "本机运行",
        navLabel: "主导航",
        maintenance: "后台维护中",
        unavailable: "后台不可用",
        unknown: "状态未确认",
        preparing: "准备中",
        worker: "在线领取",
        idle: "就绪",
        dismiss: "关闭",
        platform: "工作区连接",
        platformWorkspace: "平台工作区",
        chooseWorkspace: "选择工作区",
        device: "设备与独立后台",
        history: "本机持久历史",
        startWorker: "启动在线领取",
        stopWorker: "停止在线领取",
        unbind: "解绑设备",
        platformHint: "登录后可查看和编辑工作区资源。",
        reportsHint: "登录并选择工作区后可查看云端报告。查看本机报告需安装桌面 Runtime。",
        trayHint: "关闭窗口或退出界面后，后台仍会运行。可从托盘重新打开窗口。",
        noTrayHint: "退出界面后，后台仍会运行。托盘可用性尚未确认，关闭窗口会将其最小化。再次启动可恢复窗口。",
        overview: "工作台",
        resources: "云端资源",
        recording: "浏览器测试设计",
        reports: "报告与历史",
        ai: "AI 辅助",
        conversation: "Agent",
        loading: "正在读取…",
        signIn: "登录",
        signOut: "退出登录",
        refresh: "刷新",
        cancel: "取消执行",
        cancelStartup: "取消启动",
        empty: "尚无本机执行记录",
        error: "操作未完成",
        connected: "已登录",
        offline: "离线 / 未登录",
        select: "选择",
        stop: "停止后台",
        quit: "退出界面",
        tray: "收起窗口",
    },
    en: {
        tools: "Desktop tools",
        localRuns: "Local runs",
        navLabel: "Navigation",
        maintenance: "Agent maintenance",
        unavailable: "Agent unavailable",
        unknown: "Status unconfirmed",
        preparing: "Preparing",
        worker: "Online worker",
        idle: "Idle",
        dismiss: "Dismiss",
        platform: "Workspace connection",
        platformWorkspace: "Platform workspace",
        chooseWorkspace: "Choose workspace",
        device: "Device & Agent",
        history: "Durable history",
        startWorker: "Start online worker",
        stopWorker: "Stop online worker",
        unbind: "Unbind",
        platformHint: "Sign in to view and edit workspace resources.",
        reportsHint: "Sign in and choose a workspace for cloud reports. Install the desktop Runtime for local reports.",
        trayHint: "The Agent keeps running when you close or quit the interface. Reopen the window from the tray.",
        noTrayHint:
            "The Agent keeps running when you quit the interface. " +
            "Tray support is unconfirmed. Closing minimizes the window. Reopen VeriQ to restore it.",
        overview: "Overview",
        resources: "Cloud resources",
        recording: "Browser test design",
        reports: "Reports & history",
        ai: "AI assistance",
        conversation: "Agent",
        loading: "Loading…",
        signIn: "Sign in",
        signOut: "Sign out",
        refresh: "Refresh",
        cancel: "Cancel run",
        cancelStartup: "Cancel startup",
        empty: "No local runs yet",
        error: "Operation failed",
        connected: "Signed in",
        offline: "Offline / signed out",
        select: "Select",
        stop: "Stop Agent",
        quit: "Quit UI",
        tray: "Minimize window",
    },
};

/**
 * The desktop workbench clearly separates the platform session from the local Agent; networked editing reuses the
 * shared views, whereas offline caching continues with the signature-verified read-only adapter; status polling reads
 * only Agent facts, and closing the window or switching pages does not change execution ownership.
 */
export function App() {
    useApplicationTitle();
    const [language, setLanguage] = useState<"zh" | "en">(appI18n.language.startsWith("zh") ? "zh" : "en"),
        t = labels[language];
    const recordingExit = useRef<RecordingExit>(null);
    async function leaveRecording(navigate: () => void) {
        if (!recordingExit.current || (await recordingExit.current.finish())) navigate();
    }
    const [offlineTools, setOfflineTools] = useState(false);
    const [toolsOwner, setToolsOwner] = useState("");
    const [tab, setTab] = useState<Tab>("overview"),
        [state, setState] = useState<DesktopState>();
    const [error, setError] = useState(""),
        [busy, setBusy] = useState(false);
    const [cancellingStartupId, setCancellingStartupId] = useState<string>();
    const pendingStartupCancellation = useRef<string>();
    const feedback = useOperationFeedback();
    const actionRunning = useRef(false);
    const mounted = useRef(true);
    const pendingAction = useRef<ReturnType<typeof feedback.showPending>>();
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            pendingAction.current?.withdraw();
        };
    }, []);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [workspace, setWorkspace] = useState<Workspace>();
    const [localWorkspace, setLocalWorkspace] = useState("");
    const [runId, setRun] = useState(""),
        [preferLocalReports, setReportLocal] = useState(false);
    const refreshButton = useRef<HTMLButtonElement>(null);
    const installedRuntimeRequired = state?.sourceWorkbench === true;
    const reportLocal = !installedRuntimeRequired && (!workspace || preferLocalReports);
    const [cloudRun, setCloudRun] = useState<{ owner: string; id: string }>();
    const deviceManagement = useDeviceManagement();
    const queries = useQueryClient();
    const workspaceLabel = (row: Workspace) => `${row.name} · ${desktopEnumLabel(row.role, language)}`;
    const workspaceId = workspace?.id;
    // Online conversation and report entries are keyed by the real session identity and platform origin, so the same
    // UUID under another sign-in or origin cannot reuse private query results or run selection.
    const userId = state?.user?.user.id;
    const conversationOwner = userId ? `${state?.origin}/${userId}` : "";
    const cloudScope = `${conversationOwner}/${workspaceId ?? ""}`;
    const initialCloudRun = cloudRun?.owner === cloudScope ? cloudRun.id : "";
    const adapters = useMemo(() => (workspaceId ? cloudAdapters(workspaceId) : undefined), [workspaceId]);
    const localReports = useMemo(
        () => (localWorkspace ? new DesktopLocalReports(localWorkspace) : undefined),
        [localWorkspace],
    );
    // The controller changes with the platform, employee, workspace, and local cloud view. Cleanup allows old
    // subscriptions to exit without affecting server execution.
    // biome-ignore lint/correctness/useExhaustiveDependencies: dependencies change with the authorized view scope
    const scope = useMemo(() => new AbortController(), [cloudScope, localWorkspace, reportLocal]);
    const agent = state?.agent;

    const [collapsed, setCollapsed] = useState(false);
    const refresh = useCallback(async () => {
        const value = await bridge.state();
        if (!value.user) setToolsOwner("");
        else setOfflineTools(false);
        setState(value);
        setWorkspace(value.workspace);
        if (value.agent?.workspaceId) setLocalWorkspace(value.agent.workspaceId);
    }, []);
    /**
     * The unified action wrapper manages only this interaction's busy, error, and refresh state and does not rewrite a
     * caught exception into a success result; Agent execution has separate preparing and active states, so ending a UI
     * request does not mean the business Run has finished.
     */
    async function action(work: () => Promise<unknown>, showResult = true) {
        if (actionRunning.current) return;
        actionRunning.current = true;
        setBusy(true);
        setError("");
        const pending = showResult
            ? feedback.showPending("Working…", {
                  trigger: document.activeElement instanceof HTMLElement ? document.activeElement : document.body,
                  onClose: () => {},
                  dismissible: false,
              })
            : undefined;
        pendingAction.current = pending;
        let completed = false;
        try {
            await work();
            completed = true;
            if (!mounted.current) return;
            await refresh();
            if (mounted.current)
                pending?.complete("success", language === "zh" ? "请求已完成。" : "Request completed.");
        } catch (failure) {
            if (!mounted.current) return;
            // A status read cannot undo a completed native action, such as recovering an interrupted run.
            if (pending && completed)
                pending.complete(
                    "success",
                    language === "zh"
                        ? "操作已完成，暂时无法更新本机状态。请刷新确认后再决定是否重复操作"
                        : "Request completed, but the device status could not be updated. " +
                              "Refresh before repeating the action",
                );
            else if (pending) pending.complete("failure", desktopErrorMessage(failure, language));
            else setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
            actionRunning.current = false;
            if (pendingAction.current === pending) pendingAction.current = undefined;
            if (mounted.current) setBusy(false);
        }
    }

    /**
     * Online startup progress is projected by the sidebar, keeping the cancel entry of the same reservation; after
     * receiving the Agent-confirmed startup cancellation it refreshes only the actual state.
     */
    function startOnline() {
        return action(async () => {
            try {
                await bridge.local({ operation: "onlineStart" });
            } catch (failure) {
                if (desktopErrorCode(failure) !== "AGENT_START_CANCELLED") throw failure;
            }
        }, false);
    }

    /**
     * Cancellation uses the reservation identifier corresponding to the button and is independent of other in-flight
     * actions; while a request with the same identifier has not converged, the button stays visible and disabled.
     */
    async function cancelStartup(startupId: string) {
        if (pendingStartupCancellation.current === startupId) return;
        pendingStartupCancellation.current = startupId;
        setCancellingStartupId(startupId);
        setError("");
        try {
            await bridge.local({ operation: "cancel", startupId });
            if (mounted.current && pendingStartupCancellation.current === startupId) await refresh();
        } catch (failure) {
            if (mounted.current && pendingStartupCancellation.current === startupId)
                setError(failure instanceof Error ? failure.message : String(failure));
        } finally {
            if (pendingStartupCancellation.current === startupId) {
                pendingStartupCancellation.current = undefined;
                if (mounted.current) setCancellingStartupId(undefined);
            }
        }
    }

    useEffect(() => {
        void refresh().catch((error) => setError(String(error)));
        const timer = setInterval(() => void refresh().catch((error) => setError(String(error))), 1500);
        return () => clearInterval(timer);
    }, [refresh]);
    useEffect(
        () => () => {
            scope.abort();
            void queries.cancelQueries();
            queries.removeQueries();
        },
        [scope, queries],
    );
    /**
     * The local window subscribes only to the shared application instance and no longer maintains a second editor and
     * AI language-switch logic; the Provider handles namespaces and preference bridging, and unmount removes its own
     * listener without rebuilding forms, Workspace, or report request scopes.
     */
    useEffect(() => {
        const changed = (next: string) => setLanguage(next.startsWith("zh") ? "zh" : "en");
        appI18n.on("languageChanged", changed);
        changed(appI18n.language);
        return () => {
            appI18n.off("languageChanged", changed);
        };
    }, []);

    /**
     * Cloud workspace switching updates the page only after the host completes membership validation, and clears shared
     * query caches and old resource report selections; the persisted state of an existing local Run is retained by the
     * standalone Agent, and clearing page selection does not cancel execution.
     */
    async function selectWorkspace(id: string) {
        if (recordingExit.current && !(await recordingExit.current.finish())) return;
        const selected = await bridge.select(id);
        setWorkspace(selected);
        queries.clear();
        setRun("");
        setCloudRun(undefined);
    }

    const openSettings = () => setSettingsOpen(true);
    const settingsButton = (
        <Button
            tone="ghost"
            className="vq-theme-toggle"
            aria-haspopup="dialog"
            aria-label={tx("Desktop settings")}
            tooltip={tx("Desktop settings")}
            disabled={!state || busy}
            onClick={openSettings}
        >
            <NavigationIcon name="settings" />
        </Button>
    );
    const workspaceSettings =
        conversationOwner &&
        workspace &&
        (hasWorkspacePermission(workspace, "manage_workspace") ||
            (workspace.permissions && hasWorkspacePermission(workspace, "manage_role_policy"))) ? (
            <>
                {conversationOwner && workspace && hasWorkspacePermission(workspace, "manage_workspace") && (
                    <section className="panel desktop-task-panel" key={`evidence-${cloudScope}`}>
                        <h2>{tx("Evidence sources")}</h2>
                        <EvidenceConnections
                            exportAllowed={canExportWorkspaceTable(workspace)}
                            workspaceId={workspace.id}
                            archived={workspace.archived}
                            signal={scope.signal}
                        />
                    </section>
                )}
                {conversationOwner &&
                    workspace?.permissions &&
                    hasWorkspacePermission(workspace, "manage_role_policy") && (
                        <DesktopRolePolicy
                            key={cloudScope}
                            workspace={workspace}
                            identity={conversationOwner}
                            signal={scope.signal}
                            refresh={async () => {
                                if (scope.signal.aborted) return;
                                const current = await bridge.select(workspace.id);
                                if (scope.signal.aborted) return;
                                setWorkspace(current);
                                await queries.invalidateQueries({
                                    queryKey: ["desktop-workspaces", conversationOwner],
                                });
                            }}
                        />
                    )}
            </>
        ) : null;
    const settings = settingsOpen && state && (
        <DesktopSettings
            state={state}
            action={action}
            busy={busy}
            close={() => setSettingsOpen(false)}
            clear={async () => {
                setRun("");
                setCloudRun(undefined);
                queries.clear();
                await refresh();
            }}
            workspace={workspaceSettings}
        />
    );
    const login = (trigger: HTMLElement) => void action(() => signIn(trigger, feedback, language, t.connected), false);
    const loginLabel = language === "zh" ? "使用浏览器登录" : "Sign in with browser";
    if (!state?.user && !offlineTools) {
        return (
            <>
                {settings}
                <AuthFrame
                    tools={
                        <>
                            <LanguageSelect language={language} iconOnly />
                            {settingsButton}
                            <DesktopHelp article="overview" iconOnly />
                        </>
                    }
                >
                    <AuthCard title={tx("Sign in to VeriQ")}>
                        <DesktopLogin
                            ready={!!state}
                            busy={busy}
                            error={error ? desktopErrorMessage(error, language) : undefined}
                            loading={t.loading}
                            onLogin={login}
                            onTools={() => {
                                setTab("overview");
                                setOfflineTools(true);
                            }}
                        />
                    </AuthCard>
                </AuthFrame>
            </>
        );
    }
    if (state?.user && toolsOwner !== conversationOwner) {
        return (
            <AccountPreferences key={conversationOwner} owner={conversationOwner}>
                {settings}
                <DesktopConsole
                    settings={openSettings}
                    key={conversationOwner}
                    owner={conversationOwner}
                    user={state.user.user}
                    workspaceId={workspaceId}
                    guide={DesktopHelp}
                    adapters={cloudAdapters}
                    save={saveOriginal}
                    select={bridge.select}
                    refresh={refresh}
                    logout={async () => {
                        try {
                            await bridge.logout();
                        } finally {
                            await refresh();
                        }
                    }}
                    tools={() => {
                        setTab("overview");
                        setToolsOwner(conversationOwner);
                        void refresh();
                    }}
                    retention={
                        <RetentionPanel
                            workspaceId={agent?.workspaceId}
                            unavailable={
                                !!(
                                    installedRuntimeRequired ||
                                    busy ||
                                    agent?.active ||
                                    agent?.preparing ||
                                    agent?.online ||
                                    !workspaceId ||
                                    workspaceId !== agent?.workspaceId
                                )
                            }
                            onCompleted={async () => {
                                setRun("");
                                queries.clear();
                                await refresh();
                            }}
                        />
                    }
                />
            </AccountPreferences>
        );
    }
    const activity = agent
        ? agent.preparing
            ? t.preparing
            : agent.active
              ? desktopStateLabel(agent.active.state, language)
              : agent.online
                ? t.worker
                : t.idle
        : state?.agentIssue === "LOCAL_CACHE_MAINTENANCE_BUSY"
          ? t.maintenance
          : t.unavailable;
    const agentLabel = agent ? `Agent · Node ${agent.node}` : t.unknown;
    const statusLabel = collapsed ? `${activity} · ${agentLabel}` : undefined;
    const CancelButton = collapsed ? IconButton : Button;
    const shell = (
        <div className="desktop-shell vq-shell">
            {settings}
            <aside className="desktop-sidebar vq-sidebar" id="vq-sidebar" data-collapsed={collapsed}>
                <div className="vq-sidebar-header">
                    <div className="vq-sidebar-brand">
                        <SidebarLogo collapsed={collapsed} />
                    </div>
                </div>
                <nav className="vq-nav" aria-label={t.navLabel}>
                    <ToolLink
                        collapsed={collapsed}
                        icon="undo"
                        label={
                            state?.user
                                ? language === "zh"
                                    ? "返回工作区"
                                    : "Back to workspace"
                                : language === "zh"
                                  ? "返回登录"
                                  : "Back to sign in"
                        }
                        onClick={() =>
                            void leaveRecording(() => (state?.user ? setToolsOwner("") : setOfflineTools(false)))
                        }
                    />
                    {tabs.map((key) => (
                        <ToolLink
                            key={key}
                            collapsed={collapsed}
                            icon={tabIcons[key]}
                            label={t[key]}
                            current={tab === key}
                            onClick={() => {
                                if (tab !== key)
                                    void leaveRecording(() => {
                                        setError("");
                                        setTab(key);
                                    });
                            }}
                        />
                    ))}
                </nav>
                <div className="desktop-tools-footer">
                    {!installedRuntimeRequired && (
                        <div className="sidebar-status">
                            <Tooltip content={statusLabel ?? null} side="right">
                                <StatusTag
                                    aria-label={statusLabel}
                                    tone={agent ? "success" : "neutral"}
                                    tabIndex={collapsed ? 0 : undefined}
                                >
                                    {collapsed ? <NavigationIcon name="nav-device" /> : activity}
                                </StatusTag>
                            </Tooltip>
                            {!collapsed && <span>{agentLabel}</span>}
                            {agent?.preparing && (
                                <CancelButton
                                    aria-label={t.cancelStartup}
                                    {...(collapsed ? { tooltip: t.cancelStartup } : {})}
                                    tone="secondary"
                                    type="button"
                                    disabled={agent.preparing.cancelling || agent.preparing.id === cancellingStartupId}
                                    onClick={() => {
                                        const startupId = agent.preparing?.id;
                                        if (startupId) void cancelStartup(startupId);
                                    }}
                                >
                                    {collapsed ? <NavigationIcon name="close" /> : t.cancelStartup}
                                </CancelButton>
                            )}
                        </div>
                    )}
                    <ToolLink
                        icon="archive"
                        collapsed={collapsed}
                        label={t.tray}
                        onClick={() => void action(() => bridge.lifecycle("hide"), false)}
                    />
                    <ToolLink
                        icon="logout"
                        collapsed={collapsed}
                        label={t.quit}
                        onClick={() => void action(() => bridge.lifecycle("quit"), false)}
                    />
                </div>
            </aside>
            <div className="desktop-content">
                <header className="desktop-header vq-header">
                    <button
                        type="button"
                        className="vq-hamburger"
                        aria-label={tx("Toggle sidebar")}
                        aria-controls="vq-sidebar"
                        aria-expanded={!collapsed}
                        onClick={() => setCollapsed(!collapsed)}
                    >
                        <NavigationIcon name="menu" />
                    </button>
                    <h1>
                        <span>{t.tools}</span>
                        <NavigationIcon name="chevron-right" />
                        {t[tab]}
                    </h1>
                    <div className="header-actions">
                        <StatusTag tone={state?.user ? "success" : "neutral"}>
                            {state?.user ? t.connected : t.offline}
                        </StatusTag>
                        <LanguageSelect language={language} />
                        <Button
                            ref={refreshButton}
                            tone="secondary"
                            disabled={busy}
                            onClick={() => void action(refresh, false)}
                        >
                            {t.refresh}
                        </Button>
                        <ToolsTheme />
                        {settingsButton}
                        <DesktopHelp
                            article={tab === "reports" && reportLocal ? "reports-local" : guides[tab]}
                            iconOnly
                        />
                    </div>
                </header>
                <main tabIndex={-1} aria-busy={busy}>
                    <PreferenceNotice />
                    {error && (
                        <div role="alert" className="error">
                            <strong>{t.error}</strong>
                            <p>{desktopErrorMessage(error, language)}</p>
                            <Button
                                tone="secondary"
                                type="button"
                                onClick={() => {
                                    setError("");
                                    refreshButton.current?.focus();
                                }}
                            >
                                {t.dismiss}
                            </Button>
                        </div>
                    )}
                    {!state && !error && <Spinner className="desktop-startup-spinner" label={t.loading} />}
                    {state?.agentIssue && (
                        <p role="status" className="notice">
                            {desktopErrorMessage(state.agentIssue, language)}
                        </p>
                    )}
                    {agent?.pausedReason && (
                        <p role="status" className="notice">
                            {desktopErrorMessage(agent.pausedReason, language)}
                        </p>
                    )}
                    {agent?.scratchCleanupPending && (
                        <p role="status" className="notice">
                            {desktopErrorMessage("RUNTIME_SCRATCH_CLEANUP_PENDING", language)}
                        </p>
                    )}
                    {tab === "overview" && (
                        <section className="panel desktop-task-panel">
                            <h2>
                                <NavigationIcon name="nav-catalog" />
                                {t.platform}
                            </h2>
                            <div className="desktop-platform-row">
                                {state?.user ? (
                                    <>
                                        <div className="desktop-identity">
                                            <strong>{state.user.user.email}</strong>
                                            <span className="muted">{state.origin}</span>
                                        </div>
                                        <div className="desktop-workspaces">
                                            <label htmlFor="desktop-workspace">{t.platformWorkspace}</label>
                                            <PagedSearchCombobox
                                                id="desktop-workspace"
                                                queryKey={["desktop-workspaces", conversationOwner]}
                                                read={(params) => bridge.workspaces(params)}
                                                rowId={(row) => row.id}
                                                rowLabel={workspaceLabel}
                                                value={workspace?.id ?? ""}
                                                fallbackLabel={workspace ? workspaceLabel(workspace) : ""}
                                                placeholder={t.chooseWorkspace}
                                                toggleLabel={t.platformWorkspace}
                                                loadingLabel={t.loading}
                                                emptyLabel={tx("No matching workspaces.")}
                                                disabled={busy}
                                                onChange={(id) => {
                                                    if (id && id !== workspace?.id)
                                                        void action(() => selectWorkspace(id), false);
                                                }}
                                            />
                                        </div>
                                        <Button
                                            tone="secondary"
                                            disabled={busy}
                                            onClick={() =>
                                                void action(async () => {
                                                    await bridge.logout();
                                                    setWorkspace(undefined);
                                                    setCloudRun(undefined);
                                                    queries.clear();
                                                })
                                            }
                                        >
                                            {t.signOut}
                                        </Button>
                                    </>
                                ) : (
                                    <>
                                        <p className="muted">{t.platformHint}</p>
                                        <Button disabled={busy} onClick={(event) => login(event.currentTarget)}>
                                            {loginLabel}
                                        </Button>
                                    </>
                                )}
                            </div>
                        </section>
                    )}
                    {tab === "overview" && installedRuntimeRequired && (
                        <section className="panel desktop-task-panel">
                            <h2>
                                <NavigationIcon name="nav-device" />
                                {t.device}
                            </h2>
                            <p>
                                {language === "zh"
                                    ? "设备注册和本机测试执行需要安装桌面 Runtime。"
                                    : "Device enrollment and local test execution require " +
                                      "an installed desktop Runtime."}
                            </p>
                        </section>
                    )}
                    {tab === "overview" && !installedRuntimeRequired && (
                        <>
                            <section className="panel desktop-task-panel local-run-summary">
                                <NavigationIcon name="nav-history" />
                                <span>{t.localRuns}</span>
                                <strong className="metric">{agent?.historyCount ?? 0}</strong>
                                <p>{t.history}</p>
                            </section>
                            <section className="panel desktop-task-panel">
                                <h2>
                                    <NavigationIcon name="nav-device" />
                                    {t.device}
                                </h2>
                                <DeviceManagement
                                    openReport={(id) => {
                                        setCloudRun({ owner: cloudScope, id });
                                        setReportLocal(false);
                                        setTab("reports");
                                    }}
                                    management={deviceManagement}
                                    agent={agent}
                                    workspace={workspace}
                                    userId={userId}
                                    language={language}
                                    busy={busy}
                                    action={action}
                                />
                                <div className="toolbar">
                                    <Button
                                        tone="secondary"
                                        type="button"
                                        disabled={busy || !!agent?.preparing}
                                        onClick={() => void startOnline()}
                                    >
                                        {t.startWorker}
                                    </Button>
                                    <Button
                                        tone="secondary"
                                        type="button"
                                        onClick={() => void action(() => bridge.local({ operation: "onlineStop" }))}
                                    >
                                        {t.stopWorker}
                                    </Button>
                                    <Button
                                        tone="danger"
                                        type="button"
                                        onClick={() => void action(() => bridge.lifecycle("stop"))}
                                    >
                                        {t.stop}
                                    </Button>
                                    <Button
                                        tone="danger"
                                        type="button"
                                        onClick={() => void action(() => bridge.local({ operation: "unbind" }))}
                                    >
                                        {t.unbind}
                                    </Button>
                                </div>
                                <p className="muted">{state?.tray ? t.trayHint : t.noTrayHint}</p>
                            </section>
                        </>
                    )}
                    {tab === "resources" &&
                        (workspace && adapters ? (
                            <ResourceWorkspaceView
                                key={workspace.id}
                                workspace={workspace}
                                adapter={adapters.resources}
                                signal={scope.signal}
                            />
                        ) : (
                            <p className="panel">
                                {language === "zh"
                                    ? "登录并选择工作区后浏览或编辑资源。"
                                    : "Sign in and choose a workspace."}
                            </p>
                        ))}
                    {tab === "reports" && (
                        <>
                            <section className="desktop-task-panel desktop-report-source">
                                <div className="toolbar">
                                    <Tooltip
                                        content={
                                            installedRuntimeRequired
                                                ? desktopErrorMessage("INSTALLED_RUNTIME_REQUIRED", language)
                                                : undefined
                                        }
                                    >
                                        <Button
                                            tone="secondary"
                                            type="button"
                                            aria-pressed={reportLocal}
                                            disabled={installedRuntimeRequired}
                                            onClick={() => setReportLocal(true)}
                                        >
                                            {language === "zh" ? "本机报告" : "Local reports"}
                                        </Button>
                                    </Tooltip>
                                    <Button
                                        tone="secondary"
                                        type="button"
                                        aria-pressed={!reportLocal && !!workspace}
                                        disabled={!workspace}
                                        onClick={() => setReportLocal(false)}
                                    >
                                        {language === "zh" ? "云端报告" : "Cloud reports"}
                                    </Button>
                                </div>
                                {!workspace && installedRuntimeRequired && <p role="status">{t.reportsHint}</p>}
                                {reportLocal && (
                                    <LocalHistory
                                        workspace={localWorkspace}
                                        active={!installedRuntimeRequired}
                                        label={t.reports}
                                        cancelLabel={t.cancel}
                                        emptyLabel={t.empty}
                                        language={language}
                                        selectRun={setRun}
                                        cancelRun={(runId) =>
                                            void action(async () => {
                                                await bridge.local({ operation: "cancel", runId });
                                                await queries.invalidateQueries({
                                                    queryKey: ["desktop-history", localWorkspace],
                                                });
                                            })
                                        }
                                    />
                                )}
                            </section>
                            {reportLocal && localReports && (
                                <ReportWorkspaceView
                                    key={localWorkspace + runId}
                                    adapter={localReports}
                                    initialRunId={runId}
                                    signal={scope.signal}
                                    rawEvidenceAllowed
                                    allowTableExport
                                />
                            )}
                            {!reportLocal && conversationOwner && adapters && (
                                <ReportWorkspaceView
                                    key={`${cloudScope}/${initialCloudRun}`}
                                    initialRunId={initialCloudRun}
                                    adapter={adapters.reports}
                                    signal={scope.signal}
                                    rawEvidenceAllowed={canReadCloudEvidence(workspace)}
                                    databaseAccess={reportDatabaseAccess(workspace)}
                                    allowTableExport={canExportWorkspaceTable(workspace)}
                                    auditAllowed={hasWorkspacePermission(workspace, "read_audit")}
                                    {...(workspaceId &&
                                    workspace?.permissions &&
                                    hasWorkspacePermission(workspace, "read_audit")
                                        ? { operationAudit: { identity: conversationOwner, workspaceId } }
                                        : {})}
                                />
                            )}
                            {conversationOwner && (
                                <section className="desktop-task-panel desktop-report-audit">
                                    <LocalOperationAudit
                                        key={conversationOwner}
                                        identity={conversationOwner}
                                        signal={scope.signal}
                                    />
                                </section>
                            )}
                        </>
                    )}
                    {tab === "recording" &&
                        (workspace && userId && state?.origin ? (
                            <RecordingWorkspace
                                access={workspace}
                                canPreviewFiles={canPreviewStepFiles(workspace)}
                                exit={recordingExit}
                                key={cloudScope}
                                workspaceId={workspace.id}
                                owner={JSON.stringify([state.origin, userId, workspace.id])}
                                language={language}
                                resourceTools={
                                    adapters && (
                                        <RecordingResources
                                            workspace={workspace}
                                            adapters={adapters}
                                            language={language}
                                            signal={scope.signal}
                                        />
                                    )
                                }
                                openReport={(id) => {
                                    setCloudRun({ owner: cloudScope, id });
                                    setReportLocal(false);
                                    setTab("reports");
                                }}
                            />
                        ) : (
                            <p className="panel" role="status">
                                {language === "zh"
                                    ? "请连接平台、登录并选择工作区。"
                                    : "Connect to VeriQ, sign in, and select a Workspace."}
                            </p>
                        ))}
                    {tab === "conversation" &&
                        (workspace && userId && conversationOwner && adapters ? (
                            <section className="panel desktop-task-panel" aria-label={t.conversation}>
                                <DesktopAgentForms
                                    key={cloudScope}
                                    workspace={workspace}
                                    owner={conversationOwner}
                                    employeeId={userId}
                                    ownerName={state?.user?.user.displayName ?? ""}
                                    adapters={adapters}
                                    parentSignal={scope.signal}
                                    language={language}
                                    localWorkspaceId={agent?.workspaceId}
                                    retentionUnavailable={
                                        !!(
                                            installedRuntimeRequired ||
                                            busy ||
                                            agent?.active ||
                                            agent?.preparing ||
                                            agent?.online
                                        )
                                    }
                                    onRetentionComplete={async () => {
                                        setRun("");
                                        await queries.invalidateQueries({ queryKey: ["workspace", "reports"] });
                                        await refresh();
                                    }}
                                    navigate={(id) => (
                                        <Button
                                            tone="ghost"
                                            onClick={() => {
                                                setCloudRun({ owner: cloudScope, id });
                                                setReportLocal(false);
                                                setTab("reports");
                                            }}
                                        >
                                            {language === "zh" ? "打开完整报告" : "Open full report"}
                                        </Button>
                                    )}
                                />
                            </section>
                        ) : (
                            <p className="panel" role="status">
                                {language === "zh"
                                    ? "请连接平台、登录并选择工作区，再使用 Agent。"
                                    : "Connect to VeriQ, sign in, and select a Workspace to use Agent."}
                            </p>
                        ))}
                    {tab === "ai" &&
                        (workspace && adapters ? (
                            <AiWorkspaceView
                                workspace={workspace}
                                adapter={adapters.ai}
                                resources={adapters.resources}
                                signal={scope.signal}
                            />
                        ) : (
                            <p className="panel vq-ai-request-note" role="status">
                                {language === "zh"
                                    ? "请连接平台、登录并选择工作区，再使用 AI 辅助。"
                                    : "Connect to VeriQ, sign in, and select a Workspace to use AI assistance."}
                            </p>
                        ))}
                </main>
            </div>
        </div>
    );
    return (
        <AccountPreferences key={conversationOwner} owner={conversationOwner}>
            {shell}
        </AccountPreferences>
    );
}

function ToolLink({
    label,
    icon,
    collapsed,
    current,
    onClick,
}: {
    label: string;
    icon: string;
    collapsed: boolean;
    current?: boolean;
    onClick: () => void;
}) {
    return (
        <Tooltip content={collapsed ? label : null} side="right">
            <button
                type="button"
                className="vq-nav-item"
                data-current={current || undefined}
                aria-label={label}
                aria-current={current ? "page" : undefined}
                onClick={onClick}
            >
                <NavigationIcon name={icon} />
                {!collapsed && <span>{label}</span>}
            </button>
        </Tooltip>
    );
}

function ToolsTheme() {
    const save = useSavePreference();
    return <ThemeToggle onChange={(dark) => save({ theme: dark ? "dark" : "light" })} />;
}

function LanguageSelect({ language, iconOnly }: { language: "en" | "zh"; iconOnly?: boolean }) {
    const save = useSavePreference();
    return (
        <DesktopLanguageSelect
            iconOnly={!!iconOnly}
            language={language}
            onChange={(next) => {
                setAppLanguage(next);
                save({ language: next });
            }}
        />
    );
}
