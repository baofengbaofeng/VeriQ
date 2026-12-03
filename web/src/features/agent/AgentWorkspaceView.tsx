import { useSessionPages } from "./sessions/useSessionPages";
import { AgentCombobox } from "./sessions/AgentCombobox";
import { TemporaryTableScope } from "../temporary-tables/temporary-table";
/**
 * * Web 和 Electron 都使用同一工作区会话视图，当前员工的会话列表和模型状态与独立运行报告共享已有服务端授权。
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import type { Workspace } from "../workspaces/adapters";
import type { AiAdapter } from "../ai/adapters";
import type { FormLauncher } from "./forms/workspace-forms";
import type { ReportAdapter } from "../reports/adapters";
import { agentErrorCode, agentWorkspaceReadDenied, observeAgentRead, type AgentSchemas } from "./adapters";
import type { CloudAgentAdapter } from "./adapters";
import { AgentError, agentOperationError } from "./feedback";
import { useOperationFeedback } from "../../components/operation-feedback";
import { FormDialog } from "../../components/FormDialog";
import { Field } from "../../components/Field";
import { Conversation } from "./conversation/Conversation";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { useAgentSettings } from "./ModelSettings";
import {
    useAgentWorkspaceReadAccess,
    type AgentWorkspaceRead,
    type AgentWorkspaceReadAccess,
} from "./sessions/workspace-read-access";
import type { ReportNavigation } from "./attachments/RunCard";
import "./agent.css";
import type { AgentNotificationTarget } from "../notifications/model";

/**
 * * 私有会话列表沿用服务端返回的分页结构，活动与归档分别用独立缓存键保存当前搜索条件下的结果。
 */
type SessionPage = AgentSchemas["AgentSessionDTOPageEnvelope"]["data"];

/**
 * * 工作区视图边界属于当前员工、空间及服务端源。未完成严格模式重放设置之前不发起依赖工作区信号的查询。
 */
export function AgentWorkspaceView(props: WorkspaceProps) {
    useAppLocale();
    return (
        <TemporaryTableScope workspaceId={props.workspace.id}>
            <WorkspaceMount {...props} key={JSON.stringify([props.owner, props.workspace.id])} />
        </TemporaryTableScope>
    );
}

function WorkspaceMount({ parentSignal, ...props }: WorkspaceProps) {
    const signal = useRequestLifetime(parentSignal)?.signal;
    const { access, read } = useAgentWorkspaceReadAccess(props.workspace.id, props.owner, parentSignal);
    return signal ? (
        <WorkspaceReadBoundary {...props} signal={signal} access={access} read={read} />
    ) : (
        <p role="status">{tx("Loading VeriQ…")}</p>
    );
}

/**
 * * 对话入口必须提供当前真实工作区及现有在线传输。父级可额外提供工作区切换信号和仅用于草稿的计划定位。
 */
interface WorkspaceProps {
    workspace: Workspace;
    owner: string;
    adapter: CloudAgentAdapter;
    providers: Pick<AiAdapter, "providers" | "provider">;
    reports: Pick<ReportAdapter, "header" | "subscribeHeader">;
    parentSignal?: AbortSignal;
    navigate: ReportNavigation;
    formLauncher?: FormLauncher;
    initialPlanId?: string;
    wide?: boolean;
    ownerName?: string;
    target?: AgentNotificationTarget;
    onReplyVisible?: (target: AgentNotificationTarget, signal: AbortSignal) => Promise<void>;
}

/**
 * * 已挂载的工作区收到有效信号，授权读取、显式恢复和离开工作区时的所有子请求都受该信号约束。
 */
interface WorkspaceScope extends Omit<WorkspaceProps, "parentSignal"> {
    signal: AbortSignal;
}

/**
 * * 选中代次保留标识和草稿，控制器主动结束本次选择，合成信号供线程与工作区共同取消在途请求。
 */
interface SelectedSession {
    id: string;
    initialMessage: string;
    focusTurnId?: string;
    controller: AbortController;
    signal: AbortSignal;
}

