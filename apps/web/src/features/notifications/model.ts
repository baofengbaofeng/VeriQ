/**
 * The notification UI references generated contracts, so added or removed business fields surface at compile time;
 * the browser never infers authorization state or deep-link addresses.
 */
import type { PlatformComponents } from "@veriq/contracts";

type Schemas = PlatformComponents["schemas"];

/**
 * Both the list and details use the server-authorized union notification type; click actions read the matching
 * identifier by event kind rather than arbitrary text from page content.
 */
export type InboxNotification = Schemas["NotificationDTO"];

/**
 * Invitation status constrains the quick action; the notification ID is bound to the owning account, so the
 * frontend need not read or transmit the invitation credential created at issuance.
 */
export type InvitationNotification = Schemas["NotificationWorkspaceInviteDTO"];

/**
 * Reply positioning and display confirmation share the workspace, session, and round identifiers; the actual reply
 * is still read through the existing Agent history API.
 */
export type AgentNotificationTarget = Schemas["NotificationAgentSeenRequest"];

/**
 * All pages share the authorized inbox's unread count and delivery watermark; mark-all-read bounds the bulk write
 * by the watermark of the most recent successful read.
 */
export type InboxPage = Schemas["NotificationInboxDTO"];

/**
 * Describe how this view learns of changes. A stream invalidates cached snapshots, while polling asks
 * for the snapshots directly on a timer.
 */
export type InboxLiveUpdates = "stream" | "poll";

/**
 * Clients without an active inbox stream poll while authorized. The stream holder also rechecks pending
 * invitations because expiry can change without a new inbox event.
 */
export function inboxRefreshInterval(
    mode: InboxLiveUpdates,
    signal?: AbortSignal,
    rows: readonly { kind: InboxNotification["kind"]; invitationStatus?: string }[] = [],
    errorStatus?: number,
): number | false {
    // An absent or cancelled lifetime cannot authorize another read. Stop automatic retries for
    // terminal access or retention errors until the owner obtains a new lifetime.
    if (!signal || signal.aborted || (errorStatus !== undefined && [401, 403, 404, 410].includes(errorStatus))) {
        return false;
    }
    return mode === "poll" || rows.some((row) => row.kind === "WORKSPACE_INVITED" && row.invitationStatus === "PENDING")
        ? 30_000
        : false;
}

/**
 * Track the highest fully observed delivery and the notices still awaiting display or dismissal.
 * Sequence values can exceed JavaScript's exact integer range, so compare them as bigint throughout.
 */
export type AlertQueue = { through: bigint; pending: InboxNotification[] };

/**
 * Keep pending IDs in display order. Reconcile both visible and waiting entries against current grants
 * and unread status before appending a new burst. The initial authorized page only sets the baseline.
 */
export function reconcileAlerts(
    previous: AlertQueue | undefined,
    through: bigint,
    deliveries: InboxNotification[],
): AlertQueue {
    // Treat the first authorized snapshot as historical data. Existing unread items belong in the
    // inbox, while only subsequent deliveries should raise new alerts.
    if (!previous) return { through, pending: [] };
    // A delayed response may describe an older position. Equal watermarks still require reconciliation
    // because a read, dismissal elsewhere or grant change can remove pending entries without adding a
    // delivery.
    if (through < previous.through) return previous;
    const unread = new Map(deliveries.filter((row) => !row.readAt).map((row) => [row.id, row]));
    // Refresh the payload for each retained ID from the current authorized set. Retaining the old
    // objects directly could keep displaying stale invitation status or revoked content.
    const pending = previous.pending.flatMap((row) => unread.get(row.id) ?? []);
    for (const row of unread.values()) {
        // Compare each candidate with the last complete watermark. A dismissed notice can remain unread
        // on the server and must not return merely because a later poll includes it.
        if (row.deliverySequence && BigInt(row.deliverySequence) > previous.through) pending.push(row);
    }
    return { through, pending };
}

/**
 * Never scan the full unread history on initial load or once the queue drains.
 */
export function alertFloor(queue?: AlertQueue): bigint | undefined {
    if (!queue) return undefined;
    // The reader requests values strictly above its lower bound. Subtract one from the oldest queued
    // sequence so that notice is rechecked too. An empty queue needs only later arrivals.
    return queue.pending.reduce((floor, row) => {
        const sequence = BigInt(row.deliverySequence ?? queue.through);
        return sequence <= floor ? sequence - 1n : floor;
    }, queue.through);
}
