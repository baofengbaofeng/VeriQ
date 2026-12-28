import { UuidText } from "@veriq/ui";
import { Tooltip } from "../../../components/Tooltip";
import { ButtonLabel } from "../../../components/Button";
import { Spinner } from "../../../components/Spinner";
/**
 * Background tasks are read independently per employee, workspace, and session; switching sessions cancels polling
 * and write receipts, and stopping a follow-up affects only the corresponding task.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "../../../components/search-combobox.css";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { tx } from "../../../i18n/locale";
import icons from "../../../styles/admin-icons.svg?no-inline";
import { useOperationFeedback } from "../../../components/operation-feedback";
import { agentErrorCode, observeAgentRead, type AgentSchemas, type CloudAgentAdapter } from "../adapters";
import { AgentError, agentOperationError, agentProblem } from "../feedback";

type Task = AgentSchemas["AgentTask"];
type TaskScope = {
    runIds: string[];
    owner: string;
    workspaceId: string;
    sessionId: string;
    signal: AbortSignal;
    adapter: CloudAgentAdapter;
    onReadDenied: (error: unknown) => void;
    enabled: boolean;
    pinned?: boolean;
};

const active = (task: Task) => task.state === "QUEUED" || task.state === "FOLLOWING" || task.state === "ANALYZING";
const emptyTaskClass = "vq-workspace-combobox-status vq-agent-centered";
export const taskStates = {
    QUEUED: "Queued for follow-up",
    FOLLOWING: "Following run",
    ANALYZING: "Analyzing run",
    COMPLETED: "Follow-up complete",
    STOPPED: "Stopped following",
    FAILED: "Follow-up failed",
} satisfies Record<Task["state"], string>;

/**
 * The list and task writes share this session's cancellation boundary; task runtime is independent of a single API
 * request, and the main conversation can keep sending messages.
 */
export function useAgentTasks({
    runIds,
    owner,
    workspaceId,
    sessionId,
    signal,
    adapter,
    onReadDenied,
    enabled,
    pinned,
}: TaskScope) {
    const key = ["workspace", workspaceId, "agent", owner, "session", sessionId, "tasks"];
    const cache = useQueryClient();
    const { showFailure } = useOperationFeedback();
    const mutation = useRef(false);
    const [busy, setBusy] = useState(false);
    const requests = useRef(
        new Map<string, { requestId: string; previousTaskId: string | undefined; analyze: boolean }>(),
    );
    const [open, setOpen] = useState(false);
    const [search, setSearch] = useState("");
    const [query, setQuery] = useState({ search: "", pages: 1 });
    const searching = search.trim() !== query.search;
    useEffect(() => {
        if (!searching) return;
        const timer = setTimeout(() => setQuery({ search: search.trim(), pages: 1 }), 250);
        return () => clearTimeout(timer);
    }, [search, searching]);
    const batches = useQueries({
        queries: Array.from({ length: query.pages }, (_, index) => {
            const params = { page: index + 1, size: 100, q: query.search || undefined };
            return {
                queryKey: [...key, params],
                enabled: enabled && (open || !!pinned),
                queryFn: ({ signal: request }: { signal: AbortSignal }) => {
                    const scope = AbortSignal.any([signal, request]);
                    return observeAgentRead(adapter.tasks(sessionId, params, scope), scope, onReadDenied);
                },
                refetchOnMount: "always" as const,
                refetchInterval: (query: { state: { data?: { items: Task[] } } }) =>
                    query.state.data?.items.some(active) ? 2_000 : 8_000,
            };
        }),
    });
    const items =
        enabled && (open || pinned) && !searching
            ? [
                  ...new Map(
                      batches
                          .flatMap((batch) => (batch.isSuccess && batch.isFetchedAfterMount ? batch.data.items : []))
                          .map((item) => [item.id, item]),
                  ).values(),
              ]
            : undefined;
    const retry = () => {
        for (const batch of batches) void batch.refetch();
    };
    const close = useCallback(() => {
        setOpen(false);
        setSearch("");
        setQuery({ search: "", pages: 1 });
    }, []);

    // Each run card independently reads tasks for the same session and exact run; the server returns active items
    // first, and list filtering does not change follow-up eligibility.
    const latest = useQueries({
        queries: runIds.map((runId) => ({
            queryKey: [...key, "run", runId],
            enabled,
            queryFn: ({ signal: request }: { signal: AbortSignal }) => {
                const scope = AbortSignal.any([signal, request]);
                return observeAgentRead(
                    adapter.tasks(sessionId, { runId, page: 1, size: 1 }, scope),
                    scope,
                    onReadDenied,
                );
            },
            refetchInterval: 2000,
            refetchOnMount: "always" as const,
        })),
    });
    const status = (runId: string) => latest[runIds.indexOf(runId)];
    const canFollow = (runId: string) => {
        const result = status(runId);
        return enabled && !!result?.isSuccess && result.isFetchedAfterMount && !result.data.items.some(active);
    };

    async function update(send: () => Promise<Task>) {
        if (!enabled || mutation.current || signal.aborted) return;
        mutation.current = true;
        setBusy(true);
        try {
            const task = await send();
            signal.throwIfAborted();
            requests.current.delete(task.runId);
            await cache.invalidateQueries({ queryKey: key });
        } catch (failure) {
            if (!signal.aborted) {
                if (agentErrorCode(failure) === "AUTHENTICATION_REQUIRED") onReadDenied(failure);
                else showFailure(agentOperationError(failure));
            }
        } finally {
            mutation.current = false;
            if (!signal.aborted) {
                setBusy(false);
                if (open) retry();
            }
        }
    }

    function follow(runId: string, analyze = false) {
        if (!canFollow(runId)) return;
        void update(() => {
            // If the request response is lost, reuse the same ID; if the server already recorded a new task, a later
            // re-follow registers a new manual delegation.
            const previousTaskId = status(runId)?.data?.items[0]?.id;
            const pending = requests.current.get(runId);
            const requestId =
                pending && pending.analyze === analyze && pending.previousTaskId === previousTaskId
                    ? pending.requestId
                    : crypto.randomUUID();
            requests.current.set(runId, { requestId, previousTaskId, analyze });
            return adapter.follow(sessionId, { requestId, runId, ...(analyze ? { analyze: true } : {}) }, signal);
        });
    }

    const loadingMore = !searching && query.pages > 1 && !!batches.at(-1)?.isLoading;
    const visiblePages = loadingMore ? query.pages - 1 : query.pages;
    return {
        loadingMore,
        items,
        enabled,
        open,
        search,
        setSearch,
        setOpen,
        close,
        more: visiblePages < (batches[0]?.data?.totalPages ?? 0),
        less: visiblePages > 1,
        loadMore: () => setQuery((value) => ({ ...value, pages: value.pages + 1 })),
        loadLess: () => setQuery((value) => ({ ...value, pages: Math.max(1, value.pages - 1) })),
        loading: searching || batches.some((batch) => batch.isFetching && !batch.isFetchedAfterMount),
        error: batches.find((batch) => batch.error)?.error,
        retry,
        busy,
        follow,
        canFollow,
        stop: (taskId: string) => void update(() => adapter.stopFollowing(sessionId, taskId, signal)),
    };
}

