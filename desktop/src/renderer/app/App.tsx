import { signIn } from "../features/accounts/sign-in";
import { DeviceManagement, useDeviceManagement } from "../features/agent/DeviceManagement";
import { LocalHistory } from "../features/reports/LocalHistory";
import { DesktopRolePolicy } from "../features/settings/DesktopRolePolicy";
import { desktopEnumLabel } from "../presentation/desktop-enums";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Tooltip } from "@veriq/ui";
import {
    AccountPreferences,
    useSavePreference,
    Button,
    useOperationFeedback,
    Spinner,
    ResourceWorkspaceView,
    useCollectionPage,
    CollectionControls,
    ReportWorkspaceView,
    reportDatabaseAccess,
    EvidenceConnections,
    tx,
    AiWorkspaceView,
    appI18n,
    canExportWorkspaceTable,
    hasWorkspacePermission,
    setAppLanguage,
    type Workspace,
} from "@veriq/web/desktop";
import type { DesktopState } from "../../shared/bridge";
import { DesktopAgentForms } from "../features/agent/AgentForms";
import { RetentionPanel } from "../features/settings/RetentionPanel";
import { RecordingResources } from "../features/recording/RecordingResources";
import { RecordingWorkspace } from "../features/recording/RecordingWorkspace";
import { desktopErrorCode, desktopErrorMessage, desktopStateLabel } from "../../shared/desktop-errors";
import { cloudAdapters, DesktopLocalReports } from "../ipc/adapters";
import { LocalOperationAudit } from "../features/settings/LocalOperationAudit";
import { DesktopHelp } from "../features/help/DesktopHelp";

const tabs = ["overview", "resources", "recording", "reports", "ai", "conversation", "settings"] as const;
type Tab = (typeof tabs)[number];
const guides: Record<Tab, string> = {
    overview: "overview",
    resources: "cloud-resources",
    recording: "browser-test-design",
    reports: "reports-cloud",
    ai: "ai-assistance",
    conversation: "test-agent",
    settings: "settings-diagnostics",
};
const bridge = window.veriq;

