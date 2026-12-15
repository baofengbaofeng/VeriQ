import assert from "node:assert/strict";
import test from "node:test";
import { controlRoute, controlView } from "../../src/transport/control";

test("session projections omit bearer credentials and leave workspace authorization to the server", () => {
    const user = { accountId: "e1", email: "person@example.test", token: "private", expiresAt: "later" };
    assert.equal(controlRoute("/auth/login", "POST"), "/login");
    assert.equal(controlRoute("/account", "GET"), "/me");
    assert.equal(controlRoute("/auth/logout", "POST"), "/logout");
    const session = controlView("/auth/login", "POST", user);
    assert.doesNotMatch(JSON.stringify(session), /private/);
    assert.equal((session as { user: { id: string } }).user.id, "e1");
});

test("device directory keeps server pages, total and identity, quota receipts keep their revision", () => {
    const list = "/workspaces/ws/runtimes?page=2&size=10";
    const response = { page: 2, size: 10, total: 11, items: [{ runtimeId: "local", name: "Box", online: true }] };
    assert.equal(controlRoute(list, "GET"), "/workspaces/ws/devices?page=2&size=10");
    const view = controlView(list, "GET", response) as {
        totalPages: number;
        items: { id: string; workspaceId: string }[];
    };
    assert.equal(view.totalPages, 2);
    assert.equal(view.items[0]?.id, "local");
    assert.equal(view.items[0]?.workspaceId, "ws");
    const write = "/workspaces/ws/devices/local/quota";
    const updated = { revision: 3, quota: 4 };
    assert.equal(controlRoute(write, "PUT"), write);
    assert.deepEqual(controlView(write, "PUT", updated), updated);
});

import { callbackLocation, desktopChallenge } from "../../src/transport/desktop-sign-in";

test("desktop sign-in rejects injected destinations, duplicate parameters and malformed challenges", () => {
    const fields = "#desktopChallenge=" + "a".repeat(43) + "&state=" + "b".repeat(32);
    assert.equal(desktopChallenge(fields + "&port=80"), undefined);
    assert.equal(desktopChallenge(fields + "&port=65536"), undefined);
    assert.equal(desktopChallenge(fields + "&port=5000&port=5001"), undefined);
    assert.equal(desktopChallenge(fields + "&port=5000@example.org"), undefined);
    assert.equal(desktopChallenge(fields + "&port=5000&url=https://example.org"), undefined);
    const approval = desktopChallenge(fields + "&port=5000");
    assert.ok(approval);
    assert.equal(
        callbackLocation(approval, "code"),
        "http://127.0.0.1:5000/callback?code=code&state=" + "b".repeat(32),
    );
});