// 工作区级拒绝收拢当前对话视图及其全部子请求，除非显式重试取得新列表，否则不创建新的有效代次。
function WorkspaceReadBoundary({
    signal: parent,
    access,
    read,
    ...props
}: WorkspaceScope & { access: AgentWorkspaceReadAccess; read: AgentWorkspaceRead }) {
    const { adapter } = props;
    const signal = useMemo(
        () => (read.status === "allowed" ? AbortSignal.any([parent, read.controller.signal]) : parent),
        [parent, read],
    );
    const [retryError, setRetryError] = useState<{ read: AgentWorkspaceRead; error: unknown }>();
    const [retrying, setRetrying] = useState(false);
    const recovery = useRef(false);

    const onWorkspaceReadDenied = useCallback(
        (failure: unknown) => {
            if (!signal.aborted) access.deny(read, failure);
        },
        [access, read, signal],
    );

    async function retry() {
        if (read.status !== "denied" || access.getState() !== read || recovery.current || parent.aborted) return;
        recovery.current = true;
        setRetrying(true);
        setRetryError(undefined);
        const controller = new AbortController();
        const attempt = AbortSignal.any([parent, controller.signal]);
        const unsubscribe = access.subscribe(() => {
            if (access.getState() !== read) controller.abort();
        });
        try {
            await adapter.sessions(false, undefined, attempt);
            attempt.throwIfAborted();
            access.restore(read);
        } catch (failure) {
            if (!attempt.aborted && access.getState() === read) {
                setRetryError({ read, error: failure });
            }
        } finally {
            unsubscribe();
            recovery.current = false;
            if (!parent.aborted) {
                setRetrying(false);
            }
        }
    }

    if (read.status === "denied") {
        return (
            <div className="vq-agent">
                <AgentError
                    error={retryError?.read === read ? retryError.error : read.error}
                    retry={retrying ? undefined : () => void retry()}
                />
                {retrying && <p role="status">{tx("Loading VeriQ…")}</p>}
            </div>
        );
    }
    return <WorkspaceConversation {...props} signal={signal} onWorkspaceReadDenied={onWorkspaceReadDenied} />;
}

/**
 * * 子视图将读取拒绝交给管理缓存和生命周期的边界，在现有工作区授权内管理列表筛选和线程选择。
 */
interface WorkspaceConversationProps extends WorkspaceScope {
    onWorkspaceReadDenied: (error: unknown) => void;
}

// 私有会话拒绝只移除这一行，刷新和增量分页仍保留同一工作区内其他已经取得授权的会话。
function withoutDeniedSessions(page: SessionPage, denied: ReadonlySet<string>): SessionPage {
    if (denied.size === 0) {
        return page;
    }
    return { ...page, items: page.items.filter((session) => !denied.has(session.id)) };
}

/**
 * 侧栏只在还有服务端分页或已加载多批时显示加载按钮，让会话列表可以追加和收起批次。
 */
function SessionLoadControls({ directory, label }: { directory: ReturnType<typeof useSessionPages>; label: string }) {
    const less = directory.params.page > 1;
    const more = directory.params.page < (directory.data?.totalPages ?? 0);
    if (!less && !more) return null;
    return (
        <fieldset className="vq-workspace-combobox-actions" aria-label={label}>
            {less && (
                <button
                    type="button"
                    disabled={directory.isFetching}
                    onClick={() => directory.view.setPage(directory.params.page - 1)}
                >
                    {tx("Load less")}
                </button>
            )}
            {more && (
                <button
                    type="button"
                    disabled={directory.isFetching || !!directory.error}
                    onClick={() => directory.view.setPage(directory.params.page + 1)}
                >
                    {tx("Load more")}
                </button>
            )}
        </fieldset>
    );
}

