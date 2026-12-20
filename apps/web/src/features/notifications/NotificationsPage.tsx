import { useTableSort } from "../../components/table-sort";
import { PageLoading } from "../../components/PageLoading";
/**
 * The personal inbox list keeps server-side pagination, and details and the list each verify current authorization;
 * switching filters preserves the account menu's unified unread count and read watermark.
 */
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { TopPopover } from "../../components/TopPopover";
import { Spinner } from "../../components/Spinner";
import { Markdown } from "../agent/conversation/Markdown";
import type { InboxNotification } from "./model";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, Navigate, useSearchParams } from "react-router-dom";
import { ApiError } from "../../transport/api";
import { Button } from "../../components";
import { tx, useAppLocale } from "../../i18n/locale";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { TableViewport, Table, TableBody, TableStateCell, DataTable } from "../../components/table-view";
import { StatusTag } from "../../components/StatusTag";
import { TableFilters } from "../../components/TableFilters";
import { Panel } from "../../components/ui";
import { inboxKey, useInbox } from "./InboxProvider";
import { inboxRefreshInterval } from "./model";
import {
    MarkInboxRead,
    NoticeActions,
    noticeMessage,
    noticeTitles,
    NoticeSummary,
    NoticeTime,
    noticeTitle,
} from "./NoticeContent";
import { notificationApi } from "./transport";
import "./notifications.css";

/** Fetch only while mounted in the open popover. Never mark an item read on hover. */
function ReplyContent({ row }: { row: Extract<InboxNotification, { kind: "AGENT_REPLY" }> }) {
    const { owner, signal, accessGeneration } = useInbox();
    const detail = useQuery({
        queryKey: [...inboxKey(owner), "reply", row.id, accessGeneration],
        enabled: !!signal && !signal.aborted,
        queryFn: ({ signal: request }) =>
            notificationApi.detail(row.id, signal ? AbortSignal.any([signal, request]) : request),
        gcTime: 0,
        retry: false,
        refetchOnMount: "always",
    });
    if (!signal || signal.aborted || detail.isError)
        return <span role="alert">{tx("This notification or its target is no longer available.")}</span>;
    if (!detail.isFetchedAfterMount || !detail.data) return <Spinner size="compact" label={tx("Loading VeriQ…")} />;
    const reply = detail.data;
    if (reply.kind !== "AGENT_REPLY" || reply.turnId !== row.turnId || reply.workspaceId !== row.workspaceId)
        return <span role="alert">{tx("This notification or its target is no longer available.")}</span>;
    return (
        <>
            <div>
                {reply.workspaceName} · {reply.sessionTitle}
            </div>
            <Markdown staticTables>{reply.preview}</Markdown>
        </>
    );
}

const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The standalone detail confirms access with the server through the notification ID and shows the body only once a
 * fresh snapshot is obtained; the link contains no private material needed to accept an invitation.
 */
