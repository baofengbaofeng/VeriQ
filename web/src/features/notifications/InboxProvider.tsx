/**
 * The top bar and list share the personal inbox connection and write state; switching accounts unmounts it via
 * the outer workspace container, while ordinary workspace switching keeps in-app messages.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useMatch, useNavigate } from "react-router-dom";
import { workspaceApi } from "../workspaces/adapters";
import { ApiError } from "../../transport/api";
import { Auth } from "../accounts/auth-context";
import { tx } from "../../i18n/locale";
import { useOperationFeedback } from "../../components/operation-feedback";
import { useRequestLifetime } from "../../transport/request-lifetime";
import { useWorkspace } from "../workspaces/WorkspaceContext";
import { useWorkspaceDirectory } from "../workspaces/WorkspaceDirectory";
import { inboxRefreshInterval, type InboxLiveUpdates } from "./model";
import type { AgentNotificationTarget, InboxNotification, InboxPage, InvitationNotification } from "./model";
import { notificationApi, observeInbox } from "./transport";

/**
 * Operation state is shared per signed-in account, preventing duplicate writes from the notification list and
 * top bar at the same time; routes and drawers are uniformly chosen by the active owner.
 */
type InboxContext = {
    owner?: string;
    liveUpdates: InboxLiveUpdates;
    accessGeneration?: number;
    signal?: AbortSignal;
    snapshot?: InboxPage;
    snapshotTime: number;
    loading: boolean;
    error: boolean;
    busy: boolean;
    bellOpen: boolean;
    setBellOpen: (open: boolean) => void;
    agentTarget?: AgentNotificationTarget;
    retry: () => void;
    clearAgentTarget: () => void;
    markAll: (trigger: HTMLElement, current: InboxPage) => Promise<void>;
    accept: (row: InvitationNotification, trigger: HTMLElement) => Promise<void>;
    opensDetail: (row: InboxNotification) => boolean;
    openItem: (row: InboxNotification, beforeOpen?: (movesFocus: boolean) => void) => Promise<void>;
};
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
 * make all pages, the top-bar count, and details re-verify read permission at once.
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
    const { search } = useLocation();
    const onReportsPage = useMatch("/reports") !== null;
    const onNotificationsPage = useMatch("/notifications") !== null;
    const directory = useWorkspaceDirectory();
    const { showPending, showFailure } = useOperationFeedback();
    const [agentTarget, setAgentTarget] = useState<AgentNotificationTarget>();
    const [busySignal, setBusySignal] = useState<AbortSignal>();
    const [bellOpen, setBellOpen] = useState(false);
    const mutation = useRef<AbortSignal>();
    const overview = useQuery({
        queryKey: [...inboxKey(owner), "overview"],
        queryFn: ({ signal: request }) =>
            notificationApi.list(25, false, lifetime ? AbortSignal.any([request, lifetime]) : request),
        enabled: !!owner && !!lifetime,
        refetchOnMount: "always",
        refetchInterval: ({ state }) =>
            inboxRefreshInterval(
                liveUpdates,
                lifetime,
                bellOpen && state.status === "success" ? state.data?.items : undefined,
                state.error instanceof ApiError ? state.error.status : undefined,
            ),
    });
    const denied = overview.error instanceof ApiError && [401, 403, 404, 410].includes(overview.error.status);
    // When the overview establishes that permission has expired, end the reads and writes already started; after a
    // successful retry, use fresh request ownership so old receipts cannot restore details that were left behind.
    const access = useRequestLifetime(denied || !lifetime ? inactive : lifetime);
    const signal = access?.signal;
    const busy = !!signal && busySignal === signal;
    const ready = overview.isFetchedAfterMount && typeof overview.data?.readThrough === "string";
    const snapshot = signal && !signal.aborted && ready && !overview.isError ? overview.data : undefined;
    const invalidate = useCallback(() => {
        void cache.invalidateQueries({ queryKey: inboxKey(owner) });
    }, [cache, owner]);
    useEffect(() => {
        if (liveUpdates !== "stream" || !owner || !signal || !ready) return;
        const controller = new AbortController();
        void observeInbox(invalidate, AbortSignal.any([signal, controller.signal]));
        return () => controller.abort();
    }, [owner, signal, ready, invalidate, liveUpdates]);

    // Re-read the real state after an operation completes; closing the waiting dialog early only hides the observed
    // result, while whether the server ultimately wrote it is still decided by the completed request.
    async function mutate(
        trigger: HTMLElement,
        waiting: string,
        result: string,
        submit: (active: AbortSignal) => Promise<void>,
    ) {
        if (!owner || !signal || signal.aborted || mutation.current === signal) return;
        mutation.current = signal;
        setBusySignal(signal);
        const feedback = showPending(tx(waiting), { trigger, onClose: () => undefined });
        try {
            await submit(signal);
            signal.throwIfAborted();
            feedback.complete("success", tx(result));
        } catch (error) {
            if (!signal.aborted) feedback.complete("failure", operationError(error));
        } finally {
            if (mutation.current === signal) {
                mutation.current = undefined;
                setBusySignal(undefined);
            }
            if (signal.aborted) feedback.dismiss();
            else invalidate();
        }
    }

    // The personal inbox can show notifications from several workspaces at once; only a single-item operation in
    // the form's own space may inherit the session round as its receipt source.
    function itemSignal(row: InboxNotification, active: AbortSignal) {
        return parentSignal && row.workspaceId !== selected ? AbortSignal.any([active]) : active;
    }

    // The current snapshot watermark is captured at click time; notifications arriving before the mark request
    // completes join on the next snapshot and are not accidentally overwritten by this write.
    async function markAll(trigger: HTMLElement, current: InboxPage) {
        const through = current.readThrough;
        if (!through || !current.unreadCount) return;
        await mutate(trigger, "Marking notifications as read…", "Notifications marked as read.", async (active) => {
            await notificationApi.readAll(through, parentSignal ? AbortSignal.any([active]) : active);
        });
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

    function opensDetail(row: InboxNotification) {
        return (
            row.kind === "WORKSPACE_INVITED" ||
            (!!parentSignal && (row.kind === "AGENT_REPLY" || row.workspaceId !== selected))
        );
    }

    // The view chooses the internal target solely from the read receipt; for Agent notifications it first
    // re-verifies the workspace member directory, then switches selection and lets the drawer read the exact round.
    async function openItem(row: InboxNotification, beforeOpen?: (movesFocus: boolean) => void) {
        if (!owner || !signal || signal.aborted || mutation.current === signal) return;
        mutation.current = signal;
        setBusySignal(signal);
        try {
            const current = await notificationApi.read(row.id, itemSignal(row, signal));
            signal.throwIfAborted();
            if (opensDetail(current)) {
                beforeOpen?.(!onNotificationsPage || new URLSearchParams(search).get("notificationId") !== current.id);
                void navigate(`/notifications?${new URLSearchParams({ notificationId: current.id })}`);
                return;
            }
            switch (current.kind) {
                case "AGENT_REPLY": {
                    const { workspaceId, sessionId, turnId } = current;
                    const workspace = await workspaceApi.workspace(workspaceId, signal);
                    signal.throwIfAborted();
                    if (workspace.id !== workspaceId) throw new Error("Notification workspace changed");
                    beforeOpen?.(true);
                    directory.selectAuthorized(workspace);
                    setAgentTarget({ workspaceId, sessionId, turnId });
                    break;
                }
                case "RUN_STARTED":
                case "RUN_FINISHED":
                    // Changing only query parameters within the reports page involves no route-title focus; after
                    // closing, keep the bell as the entry for the next keyboard action and keep showing the report.
                    beforeOpen?.(!onReportsPage);
                    void navigate(
                        `/reports?${new URLSearchParams({ workspaceId: current.workspaceId, runId: current.runId })}`,
                    );
            }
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
                liveUpdates,
                accessGeneration: access?.generation,
                signal,
                agentTarget,
                busy,
                bellOpen,
                setBellOpen,
                openItem,
                opensDetail,
                accept,
                markAll,
                snapshot,
                snapshotTime: overview.dataUpdatedAt,
                loading: overview.isPending,
                error: overview.isError,
                retry: () => void overview.refetch(),
                clearAgentTarget: () => setAgentTarget(undefined),
            }}
        >
            {children}
        </Inbox.Provider>
    );
}
