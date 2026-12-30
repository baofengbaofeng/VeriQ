import { marked } from "marked";
import DOMPurify from "dompurify";
import { useTableTimestamp } from "../../i18n/display-time-zone";
/**
 * The list and detail view reuse the same notification summaries and actions; wording comes from the constrained
 * event kinds, and user and model text is rendered only as plain nodes.
 */
import { RowActions } from "../../components/TableActions";
import { Button, IconButton } from "../../components";
import { tx, useAppLocale, type AppLanguage } from "../../i18n/locale";
import { useInbox } from "./InboxProvider";
import type { InboxNotification, InboxPage } from "./model";

export const noticeTitles = {
    WORKSPACE_INVITED: "Workspace invitation",
    AGENT_REPLY: "Agent reply",
    RUN_STARTED: "Plan run started",
    RUN_FINISHED: "Plan run finished",
} as const satisfies Record<InboxNotification["kind"], string>;

/**
 * The table's type column and message details in any language use the same title; dynamic business names keep the
 * original text from when the user created them.
 */
export function noticeTitle(row: InboxNotification) {
    return tx(noticeTitles[row.kind]);
}

/**
 * Notification times display in the selected zone while the machine-readable dateTime retains the original instant.
 */
export function NoticeTime({ stamp }: { stamp: string }) {
    const timestamp = useTableTimestamp();
    return (
        <time className="vq-notice-time" dateTime={stamp}>
            {timestamp(stamp)}
        </time>
    );
}

/**
 * Derive the primary text, description and optional status from the notification kind. Keep them
 * separate so table summaries and single-line alerts can arrange the same authorized fields
 * differently.
 */
function summaryParts(row: InboxNotification): [heading: string, description: string, status?: string] {
    if (row.kind === "WORKSPACE_INVITED") {
        return [
            row.workspaceName,
            tx("Invited by {{name}} as {{role}}", { name: row.actorName, role: tx(row.invitationRole) }),
            tx(`Invitation notice state: ${row.invitationStatus}`),
        ];
    }
    if (row.kind === "AGENT_REPLY") return [row.sessionTitle, row.preview];
    return [row.planName, row.workspaceName, row.outcome ? tx(`Run outcome: ${row.outcome}`) : undefined];
}

/**
 * Build localized plain text for a transient alert. Include the workspace even when the notice
 * originates outside the currently selected workspace, and avoid repeating it as the body of an
 * invitation.
 */
export function noticeMessage(row: InboxNotification, language: AppLanguage) {
    const [heading, description, status] = summaryParts(row);
    const chinese = language === "zh";
    let message = heading;
    if (row.kind === "WORKSPACE_INVITED") message = description;
    if (row.kind === "AGENT_REPLY" && description) {
        // Strip markup after Markdown parsing so links and generated elements cannot become interactive
        // alert content. Read only text from the resulting fragment and fall back to the session
        // heading.
        const text = DOMPurify.sanitize(marked.parse(description, { async: false }), {
            ALLOWED_TAGS: [],
            ALLOWED_ATTR: [],
            RETURN_DOM_FRAGMENT: true,
        }).textContent?.trim();
        message = text ? `${heading}${chinese ? "：" : ": "}${text}` : heading;
    }
    const workspace = chinese ? `【${row.workspaceName}】` : `[${row.workspaceName}]`;
    const suffix = status ? (chinese ? `（${status}）` : ` (${status})`) : "";
    return `${workspace}${chinese ? "" : " "}${message}${suffix}`;
}

/**
 * Render the table summary from text fields using the current locale. The separate action area owns
 * navigation and invitation acceptance, keeping the summary itself free of nested controls.
 */
export function NoticeSummary({ row }: { row: InboxNotification }) {
    useAppLocale();
    const [heading, description, status] = summaryParts(row);
    return (
        <div className="vq-notice-summary">
            <strong>{heading}</strong>
            {description && <span>{description}</span>}
            {status && <span>{status}</span>}
        </div>
    );
}

/**
 * Builds a separate action area per business kind; viewing never implicitly accepts an invitation, and expired or
 * revoked invitations remain readable without an accept entry.
 */
export function NoticeActions({ row, details = false }: { row: InboxNotification; details?: boolean }) {
    const { openItem, accept, busy } = useInbox();
    return (
        <RowActions className="vq-notice-actions">
            {!details && (
                <IconButton
                    disabled={busy}
                    aria-label={tx("Go to notification target")}
                    tooltip={tx("Go to notification target")}
                    onClick={() => void openItem(row)}
                >
                    <svg
                        aria-hidden="true"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    >
                        <path d="M5 18v-4a4 4 0 0 1 4-4h10m-5-5 5 5-5 5" />
                    </svg>
                </IconButton>
            )}
            {row.kind === "WORKSPACE_INVITED" && row.invitationStatus === "PENDING" && (
                <Button disabled={busy} onClick={(event) => void accept(row, event.currentTarget)}>
                    {tx("Accept invitation")}
                </Button>
            )}
        </RowActions>
    );
}

/**
 * The mark-all-read button reads both shared snapshots and stays disabled during an active write or without an
 * unread watermark, avoiding cross-page modification of data that was not loaded.
 */
export function MarkInboxRead({ list, receivedAt = 0 }: { list?: InboxPage; receivedAt?: number }) {
    const { snapshot, snapshotTime, busy, markAll } = useInbox();
    // Prefer the larger exact delivery watermark when the page and overview disagree. With equal or
    // unavailable watermarks, the later snapshot can reflect read-state changes without a new delivery.
    const current =
        list && snapshot?.deliveryThrough && list.deliveryThrough && list.deliveryThrough !== snapshot.deliveryThrough
            ? BigInt(list.deliveryThrough) > BigInt(snapshot.deliveryThrough)
                ? list
                : snapshot
            : list && (!snapshot || receivedAt >= snapshotTime)
              ? list
              : snapshot;
    return (
        <Button
            tone="primary"
            disabled={busy || !current?.unreadCount}
            onClick={(event) => {
                if (current) void markAll(event.currentTarget, current);
            }}
        >
            {tx("Mark all as read")}
        </Button>
    );
}
