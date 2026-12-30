/**
 * The sidebar indicator and list share the personal inbox connection. Switching accounts unmounts the inbox,
 * while switching workspaces keeps the current account's messages.
 */
import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { workspaceApi } from "../workspaces/adapters";
import { ApiError } from "../../transport/api";
import { Auth } from "../accounts/auth-context";
import { useAgentWindow } from "../agent/agent-window";
import { tx } from "../../i18n/locale";
import { useOperationFeedback } from "../../components/operation-feedback";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { useWorkspaceDirectory } from "../workspaces/WorkspaceDirectory";
import { alertFloor, inboxRefreshInterval, reconcileAlerts, type AlertQueue, type InboxLiveUpdates } from "./model";
import type { InboxNotification, InboxPage, InvitationNotification } from "./model";
import { notificationApi, observeInbox } from "./transport";

/**
 * Operation state is shared per signed-in account to prevent duplicate writes from the list and its detail view.
 */
type InboxContext = {
    owner?: string;
    liveUpdates: InboxLiveUpdates;
    accessGeneration?: number;
    signal?: AbortSignal;
    snapshot?: InboxPage;
    alerts: InboxNotification[];
    dismissAlert: (id: string) => void;
    snapshotTime: number;
    error: boolean;
    busy: boolean;
    retry: () => void;
    markAll: (trigger: HTMLElement, current: InboxPage) => Promise<void>;
    accept: (row: InvitationNotification, trigger: HTMLElement) => Promise<void>;
    opensDetail: (row: InboxNotification) => boolean;
    openItem: (row: InboxNotification) => Promise<void>;
};
// An already aborted parent blocks the dependent request lifetime until a fresh overview establishes
// permission. Child hooks can still run unconditionally across access changes.
const inactive = AbortSignal.abort();
const Inbox = createContext<InboxContext | null>(null);

/**
 * Subscriptions and operations must live inside the session shell; when the container is missing, report the
 * wiring problem immediately so anonymous pages cannot misuse the in-app inbox entry.
 */
export function useInbox() {
    const value = useContext(Inbox);
    if (!value) throw new Error("Notification inbox provider is required");
    return value;
}

/**
 * The cache key belongs only to the current user and is independent of workspace selection. State notifications
 * make all pages, the sidebar indicator, and details re-verify read permission at once.
 */
export function inboxKey(owner?: string) {
    return ["notifications", owner] as const;
}

/**
 * Short wording distinguishes an expired business target from a failed network request, avoiding exposure of
 * server-internal errors, raw backend objects, or target bodies to the user.
 */
function operationError(error: unknown) {
    return tx(
        error instanceof ApiError && [403, 404, 410].includes(error.status)
            ? "This notification or its target is no longer available."
            : "Unable to update notifications. Try again.",
    );
}

/**
 * Every request uses the committed session lifetime; late responses must not keep navigating, push results, or
 * rebuild notification queries under an old account.
 */
