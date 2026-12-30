import { pageQueryString } from "../../lib/page-query";
/**
 * Notification transport reuses the Web session and standard event-stream parsing; the connection only sends
 * invalidation signals, while content is read through separately authorized snapshot requests.
 */
import { EventSourceParserStream } from "eventsource-parser/stream";
import { ApiError, request, streamAuthorizationError, streamRequest, waitForStreamRetry } from "../../transport/api";
import type { AgentNotificationTarget, InboxNotification, InboxPage } from "./model";

const path = "/notifications";

/**
 * Use the authorized unread view in delivery order regardless of the user's table filters. A name sort
 * or a restricted kind selection cannot define the next alert watermark.
 */
function deliveryPage(signal: AbortSignal, page: number) {
    return request<InboxPage>(
        path + pageQueryString({ page, size: 25, unread: true, deliveryOrder: true }),
        "GET",
        undefined,
        signal,
    );
}

/**
 * Read only down to the oldest queued or newly delivered notice. A moving page boundary invalidates
 * the whole read so the next refresh starts from the last complete delivery watermark.
 */
async function overview(signal: AbortSignal, after?: bigint) {
    const head = await deliveryPage(signal, 1);
    // Keep the original head intact for the sidebar count and read-through token. Additional pages
    // extend only the candidate list needed for alert reconciliation.
    const deliveries = [...head.items];
    if (after !== undefined && head.deliveryThrough !== undefined) {
        for (let page = 2; page <= head.totalPages; page++) {
            const oldest = deliveries.at(-1)?.deliverySequence;
            // Pages run from newest to oldest. Once the last item reaches the first possible sequence
            // above the floor, no earlier page can contain a required delivery.
            if (!oldest || BigInt(oldest) <= after + 1n) break;
            const next = await deliveryPage(signal, page);
            // A page boundary can move when an item is read even if both the high watermark and total
            // look unchanged. Require the original revision and strictly decreasing sequence order
            // across the boundary.
            const first = next.items[0]?.deliverySequence;
            if (
                next.deliveryRevision !== head.deliveryRevision ||
                next.deliveryThrough !== head.deliveryThrough ||
                next.total !== head.total ||
                next.page !== page ||
                !first ||
                BigInt(first) >= BigInt(oldest)
            )
                throw new Error("Inbox changed during delivery paging");
            deliveries.push(...next.items);
        }
    }
    return { head, deliveries };
}

/**
 * All writes reuse the existing session CSRF request header; list filtering and pagination use only the page
 * number and filter conditions submitted by the current UI.
 */
export const notificationApi = {
    overview,
    /**
     * Request the filtered display page independently of the unread overview. An empty kind selection
     * and the all-items tab omit their filters so the service can return the full authorized set.
     */
    list: (
        size: number,
        unread: boolean,
        signal: AbortSignal,
        page = 1,
        q?: string,
        kinds?: readonly string[],
        sort?: string,
    ) =>
        request<InboxPage>(
            path + pageQueryString({ size, sort, unread: unread || undefined, page, q, kinds: kinds?.join(",") }),
            "GET",
            undefined,
            signal,
        ),
    /**
     * Resolve a notification by opaque ID for preview or direct navigation without marking it read.
     */
    detail: (id: string, signal: AbortSignal) =>
        request<InboxNotification>(`${path}/${encodeURIComponent(id)}`, "GET", undefined, signal),
    /**
     * Return the newly authorized notification after marking it read. Use that receipt to select the
     * navigation target even if the list row still exists in cache.
     */
    read: (id: string, signal: AbortSignal) =>
        request<InboxNotification>(`${path}/${encodeURIComponent(id)}/read`, "POST", {}, signal),
    /**
     * Limit the bulk write to the server's read-through token captured at the click. Later deliveries
     * can remain unread while this operation is pending.
     */
    readAll: (through: string, signal: AbortSignal) =>
        request<{ updated: number }>(`${path}/read-all`, "POST", { through }, signal),
    /**
     * Accept a pending invitation by notification ID under the current account. The UI never needs to
     * recover the original invitation credential.
     */
    accept: (id: string, signal: AbortSignal) =>
        request<{ workspaceId: string }>(`${path}/${encodeURIComponent(id)}/accept`, "POST", {}, signal),
};

/**
 * The displayed receipt carries only the current conversation's three identifiers; the actual submission is
 * triggered by visibility observation, and the same round can be acknowledged idempotently by the server.
 */
export async function acknowledgeAgentReply(target: AgentNotificationTarget, signal: AbortSignal): Promise<void> {
    await request<{ acknowledged: boolean }>(`${path}/agent-seen`, "POST", target, signal);
}

/**
 * Each connection's first frame re-reads the current snapshot; after a network drop it uses capped backoff, and
 * if the server explicitly rejects the current connection, the subscription ends.
 */
export async function observeInbox(invalidate: () => void, signal: AbortSignal): Promise<void> {
    let wait = 1000;
    while (!signal.aborted) {
        try {
            const response = await streamRequest(`${path}/stream`, {}, signal);
            if (!response.body) throw new Error("Notification stream is unavailable");
            // Parse incrementally with a bounded event buffer. A malformed or oversized frame ends this
            // connection so the next successful connection can refresh an authoritative snapshot.
            const reader = response.body
                .pipeThrough(new TextDecoderStream())
                .pipeThrough(new EventSourceParserStream({ maxBufferSize: 4096, onError: "terminate" }))
                .getReader();
            try {
                // The revision is an invalidation marker maintained by the server; the browser only needs to recognize
                // duplicate frames within this connection, and always performs a first refresh after a reconnect.
                let revision: string | undefined;
                while (!signal.aborted) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    // An already open stream can lose access after the HTTP handshake. Preserve the
                    // original response identity when classifying this late authorization frame.
                    if (value.event === "authorization")
                        throw streamAuthorizationError(response, JSON.parse(value.data));
                    if (value.event !== "inbox") continue;
                    const next = (JSON.parse(value.data) as { revision?: unknown }).revision;
                    if (typeof next === "string" && next !== revision) {
                        revision = next;
                        wait = 1000;
                        invalidate();
                    }
                }
            } finally {
                // Release both the underlying stream and the reader lock before backing off.
                // Navigation, parser failure and explicit permission loss share this cleanup path.
                await reader.cancel().catch(() => undefined);
                reader.releaseLock();
            }
        } catch (error) {
            if (signal.aborted) return;
            // Authorization failure should refresh the owning view once and end this subscription.
            // Automatic reconnects would repeat the same denied operation until credentials change.
            if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
                invalidate();
                return;
            }
        }
        if (!signal.aborted) await waitForStreamRetry(wait, signal);
        // Back off repeated transport failures up to the cap. Only a recognized revision resets the
        // delay, so a service that repeatedly closes before its first event cannot force rapid
        // reconnects.
        wait = Math.min(wait * 2, 15000);
    }
}
