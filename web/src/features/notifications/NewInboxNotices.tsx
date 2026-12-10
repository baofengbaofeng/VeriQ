import { useCallback, useEffect, useRef, useState } from "react";
import { tx, useAppLocale } from "../../i18n/locale";
import icons from "../../styles/admin-icons.svg?no-inline";
import { useInbox } from "./InboxProvider";
import type { InboxNotification, InboxPage } from "./model";
import { noticeMessage, noticeTitle } from "./NoticeContent";
import "./notifications.css";

const visibleLimit = 3;
const displayTime = 8000;

function InboxAlert({ row, onDismiss }: { row: InboxNotification; onDismiss: (id: string) => void }) {
    const { language } = useAppLocale();
    const { id } = row;
    useEffect(() => {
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

function InboxAlerts({ snapshot }: { snapshot?: InboxPage }) {
    const last = useRef<{ items: InboxNotification[]; newest: number }>();
    const [visible, setVisible] = useState<string[]>([]);
    const dismiss = useCallback((id: string) => setVisible((current) => current.filter((entry) => entry !== id)), []);

    useEffect(() => {
        if (!snapshot) return;
        const previous = last.current;
        const { items } = snapshot;
        const newest = Math.max(previous?.newest ?? -Infinity, ...items.map((item) => Date.parse(item.occurredAt)));
        last.current = { items, newest };
        if (!previous) return;

        // The overview is ordered by delivery sequence. The first shared record separates new deliveries
        // from older rows that moved onto the page. Without an overlap, use the previous time high-water mark.
        const priorIds = new Set(previous.items.map((item) => item.id));
        const overlap = items.findIndex((item) => priorIds.has(item.id));
        const delivered = (
            overlap >= 0
                ? items.slice(0, overlap)
                : items.filter((item) => Date.parse(item.occurredAt) > previous.newest)
        )
            .filter((item) => !item.readAt)
            .map((item) => item.id);
        const unread = new Set(items.filter((item) => !item.readAt).map((item) => item.id));
        setVisible((current) =>
            [...new Set([...delivered, ...current])].filter((id) => unread.has(id)).slice(0, visibleLimit),
        );
    }, [snapshot]);

    const rows = visible.flatMap((id) => snapshot?.items.find((row) => row.id === id && !row.readAt) ?? []);
    if (!rows.length) return null;
    return (
        <div className="vq-inbox-alert-anchor">
            <div className="vq-inbox-alerts">
                {rows.map((row) => (
                    <InboxAlert key={row.id} row={row} onDismiss={dismiss} />
                ))}
            </div>
        </div>
    );
}

export function NewInboxNotices() {
    const { owner, snapshot, accessGeneration } = useInbox();
    return owner && accessGeneration ? <InboxAlerts key={`${owner}:${accessGeneration}`} snapshot={snapshot} /> : null;
}