export function InboxProvider({
    children,
    parentSignal,
    liveUpdates = "stream",
}: {
    children: ReactNode;
    parentSignal?: AbortSignal;
    liveUpdates?: InboxLiveUpdates;
}) {
    const { user } = useContext(Auth);
    const owner = user?.id;
    const { selected } = useWorkspace();
    const lifetime = useRequestLifetime(parentSignal)?.signal;
    const cache = useQueryClient();
    const navigate = useNavigate();
    const directory = useWorkspaceDirectory();
    const { showPending, showFailure } = useOperationFeedback();
    const agentWindow = useAgentWindow();
    const [busySignal, setBusySignal] = useState<AbortSignal>();
    // Track ownership by signal identity. A replacement lifetime can start fresh work while a late
    // finally block from an earlier operation is still pending.
    const mutation = useRef<AbortSignal>();
    const refreshQueued = useRef<AbortSignal>();
    const [streaming, setStreaming] = useState(false);
    // Requesting a stream does not mean this tab owns one. Continue polling until the browser actually
    // grants the origin-wide lock.
    const refreshMode = streaming && liveUpdates === "stream" ? "stream" : "poll";
    const [queue, setQueue] = useState<AlertQueue>();
    // Dismissal affects only this display queue. Leave the server unread state and observed watermark
    // intact so a future refresh neither marks the item read nor announces it again.
    const dismissAlert = useCallback((id: string) => {
        setQueue((current) => current && { ...current, pending: current.pending.filter((row) => row.id !== id) });
    }, []);
    // A form can mount alongside the main inbox with an independent lifetime. Keep its query separate
    // while retaining the common account prefix for invalidation.
    const overviewKey = [...inboxKey(owner), "overview", parentSignal ? "form" : "console"] as const;
    const overview = useQuery({
        queryKey: overviewKey,
        queryFn: ({ signal: request }) =>
            notificationApi.overview(lifetime ? AbortSignal.any([request, lifetime]) : request, alertFloor(queue)),
        enabled: !!owner && !!lifetime,
        refetchOnMount: "always",
        refetchInterval: ({ state }) =>
            inboxRefreshInterval(
                state.error ? "poll" : refreshMode,
                lifetime,
                undefined,
                state.error instanceof ApiError ? state.error.status : undefined,
            ),
    });
    const denied = overview.error instanceof ApiError && [401, 403, 404, 410].includes(overview.error.status);
    // When the overview establishes that permission has expired, end the reads and writes already started; after a
    // successful retry, use fresh request ownership so old receipts cannot restore details that were left behind.
    const access = useRequestLifetime(denied || !lifetime ? inactive : lifetime);
    const signal = access?.signal;
    const busy = !!signal && busySignal === signal;
    // A cache hit can predate this mount. Wait for a completed read that includes a bulk-action
    // watermark before using the overview to enable live updates.
    const ready = overview.isFetchedAfterMount && typeof overview.data?.head.readThrough === "string";
    const windowData = signal && !signal.aborted && ready && !overview.isError ? overview.data : undefined;
    const snapshot = windowData?.head;
    // Reconcile before paint so a new authorization snapshot cannot briefly show a removed notice.
    useLayoutEffect(() => {
        // Only the main console owns transient alerts. A nested Agent form can read the same inbox
        // without opening another alert queue for the same deliveries.
        if (!signal || signal.aborted || parentSignal) {
            setQueue(undefined);
            return;
        }
        if (windowData?.head.deliveryThrough === undefined) return;
        // Decode the delivery position exactly. A rounded comparison could suppress adjacent deliveries
        // once the stream grows beyond the safe integer range.
        const through = BigInt(windowData.head.deliveryThrough);
        setQueue((current) => reconcileAlerts(current, through, windowData.deliveries));
    }, [signal, parentSignal, windowData]);
    const invalidate = useCallback(() => {
        // Do not let a stream event cancel the read-after-write refresh.
        if (signal && mutation.current === signal) {
            refreshQueued.current = signal;
            return;
        }
        void cache.invalidateQueries({ queryKey: inboxKey(owner) });
    }, [cache, owner, signal]);
    useEffect(() => {
        if (liveUpdates !== "stream" || !owner || !signal || !ready || !navigator.locks) return;
        const controller = new AbortController();
        const active = AbortSignal.any([signal, controller.signal]);
        // Keep the stream lock origin-wide and the invalidation channel account-specific. Other tabs
        // receive a refresh hint without receiving message contents or permission decisions.
        const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel(`veriq:inbox:${owner}`) : null;
        if (channel)
            channel.onmessage = () => {
                if (!active.aborted) invalidate();
            };
        // Waiting tabs poll without occupying a socket. The next waiter takes over on navigation or tab close.
        void navigator.locks
            .request("veriq:inbox-stream", { signal: active }, async () => {
                if (active.aborted) return;
                // Hold the browser lock for the entire subscription promise, including reconnect waits.
                // Awaiting observation here prevents a second tab from acquiring the lock while this
                // connection is still active.
                setStreaming(true);
                try {
                    await observeInbox(() => {
                        if (active.aborted) return;
                        invalidate();
                        // Broadcast only that something changed. Every listening tab obtains its own
                        // current authorization and snapshot through the regular request path.
                        channel?.postMessage("invalidate");
                    }, active);
                } finally {
                    if (!active.aborted) setStreaming(false);
                }
            })
            .catch(() => {
                // Lock requests can be unavailable in restricted browsing contexts. Keep the finite polling fallback.
                if (!active.aborted) setStreaming(false);
            });
        return () => {
            controller.abort();
            channel?.close();
            setStreaming(false);
        };
    }, [owner, signal, ready, invalidate, liveUpdates]);

    // Re-read the real state after an operation completes; closing the waiting dialog early only hides the observed
    // result, while whether the server ultimately wrote it is still decided by the completed request.
    async function mutate(
        trigger: HTMLElement,
        waiting: string,
        result: string,
        submit: (active: AbortSignal) => Promise<void>,
        confirmed?: () => boolean,
    ) {
        if (!owner || !signal || signal.aborted || mutation.current === signal) return;
        mutation.current = signal;
        setBusySignal(signal);
        // Keep the pending message tied to the initiating control. Closing it must not revoke the
        // server operation or prevent the eventual read-back.
        const feedback = showPending(tx(waiting), { trigger, onClose: () => undefined });
        try {
            await submit(signal);
            signal.throwIfAborted();
            // Discard pre-write reads, including the first fetch of a newly mounted page.
            await cache.cancelQueries({ queryKey: inboxKey(owner) });
            signal.throwIfAborted();
            await cache.invalidateQueries({ queryKey: inboxKey(owner) }, { throwOnError: true });
            signal.throwIfAborted();
            // Some operations can acknowledge a request without changing any rows. Run the optional
            // postcondition against the refetched cache before displaying success.
            if (confirmed && !confirmed()) {
                feedback.complete("failure", tx("Some notifications are still unread. Try again."));
                return;
            }
            feedback.complete("success", tx(result));
        } catch (error) {
            if (!signal.aborted) {
                invalidate();
                feedback.complete("failure", operationError(error));
            }
        } finally {
            if (mutation.current === signal) {
                mutation.current = undefined;
                setBusySignal(undefined);
                // A burst of invalidations during a write needs one additional refresh. A stale
                // callback must never release or refresh an operation owned by another access
                // generation.
                if (refreshQueued.current === signal && !signal.aborted) invalidate();
                refreshQueued.current = undefined;
            }
            if (signal.aborted) feedback.dismiss();
        }
    }

    // The personal inbox can show notifications from several workspaces at once; only a single-item operation in
    // the form's own space may inherit the session round as its receipt source.
    function itemSignal(row: InboxNotification, active: AbortSignal) {
        // A fresh signal follows cancellation but carries no form attribution. This keeps a write for a
        // different workspace out of the current Agent turn's receipts.
        return parentSignal && row.workspaceId !== selected ? AbortSignal.any([active]) : active;
    }

    // The current snapshot watermark is captured at click time; notifications arriving before the mark request
    // completes join on the next snapshot and are not accidentally overwritten by this write.
    async function markAll(trigger: HTMLElement, current: InboxPage) {
        const through = current.readThrough;
        if (!through || !current.unreadCount) return;
        // Inspect active list pages as well as the shared overview. A filtered or paginated view can
        // display unread rows outside the first overview page.
        const currentPages = () =>
            cache
                .getQueriesData<InboxPage>({
                    queryKey: [...inboxKey(owner), "page"],
                    type: "active",
                })
                .flatMap(([, page]) => (page ? [page] : []));
        // Capture unread identities before sending the bulk action. New unread arrivals are legitimate,
        // so comparing aggregate counts alone cannot confirm the requested change.
        const original = new Set(
            [current, ...currentPages()].flatMap((page) =>
                page.items.filter((row) => !row.readAt).map((row) => row.id),
            ),
        );
        await mutate(
            trigger,
            "Marking notifications as read…",
            "Notifications marked as read.",
            async (active) => {
                await notificationApi.readAll(through, parentSignal ? AbortSignal.any([active]) : active);
            },
            () => {
                // A 200 response can be a no-op. Verify the refreshed receipts, including the
                // visible page, while allowing new deliveries after the clicked watermark.
                const refreshed = cache.getQueryData<Awaited<ReturnType<typeof notificationApi.overview>>>(overviewKey);
                if (!refreshed) return false;
                return [refreshed.head, ...currentPages()].every(
                    (page) =>
                        !(page.readThrough === through && page.unreadCount > 0) &&
                        !page.items.some((row) => !row.readAt && original.has(row.id)),
                );
            },
        );
    }

    // After accepting, re-read the member directory and inbox; without authorization, the workspace's existing
    // selected state and the original invitation notification remain unchanged.
    async function accept(row: InvitationNotification, trigger: HTMLElement) {
        if (row.invitationStatus !== "PENDING") return;
        await mutate(trigger, "Accepting invitation…", "Invitation accepted.", async (active) => {
            await notificationApi.accept(row.id, itemSignal(row, active));
            active.throwIfAborted();
            void cache.invalidateQueries({ queryKey: ["workspaces", owner] });
        });
    }

    /**
     * Keep invitations behind an explicit detail action. A form without access to the target workspace
     * or Agent window must also stay on the notification detail route.
     */
    function opensDetail(row: InboxNotification) {
        return (
            row.kind === "WORKSPACE_INVITED" ||
            (!!parentSignal && (row.kind === "AGENT_REPLY" || row.workspaceId !== selected)) ||
            (row.kind === "AGENT_REPLY" && !agentWindow)
        );
    }

    /**
     * Build only internal routes from the typed notification fields. The message body and preview can
     * contain arbitrary text and cannot choose the destination.
     */
    function itemHref(row: InboxNotification) {
        if ((row.kind === "RUN_STARTED" || row.kind === "RUN_FINISHED") && !opensDetail(row)) {
            return `/reports?${new URLSearchParams({ workspaceId: row.workspaceId, runId: row.runId })}`;
        }
        return `/notifications?${new URLSearchParams({ notificationId: row.id })}`;
    }

    // The view chooses the internal target solely from the read receipt; for Agent notifications it first
    // re-verifies the workspace member directory, then switches selection and lets the drawer read the exact round.
    async function openItem(row: InboxNotification) {
        if (!owner || !signal || signal.aborted || mutation.current === signal) return;
        mutation.current = signal;
        setBusySignal(signal);
        try {
            const current = await notificationApi.read(row.id, itemSignal(row, signal));
            signal.throwIfAborted();
            if (current.kind !== "AGENT_REPLY" || opensDetail(current)) {
                void navigate(itemHref(current));
                return;
            }
            const { workspaceId, sessionId, turnId } = current;
            // The notification may refer to another workspace. Confirm that exact membership before
            // changing the selected workspace or opening the requested session and turn.
            const workspace = await workspaceApi.workspace(workspaceId, signal);
            signal.throwIfAborted();
            if (workspace.id !== workspaceId) throw new Error("Notification workspace changed");
            directory.selectAuthorized(workspace);
            agentWindow?.open({ kind: "notification", workspaceId, sessionId, turnId });
        } catch (error) {
            if (!signal.aborted) showFailure(operationError(error));
        } finally {
            if (mutation.current === signal) {
                mutation.current = undefined;
                setBusySignal(undefined);
            }
            if (!signal.aborted) invalidate();
        }
    }

    return (
        <Inbox.Provider
            value={{
                owner,
                liveUpdates: refreshMode,
                accessGeneration: access?.generation,
                signal,
                busy,
                openItem,
                opensDetail,
                accept,
                markAll,
                snapshot,
                alerts: snapshot ? (queue?.pending ?? []) : [],
                dismissAlert,
                snapshotTime: overview.dataUpdatedAt,
                error: overview.isError,
                retry: () => void overview.refetch(),
            }}
        >
            {children}
        </Inbox.Provider>
    );
}