/**
 * One run can have multiple independent follow-ups; history displays them by the task IDs returned by the server, and
 * only the currently active task provides a stop entry.
 */
export function BackgroundTasks({
    tasks,
    editable,
    canReadAnalysis,
    menuTrigger,
}: {
    tasks: ReturnType<typeof useAgentTasks>;
    editable: boolean;
    canReadAnalysis: boolean;
    menuTrigger?: React.RefObject<HTMLButtonElement | null>;
}) {
    const host = useRef<HTMLDivElement>(null);
    const trigger = useRef<HTMLButtonElement>(null);
    const input = useRef<HTMLInputElement>(null);
    const popup = useRef<HTMLElement>(null);
    const listId = useId();
    const [bounds, setBounds] = useState({ top: false, height: 360 });
    useLayoutEffect(() => {
        if (!tasks.open || !host.current) return;
        const rect = host.current.getBoundingClientRect();
        const dialog = host.current.closest('[role="dialog"]')?.getBoundingClientRect();
        const above = rect.top - (dialog?.top ?? 0) - 12;
        const below = (dialog?.bottom ?? window.innerHeight) - rect.bottom - 12;
        const top = above > below && below < 200;
        setBounds({ top, height: Math.max(100, Math.min(420, top ? above : below)) });
        (menuTrigger ? popup.current : input.current)?.focus({ preventScroll: true });
        function outside(event: Event) {
            if (event.target instanceof Node && !host.current?.contains(event.target)) tasks.close();
        }
        function closeOnEscape(event: KeyboardEvent) {
            if (event.key !== "Escape" || !(event.target instanceof Node) || !host.current?.contains(event.target))
                return;
            event.preventDefault();
            event.stopPropagation();
            tasks.close();
            (menuTrigger ?? trigger).current?.focus();
        }
        document.addEventListener("pointerdown", outside, true);
        document.addEventListener("focusin", outside);
        window.addEventListener("keydown", closeOnEscape, true);
        return () => {
            document.removeEventListener("pointerdown", outside, true);
            document.removeEventListener("focusin", outside);
            window.removeEventListener("keydown", closeOnEscape, true);
        };
    }, [menuTrigger, tasks.open, tasks.close]);
    if (!tasks.enabled) return null;
    // A result update can disable or remove the action that currently owns focus.
    function updateResults(action: () => void) {
        input.current?.focus({ preventScroll: true });
        action();
    }
    return (
        <div
            ref={host}
            className={`vq-workspace-combobox vq-agent-task-picker${menuTrigger ? " vq-agent-task-menu-anchor" : ""}`}
            data-vq-combobox-open={tasks.open || undefined}
        >
            {!menuTrigger && (
                <Tooltip content={tx("Background tasks")}>
                    <button
                        ref={trigger}
                        type="button"
                        className="vq-workspace-icon"
                        aria-label={tx("Background tasks")}
                        aria-haspopup="dialog"
                        aria-expanded={tasks.open}
                        aria-controls={tasks.open ? listId : undefined}
                        onClick={() => (tasks.open ? tasks.close() : tasks.setOpen(true))}
                    >
                        <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                            <path
                                d="m3 6 1.5 1.5L7 5M10 6h11M3 12l1.5 1.5L7 11M10 12h11M3 18l1.5 1.5L7 17M10 18h11"
                                stroke="currentColor"
                                strokeWidth="1.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                            />
                        </svg>
                    </button>
                </Tooltip>
            )}
            {tasks.open && (
                <section
                    ref={popup}
                    tabIndex={menuTrigger ? -1 : undefined}
                    id={listId}
                    aria-label={tx("Background tasks")}
                    className="vq-workspace-menu vq-workspace-combobox-popup"
                    data-side={bounds.top ? "top" : "bottom"}
                    style={{ maxHeight: bounds.height }}
                >
                    <div className="vq-workspace-picker vq-agent-task-search">
                        <input
                            ref={input}
                            role="combobox"
                            aria-autocomplete="list"
                            aria-expanded="true"
                            aria-haspopup="dialog"
                            aria-controls={`${listId}-results`}
                            autoComplete="off"
                            value={tasks.search}
                            maxLength={254}
                            placeholder={tx("Search background tasks")}
                            aria-label={tx("Search background tasks")}
                            onChange={(event) => tasks.setSearch(event.target.value)}
                        />
                        <button
                            data-vq-icon-only=""
                            type="button"
                            aria-label={tx("Close background tasks")}
                            onClick={() => {
                                tasks.close();
                                (menuTrigger ?? trigger).current?.focus();
                            }}
                        >
                            <svg aria-hidden="true" width="16" height="16">
                                <use href={`${icons}#account-chevron`} />
                            </svg>
                        </button>
                    </div>
                    <div
                        id={`${listId}-results`}
                        role="dialog"
                        aria-label={tx("Background task results")}
                        className="vq-agent-task-results"
                    >
                        <ul className="vq-agent-task-list">
                            {tasks.items?.map((task) => (
                                <li className="vq-agent-task-row" key={task.id}>
                                    <UuidText>{task.runId}</UuidText>
                                    <p>
                                        {tx(taskStates[task.state])} ·{" "}
                                        {tx(task.mode === "AUTO" ? "Automatic delegation" : "Manual delegation")}
                                    </p>
                                    {task.outcome && <p>{task.outcome}</p>}
                                    {canReadAnalysis && task.analysis && (
                                        <>
                                            <h5>{tx("Run analysis")}</h5>
                                            <p>{task.analysis.basis}</p>
                                            <ul>
                                                {[...new Set(task.analysis.suggestions)].map((suggestion) => (
                                                    <li key={suggestion}>{suggestion}</li>
                                                ))}
                                            </ul>
                                        </>
                                    )}
                                    {task.errorCode && <p>{agentProblem(task.errorCode)}</p>}
                                    {editable && active(task) && (
                                        <button
                                            type="button"
                                            disabled={tasks.busy}
                                            onClick={() => updateResults(() => tasks.stop(task.id))}
                                        >
                                            {tx("Stop following")}
                                        </button>
                                    )}
                                </li>
                            ))}
                        </ul>
                        {tasks.loading && !tasks.items?.length && (
                            <Spinner label={tx("Loading VeriQ…")} size="compact" />
                        )}
                        {!tasks.loading && !tasks.error && !tasks.items?.length && (
                            <p className={emptyTaskClass}>{tx("No background tasks.")}</p>
                        )}
                        <AgentError error={tasks.error} retry={() => updateResults(tasks.retry)} />
                        {(tasks.more || tasks.less) && (
                            <div className="vq-workspace-combobox-actions">
                                {tasks.less && (
                                    <button
                                        type="button"
                                        disabled={tasks.loading || tasks.busy}
                                        onClick={() => updateResults(tasks.loadLess)}
                                    >
                                        {tx("Load less")}
                                    </button>
                                )}
                                {tasks.more && (
                                    <button
                                        type="button"
                                        disabled={tasks.loading || tasks.busy || !!tasks.error}
                                        aria-busy={tasks.loadingMore || undefined}
                                        onClick={() => updateResults(tasks.loadMore)}
                                    >
                                        <ButtonLabel pending={tasks.loadingMore}>{tx("Load more")}</ButtonLabel>
                                    </button>
                                )}
                            </div>
                        )}
                    </div>
                </section>
            )}
        </div>
    );
}
