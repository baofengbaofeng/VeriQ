/**
 * Test the native inbox's polling interval, authorization expiry, and parent-session cancellation; the browser
 * subscription keeps slow updates only while a pending invitation needs refreshing.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { inboxRefreshInterval } from "../../../src/features/notifications/model.ts";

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
