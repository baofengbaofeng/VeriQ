/**
 * Test the native inbox's polling interval, authorization expiry, and parent-session cancellation; the browser
 * subscription keeps slow updates only while a pending invitation needs refreshing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
    alertFloor,
    inboxRefreshInterval,
    reconcileAlerts,
    type InboxNotification,
} from "../../../src/features/notifications/model.ts";

test("native inbox polls only an active authorized session and recovers on transient errors", () => {
    const controller = new AbortController();
    const pending = [{ kind: "WORKSPACE_INVITED", invitationStatus: "PENDING" }] as const;
    assert.equal(inboxRefreshInterval("poll", controller.signal), 30_000);
    assert.equal(inboxRefreshInterval("poll", controller.signal, undefined, 503), 30_000);
    for (const denied of [401, 403, 404, 410]) {
        assert.equal(inboxRefreshInterval("poll", controller.signal, undefined, denied), false);
    }
    assert.equal(inboxRefreshInterval("stream", controller.signal), false);
    assert.equal(inboxRefreshInterval("stream", controller.signal, pending), 30_000);
    assert.equal(inboxRefreshInterval("poll", undefined), false);
    controller.abort();
    assert.equal(inboxRefreshInterval("poll", controller.signal), false);
});

/**
 * Only new deliveries can enter the queue. Losing visibility also removes queued entries outside the first page.
 */
test("refresh removes read and revoked notices, keeps pending order and ignores restored old deliveries", () => {
    const base = 9007199254740992n;
    const notice = (n: number): InboxNotification => ({
        id: String(n),
        deliverySequence: String(base + BigInt(n)),
        kind: "AGENT_REPLY",
        readAt: null,
        occurredAt: "2026-12-13T00:00:00Z",
        sessionId: "session",
        sessionTitle: "Message",
        turnId: "turn",
        preview: "Reply",
        workspaceId: "workspace",
        workspaceName: "Workspace",
    });
    const first = reconcileAlerts(undefined, base, [notice(0)]);
    assert.deepEqual(first.pending, []);
    assert.equal(alertFloor(first), base);
    const delivered = reconcileAlerts(first, base + 4n, [4, 3, 2, 1].map(notice));
    assert.equal(alertFloor(delivered), base);
    const changed = reconcileAlerts(delivered, base + 5n, [
        notice(5),
        { ...notice(4), readAt: "2026-12-13T00:01:00Z" },
        notice(3),
        notice(2),
    ]);
    assert.deepEqual(
        changed.pending.map((row) => row.id),
        ["3", "2", "5"],
    );
    assert.equal(alertFloor(changed), base + 1n);
    const restored = reconcileAlerts(changed, base + 5n, [5, 4, 3, 2, 1, 0].map(notice));
    assert.deepEqual(restored, changed);
    assert.deepEqual(reconcileAlerts(restored, base + 5n, []).pending, []);
});
