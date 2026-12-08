import { useLayoutEffect, useRef } from "react";
import { Button } from "../../../components/Button";
import { Spinner } from "../../../components/Spinner";
import { useDisplayTimestamp } from "../../../i18n/display-time-zone";
import { tx } from "../../../i18n/locale";
import type { AgentSchemas } from "../adapters";
import { AgentError } from "../feedback";

export function AgentSessionHistory({
    id,
    rows,
    selected,
    archived,
    onArchived,
    search,
    onSearch,
    onChoose,
    onBack,
    busy,
    error,
    onRetry,
    onMore,
    onLess,
}: {
    id: string;
    rows: AgentSchemas["AgentSessionDTOPageEnvelope"]["data"]["items"];
    selected?: string;
    archived: boolean;
    onArchived: (value: boolean) => void;
    search: string;
    onSearch: (value: string) => void;
    onChoose: (id: string) => void;
    onBack: () => void;
    busy: boolean;
    error: unknown;
    onRetry: () => void;
    onMore?: () => void;
    onLess?: () => void;
}) {
    const view = useRef<HTMLElement>(null);
    const timestamp = useDisplayTimestamp();
    useLayoutEffect(() => view.current?.focus({ preventScroll: true }), []);
    return (
        <section
            id={id}
            ref={view}
            tabIndex={-1}
            aria-label={tx("Session history")}
            className="vq-agent-session-history"
            onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                onBack();
            }}
        >
            <div className="vq-agent-history-heading">
                <strong>{tx("Session history")}</strong>
                <Button tone="ghost" onClick={onBack}>
                    {tx("Back to conversation")}
                </Button>
            </div>
            <div className="vq-agent-history-search">
                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
                    <path
                        d="m16 16 4 4m-9-2a7 7 0 1 0 0-14 7 7 0 0 0 0 14Z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinecap="round"
                    />
                </svg>
                <input
                    type="search"
                    autoComplete="off"
                    maxLength={254}
                    aria-label={tx("Search conversations")}
                    placeholder={tx("Search conversations")}
                    value={search}
                    onChange={(event) => onSearch(event.target.value)}
                />
            </div>
            <div className="vq-agent-history-filters">
                <Button tone="ghost" aria-pressed={!archived} onClick={() => onArchived(false)}>
                    {tx("Recent conversations")}
                </Button>
                <Button tone="ghost" aria-pressed={archived} onClick={() => onArchived(true)}>
                    {tx("Archived conversations")}
                </Button>
            </div>
            <div className="vq-agent-history-results" aria-busy={busy}>
                <AgentError error={error} retry={onRetry} />
                {busy && <Spinner label={tx("Loading VeriQ…")} />}
                {!busy && !error && rows.length === 0 && (
                    <p className="vq-agent-empty">{tx("No conversations found")}</p>
                )}
                {rows.length > 0 && (
                    <ul aria-label={tx("Conversations")}>
                        {rows.map((row) => (
                            <li key={row.id}>
                                <Button
                                    tone="ghost"
                                    aria-label={row.title}
                                    aria-current={row.id === selected ? "true" : undefined}
                                    onClick={() => onChoose(row.id)}
                                >
                                    {row.title}
                                    <time dateTime={row.createdAt}>{timestamp(row.createdAt)}</time>
                                </Button>
                            </li>
                        ))}
                    </ul>
                )}
                {(onMore || onLess) && (
                    <div className="vq-agent-history-filters">
                        {onLess && (
                            <Button tone="ghost" disabled={busy} onClick={onLess}>
                                {tx("Load less")}
                            </Button>
                        )}
                        {onMore && (
                            <Button tone="ghost" disabled={busy} onClick={onMore}>
                                {tx("Load more")}
                            </Button>
                        )}
                    </div>
                )}
            </div>
        </section>
    );
}
