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
import { retryTable } from "../../components/ErrorState";
import { useRef, useState } from "react";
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

/**
 * Only a transient read failure offers another request under the same active account.
 */
function DetailError({ error, retry }: { error: unknown; retry?: () => void }) {
    const temporary =
        !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;
    if (!retry || !temporary)
        return <span role="alert">{tx("This notification or its target is no longer available.")}</span>;
    return (
        <div className="vq-notification-empty">
            <p role="alert">{tx("Unable to load notifications.")}</p>
            <Button tone="secondary" onClick={retry}>
                {tx("Retry")}
            </Button>
        </div>
    );
}

/**
 * Fetch only while mounted in the open popover. Never mark an item read on hover.
 */
function ReplyContent({ row }: { row: Extract<InboxNotification, { kind: "AGENT_REPLY" }> }) {
    const { owner, signal, accessGeneration } = useInbox();
    // Tie the preview to this access generation. Discard unused reply data immediately after the
    // popover closes so reopening it requires another authorized read.
    const detail = useQuery({
        queryKey: [...inboxKey(owner), "reply", row.id, accessGeneration],
        enabled: !!signal && !signal.aborted,
        queryFn: ({ signal: request }) =>
            notificationApi.detail(row.id, signal ? AbortSignal.any([signal, request]) : request),
        gcTime: 0,
        retry: false,
        refetchOnMount: "always",
    });
    if (!signal || signal.aborted) return <DetailError error={null} />;
    if (detail.isError && !detail.isFetching)
        return <DetailError error={detail.error} retry={() => void detail.refetch({ cancelRefetch: false })} />;
    if (detail.isError || !detail.isFetchedAfterMount || !detail.data)
        return <Spinner size="compact" label={tx("Loading VeriQ…")} />;
    // A reused list position can now point to a different conversation turn. Verify both the workspace
    // and turn before rendering Markdown returned by the detail request.
    const reply = detail.data;
    if (reply.kind !== "AGENT_REPLY" || reply.turnId !== row.turnId || reply.workspaceId !== row.workspaceId)
        return <DetailError error={null} />;
    return (
        <>
            <div>
                {reply.workspaceName} · {reply.sessionTitle}
            </div>
            <Markdown>{reply.preview}</Markdown>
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
    const back = useRef<HTMLAnchorElement>(null);
    // Reject malformed deep-link IDs before dispatch. Including the current access generation prevents
    // an earlier successful read from satisfying a later permission check.
    const details = useQuery({
        queryKey: [...inboxKey(owner), "detail", id, accessGeneration],
        queryFn: ({ signal: request }) =>
            notificationApi.detail(id, signal ? AbortSignal.any([request, signal]) : request),
        enabled: !!owner && !!signal && !signal.aborted && identifier.test(id),
        refetchOnMount: "always",
        refetchInterval: ({ state }) =>
            inboxRefreshInterval(
                liveUpdates,
                signal,
                state.status === "success" && state.data ? [state.data] : undefined,
                state.error instanceof ApiError ? state.error.status : undefined,
            ),
    });
    const unavailable = !identifier.test(id) || (details.isError && !details.isFetching) || (!signal && error);
    // Hide stale detail data while a fresh mount establishes access. A populated cache alone cannot
    // authorize displaying the notification after the user changes accounts.
    const authorized = !!signal && !signal.aborted && details.isSuccess && details.isFetchedAfterMount;
    return (
        <section className="vq-notification-detail" aria-label={tx("Notification details")}>
            <h2>{tx("Notification details")}</h2>
            {unavailable && (
                <DetailError
                    error={details.error}
                    retry={
                        signal && !signal.aborted && details.isError
                            ? () => {
                                  back.current?.focus({ preventScroll: true });
                                  void details.refetch({ cancelRefetch: false });
                              }
                            : undefined
                    }
                />
            )}
            {!unavailable && !authorized && <Spinner size="compact" label={tx("Loading VeriQ…")} />}
            {authorized && (
                <>
                    <NoticeTime stamp={details.data.occurredAt} />
                    <NoticeSummary row={details.data} />
                    <NoticeActions row={details.data} details={opensDetail(details.data)} />
                </>
            )}
            <Link ref={back} to="/notifications">
                {tx("Back to notifications")}
            </Link>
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
    // Send all display filters and sort terms with the paging request. The server must apply them
    // before computing totals, while the shared unread indicator remains unfiltered.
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
    // A page belongs to one account, access generation and ordered filter selection. Include every
    // input to prevent a late response from populating a table after its sort or filters change.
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
    // Do not display the last successful rows after a denied refresh or aborted lifetime. Restrict both
    // table contents and bulk actions to a snapshot obtained since this mount.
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
                    readFailed: unavailable,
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
                <TableViewport className="vq-notification-viewport">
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
                            {unavailable && (
                                <tr>
                                    <TableStateCell colSpan={5}>
                                        <div role="alert" className="vq-query-error">
                                            <span>{tx("Unable to load notifications.")}</span>
                                            <Button
                                                tone="secondary"
                                                onClick={(event) =>
                                                    retryTable(event.currentTarget, signal ? list.refetch : retry)
                                                }
                                            >
                                                {tx("Retry")}
                                            </Button>
                                        </div>
                                    </TableStateCell>
                                </tr>
                            )}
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
