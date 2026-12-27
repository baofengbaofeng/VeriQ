import { useLayoutEffect, useRef } from "react";
import { Button } from "../../../components/Button";
import { SettingsPanel, SettingsTabList } from "../../../components/SettingsTabs";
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
    loadingMore,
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
    onBack?: () => void;
    busy: boolean;
    loadingMore: boolean;
    error: unknown;
    onRetry: () => void;
    onMore?: () => void;
    onLess?: () => void;
}) {
    const view = useRef<HTMLElement>(null);
    const more = useRef<HTMLButtonElement>(null);
    const less = useRef<HTMLButtonElement>(null);
    const paging = useRef<"more" | "less">();
    const timestamp = useDisplayTimestamp();
    const floating = !!onBack;
    useLayoutEffect(() => {
        if (floating) view.current?.focus({ preventScroll: true });
    }, [floating]);
    useLayoutEffect(() => {
        if (busy || !paging.current) return;
        const target = paging.current === "more" ? more.current : less.current;
        paging.current = undefined;
        // A boundary page removes its own trigger. Keep a user's newer focus choice during a slow read.
        if (document.activeElement === document.body) (target ?? less.current ?? more.current)?.focus();
    });
    return (
        <section
            id={id}
            ref={view}
            tabIndex={-1}
            aria-label={tx("Session history")}
            className="vq-agent-session-history"
            onKeyDown={(event) => {
                if (!onBack || event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                onBack();
            }}
        >
            {onBack && (
                <div className="vq-agent-history-heading">
                    <strong>{tx("Session history")}</strong>
                    <Button tone="ghost" onClick={onBack}>
                        {tx("Back to conversation")}
                    </Button>
                </div>
            )}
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
            <SettingsTabList
                tabs={[
                    { id: "recent", label: tx("Recent conversations"), icon: "nav-history" },
                    { id: "archived", label: tx(floating ? "Archived conversations" : "Archived"), icon: "archive" },
                ]}
                selected={archived ? "archived" : "recent"}
                label={tx("Session history")}
                prefix={id}
                variant="icons"
                activate={(tab) => onArchived(tab === "archived")}
            />
            {(["recent", "archived"] as const).map((tab) => (
                <SettingsPanel
                    key={tab}
                    prefix={id}
                    tab={tab}
                    selected={archived ? "archived" : "recent"}
                    className="vq-agent-history-results"
                >
                    {archived === (tab === "archived") && (
                        <div aria-busy={busy}>
                            <AgentError error={error} retry={onRetry} />
                            {busy && !rows.length && <Spinner label={tx("Loading VeriQ…")} />}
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
                                                tooltip={row.title}
                                                aria-current={row.id === selected ? "true" : undefined}
                                                onClick={() => onChoose(row.id)}
                                            >
                                                <span className="vq-agent-history-title">{row.title}</span>
                                                <time dateTime={row.createdAt}>{timestamp(row.createdAt)}</time>
                                            </Button>
                                        </li>
                                    ))}
                                </ul>
                            )}
                            {(onMore || onLess) && (
                                <div className="vq-agent-history-filters">
                                    {onLess && (
                                        <Button
                                            ref={less}
                                            tone="ghost"
                                            disabled={busy}
                                            onClick={() => {
                                                paging.current = "less";
                                                onLess();
                                            }}
                                        >
                                            {tx("Load less")}
                                        </Button>
                                    )}
                                    {onMore && (
                                        <Button
                                            ref={more}
                                            tone="ghost"
                                            disabled={busy}
                                            pendingLabel={loadingMore ? tx("Loading VeriQ…") : undefined}
                                            onClick={() => {
                                                paging.current = "more";
                                                onMore();
                                            }}
                                        >
                                            {tx("Load more")}
                                        </Button>
                                    )}
                                </div>
                            )}
                        </div>
                    )}
                </SettingsPanel>
            ))}
        </section>
    );
}
