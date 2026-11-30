import { useCollectionPage } from "../../collection-page";
import { TablePagination, TableSearch } from "../../table-view";
import { TemporaryTableScope } from "../../temporary-table";
/**
 * Web 和 Electron 都使用同一工作区会话视图，当前员工的会话列表和模型状态与独立运行报告共享已有服务端授权。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { tx, useAppLocale } from "../../locale";
import icons from "../../admin-icons.svg?no-inline";
import type { Workspace } from "../../api";
import type { AiAdapter } from "../ai/adapters";
import type { FormLauncher } from "./workspace-forms";
import type { ReportAdapter } from "../reports/adapters";
import { agentErrorCode, agentWorkspaceReadDenied, observeAgentRead, type AgentSchemas } from "./adapters";
import type { CloudAgentAdapter } from "./adapters";
import { AgentError, agentOperationError } from "./feedback";
import { useOperationFeedback } from "../../operation-feedback";
import { FormDialog } from "../../components/FormDialog";
import { Field } from "../../components/Field";
import { Conversation } from "./Conversation";
import { useRequestLifetime } from "../../request-lifetime";
import { useAgentSettings } from "./ModelSettings";
import {
    useAgentWorkspaceReadAccess,
    type AgentWorkspaceRead,
    type AgentWorkspaceReadAccess,
} from "./workspace-read-access";
import type { ReportNavigation } from "./RunCard";
import "./agent.css";
import type { AgentNotificationTarget } from "../notifications/model";

/**
 * 私有会话列表沿用服务端返回的分页结构，活动与归档分别用独立缓存键保存当前搜索条件下的结果。
 */
type SessionPage = AgentSchemas["AgentSessionDTOPageEnvelope"]["data"];

/**
 * 工作区视图边界属于当前员工、空间及服务端源。未完成严格模式重放设置之前不发起依赖工作区信号的查询。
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
 * 对话入口必须提供当前真实工作区及现有在线传输。父级可额外提供工作区切换信号和仅用于草稿的计划定位。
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
 * 已挂载的工作区收到有效信号，授权读取、显式恢复和离开工作区时的所有子请求都受该信号约束。
 */
interface WorkspaceScope extends Omit<WorkspaceProps, "parentSignal"> {
    signal: AbortSignal;
}

