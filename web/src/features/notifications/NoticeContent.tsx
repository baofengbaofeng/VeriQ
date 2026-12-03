/**
 * The top bar and list reuse the same notification summaries and actions; wording comes from the constrained
 * event kinds, and user and model text is rendered only as plain nodes.
 */
import { Button } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import { useInbox } from "./InboxProvider";
import type { InboxNotification, InboxPage } from "./model";

const titles = {
    WORKSPACE_INVITED: "Workspace invitation",
    AGENT_REPLY: "Agent reply",
    RUN_STARTED: "Plan run started",
    RUN_FINISHED: "Plan run finished",
} as const;

/**
 * The table's type column and message details in any language use the same title; dynamic business names keep the
 * original text from when the user created them.
 */
export function noticeTitle(row: InboxNotification) {
    return tx(titles[row.kind]);
}

/**
 * Notification times display in the console time zone; the machine-readable datetime attribute keeps the server's
 * original event time so the browser time zone cannot change the result.
 */
export function NoticeTime({ stamp }: { stamp: string }) {
    const { language } = useAppLocale();
    const label = new Intl.DateTimeFormat(language, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Shanghai",
    }).format(new Date(stamp));
    return (
        <time className="vq-notice-time" dateTime={stamp} title={label}>
            {label}
        </time>
    );
}

/**
 * The current authorized target's name and summary are shown by message kind; invitation details use separate
 * status text, and Agent summaries are never interpreted as HTML.
 */
export function NoticeSummary({ row }: { row: InboxNotification }) {
    const { kind } = row;
    if (kind === "WORKSPACE_INVITED") {
        return (
            <div className="vq-notice-summary">
                <strong>{row.workspaceName}</strong>
                <span>
                    {tx("Invited by {{name}} as {{role}}", { name: row.actorName, role: tx(row.invitationRole) })}
                </span>
                <span>{tx(`Invitation notice state: ${row.invitationStatus}`)}</span>
            </div>
        );
    }
    if (kind === "AGENT_REPLY")
        return (
            <div className="vq-notice-summary">
                <strong>{row.sessionTitle}</strong>
                <span>{row.preview}</span>
            </div>
        );
    return (
        <div className="vq-notice-summary">
            <strong>{row.planName}</strong>
            <span>{row.workspaceName}</span>
            {row.outcome && <span>{tx(`Run outcome: ${row.outcome}`)}</span>}
        </div>
    );
}

/**
 * Builds a separate action area per business kind; viewing never implicitly accepts an invitation, and expired or
 * revoked invitations remain readable without an accept entry.
 */
export function NoticeActions({
    row,
    details = false,
    beforeOpen,
}: {
    row: InboxNotification;
    details?: boolean;
    beforeOpen?: (movesFocus: boolean) => void;
}) {
    const { openItem, opensDetail, accept, busy } = useInbox();
    const viewLabel = opensDetail(row)
        ? "View"
        : row.kind === "RUN_STARTED"
          ? "View run"
          : row.kind === "RUN_FINISHED"
            ? "View report"
            : "View";
    return (
        <div className="vq-notice-actions">
            {!details && (
                <Button size="compact" tone="secondary" disabled={busy} onClick={() => void openItem(row, beforeOpen)}>
                    {tx(viewLabel)}
                </Button>
            )}
            {row.kind === "WORKSPACE_INVITED" && row.invitationStatus === "PENDING" && (
                <Button size="compact" disabled={busy} onClick={(event) => void accept(row, event.currentTarget)}>
                    {tx("Accept invitation")}
                </Button>
            )}
        </div>
    );
}

/**
 * The mark-all-read button reads both shared snapshots and stays disabled during an active write or without an
 * unread watermark, avoiding cross-page modification of data that was not loaded.
 */
export function MarkInboxRead({ list, receivedAt = 0 }: { list?: InboxPage; receivedAt?: number }) {
    const { snapshot, snapshotTime, busy, markAll } = useInbox();
    const current = list && (!snapshot || receivedAt >= snapshotTime) ? list : snapshot;
    return (
        <Button
            size="compact"
            tone="secondary"
            disabled={busy || !current?.unreadCount}
            onClick={(event) => {
                if (current) void markAll(event.currentTarget, current);
            }}
        >
            {tx("Mark all as read")}
        </Button>
    );
}
