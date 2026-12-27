import { requirePresent } from "@veriq/contracts/required";
import { Tooltip } from "../../components/Tooltip";
import { Button, IconButton } from "../../components/Button";
import { Spinner } from "../../components/Spinner";
import { DialogActions } from "@veriq/ui";
import { useSessionPages } from "./sessions/useSessionPages";
import { AgentCombobox } from "./sessions/AgentCombobox";
import { TemporaryTableScope } from "../temporary-tables/temporary-table";
/**
 * Web and desktop share the workspace conversation view. The current employee's session list and model
 * status share existing server authorization with standalone run reports.
 */
import {
    type MutableRefObject,
    useCallback,
    useContext,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { Conversation, type ConversationDraft } from "./conversation/Conversation";
import { AgentConversationPresentation } from "./conversation/presentation";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { useAgentSettings } from "./ModelSettings";
import type { AgentContext, AgentContextSummary } from "./domain-shortcut";
import type { AgentDraftAttachment } from "./draft-attachment";
import {
    useAgentWorkspaceReadAccess,
    type AgentWorkspaceRead,
    type AgentWorkspaceReadAccess,
} from "./sessions/workspace-read-access";
import type { ReportNavigation } from "./attachments/RunCard";
import "./agent.css";
import type { AgentNotificationTarget } from "../notifications/model";
import { createPortal } from "react-dom";
import { AgentRail } from "./sessions/AgentRail";
import { AgentSessionHistory } from "./sessions/AgentSessionHistory";

/**
 * * The private session list reuses the server's pagination structure; active and archived use separate cache keys for
 * results under the current search conditions.
 */
type SessionPage = AgentSchemas["AgentSessionDTOPageEnvelope"]["data"];

export interface AgentPanelResume {
    sessionId?: string;
    drafts: Map<string, AgentSessionDraft>;
}

interface AgentSessionDraft {
    draft?: ConversationDraft;
    shortcutSession?: boolean;
}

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
        <Spinner label={tx("Loading VeriQ…")} />
    );
}

/**
 * * The conversation entry must provide the current real workspace and existing online transport. The parent may
 * additionally provide a workspace-switch signal and a plan locator used only for drafts.
 */
interface WorkspaceProps {
    onConfigure?: () => void;
    workspace: Workspace;
    owner: string;
    adapter: CloudAgentAdapter;
    providers: Pick<AiAdapter, "providers" | "provider">;
    reports: Pick<ReportAdapter, "header" | "subscribeHeader">;
    parentSignal?: AbortSignal;
    navigate: ReportNavigation;
    formLauncher?: FormLauncher;
    context?: AgentContext;
    contextSummary?: AgentContextSummary;
    contextMessage?: string;
    shortcut?: { title: string; attachments: AgentDraftAttachment[] };
    archivedFilter?: boolean;
    ownerName?: string;
    target?: AgentNotificationTarget;
    resume?: MutableRefObject<AgentPanelResume | undefined>;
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
    const { resume } = props;
    useLayoutEffect(() => {
        if (read.status === "denied" && resume) resume.current = undefined;
    }, [read, resume]);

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
                    retry={() => void retry()}
                    retrying={retrying}
                />
            </div>
        );
    }
    return <WorkspaceModelBoundary {...props} signal={signal} onWorkspaceReadDenied={onWorkspaceReadDenied} />;
}

/**
 * * The child view hands read denials to the boundary that manages the cache and lifetime, and manages list filtering
 * and thread selection within the existing workspace authorization.
 */
interface WorkspaceConversationProps extends WorkspaceScope {
    onWorkspaceReadDenied: (error: unknown) => void;
}

type WorkspaceConversationModelProps = WorkspaceConversationProps & {
    configured: boolean;
    supportsImages: boolean | undefined;
};