/**
 * 选中代次保留标识和草稿，控制器主动结束本次选择，合成信号供线程与工作区共同取消在途请求。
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
 * 子视图将读取拒绝交给管理缓存和生命周期的边界，在现有工作区授权内管理列表筛选和线程选择。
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
    const [selected, setSelected] = useState<SelectedSession>();
    const [creating, setCreating] = useState(false);
    const { showFailure, showPending } = useOperationFeedback();
    const [sessionDenial, setSessionDenial] = useState<unknown>();
    const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
    const [renameTitle, setRenameTitle] = useState("");
    const [renamingBusy, setRenamingBusy] = useState(false);
    const ignoredSessions = useRef(new Set<string>());
    const retryingSessions = useRef(false);
    const creation = useRef(false);
    const activeSelection = useRef<AbortController>();
    const remainingPlan = useRef(initialPlanId);
    const cache = useQueryClient();
    const key = ["workspace", workspace.id, "agent", owner, "sessions"];
    const activeSessions = useCollectionPage({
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
    const archivedSessions = useCollectionPage({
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
            { archived: false, params: activeSessions.params, queryKey: [...key, false, activeSessions.params] },
            { archived: true, params: archivedSessions.params, queryKey: [...key, true, archivedSessions.params] },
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

    async function archiveSession(sessionId: string) {
        if (signal.aborted) return;
        try {
            await adapter.archive(sessionId, signal);
            signal.throwIfAborted();
            if (selected?.id === sessionId) choose();
            void cache.invalidateQueries({ queryKey: key });
        } catch (failure) {
            if (!signal.aborted) showFailure(agentOperationError(failure));
        }
    }

    const conversation = selected ? (
        <Conversation
            key={selected.id}
            workspace={workspace}
            owner={owner}
            ownerName={ownerName}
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
                    <DropdownMenu.Content className="vq-dropdown" align="end" sideOffset={4} collisionPadding={8}>
                        <DropdownMenu.Item
                            className="vq-dropdown-item"
                            onSelect={() => openRename(item.id, item.title)}
                        >
                            {tx("Rename conversation")}
                        </DropdownMenu.Item>
                        {canArchive && (
                            <DropdownMenu.Item
                                className="vq-dropdown-item"
                                onSelect={() => void archiveSession(item.id)}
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

                        <section className="vq-agent-session-group">
                            <h4>{tx("Active")}</h4>
                            {activeSessions.isPending && <p role="status">{tx("Loading VeriQ…")}</p>}
                            {!activeSessions.isPending && activeRows.length === 0 && (
                                <p>{tx("No conversations in this list.")}</p>
                            )}
                            <ul>{activeRows.map((item) => sessionRow(item, true))}</ul>
                            <TablePagination
                                view={activeSessions.view}
                                label={tx("Active")}
                                busy={activeSessions.isFetching}
                            />
                        </section>

                        <section className="vq-agent-session-group">
                            <h4>{tx("Archived")}</h4>
                            {archivedSessions.isPending && <p role="status">{tx("Loading VeriQ…")}</p>}
                            {!archivedSessions.isPending && archivedRows.length === 0 && (
                                <p>{tx("No conversations in this list.")}</p>
                            )}
                            <ul>{archivedRows.map((item) => sessionRow(item, false))}</ul>
                            <TablePagination
                                view={archivedSessions.view}
                                label={tx("Archived")}
                                busy={archivedSessions.isFetching}
                            />
                        </section>
                    </aside>
                    {conversation}
                </div>
            ) : (
                <>
                    <div className="vq-agent-session-picker">
                        <DropdownMenu.Root>
                            <DropdownMenu.Trigger className="vq-filter-button vq-agent-session-trigger">
                                <span className="vq-agent-session-label">
                                    {selectedTitle || tx("Choose a conversation")}
                                </span>
                                <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none">
                                    <path
                                        d="m3 4.5 3 3 3-3"
                                        stroke="currentColor"
                                        strokeWidth="1.5"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    />
                                </svg>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Portal>
                                <DropdownMenu.Content
                                    className="vq-dropdown"
                                    align="start"
                                    sideOffset={4}
                                    collisionPadding={8}
                                >
                                    <TableSearch
                                        label={tx("Search conversations")}
                                        value={search}
                                        onChange={setSearch}
                                        maxLength={254}
                                    />
                                    <DropdownMenu.RadioGroup
                                        value={selected?.id ?? ""}
                                        onValueChange={(value) => choose(value || undefined)}
                                    >
                                        {activeRows.map((item) => (
                                            <DropdownMenu.RadioItem
                                                key={item.id}
                                                value={item.id}
                                                className="vq-dropdown-item"
                                            >
                                                {item.title}
                                                <DropdownMenu.ItemIndicator className="vq-dropdown-check">
                                                    <svg
                                                        aria-hidden="true"
                                                        width="14"
                                                        height="14"
                                                        viewBox="0 0 14 14"
                                                        fill="none"
                                                    >
                                                        <path
                                                            d="m3 7.5 2.5 2.5L11 4.5"
                                                            stroke="currentColor"
                                                            strokeWidth="1.5"
                                                            strokeLinecap="round"
                                                            strokeLinejoin="round"
                                                        />
                                                    </svg>
                                                </DropdownMenu.ItemIndicator>
                                            </DropdownMenu.RadioItem>
                                        ))}
                                    </DropdownMenu.RadioGroup>
                                    <TablePagination
                                        view={activeSessions.view}
                                        label={tx("Active")}
                                        busy={activeSessions.isFetching}
                                    />
                                </DropdownMenu.Content>
                            </DropdownMenu.Portal>
                        </DropdownMenu.Root>
                        {selected && renameButton(selected.id, selectedTitle)}
                        {configured && !workspace.archived && (
                            <button
                                type="button"
                                className="vq-agent-new"
                                aria-label={tx("New conversation")}
                                disabled={creating}
                                onClick={() => void createNew()}
                            >
                                +
                            </button>
                        )}
                    </div>
                    {conversation}
                </>
            )}
            <FormDialog
                open={!!renaming}
                onOpenChange={(open) => {
                    if (!open) setRenaming(null);
                }}
                title={tx("Rename conversation")}
                busy={renamingBusy}
            >
                <form
                    className="vq-workspace-form"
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
