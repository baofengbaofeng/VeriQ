import { Tooltip } from "../../components/Tooltip";
import { Button as PopoverTrigger, Dialog, DialogTrigger, Heading, OverlayArrow, Popover } from "react-aria-components";
import { useDisplayTimeZone } from "../../i18n/display-time-zone";
/**
 * The list and detail view reuse the same notification summaries and actions; wording comes from the constrained
 * event kinds, and user and model text is rendered only as plain nodes.
 */
import { RowActions } from "../../components/TableActions";
import { Button, IconButton } from "../../components";
import { tx, useAppLocale, type AppLanguage } from "../../i18n/locale";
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
 * Notification times display in the selected zone while the machine-readable dateTime retains the original instant.
 */
export function NoticeTime({ stamp }: { stamp: string }) {
    const timeZone = useDisplayTimeZone();
    const { language } = useAppLocale();
    const label = new Intl.DateTimeFormat(language, {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone,
    }).format(new Date(stamp));
    return (
        <Tooltip content={label}>
            <time className="vq-notice-time" dateTime={stamp}>
                {label}
            </time>
        </Tooltip>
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

export function noticeMessage(row: InboxNotification, language: AppLanguage) {
    const [heading, description, status] = summaryParts(row);
    const chinese = language === "zh";
    let message = heading;
    if (row.kind === "WORKSPACE_INVITED") message = description;
    if (row.kind === "AGENT_REPLY" && description) {
        message = `${heading}${chinese ? "：" : ": "}${description}`;
    }
    const workspace = chinese ? `【${row.workspaceName}】` : `[${row.workspaceName}]`;
    const suffix = status ? (chinese ? `（${status}）` : ` (${status})`) : "";
    return `${workspace}${chinese ? "" : " "}${message}${suffix}`;
}

export function NoticeMessageCell({ row }: { row: InboxNotification }) {
    const { language } = useAppLocale();
    const message = noticeMessage(row, language);
    return (
        <DialogTrigger>
            <PopoverTrigger className="vq-notice-message-trigger">{message}</PopoverTrigger>
            <Popover className="vq-notice-popover" placement="top" offset={8}>
                <OverlayArrow className="vq-notice-popover-arrow" />
                <Dialog className="vq-notice-popover-body">
                    <Heading level={2} slot="title">
                        {noticeTitle(row)}
                    </Heading>
                    <p>{message}</p>
                </Dialog>
            </Popover>
        </DialogTrigger>
    );
}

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
            {!details && (
                <IconButton
                    disabled={busy}
                    aria-label={tx(viewLabel)}
                    tooltip={tx(viewLabel)}
                    onClick={() => void openItem(row)}
                >
                    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                        <use href={`${icons}#view`} />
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