function WorkspaceModelBoundary(props: WorkspaceConversationProps) {
    const { workspace, owner, adapter, signal, onWorkspaceReadDenied } = props;
    const presentation = useContext(AgentConversationPresentation);
    const rail = useContext(AgentRail);
    const { settings } = useAgentSettings(workspace, owner, adapter, signal, onWorkspaceReadDenied);
    const configured = settings.data?.providerStatus !== "UNCONFIGURED";
    if (presentation && !settings.data) {
        return settings.isError ? (
            <div className="vq-agent">
                <AgentError error={settings.error} retry={() => void settings.refetch()} />
            </div>
        ) : (
            <Spinner label={tx("Loading VeriQ…")} />
        );
    }
    if (presentation && (!rail || props.onConfigure) && !configured) {
        return (
            <div className="vq-agent-unconfigured">
                {props.onConfigure ? (
                    <Button type="button" tone="ghost" onClick={props.onConfigure}>
                        {tx("No AI Provider configured")}
                    </Button>
                ) : (
                    <p className="vq-agent-empty" role="status">
                        {tx("No AI Provider configured")}
                    </p>
                )}
            </div>
        );
    }
    return (
        <WorkspaceConversationMount
            {...props}
            configured={configured}
            supportsImages={settings.isPending ? undefined : settings.data?.supportsImages === true}
        />
    );
}

function WorkspaceConversationMount({ signal: parentSignal, ...props }: WorkspaceConversationModelProps) {
    // A model change can unmount the conversation while the panel's settings and workspace stay mounted.
    const signal = useRequestLifetime(parentSignal)?.signal;
    return signal ? <WorkspaceConversation {...props} signal={signal} /> : <Spinner label={tx("Loading VeriQ…")} />;
}

