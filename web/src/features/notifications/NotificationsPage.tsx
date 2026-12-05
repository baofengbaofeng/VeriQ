/**
 * The personal inbox list keeps server-side pagination, and details and the list each verify current authorization;
 * switching filters preserves the account menu's unified unread count and read watermark.
 */
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { ApiError } from "../../transport/api";
import { Button } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import { TableViewport, Table, TableStateCell, DataTable } from "../../components/table-view";
import { TableFilters } from "../../components/TableFilters";
import { Panel } from "../../components/ui";
import { inboxKey, useInbox } from "./InboxProvider";
import { inboxRefreshInterval } from "./model";
import { MarkInboxRead, NoticeActions, NoticeSummary, NoticeTime, noticeTitle } from "./NoticeContent";
import { notificationApi } from "./transport";
import "./notifications.css";

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The standalone detail confirms access with the server through the notification ID and shows the body only once a
 * fresh snapshot is obtained; the link contains no private material needed to accept an invitation.
 */
function NotificationDetail({ id }: { id: string }) {
    const { owner, signal, opensDetail, liveUpdates, error, accessGeneration } = useInbox();
    const title = useRef<HTMLHeadingElement>(null);
    const details = useQuery({
        queryKey: [...inboxKey(owner), "detail", id, accessGeneration],
        queryFn: ({ signal: request }) =>
            notificationApi.detail(id, signal ? AbortSignal.any([request, signal]) : request),
        enabled: !!owner && !!signal && identifier.test(id),
        refetchOnMount: "always",
        refetchInterval: ({ state }) =>
            inboxRefreshInterval(
                liveUpdates,
                signal,
                state.status === "success" && state.data ? [state.data] : undefined,
                state.error instanceof ApiError ? state.error.status : undefined,
            ),
    });
    const unavailable = !identifier.test(id) || details.isError || (!signal && error);
    const authorized = !!signal && !signal.aborted && details.isSuccess && details.isFetchedAfterMount;
    useEffect(() => {
        if (authorized) title.current?.focus();
    }, [authorized]);
    return (
        <section className="vq-notification-detail" aria-label={tx("Notification details")}>
            <h2 ref={title} tabIndex={-1}>
                {tx("Notification details")}
            </h2>
            {unavailable && <p role="alert">{tx("This notification or its target is no longer available.")}</p>}
            {!unavailable && !authorized && <p role="status">{tx("Loading VeriQ…")}</p>}
            {authorized && (
                <>
                    <NoticeTime stamp={details.data.occurredAt} />
                    <NoticeSummary row={details.data} />
                    <NoticeActions row={details.data} details={opensDetail(details.data)} />
                </>
            )}
            <Link to="/notifications">{tx("Back to notifications")}</Link>
        </section>
    );
}

/**
 * The list page renders inside the original app shell, caches the requested page separately per current account
 * and filter parameters, and still shows only the server's current page when the unread set updates.
 */
export function NotificationsPage() {
    useAppLocale();
    const { owner, signal, openItem, itemHref, busy, liveUpdates, error, retry, accessGeneration } = useInbox();
    const [params] = useSearchParams();
    const [filter, setFilter] = useState("all");
    const [pageSize, setPageSize] = useState(25);
    const [selectedPage, setSelectedPage] = useState(1);
    const [search, setSearch] = useState("");
    const list = useQuery({
        queryKey: [...inboxKey(owner), "page", filter, pageSize, selectedPage, search, accessGeneration],
        queryFn: ({ signal: request }) =>
            notificationApi.list(
                pageSize,
                filter === "unread",
                signal ? AbortSignal.any([request, signal]) : request,
                selectedPage,
                search,
            ),
        enabled: !!owner && !!signal,
        refetchOnMount: "always",
        refetchInterval: ({ state }) =>
            inboxRefreshInterval(
                liveUpdates,
                signal,
                state.status === "success" ? state.data?.items : undefined,
                state.error instanceof ApiError ? state.error.status : undefined,
            ),
    });
    if (!owner) return <Navigate replace to="/login" />;
    const id = params.get("notificationId");
    const unavailable = list.isError || (!signal && error);
    const current = signal && !signal.aborted && !unavailable && list.isFetchedAfterMount ? list.data : undefined;
    const rows = current?.items ?? [];
    const label = tx("Notifications");

    return (
        <Panel title="Notifications" hideTitle>
            {id && <NotificationDetail key={id} id={id} />}
            <DataTable
                label={label}
                view={{
                    page: selectedPage,
                    pageCount: current?.totalPages || 1,
                    filteredCount: current?.total,
                    rows,
                    pageSize,
                    setPage: setSelectedPage,
                    search,
                    setSearch: (value) => {
                        setSearch(value);
                        setSelectedPage(1);
                    },
                    setPageSize: (size) => {
                        setPageSize(size);

                        setSelectedPage(1);
                    },
                }}
                searchLabel={label}
                busy={list.isPending || unavailable}
                actions={<MarkInboxRead list={current} receivedAt={list.dataUpdatedAt} />}
                beforeDownload={
                    <TableFilters
                        filters={[
                            {
                                label: tx("Filter notifications"),
                                value: filter,
                                choices: [
                                    ["all", tx("All notifications")],
                                    ["unread", tx("Unread notifications")],
                                ],
                                onChange: (value) => {
                                    setFilter(value);
                                    setSelectedPage(1);
                                },
                            },
                        ]}
                        onReset={() => {
                            setFilter("all");
                            setSearch("");
                            setSelectedPage(1);
                        }}
                    />
                }
            >
                {unavailable && (
                    <div className="vq-notification-empty">
                        <p role="alert">{tx("Unable to load notifications.")}</p>
                        <Button tone="secondary" onClick={() => (signal ? void list.refetch() : retry())}>
                            {tx("Retry")}
                        </Button>
                    </div>
                )}
                <TableViewport>
                    <Table appearance="standard" aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col">{tx("Notification type")}</th>
                                <th scope="col">{tx("Message")}</th>
                                <th scope="col">{tx("Time")}</th>
                                <th scope="col">{tx("Status")}</th>
                                <TableActionHeader scope="col" />
                            </tr>
                        </thead>
                        <tbody>
                            {rows.map((row) => (
                                <tr key={row.id}>
                                    <td>
                                        <Link
                                            to={itemHref(row)}
                                            className="vq-notification-row-title"
                                            aria-disabled={busy || undefined}
                                            onClick={(event) => {
                                                if (busy) {
                                                    event.preventDefault();
                                                    return;
                                                }
                                                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                                                    return;
                                                }
                                                event.preventDefault();
                                                void openItem(row);
                                            }}
                                        >
                                            {noticeTitle(row)}
                                        </Link>
                                    </td>
                                    <td>
                                        <NoticeSummary row={row} inline />
                                    </td>
                                    <td>
                                        <NoticeTime stamp={row.occurredAt} />
                                    </td>
                                    <td>{tx(row.readAt ? "Read" : "Unread")}</td>
                                    <TableActionCell>
                                        <NoticeActions row={row} />
                                    </TableActionCell>
                                </tr>
                            ))}
                            {!unavailable && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={5} className="vq-notification-empty" role="status">
                                        {tx(
                                            list.isPending
                                                ? "Loading VeriQ…"
                                                : search || filter !== "all"
                                                  ? "No matching notifications."
                                                  : "No notifications yet.",
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                        </tbody>
                    </Table>
                </TableViewport>
            </DataTable>
        </Panel>
    );
}
