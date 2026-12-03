import { useSessionPages } from "./sessions/useSessionPages";
import { AgentCombobox } from "./sessions/AgentCombobox";
import { TemporaryTableScope } from "../temporary-tables/temporary-table";
/**
 * * Web and Electron both use the same workspace conversation view; the current employee's session list and model
 * status share existing server authorization with standalone run reports.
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
 * * The private session list reuses the server's pagination structure; active and archived use separate cache keys for
 * results under the current search conditions.
 */
type SessionPage = AgentSchemas["AgentSessionDTOPageEnvelope"]["data"];

/**
 * * The workspace view boundary belongs to the current employee, space, and server source. Queries depending on the
 * workspace signal are not started before the strict-mode replay setup completes.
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
 * * The conversation entry must provide the current real workspace and existing online transport. The parent may
 * additionally provide a workspace-switch signal and a plan locator used only for drafts.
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
 * * The mounted workspace receives a valid signal; authorized reads, explicit restores, and all child requests when
 * leaving the workspace are bound by that signal.
 */
interface WorkspaceScope extends Omit<WorkspaceProps, "parentSignal"> {
    signal: AbortSignal;
}

/**
 * * The selected generation keeps its ID and draft; the controller actively ends this selection, and the combined
 * signal lets the thread and workspace jointly cancel in-flight requests.
 */
interface SelectedSession {
    id: string;
    initialMessage: string;
    focusTurnId?: string;
    controller: AbortController;
    signal: AbortSignal;
}

// A workspace-level denial folds up the current conversation view and all its child requests; no new valid
// generation is created unless an explicit retry obtains a new list.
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
 * * The child view hands read denials to the boundary that manages the cache and lifetime, and manages list filtering
 * and thread selection within the existing workspace authorization.
 */
interface WorkspaceConversationProps extends WorkspaceScope {
    onWorkspaceReadDenied: (error: unknown) => void;
}

// A private-session denial removes only that row; refresh and incremental pagination still keep other authorized
// sessions in the same workspace.
function withoutDeniedSessions(page: SessionPage, denied: ReadonlySet<string>): SessionPage {
    if (denied.size === 0) {
        return page;
    }
    return { ...page, items: page.items.filter((session) => !denied.has(session.id)) };
}

/**
 * The sidebar shows load buttons only when server pagination remains or multiple batches are already loaded,
 * letting the session list append and collapse batches.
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

// Within one week, the session list shows elapsed time in minutes, hours, and days; after a full week it switches to
// the browser-local date format.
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

// The workspace list, model settings, and current session share this valid generation's signal; a selected-session
// change is still handled by the thread's own mount boundary to cancel old requests.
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

    // The session carried by a notification is independent of sidebar pagination; the thread uses the employee's
    // authorized detail API and selection generation, avoiding traversal of unrelated sessions for location.
    useEffect(() => {
        if (target?.workspaceId === workspace.id) choose(target.sessionId, "", target.turnId);
    }, [choose, target, workspace.id]);

    // A thread-level denial immediately stops reads, writes, and reports for that selected generation while retaining
    // other sessions' query data and still-authorized shared reports.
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
        // End in-flight list pagination before clearing old rows, preventing an observer leaving from restoring a
        // cached snapshot that still contains private titles from before the query started.
        void cache.cancelQueries({ queryKey: key });
        cache.setQueriesData<SessionPage>(
            { queryKey: key },
            (page) => page && withoutDeniedSessions(page, ignoredSessions.current),
        );
        if (!activeSessions.data) void activeSessions.refetch();
        if (!archivedSessions.data) void archivedSessions.refetch();
        setSessionDenial(failure);
    }

    // Restore reads only the two condition sets captured at click time; if the user switches to a new search or page
    // meanwhile, those independent reads are not cancelled or overwritten.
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
                // TanStack replaces state on every read change; a refetched same page or a new result being read
                // owns write access.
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

    // New sessions no longer require a user-entered title; the server generates a default name. The plan-page ID is
    // used only for the first new session's editable draft in this workspace.
    async function createNew() {
        if (!configured || creation.current || workspace.archived || signal.aborted) return;
        creation.current = true;
        setCreating(true);
        try {
            const session = await adapter.createSession({}, signal);
            // While the first query has not yet written to the list cache, invalidation would reuse the in-flight
            // request, so cancel the active-session query started before creation.
            // When re-reading the post-submission directory, the sidebar can show the just-opened session.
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