// A private-session denial removes only that row; refresh and incremental pagination still keep other authorized
// sessions in the same workspace.
function withoutDeniedSessions(page: SessionPage, denied: ReadonlySet<string>): SessionPage {
    if (denied.size === 0) {
        return page;
    }
    return { ...page, items: page.items.filter((session) => !denied.has(session.id)) };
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
    context,
    contextSummary,
    contextMessage,
    shortcut,
    onWorkspaceReadDenied,
    archivedFilter = false,
    ownerName = "",
    target,
    resume,
    onReplyVisible,
    configured,
    supportsImages,
}: WorkspaceConversationModelProps) {
    const presentation = useContext(AgentConversationPresentation);
    const [search, setSearch] = useState("");
    const [sessionSearch, setSessionSearch] = useState("");
    const [archived, setArchived] = useState(false);
    const rail = useContext(AgentRail);
    const [historyOpen, setHistoryOpen] = useState(false);
    const historyButton = useRef<HTMLButtonElement>(null);
    const sessionPickerId = useId();
    useEffect(() => {
        if (search === sessionSearch.trim()) return;
        const timer = setTimeout(() => setSearch(sessionSearch.trim()), 250);
        return () => clearTimeout(timer);
    }, [search, sessionSearch]);
    const [selected, setSelected] = useState<SelectedSession>();
    const [conversationActions, setConversationActions] = useState<HTMLDivElement | null>(null);
    const [creating, setCreating] = useState(false);
    const { showFailure, showPending } = useOperationFeedback();
    const [sessionDenial, setSessionDenial] = useState<unknown>();
    const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
    const [renameTitle, setRenameTitle] = useState("");
    const [renamingBusy, setRenamingBusy] = useState(false);
    const ignoredSessions = useRef(new Set<string>());
    const retryingSessions = useRef(false);
    const creation = useRef(false);
    const autoDraftAttempted = useRef(false);
    const initialSelection = useRef(true);
    const activeSelection = useRef<AbortController>();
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

    const choose = useCallback(
        (id?: string, initialMessage = "", focusTurnId?: string) => {
            initialSelection.current = false;
            activeSelection.current?.abort();
            if (resume && id) {
                resume.current ??= { drafts: new Map() };
                resume.current.sessionId = id;
                if (!resume.current.drafts.has(id)) resume.current.drafts.set(id, {});
            } else if (resume?.current) {
                resume.current.sessionId = undefined;
            }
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
        [resume, signal],
    );

    // The session carried by a notification is independent of directory pagination; the thread uses the employee's
    // authorized detail API and selection generation, avoiding traversal of unrelated sessions for location.
    useEffect(() => {
        if (target?.workspaceId === workspace.id) choose(target.sessionId, "", target.turnId);
        else if (!activeSelection.current && resume?.current?.sessionId) {
            const id = resume.current.sessionId;
            const session = resume.current.drafts.get(id);
            const draft = session?.draft;
            if (
                rail ||
                shortcut ||
                session?.shortcutSession ||
                draft?.text ||
                draft?.attachments.length ||
                draft?.sourceAttachments?.length ||
                draft?.reattach ||
                draft?.editedContext
            )
                choose(id);
        }
    }, [choose, rail, resume, shortcut, target, workspace.id]);

    // Use the first fresh, unfiltered server page once. Refetches must not move
    // the user away from a manual choice, a shortcut draft or a denied session.
    const recent = activeRows[0]?.id;
    const ready = activeSessions.isFetchedAfterMount && activeSessions.isSuccess && !activeSessions.isFetching;
    useEffect(() => {
        if (!initialSelection.current || signal.aborted || shortcut || target || creating || creation.current) return;
        if (historyOpen || archived || sessionSearch || search) {
            initialSelection.current = false;
            return;
        }
        if (!ready) return;
        initialSelection.current = false;
        if (recent) choose(recent);
    }, [archived, choose, creating, historyOpen, ready, recent, search, sessionSearch, shortcut, signal, target]);

    // A thread-level denial immediately stops reads, writes, and reports for that selected generation while retaining
    // other sessions' query data and still-authorized shared reports.
    function onConversationReadDenied(selection: SelectedSession, failure: unknown) {
        if (signal.aborted || selection.controller.signal.aborted) {
            return;
        }
        if (!["AGENT_SESSION_NOT_FOUND", "NOT_FOUND"].includes(agentErrorCode(failure) ?? "")) {
            onWorkspaceReadDenied(failure);
            return;
        }
        resume?.current?.drafts.delete(selection.id);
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

    // Shortcut drafts start with their own subject and stay editable until the employee sends a message.
    async function createNew(fromShortcut = false) {
        if ((!configured && !fromShortcut) || creation.current || workspace.archived || signal.aborted) return;
        creation.current = true;
        setCreating(true);
        try {
            const title = fromShortcut ? shortcut?.title : undefined;
            const characters = Array.from(title?.replace(/\s+/gu, " ").trim() ?? "");
            const session = await adapter.createSession(
                characters.length > 160
                    ? { title: characters.slice(0, 159).join("").trimEnd() + "…" }
                    : characters.length
                      ? { title: characters.join("") }
                      : {},
                signal,
            );
            // While the first query has not yet written to the list cache, invalidation would reuse the in-flight
            // request, so cancel the active-session query started before creation.
            // When re-reading the post-submission directory, the directory can show the just-opened session.
            await cache.cancelQueries({ queryKey: [...key, false] });
            signal.throwIfAborted();
            choose(session.id, "");
            const draft = resume?.current?.drafts.get(session.id);
            if (fromShortcut && draft) draft.shortcutSession = true;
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

    useEffect(() => {
        if (!shortcut || resume?.current || autoDraftAttempted.current || signal.aborted) return;
        autoDraftAttempted.current = true;
        void createNew(true);
    });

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
            await Promise.all([
                cache.invalidateQueries({ queryKey: key }),
                cache.invalidateQueries({
                    queryKey: ["workspace", workspace.id, "agent", owner, "session", renaming.id],
                }),
            ]);
            feedback.complete("success", tx("Conversation renamed."), undefined, () => setRenaming(null));
        } catch (failure) {
            if (!signal.aborted) feedback.complete("failure", agentOperationError(failure));
        } finally {
            signal.removeEventListener("abort", dismiss);
            if (!signal.aborted) setRenamingBusy(false);
        }
    }

    const draftState = selected && resume?.current?.drafts.get(selected.id);
    const isShortcutSession = draftState?.shortcutSession === true;
    const conversationContext = !shortcut || isShortcutSession ? context : undefined;
    const conversation = selected ? (
        <Conversation
            key={selected.id}
            workspace={workspace}
            owner={owner}
            ownerName={ownerName}
            actionsHost={conversationActions}
            onRename={() => openRename(selected.id, selectedTitle)}
            modelConfigured={configured}
            creatingSession={creating}
            supportsImages={supportsImages}
            sessionId={selected.id}
            draftState={draftState}
            initialSourceAttachments={isShortcutSession ? shortcut?.attachments : undefined}
            initialMessage={
                selected.initialMessage ||
                ((!shortcut || isShortcutSession) && contextMessage) ||
                (conversationContext?.requirementDocumentId
                    ? tx("Design tests from this requirement. Ask about unresolved rules first.")
                    : conversationContext?.runId
                      ? tx("Explain the results of this run and suggest what to investigate.")
                      : conversationContext?.defectId
                        ? tx("Review this defect and suggest how to verify a fix.")
                        : "")
            }
            context={conversationContext}
            contextSummary={isShortcutSession ? contextSummary : undefined}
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
                resume?.current?.drafts.delete(selected.id);
                choose();
                if (presentation) {
                    setArchived(true);
                    setHistoryOpen(true);
                }
                void cache.invalidateQueries({ queryKey: key });
            }}
        />
    ) : rail ? (
        <div className="vq-desktop-welcome">
            <svg width="34" height="34" aria-hidden="true">
                <use href={icons + "#agent-assistant"} />
            </svg>
            <strong>{workspace.name}</strong>
            <p>{tx(configured ? "Select a conversation or start a new one." : "No AI Provider configured")}</p>
            {!workspace.archived && (
                <Button tone="primary" disabled={creating || !configured} onClick={() => void createNew()}>
                    {tx("Start a conversation")}
                </Button>
            )}
        </div>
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

    const listedSession =
        selected &&
        (activeRows.find((item) => item.id === selected.id) ?? archivedRows.find((item) => item.id === selected.id));
    const selectedSession = useQuery({
        queryKey: ["workspace", workspace.id, "agent", owner, "session", selected?.id],
        enabled: !!selected && !listedSession,
        queryFn: ({ signal: request }) =>
            adapter.session(requirePresent(selected).id, AbortSignal.any([requirePresent(selected).signal, request])),
    });
    const selectedTitle = listedSession?.title ?? selectedSession.data?.title ?? "";
    const directory = archived ? archivedSessions : activeSessions;
    const rows = search !== sessionSearch.trim() ? [] : archived ? archivedRows : activeRows;
    const loadingMore = search === sessionSearch.trim() && directory.loadingMore;
    const visiblePages = loadingMore ? directory.params.page - 1 : directory.params.page;
    const canLoadMore = visiblePages < (directory.data?.totalPages ?? 0);
    function closeHistory() {
        setHistoryOpen(false);
    }
    useLayoutEffect(() => {
        if (!historyOpen && historyButton.current?.dataset.restoreFocus) {
            delete historyButton.current.dataset.restoreFocus;
            historyButton.current.focus({ preventScroll: true });
        }
    }, [historyOpen]);

    const history = (
        <AgentSessionHistory
            id={sessionPickerId}
            rows={rows}
            selected={selected?.id}
            archived={archived}
            onArchived={setArchived}
            search={sessionSearch}
            onSearch={setSessionSearch}
            onChoose={(id) => {
                if (id !== selected?.id) choose(id);
                closeHistory();
            }}
            onBack={rail ? undefined : closeHistory}
            busy={search !== sessionSearch.trim() || directory.isFetching}
            error={directory.error}
            onRetry={() => void retrySessions()}
            loadingMore={loadingMore}
            onMore={canLoadMore ? () => directory.view.setPage(directory.params.page + 1) : undefined}
            onLess={visiblePages > 1 ? () => directory.view.setPage(directory.params.page - 1) : undefined}
        />
    );
    return (
        <div className="vq-agent">
            {!presentation && !configured && <p className="vq-agent-empty">{tx("No model configured yet")}</p>}
            {rail ? createPortal(history, rail) : presentation && historyOpen && history}
            <div
                className={presentation ? "vq-agent-web-chat" : "vq-agent-workspace-chat"}
                hidden={!rail && historyOpen}
            >
                {presentation ? (
                    <div className="vq-agent-web-toolbar">
                        <Tooltip content={selectedTitle || undefined} focusable={!!rail && !!selectedTitle}>
                            <strong className="vq-agent-thread-title">{selectedTitle || tx("Conversation")}</strong>
                        </Tooltip>
                        <div className="vq-agent-web-toolbar-actions">
                            {!workspace.archived && (
                                <IconButton
                                    tone="ghost"
                                    aria-label={tx("New conversation")}
                                    tooltip={tx("New conversation")}
                                    disabled={!configured || creating}
                                    onClick={() => void createNew()}
                                >
                                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none">
                                        <path
                                            d="M10 4v12M4 10h12"
                                            stroke="currentColor"
                                            strokeWidth="1.5"
                                            strokeLinecap="round"
                                        />
                                    </svg>
                                </IconButton>
                            )}
                            {!rail && (
                                <IconButton
                                    ref={historyButton}
                                    tone="ghost"
                                    aria-label={tx("Session history")}
                                    tooltip={tx("Session history")}
                                    aria-expanded={historyOpen}
                                    aria-controls={historyOpen ? sessionPickerId : undefined}
                                    onClick={(event) => {
                                        event.currentTarget.dataset.restoreFocus = "true";
                                        setHistoryOpen(true);
                                    }}
                                >
                                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                        <path
                                            d="M3 12a9 9 0 1 1 2.64 6.36M3 12V6m0 6h6m3-5v5l3 2"
                                            stroke="currentColor"
                                            strokeWidth="1.5"
                                            strokeLinecap="round"
                                            strokeLinejoin="round"
                                        />
                                    </svg>
                                </IconButton>
                            )}
                            <div className="vq-agent-conversation-actions" ref={setConversationActions} />
                        </div>
                    </div>
                ) : (
                    <div className="vq-agent-session-picker">
                        <AgentCombobox
                            id={sessionPickerId}
                            value={selected?.id ?? ""}
                            label={selectedTitle || tx("Choose a conversation")}
                            options={rows.map((item) => ({ id: item.id, label: item.title }))}
                            search={sessionSearch}
                            onSearch={setSessionSearch}
                            onReset={() => {
                                setSessionSearch("");
                                setSearch("");
                                directory.view.setPage(1);
                            }}
                            onChange={(value) => choose(value || undefined)}
                            more={canLoadMore}
                            less={visiblePages > 1}
                            loadingMore={loadingMore}
                            onMore={() => directory.view.setPage(directory.params.page + 1)}
                            onLess={() => directory.view.setPage(directory.params.page - 1)}
                            busy={search !== sessionSearch.trim() || directory.isFetching}
                            error={directory.error}
                            retry={() => void retrySessions()}
                            placeholder={tx("Search conversations")}
                            toggleLabel={tx("Choose a conversation")}
                            loadingLabel={tx("Loading VeriQ…")}
                        />
                        {archivedFilter && (
                            <IconButton
                                tone="ghost"
                                className="vq-agent-archive-filter"
                                aria-label={tx("Archived conversations")}
                                tooltip={tx("Archived conversations")}
                                aria-pressed={archived}
                                onClick={() => setArchived((current) => !current)}
                            >
                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                                    <use href={`${icons}#archive`} />
                                </svg>
                            </IconButton>
                        )}
                        {selected && renameButton(selected.id, selectedTitle)}
                        {configured && !workspace.archived && (
                            <Tooltip content={tx("New conversation")}>
                                <button
                                    type="button"
                                    className="vq-workspace-icon"
                                    aria-label={tx("New conversation")}
                                    disabled={creating}
                                    onClick={() => void createNew(!!shortcut && !resume?.current)}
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
                            </Tooltip>
                        )}
                        <div className="vq-agent-conversation-actions" ref={setConversationActions} />
                    </div>
                )}
                <AgentError error={sessionDenial} retry={() => void retrySessions()} />
                {conversation}
            </div>
            <FormDialog
                open={!!renaming}
                onOpenChange={(open) => {
                    if (!open) setRenaming(null);
                }}
                title={tx("Rename conversation")}
                description={tx("Choose a name you can find in your conversation history.")}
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
                    <DialogActions>
                        <Button
                            type="button"
                            tone="secondary"
                            size="regular"
                            disabled={renamingBusy}
                            onClick={() => setRenaming(null)}
                        >
                            {tx("Cancel")}
                        </Button>
                        <Button
                            type="submit"
                            tone="primary"
                            size="regular"
                            disabled={renamingBusy || !renameTitle.trim()}
                        >
                            {tx("Save")}
                        </Button>
                    </DialogActions>
                </form>
            </FormDialog>
        </div>
    );
}
