/**
 * The list and detail view reuse the same notification summaries and actions; wording comes from the constrained
 * event kinds, and user and model text is rendered only as plain nodes.
 */
import { RowActions } from "../../components/TableActions";
import { Button, IconButton } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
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
 * Show a single-line list summary and expose its full text when clipped.
 */
export function NoticeSummary({ row, inline = false }: { row: InboxNotification; inline?: boolean }) {
    const { language } = useAppLocale();
    const [heading, description, status] = summaryParts(row);
    if (inline) {
        const chinese = language === "zh";
        let message = heading;
        if (row.kind === "WORKSPACE_INVITED") message = description;
        if (row.kind === "AGENT_REPLY" && description) {
            message = `${heading}${chinese ? "：" : ": "}${description}`;
        }
        const workspace = chinese ? `【${row.workspaceName}】` : `[${row.workspaceName}]`;
        const suffix = status ? (chinese ? `（${status}）` : ` (${status})`) : "";
        const text = `${workspace}${chinese ? "" : " "}${message}${suffix}`;
        return (
            <div className="vq-notice-summary-inline" title={text}>
                {text}
            </div>
        );
    }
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
    const { openItem, opensDetail, accept, busy } = useInbox();
    const viewLabel = opensDetail(row)
        ? "View"
        : row.kind === "RUN_STARTED"
          ? "View run"
          : row.kind === "RUN_FINISHED"
            ? "View report"
            : "View";
    return (
        <RowActions className="vq-notice-actions">
            {!details && viewLabel === "View report" && (
                <IconButton
                    disabled={busy}
                    aria-label={tx(viewLabel)}
                    title={tx(viewLabel)}
                    onClick={() => void openItem(row)}
                >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                        <use href={`${icons}#view`} />
                    </svg>
                </IconButton>
            )}
            {!details && viewLabel !== "View report" && (
                <Button tone="secondary" disabled={busy} onClick={() => void openItem(row)}>
                    {tx(viewLabel)}
                </Button>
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
    const current = list && (!snapshot || receivedAt >= snapshotTime) ? list : snapshot;
    return (
        <Button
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
