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
 * All writes reuse the existing session CSRF request header; list filtering and pagination use only the page
 * number and filter conditions submitted by the current UI.
 */
export const notificationApi = {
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
    detail: (id: string, signal: AbortSignal) =>
        request<InboxNotification>(`${path}/${encodeURIComponent(id)}`, "GET", undefined, signal),
    read: (id: string, signal: AbortSignal) =>
        request<InboxNotification>(`${path}/${encodeURIComponent(id)}/read`, "POST", {}, signal),
    readAll: (through: string, signal: AbortSignal) =>
        request<{ updated: number }>(`${path}/read-all`, "POST", { through }, signal),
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
                await reader.cancel().catch(() => undefined);
                reader.releaseLock();
            }
        } catch (error) {
            if (signal.aborted) return;
            if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
                invalidate();
                return;
            }
        }
        if (!signal.aborted) await waitForStreamRetry(wait, signal);
        wait = Math.min(wait * 2, 15000);
    }
}
