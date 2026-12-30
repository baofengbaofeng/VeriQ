import { useEffect } from "react";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import { useInbox } from "./InboxProvider";
import type { InboxNotification } from "./model";
import { noticeMessage, noticeTitle } from "./NoticeContent";
import "./notifications.css";

// Limit concurrent notices without truncating the provider queue. Waiting entries remain eligible for
// reconciliation and receive their full display interval when promoted.
const visibleLimit = 3;
const displayTime = 8000;

/**
 * Own one dismissal timer for a stable delivery ID. A locale change or refreshed payload can update the
 * text without extending the display interval or dismissing an adjacent notice.
 */
function InboxAlert({ row, onDismiss }: { row: InboxNotification; onDismiss: (id: string) => void }) {
    const { language } = useAppLocale();
    const { id } = row;
    useEffect(() => {
        // Cancel the timer when access changes or a manual dismissal unmounts the notice. A late
        // timeout must not outlive the entry whose ID it captured.
        const timeout = window.setTimeout(() => onDismiss(id), displayTime);
        return () => window.clearTimeout(timeout);
    }, [id, onDismiss]);
    return (
        <div className="vq-inbox-alert">
            <svg className="vq-inbox-alert-icon" aria-hidden="true" width="20" height="20">
                <use href={`${icons}#bell`} />
            </svg>
            <div className="vq-inbox-alert-message" role="status">
                <strong>{noticeTitle(row)}</strong>
                <p>{noticeMessage(row, language)}</p>
            </div>
            <button
                type="button"
                className="vq-inbox-alert-close"
                aria-label={tx("Close")}
                onClick={() => onDismiss(id)}
            >
                <svg aria-hidden="true" width="16" height="16">
                    <use href={`${icons}#close`} />
                </svg>
            </button>
        </div>
    );
}

/**
 * Only mounted alerts start their timers. Dismissal promotes the next pending notice.
 */
export function NewInboxNotices() {
    const { alerts, dismissAlert } = useInbox();
    if (!alerts.length) return null;
    return (
        <div className="vq-inbox-alert-anchor">
            <div className="vq-inbox-alerts">
                {alerts.slice(0, visibleLimit).map((row) => (
                    <InboxAlert key={row.id} row={row} onDismiss={dismissAlert} />
                ))}
            </div>
        </div>
    );
}