// 会话列表在一周内依次按分钟、小时和天数显示经过的时间，满一周后改用浏览器本地格式显示日期。
function formatRelativeTime(iso: string): string {
    const minutes = Math.floor((Date.now() - new Date(iso).getTime()) / 60000);
    if (minutes < 1) return tx("Now");
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}d`;
    return new Date(iso).toLocaleDateString();
}

// 工作区列表、模型设置及当前会话共用这一代有效信号，选中会话变化仍由线程自己的挂载边界取消旧请求。
function WorkspaceConversation({
    workspace,
    owner,
    adapter,
    reports,
    signal,
    navigate,
    formLauncher,
    initialPlanId,
    onWorkspaceReadDenied,
    wide = false,
    ownerName = "",
    target,
    onReplyVisible,
}: WorkspaceConversationProps) {
    const [search, setSearch] = useState("");
    const [sessionSearch, setSessionSearch] = useState("");
    const sessionPickerId = useId();
    useEffect(() => {
        if (wide || search === sessionSearch.trim()) return;
        const timer = setTimeout(() => setSearch(sessionSearch.trim()), 250);
        return () => clearTimeout(timer);
    }, [wide, search, sessionSearch]);
    const [selected, setSelected] = useState<SelectedSession>();
    const [conversationActions, setConversationActions] = useState<HTMLDivElement | null>(null);
    const [creating, setCreating] = useState(false);
    const { showFailure, showPending } = useOperationFeedback();
    const [sessionDenial, setSessionDenial] = useState<unknown>();
    const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
    const [renameTitle, setRenameTitle] = useState("");
    const [renamingBusy, setRenamingBusy] = useState(false);
    const [archiveTarget, setArchiveTarget] = useState<{ id: string; title: string }>();
    const [archivingBusy, setArchivingBusy] = useState(false);
    const archival = useRef(false);
    const ignoredSessions = useRef(new Set<string>());
    const retryingSessions = useRef(false);
    const creation = useRef(false);
    const activeSelection = useRef<AbortController>();
    const remainingPlan = useRef(initialPlanId);
    const cache = useQueryClient();
    const key = ["workspace", workspace.id, "agent", owner, "sessions"];
    const activeSessions = useSessionPages({
        queryKey: [...key, false],
        queryFn: async ({ pageParam, signal: request }) => {
            const active = AbortSignal.any([signal, request]);
            const page = await observeAgentRead(
                adapter.sessions(false, pageParam, active),
                active,
                onWorkspaceReadDenied,
            );
            return withoutDeniedSessions(page, ignoredSessions.current);
        },
        search,
    });
    const archivedSessions = useSessionPages({
        queryKey: [...key, true],
        queryFn: async ({ pageParam, signal: request }) => {
            const active = AbortSignal.any([signal, request]);
            const page = await observeAgentRead(
                adapter.sessions(true, pageParam, active),
                active,
                onWorkspaceReadDenied,
            );
            return withoutDeniedSessions(page, ignoredSessions.current);
        },
        search,
    });
    const activeRows = activeSessions.data?.items ?? [];
    const archivedRows = archivedSessions.data?.items ?? [];
    const { settings } = useAgentSettings(workspace, owner, adapter, signal, onWorkspaceReadDenied);
    const configured = settings.data?.providerStatus !== "UNCONFIGURED";

    const choose = useCallback(
        (id?: string, initialMessage = "", focusTurnId?: string) => {
            activeSelection.current?.abort();
            if (!id) {
                activeSelection.current = undefined;
                setSelected(undefined);
                return;
            }
            const controller = new AbortController();
            activeSelection.current = controller;
            setSelected({
                id,
                initialMessage,
                focusTurnId,
                controller,
                signal: AbortSignal.any([signal, controller.signal]),
            });
        },
        [signal],
    );

    // 通知携带的会话独立于侧栏分页，线程沿用本人的授权详情接口和选择代次，避免为定位而遍历无关会话。
    useEffect(() => {
        if (target?.workspaceId === workspace.id) choose(target.sessionId, "", target.turnId);
    }, [choose, target, workspace.id]);

    // 线程级拒绝立即停止该选中代次的读写和报告，留存其他会话的查询数据与仍获授权的共享报告。
    function onConversationReadDenied(selection: SelectedSession, failure: unknown) {
        if (signal.aborted || selection.controller.signal.aborted) {
            return;
        }
        if (agentErrorCode(failure) !== "AGENT_SESSION_NOT_FOUND") {
            onWorkspaceReadDenied(failure);
            return;
        }
        choose();
        ignoredSessions.current.add(selection.id);
        cache.removeQueries({ queryKey: ["workspace", workspace.id, "agent", owner, "session", selection.id] });
        // 先结束在途列表分页，再清理旧行，避免观察者离开时恢复查询开始前仍含私有标题的缓存快照。
        void cache.cancelQueries({ queryKey: key });
        cache.setQueriesData<SessionPage>(
            { queryKey: key },
            (page) => page && withoutDeniedSessions(page, ignoredSessions.current),
        );
        if (!activeSessions.data) void activeSessions.refetch();
        if (!archivedSessions.data) void archivedSessions.refetch();
        setSessionDenial(failure);
    }

    // 恢复只读取点击时的两组条件；期间切换到新搜索或页码时，其独立读取不会被取消或覆盖。
    async function retrySessions() {
        if (retryingSessions.current || signal.aborted) {
            return;
        }
        retryingSessions.current = true;
        const recovering = new Set(ignoredSessions.current);
        const lists = [
            ...activeSessions.loadedParams.map((params) => ({
                archived: false,
                params,
                queryKey: [...key, false, params],
            })),
            ...archivedSessions.loadedParams.map((params) => ({
                archived: true,
                params,
                queryKey: [...key, true, params],
            })),
        ];
        try {
            await Promise.all(lists.map(({ queryKey }) => cache.cancelQueries({ queryKey, exact: true })));
            signal.throwIfAborted();
            const reads = await Promise.all(
                lists.map(async ({ archived, params, queryKey }) => {
                    const state = cache.getQueryState(queryKey);
                    const page = await observeAgentRead(
                        adapter.sessions(archived, params, signal),
                        signal,
                        onWorkspaceReadDenied,
                    );
                    return { queryKey, state, page };
                }),
            );
            signal.throwIfAborted();
            for (const id of recovering) {
                ignoredSessions.current.delete(id);
            }
            for (const { queryKey, state, page } of reads) {
                // TanStack 每次读取变更都会替换状态；已重取同一页或正在读取的新结果拥有写入权。
                if (state?.fetchStatus === "idle" && cache.getQueryState(queryKey) === state) {
                    cache.setQueryData(queryKey, withoutDeniedSessions(page, ignoredSessions.current));
                }
            }
            if (ignoredSessions.current.size === 0) {
                setSessionDenial(undefined);
            }
        } catch (failure) {
            if (!signal.aborted) {
                setSessionDenial(failure);
            }
        } finally {
            retryingSessions.current = false;
        }
    }

    // 新会话不再要求用户填标题，由服务端生成默认名称；计划页传入的标识只用于本工作区第一个新会话的可编辑草稿。
    async function createNew() {
        if (!configured || creation.current || workspace.archived || signal.aborted) return;
        creation.current = true;
        setCreating(true);
        try {
            const session = await adapter.createSession({}, signal);
            // 首次查询尚未写入列表缓存时，失效操作会复用在途请求，因此先取消创建之前启动的活动会话查询。
            // 重新读取提交后的目录时，侧栏可以显示刚打开的会话。
            await cache.cancelQueries({ queryKey: [...key, false] });
            signal.throwIfAborted();
            const planId = remainingPlan.current;
            remainingPlan.current = undefined;
            choose(session.id, planId ? tx("Discuss changes to execution plan {{planId}}.", { planId }) : "");
            void cache.invalidateQueries({ queryKey: key });
        } catch (failure) {
            if (!signal.aborted) {
                if (agentErrorCode(failure) === "AUTHENTICATION_REQUIRED") {
                    onWorkspaceReadDenied(failure);
                } else {
                    showFailure(agentOperationError(failure));
                    if (agentWorkspaceReadDenied(failure)) {
                        void activeSessions.refetch();
                        void archivedSessions.refetch();
                    }
                }
            }
        } finally {
            creation.current = false;
            if (!signal.aborted) setCreating(false);
        }
    }

    function openRename(id: string, title: string) {
        setRenaming({ id, title });
        setRenameTitle(title);
    }

    async function rename() {
        if (!renaming || renamingBusy || signal.aborted) return;
        const next = renameTitle.trim();
        if (!next) return;
        const trigger = document.activeElement;
        if (!(trigger instanceof HTMLElement)) return;
        const feedback = showPending(tx("Working…"), { trigger, onClose: () => {}, dismissible: false });
        const dismiss = () => feedback.dismiss();
        signal.addEventListener("abort", dismiss, { once: true });
        setRenamingBusy(true);
        try {
            await adapter.renameSession(renaming.id, { title: next }, signal);
            signal.throwIfAborted();
            await cache.invalidateQueries({ queryKey: key });
            feedback.complete("success", tx("Conversation renamed."), undefined, () => setRenaming(null));
        } catch (failure) {
            if (!signal.aborted) feedback.complete("failure", agentOperationError(failure));
        } finally {
            signal.removeEventListener("abort", dismiss);
            if (!signal.aborted) setRenamingBusy(false);
        }
    }

    async function archiveSession() {
        if (!archiveTarget || archival.current || signal.aborted) return;
        const sessionId = archiveTarget.id;
        archival.current = true;
        setArchivingBusy(true);
        try {
            await adapter.archive(sessionId, signal);
            signal.throwIfAborted();
            if (selected?.id === sessionId) choose();
            setArchiveTarget(undefined);
            void cache.invalidateQueries({ queryKey: key });
        } catch (failure) {
            if (!signal.aborted) showFailure(agentOperationError(failure));
        } finally {
            archival.current = false;
            if (!signal.aborted) setArchivingBusy(false);
        }
    }

    const conversation = selected ? (
        <Conversation
            key={selected.id}
            workspace={workspace}
            owner={owner}
            ownerName={ownerName}
            actionsHost={wide ? undefined : conversationActions}
            modelConfigured={configured}
            supportsImages={settings.data?.supportsImages === true}
            sessionId={selected.id}
            initialMessage={selected.initialMessage}
            focusTurnId={selected.focusTurnId}
            onReplyVisible={onReplyVisible}
            adapter={adapter}
            reports={reports}
            parentSignal={selected.signal}
            navigate={navigate}
            formLauncher={formLauncher}
            onReadDenied={(failure) => onConversationReadDenied(selected, failure)}
            onWorkspaceReadDenied={onWorkspaceReadDenied}
            onArchived={() => {
                choose();
                void cache.invalidateQueries({ queryKey: key });
            }}
        />
    ) : (
        <p className="vq-agent-empty">{tx("Choose or create a conversation.")}</p>
    );

    const renameButton = (id: string, title: string) => (
        <button
            type="button"
            className="vq-agent-rename"
            aria-label={tx("Rename conversation")}
            onClick={() => openRename(id, title)}
        >
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24">
                <use href={`${icons}#edit`} />
            </svg>
        </button>
    );

    const sessionRow = (item: AgentSchemas["AgentSessionDTO"], canArchive: boolean) => (
        <li
            key={item.id}
            className="vq-agent-session-row"
            data-selected={selected?.id === item.id ? "true" : undefined}
        >
            <button
                type="button"
                className="vq-agent-session"
                aria-pressed={selected?.id === item.id}
                onClick={() => {
                    if (selected?.id !== item.id) choose(item.id);
                }}
            >
                <span className="vq-agent-session-title">{item.title}</span>
                <span className="vq-agent-session-time">{formatRelativeTime(item.createdAt)}</span>
            </button>
            <DropdownMenu.Root>
                <DropdownMenu.Trigger className="vq-agent-session-menu" aria-label={tx("More options")}>
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                        <use href={`${icons}#horizontal-dots`} />
                    </svg>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                    <DropdownMenu.Content
                        className="vq-dropdown vq-agent-session-dropdown"
                        align="end"
                        sideOffset={4}
                        collisionPadding={8}
                    >
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            onSelect={() => openRename(item.id, item.title)}
                        >
                            {tx("Rename conversation")}
                        </DropdownMenu.Item>
                        {canArchive && (
                            <DropdownMenu.Item
                                className="vq-dropdown-item"
                                onSelect={() => setArchiveTarget({ id: item.id, title: item.title })}
                            >
                                {tx("Archive conversation")}
                            </DropdownMenu.Item>
                        )}
                    </DropdownMenu.Content>
                </DropdownMenu.Portal>
            </DropdownMenu.Root>
        </li>
    );

    const listedSession =
        selected &&
        (activeRows.find((item) => item.id === selected.id) ?? archivedRows.find((item) => item.id === selected.id));
    const selectedSession = useQuery({
        queryKey: ["workspace", workspace.id, "agent", owner, "session", selected?.id],
        enabled: !!selected && !listedSession,
        queryFn: ({ signal: request }) => adapter.session(selected!.id, AbortSignal.any([selected!.signal, request])),
    });
    const selectedTitle = listedSession?.title ?? selectedSession.data?.title ?? "";

    return (
        <div className="vq-agent">
            {!configured && <p className="vq-agent-empty">{tx("No model configured yet")}</p>}
            {wide ? (
                <div className="vq-agent-columns">
                    <aside className="vq-agent-sessions" aria-label={tx("Conversations")}>
                        {configured && !workspace.archived && (
                            <button
                                type="button"
                                className="vq-agent-new-chat"
                                disabled={creating}
                                onClick={() => void createNew()}
                            >
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                    <path
                                        d="M12 5v14M5 12h14"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                    />
                                </svg>
                                {tx("New conversation")}
                            </button>
                        )}
                        <div className="vq-agent-search">
                            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none">
                                <circle cx="7" cy="7" r="4.5" stroke="currentColor" strokeWidth="1.5" />
                                <path
                                    d="m10.5 10.5 3 3"
                                    stroke="currentColor"
                                    strokeWidth="1.5"
                                    strokeLinecap="round"
                                />
                            </svg>
                            <input
                                type="search"
                                placeholder={tx("Search conversations")}
                                value={search}
                                maxLength={254}
                                onChange={(event) => setSearch(event.target.value)}
                            />
                        </div>
                        <AgentError
                            error={activeSessions.error ?? archivedSessions.error}
                            retry={() => void retrySessions()}
                        />
                        <AgentError error={sessionDenial} retry={() => void retrySessions()} />

                        <section className="vq-agent-session-group" aria-label={tx("Active")}>
                            <h4>{tx("Active")}</h4>
                            {activeSessions.isPending && (
                                <p className="vq-agent-centered" role="status">
                                    {tx("Loading VeriQ…")}
                                </p>
                            )}
                            {!activeSessions.isPending && activeRows.length === 0 && (
                                <p className="vq-agent-centered">{tx("No conversations in this list.")}</p>
                            )}
                            <ul>{activeRows.map((item) => sessionRow(item, true))}</ul>
                            <SessionLoadControls directory={activeSessions} label={tx("Active")} />
                        </section>

                        <section className="vq-agent-session-group" aria-label={tx("Archived")}>
                            <h4>{tx("Archived")}</h4>
                            {archivedSessions.isPending && (
                                <p className="vq-agent-centered" role="status">
                                    {tx("Loading VeriQ…")}
                                </p>
                            )}
                            {!archivedSessions.isPending && archivedRows.length === 0 && (
                                <p className="vq-agent-centered">{tx("No conversations in this list.")}</p>
                            )}
                            <ul>{archivedRows.map((item) => sessionRow(item, false))}</ul>
                            <SessionLoadControls directory={archivedSessions} label={tx("Archived")} />
                        </section>
                    </aside>
                    {conversation}
                </div>
            ) : (
                <>
                    <div className="vq-agent-session-picker">
                        <AgentCombobox
                            id={sessionPickerId}
                            value={selected?.id ?? ""}
                            label={selectedTitle || tx("Choose a conversation")}
                            options={
                                search !== sessionSearch.trim()
                                    ? []
                                    : activeRows.map((item) => ({ id: item.id, label: item.title }))
                            }
                            search={sessionSearch}
                            onSearch={setSessionSearch}
                            onReset={() => {
                                setSessionSearch("");
                                setSearch("");
                                activeSessions.view.setPage(1);
                            }}
                            onChange={(value) => choose(value || undefined)}
                            more={activeSessions.params.page < (activeSessions.data?.totalPages ?? 0)}
                            less={activeSessions.params.page > 1}
                            onMore={() => activeSessions.view.setPage(activeSessions.params.page + 1)}
                            onLess={() => activeSessions.view.setPage(activeSessions.params.page - 1)}
                            busy={search !== sessionSearch.trim() || activeSessions.isFetching}
                            error={activeSessions.error ?? sessionDenial}
                            retry={() => void retrySessions()}
                            placeholder={tx("Search conversations")}
                            toggleLabel={tx("Choose a conversation")}
                            loadingLabel={tx("Loading VeriQ…")}
                        />
                        {selected && renameButton(selected.id, selectedTitle)}
                        {configured && !workspace.archived && (
                            <button
                                type="button"
                                className="vq-workspace-icon"
                                aria-label={tx("New conversation")}
                                title={tx("New conversation")}
                                disabled={creating}
                                onClick={() => void createNew()}
                            >
                                <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
                                    <path
                                        d="M10 4v12M4 10h12"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                    />
                                </svg>
                            </button>
                        )}
                        <div className="vq-agent-conversation-actions" ref={setConversationActions} />
                    </div>
                    {conversation}
                </>
            )}
            <FormDialog
                open={!!archiveTarget}
                onOpenChange={(open) => {
                    if (!open) setArchiveTarget(undefined);
                }}
                title={tx("Archive conversation")}
                description={tx("Archive conversation hint")}
                busy={archivingBusy}
            >
                <p>{archiveTarget?.title}</p>
                <div className="vq-workspace-form-actions">
                    <button
                        type="button"
                        className="vq-btn-secondary"
                        disabled={archivingBusy}
                        onClick={() => setArchiveTarget(undefined)}
                    >
                        {tx("Cancel")}
                    </button>
                    <button
                        type="button"
                        className="vq-btn-danger"
                        disabled={archivingBusy}
                        onClick={() => void archiveSession()}
                    >
                        {tx("Archive conversation")}
                    </button>
                </div>
            </FormDialog>
            <FormDialog
                open={!!renaming}
                onOpenChange={(open) => {
                    if (!open) setRenaming(null);
                }}
                title={tx("Rename conversation")}
                busy={renamingBusy}
            >
                <form
                    className="vq-agent-rename-form"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void rename();
                    }}
                >
                    <Field label={tx("Conversation title")} required>
                        <input
                            required
                            disabled={renamingBusy}
                            value={renameTitle}
                            maxLength={160}
                            onChange={(event) => setRenameTitle(event.target.value)}
                        />
                    </Field>
                    <div className="vq-workspace-form-actions">
                        <button
                            type="button"
                            className="vq-btn-secondary"
                            disabled={renamingBusy}
                            onClick={() => setRenaming(null)}
                        >
                            {tx("Cancel")}
                        </button>
                        <button type="submit" className="vq-btn-primary" disabled={renamingBusy || !renameTitle.trim()}>
                            {tx("Save")}
                        </button>
                    </div>
                </form>
            </FormDialog>
        </div>
    );
}