function NotificationDetail({ id }: { id: string }) {
    const { owner, signal, opensDetail, liveUpdates, error, accessGeneration } = useInbox();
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
    return (
        <section className="vq-notification-detail" aria-label={tx("Notification details")}>
            <h2>{tx("Notification details")}</h2>
            {unavailable && <p role="alert">{tx("This notification or its target is no longer available.")}</p>}
            <PageLoading pending={!unavailable && !authorized} initialOnly />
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
    const timestamp = useTableTimestamp();
    const { language } = useAppLocale();
    const { owner, signal, liveUpdates, error, retry, accessGeneration } = useInbox();
    const [params] = useSearchParams();
    const [filter, setFilter] = useState("all");
    const [kinds, setKinds] = useState<string[]>([]);
    const [pageSize, setPageSize] = useState(10);
    const [selectedPage, setSelectedPage] = useState(1);
    const [search, setSearch] = useState("");
    const sort = useTableSort({
        table: "notifications",
        fields: { time: tx("Time"), read: tx("Status"), kind: tx("Notification type") },
    });
    const readNotifications = (page: number, size: number, request: AbortSignal) =>
        notificationApi.list(
            size,
            filter === "unread",
            signal ? AbortSignal.any([request, signal]) : request,
            page,
            search,
            kinds,
            sort.value,
        );
    const list = useQuery({
        queryKey: [
            ...inboxKey(owner),
            "page",
            filter,
            kinds,
            pageSize,
            selectedPage,
            search,
            accessGeneration,
            sort.value,
        ],
        queryFn: ({ signal }) => readNotifications(selectedPage, pageSize, signal),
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
    const loading = !current && !unavailable;
    const rows = current?.items ?? [];
    const label = tx("Notifications");

    return (
        <Panel title="Notifications" hideTitle>
            <PageLoading pending={loading} initialOnly />
            {id && <NotificationDetail key={id} id={id} />}
            <DataTable
                label={label}
                view={{
                    sort: {
                        ...sort,
                        update: (...args) => {
                            setSelectedPage(1);
                            sort.update(...args);
                        },
                    },
                    exportSource: {
                        key: JSON.stringify([owner, filter, kinds, search, accessGeneration, sort.value]),
                        read: readNotifications,
                    },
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
                busy={list.isFetching || unavailable}
                exportAllowed={!!current && list.isSuccess}
                exportColumns={[
                    { label: tx("Notification type"), value: (row) => noticeTitle(row) },
                    { label: tx("Message"), value: (row) => noticeMessage(row, language) },
                    { label: tx("Time"), value: (row) => timestamp(row.occurredAt) },
                    { label: tx("Status"), value: (row) => tx(row.readAt ? "Read" : "Unread") },
                ]}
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
                            {
                                label: tx("Notification type"),
                                multiple: true,
                                value: kinds,
                                choices: Object.entries(noticeTitles).map(
                                    ([kind, title]) => [kind, tx(title)] as const,
                                ),
                                onChange: (values) => {
                                    setKinds(values);
                                    setSelectedPage(1);
                                },
                            },
                        ]}
                        onReset={() => {
                            setFilter("all");
                            setKinds([]);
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
                <TableViewport className="vq-notification-viewport" pinEdges={false}>
                    <Table className="vq-notification-table" appearance="standard" aria-label={label}>
                        <thead>
                            <tr>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Notification type")}
                                </th>
                                <th scope="col">{tx("Message")}</th>
                                <th scope="col" className="vq-table-compact">
                                    {tx("Time")}
                                </th>
                                <th scope="col" className="vq-table-center vq-table-compact">
                                    {tx("Status")}
                                </th>
                                <TableActionHeader scope="col" />
                            </tr>
                        </thead>
                        <TableBody columns={5} loading={loading} loadingLabel={tx("Loading VeriQ…")}>
                            {rows.map((row) => (
                                <tr key={row.id}>
                                    <td className="vq-notice-kind">{noticeTitle(row)}</td>
                                    <td className="vq-table-summary">
                                        <TopPopover
                                            className="vq-message-trigger"
                                            trigger={noticeMessage(row, language)}
                                            title={noticeTitle(row)}
                                        >
                                            {row.kind === "AGENT_REPLY" ? (
                                                <ReplyContent row={row} />
                                            ) : (
                                                noticeMessage(row, language)
                                            )}
                                        </TopPopover>
                                    </td>
                                    <td>
                                        <NoticeTime stamp={row.occurredAt} />
                                    </td>
                                    <td>
                                        <StatusTag tone={row.readAt ? "neutral" : "accent"}>
                                            {tx(row.readAt ? "Read" : "Unread")}
                                        </StatusTag>
                                    </td>
                                    <TableActionCell>
                                        <NoticeActions row={row} />
                                    </TableActionCell>
                                </tr>
                            ))}
                            {!unavailable && !rows.length && (
                                <tr>
                                    <TableStateCell colSpan={5} className="vq-notification-empty" role="status">
                                        {tx(
                                            search || filter !== "all" || kinds.length
                                                ? "No matching notifications."
                                                : "No notifications yet.",
                                        )}
                                    </TableStateCell>
                                </tr>
                            )}
                        </TableBody>
                    </Table>
                </TableViewport>
            </DataTable>
        </Panel>
    );
}