const labels = {
    zh: {
        overview: "工作台",
        resources: "云端资源",
        recording: "浏览器测试设计",
        reports: "报告与历史",
        ai: "AI 辅助",
        conversation: "Agent",
        settings: "设置与诊断",
        loading: "正在读取…",
        signIn: "登录",
        signOut: "退出登录",
        refresh: "刷新",
        workspace: "工作区",
        cancel: "取消执行",
        cancelStartup: "取消启动",
        empty: "尚无本机执行记录",
        error: "操作未完成",
        connected: "已登录",
        offline: "离线 / 未登录",
        select: "选择",
        save: "保存",
        stop: "停止后台",
        quit: "退出界面",
        tray: "收起窗口",
    },
    en: {
        overview: "Overview",
        resources: "Cloud resources",
        recording: "Browser test design",
        reports: "Reports & history",
        ai: "AI assistance",
        conversation: "Agent",
        settings: "Settings & diagnostics",
        loading: "Loading…",
        signIn: "Sign in",
        signOut: "Sign out",
        refresh: "Refresh",
        workspace: "Workspace",
        cancel: "Cancel run",
        cancelStartup: "Cancel startup",
        empty: "No local runs yet",
        error: "Operation failed",
        connected: "Signed in",
        offline: "Offline / signed out",
        select: "Select",
        save: "Save",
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
    const [language, setLanguage] = useState<"zh" | "en">(appI18n.language.startsWith("zh") ? "zh" : "en"),
        t = labels[language];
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
    const [origin, setOrigin] = useState(""),
        [proxy, setProxy] = useState("");
    const [workspace, setWorkspace] = useState<Workspace>();
    const [localWorkspace, setLocalWorkspace] = useState("");
    const [runId, setRun] = useState(""),
        [reportLocal, setReportLocal] = useState(false);
    const [cloudRun, setCloudRun] = useState<{ owner: string; id: string }>();
    const deviceManagement = useDeviceManagement();
    const [issuer, setIssuer] = useState(""),
        [fingerprint, setFingerprint] = useState("");
    const [diagnostics, setDiagnostics] = useState<unknown>();
    const queries = useQueryClient();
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
    const installedRuntimeRequired = state?.sourceWorkbench === true;

    const workspacePage = useCollectionPage({
        queryKey: ["desktop-workspaces", conversationOwner],
        enabled: !!userId,
        queryFn: ({ pageParam }) => bridge.workspaces(pageParam),
    });
    const refresh = useCallback(async () => {
        const value = await bridge.state();
        setState(value);
        setOrigin((current) => current || value.origin);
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
        try {
            await work();
            if (!mounted.current) return;
            await refresh();
            if (mounted.current)
                pending?.complete("success", language === "zh" ? "请求已完成。" : "Request completed.");
        } catch (failure) {
            if (!mounted.current) return;
            if (pending) pending.complete("failure", desktopErrorMessage(failure, language));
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
        const selected = await bridge.select(id);
        setWorkspace(selected);
        queries.clear();
        setRun("");
        setCloudRun(undefined);
    }

    const shell = (
        <div className="desktop-shell">
            <aside className="desktop-sidebar">
                <div className="desktop-brand">
                    <span className="brand-mark">V</span>
                    <div>
                        <strong>VeriQ</strong>
                        <small>Deterministic testing</small>
                    </div>
                </div>
                <nav aria-label="主导航 / Navigation">
                    {tabs.map((key) => (
                        <button
                            type="button"
                            key={key}
                            aria-current={tab === key ? "page" : undefined}
                            onClick={() => {
                                setError("");
                                setTab(key);
                            }}
                        >
                            {t[key]}
                        </button>
                    ))}
                </nav>
                {!installedRuntimeRequired && (
                    <div className="sidebar-status">
                        <span className={agent ? "status-dot ready" : "status-dot"} />
                        {agent
                            ? `Agent · Node ${agent.node}`
                            : state?.agentIssue === "LOCAL_CACHE_MAINTENANCE_BUSY"
                              ? "后台维护中 / Agent maintenance"
                              : "后台不可用 / Agent unavailable"}
                        <small>
                            {!agent
                                ? "状态未确认 / Status unconfirmed"
                                : agent.preparing
                                  ? "准备中 / Preparing"
                                  : agent.active
                                    ? desktopStateLabel(agent.active.state)
                                    : agent.online
                                      ? "在线领取 / Online worker"
                                      : "就绪 / Idle"}
                        </small>
                        {agent?.preparing && (
                            <button
                                type="button"
                                disabled={agent.preparing.cancelling || agent.preparing.id === cancellingStartupId}
                                onClick={() => {
                                    const startupId = agent.preparing?.id;
                                    if (startupId) void cancelStartup(startupId);
                                }}
                            >
                                {t.cancelStartup}
                            </button>
                        )}
                    </div>
                )}
                <button type="button" onClick={() => void action(() => bridge.lifecycle("hide"), false)}>
                    {t.tray}
                </button>
                <button type="button" onClick={() => void action(() => bridge.lifecycle("quit"), false)}>
                    {t.quit}
                </button>
            </aside>
            <div className="desktop-content">
                <header className="desktop-header">
                    <div>
                        <span className="eyebrow">LOCAL WORKSPACE</span>
                        <h1>{t[tab]}</h1>
                    </div>
                    <div className="header-actions">
                        <span className="connection">{state?.user ? t.connected : t.offline}</span>
                        <LanguageSelect language={language} />
                        <button type="button" onClick={() => void action(refresh, false)}>
                            {t.refresh}
                        </button>
                        <DesktopHelp article={tab === "reports" && reportLocal ? "reports-local" : guides[tab]} />
                    </div>
                </header>
                <main tabIndex={-1} aria-busy={busy}>
                    {error && (
                        <div role="alert" className="error">
                            <strong>{t.error}</strong>
                            <p>{desktopErrorMessage(error, language)}</p>
                            <button type="button" onClick={() => setError("")}>
                                关闭 / Dismiss
                            </button>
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
                    {(tab === "overview" || tab === "settings") && (
                        <section className="panel desktop-task-panel">
                            <h2>控制平台 / Control platform</h2>
                            <p>
                                普通账户用于编辑和查看资源；设备绑定单独授权后台下载与回传。 / User accounts edit and
                                view resources; device enrollment separately authorizes Agent downloads and uploads.
                            </p>
                            <div className="form-grid">
                                <button
                                    type="button"
                                    disabled={busy}
                                    onClick={(event) => {
                                        const trigger = event.currentTarget;
                                        void action(() => signIn(trigger, feedback, language, t.connected), false);
                                    }}
                                >
                                    {language === "zh" ? "使用浏览器登录" : "Sign in with browser"}
                                </button>
                                {state?.user && (
                                    <button
                                        type="button"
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
                                    </button>
                                )}
                            </div>
                            <div className="toolbar">
                                <button
                                    type="button"
                                    onClick={() =>
                                        void action(async () => workspacePage.refetch({ throwOnError: true }), false)
                                    }
                                >
                                    读取工作区 / Load workspaces
                                </button>
                                <label>
                                    {t.workspace}
                                    <select
                                        aria-label="平台工作区 / Platform workspace"
                                        value={workspace?.id ?? ""}
                                        onChange={(event) =>
                                            void action(() => selectWorkspace(event.target.value), false)
                                        }
                                    >
                                        <option value="">选择工作区 / Choose workspace</option>
                                        {workspace &&
                                            !workspacePage.data?.items.some((row) => row.id === workspace.id) && (
                                                <option value={workspace.id}>
                                                    {workspace.name} · {desktopEnumLabel(workspace.role, language)}
                                                </option>
                                            )}
                                        {(workspacePage.data?.items ?? []).map((item) => (
                                            <option key={item.id} value={item.id}>
                                                {item.name} · {desktopEnumLabel(item.role, language)}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                                <CollectionControls
                                    view={workspacePage.view}
                                    label={t.workspace}
                                    busy={workspacePage.isFetching}
                                />
                                {workspacePage.error && <p role="alert">{workspacePage.error.message}</p>}
                            </div>
                            {workspace && (
                                <p className="muted">
                                    {workspace.name} · {desktopEnumLabel(workspace.role, language)} · {state?.origin}
                                </p>
                            )}
                        </section>
                    )}
                    {tab === "overview" && installedRuntimeRequired && (
                        <section className="panel desktop-task-panel">
                            <h2>设备与独立后台 / Device &amp; Agent</h2>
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
                            <div className="summary-grid">
                                <section className="panel desktop-task-panel">
                                    <span className="eyebrow">LOCAL RUNS</span>
                                    <strong className="metric">{agent?.historyCount ?? 0}</strong>
                                    <p>本机持久历史 / Durable history</p>
                                </section>
                            </div>
                            <section className="panel desktop-task-panel">
                                <h2>设备与独立后台 / Device & Agent</h2>
                                <DeviceManagement
                                    management={deviceManagement}
                                    agent={agent}
                                    workspace={workspace}
                                    userId={userId}
                                    language={language}
                                    busy={busy}
                                    action={action}
                                />
                                <div className="toolbar">
                                    <button
                                        type="button"
                                        disabled={busy || !!agent?.preparing}
                                        onClick={() => void startOnline()}
                                    >
                                        启动在线领取 / Start online worker
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => void action(() => bridge.local({ operation: "onlineStop" }))}
                                    >
                                        停止在线领取 / Stop online worker
                                    </button>
                                    <button
                                        type="button"
                                        className="danger"
                                        onClick={() => void action(() => bridge.lifecycle("stop"))}
                                    >
                                        {t.stop}
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => void action(() => bridge.local({ operation: "unbind" }))}
                                    >
                                        解绑设备 / Unbind
                                    </button>
                                </div>
                                <p className="muted">
                                    关闭窗口与退出界面不会中止后台。 / Closing or quitting the UI keeps Agent running.
                                    {state?.tray
                                        ? "托盘可重新打开窗口。 / Reopen the window from the tray."
                                        : "本桌面未确认托盘可用，关闭时最小化；再次启动可恢复窗口。 / Tray su" +
                                          "pport is unconfirmed. Closing minim" +
                                          "izes the window; reopening VeriQ restores it."}{" "}
                                    / UI close does not stop Agent.
                                </p>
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
                                登录并选择工作区后浏览或编辑资源。 / Sign in and choose a workspace.
                            </p>
                        ))}
                    {tab === "reports" && (
                        <>
                            <section className="panel desktop-task-panel">
                                <div className="toolbar">
                                    <Tooltip
                                        content={
                                            installedRuntimeRequired
                                                ? desktopErrorMessage("INSTALLED_RUNTIME_REQUIRED", language)
                                                : undefined
                                        }
                                    >
                                        <button
                                            type="button"
                                            aria-pressed={reportLocal}
                                            disabled={installedRuntimeRequired}
                                            onClick={() => setReportLocal(true)}
                                        >
                                            本机报告 / Local reports
                                        </button>
                                    </Tooltip>
                                    <button
                                        type="button"
                                        aria-pressed={!reportLocal}
                                        disabled={!workspace}
                                        onClick={() => setReportLocal(false)}
                                    >
                                        云端报告 / Cloud reports
                                    </button>
                                </div>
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
                                            void action(() => bridge.local({ operation: "cancel", runId }))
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
                                    rawEvidenceAllowed={hasWorkspacePermission(workspace, "manage_environment")}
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
                                <section className="panel desktop-task-panel">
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
                                请连接平台、登录并选择工作区。 / Connect to VeriQ, sign in, and select a Workspace.
                            </p>
                        ))}
                    {tab === "conversation" &&
                        (workspace && userId && conversationOwner && adapters ? (
                            <section className="panel desktop-task-panel">
                                <h2>{t.conversation}</h2>
                                <DesktopAgentForms
                                    key={cloudScope}
                                    workspace={workspace}
                                    owner={conversationOwner}
                                    employeeId={userId}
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
                            <p className="panel">AI 配置需要平台连接。 / AI requires a platform connection.</p>
                        ))}
                    {tab === "settings" && (
                        <>
                            <section className="panel desktop-task-panel">
                                <h2>连接与存储 / Connection & storage</h2>
                                <label>
                                    <span className="field-required" aria-hidden="true">
                                        *
                                    </span>
                                    服务端 Origin / Server origin
                                    <input
                                        required
                                        readOnly={installedRuntimeRequired}
                                        value={origin}
                                        onChange={(event) => setOrigin(event.target.value)}
                                    />
                                </label>
                                <label>
                                    HTTP(S) 代理 / Proxy
                                    <input
                                        disabled={installedRuntimeRequired}
                                        value={proxy}
                                        placeholder="http://proxy.example:8080"
                                        onChange={(event) => setProxy(event.target.value)}
                                    />
                                </label>
                                <button
                                    type="button"
                                    className="vq-btn vq-btn-primary"
                                    disabled={busy || installedRuntimeRequired || !origin.trim()}
                                    onClick={() => void action(() => bridge.configure(origin, proxy))}
                                >
                                    {t.save}
                                </button>
                                <p>
                                    证书使用系统信任库；不接受无效 TLS 证书。 / Certificates use the system trust store;
                                    invalid TLS is rejected.
                                </p>
                                <p>
                                    联网执行默认容量为全局 4、每个工作区 2。 / Connected capacity defaults to 4 globally
                                    and 2 per workspace.
                                </p>
                                <button type="button" onClick={() => void action(() => bridge.directory())}>
                                    打开资源目录 / Open resource directory
                                </button>
                            </section>
                            {!installedRuntimeRequired && (
                                <>
                                    <section className="panel desktop-task-panel">
                                        <h2>签发者信任 / Issuer trust</h2>
                                        <p>
                                            HTTPS 绑定从认证控制平台刷新；本机开发 HTTP 必须核对管理员提供的公钥指纹。 /
                                            Verify an administrator-provided fingerprint for local HTTP development.
                                        </p>
                                        <label>
                                            <span className="field-required" aria-hidden="true">
                                                *
                                            </span>
                                            公钥 JSON / Public issuer JSON
                                            <textarea
                                                required
                                                value={issuer}
                                                onChange={(event) => setIssuer(event.target.value)}
                                            />
                                        </label>
                                        <label>
                                            <span className="field-required" aria-hidden="true">
                                                *
                                            </span>
                                            已核对的 SHA256 指纹 / Verified fingerprint
                                            <input
                                                required
                                                value={fingerprint}
                                                onChange={(event) => setFingerprint(event.target.value)}
                                            />
                                        </label>
                                        <button
                                            type="button"
                                            className="vq-btn vq-btn-primary"
                                            disabled={busy || !issuer.trim() || !fingerprint.trim()}
                                            onClick={() =>
                                                void action(() =>
                                                    bridge.local({
                                                        operation: "trust",
                                                        issuer: JSON.parse(issuer),
                                                        fingerprint,
                                                    }),
                                                )
                                            }
                                        >
                                            建立信任 / Trust issuer
                                        </button>
                                    </section>
                                    <section className="panel desktop-task-panel">
                                        <h2>自检与恢复 / Diagnostics & recovery</h2>
                                        <div className="toolbar">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void action(async () =>
                                                        setDiagnostics(await bridge.local({ operation: "doctor" })),
                                                    )
                                                }
                                            >
                                                运行自检 / Run diagnostics
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void action(async () =>
                                                        setDiagnostics(await bridge.local({ operation: "recover" })),
                                                    )
                                                }
                                            >
                                                恢复中断执行 / Recover interrupted run
                                            </button>
                                        </div>
                                        <p>
                                            {"停止本机执行和在线领取后，可显式迁移旧凭据。" +
                                                "迁移会核验系统保险库和加密数据，再移除旧明文文件。"}{" "}
                                            / Stop execution and online polling before explicitly migrating legacy
                                            credentials. Migration verifies the system vault and encrypted data before
                                            removing legacy plaintext.
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void action(async () =>
                                                    setDiagnostics(
                                                        await bridge.local({
                                                            operation: "migrateCredentials",
                                                        }),
                                                    ),
                                                )
                                            }
                                        >
                                            迁移本机凭据 / Migrate local credentials
                                        </button>
                                        <p>
                                            {"初始化中断且尚无凭据时，可明确恢复空保险库。" +
                                                "已激活档案缺钥不会被替换；请先停止执行与在线领取。"}{" "}
                                            / An interrupted empty initialization can be explicitly recovered. Missing
                                            keys in active profiles are not replaced. Stop execution and online polling
                                            first.
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() =>
                                                void action(async () =>
                                                    setDiagnostics(
                                                        await bridge.local({
                                                            operation: "recoverCredentialInitialization",
                                                        }),
                                                    ),
                                                )
                                            }
                                        >
                                            恢复空保险库初始化 / Recover empty vault initialization
                                        </button>
                                        {diagnostics !== undefined && (
                                            <pre data-testid="diagnostics">{JSON.stringify(diagnostics, null, 2)}</pre>
                                        )}
                                        <RetentionPanel
                                            workspaceId={agent?.workspaceId}
                                            unavailable={
                                                !!(
                                                    installedRuntimeRequired ||
                                                    busy ||
                                                    agent?.active ||
                                                    agent?.preparing ||
                                                    agent?.online
                                                )
                                            }
                                            onCompleted={async () => {
                                                setRun("");
                                                queries.clear();
                                                await refresh();
                                            }}
                                        />
                                        <button type="button" onClick={() => void action(() => bridge.installUpdate())}>
                                            准备已验证升级或回滚 / Prepare verified update
                                        </button>
                                        <p>
                                            {"更新前请停止在线领取与执行；隔离或未知进程必须先恢复。" +
                                                "卸载默认保留本机配置、凭据与历史。"}{" "}
                                            / Stop online polling and execution before updates; recover unknown or
                                            quarantined processes first. Uninstall keeps local settings, credentials and
                                            history.
                                        </p>
                                        {state?.diagnostics && <pre>{JSON.stringify(state.diagnostics, null, 2)}</pre>}
                                        <p>
                                            VeriQ {state?.version} · Node24 Agent {agent?.node ?? "unavailable"} ·{" "}
                                            离线浏览器 / Offline browser {agent?.browser.version ?? "unknown"} ·{" "}
                                            {agent?.browser.source}
                                        </p>
                                    </section>
                                </>
                            )}
                            {installedRuntimeRequired && state?.diagnostics && (
                                <section className="panel desktop-task-panel">
                                    <h2>版本与诊断 / Versions and diagnostics</h2>
                                    <pre>{JSON.stringify(state.diagnostics, null, 2)}</pre>
                                </section>
                            )}
                            {conversationOwner &&
                                workspace &&
                                hasWorkspacePermission(workspace, "manage_workspace") && (
                                    <section className="panel desktop-task-panel" key={cloudScope}>
                                        <h2>{tx("Evidence sources")}</h2>
                                        <EvidenceConnections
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
                    )}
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

function LanguageSelect({ language }: { language: string }) {
    const save = useSavePreference();
    return (
        <select
            aria-label="语言 / Language"
            value={language}
            onChange={(event) => {
                const next = event.target.value;
                if (next === "zh" || next === "en") {
                    setAppLanguage(next);
                    save({ language: next });
                }
            }}
        >
            <option value="zh">简体中文</option>
            <option value="en">English</option>
        </select>
    );
}
