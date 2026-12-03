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

export type InboxLiveUpdates = "stream" | "poll";

/**
 * The desktop polls the personal inbox per active session, while the browser only rechecks expiry status of
 * pending invitations; polling stops when permission is no longer valid or the session has ended.
 */
export function inboxRefreshInterval(
    mode: InboxLiveUpdates,
    signal?: AbortSignal,
    rows: readonly { kind: InboxNotification["kind"]; invitationStatus?: string }[] = [],
    errorStatus?: number,
): number | false {
    if (!signal || signal.aborted || (errorStatus !== undefined && [401, 403, 404, 410].includes(errorStatus))) {
        return false;
    }
    return mode === "poll" || rows.some((row) => row.kind === "WORKSPACE_INVITED" && row.invitationStatus === "PENDING")
        ? 30_000
        : false;
}
