import assert from "node:assert/strict";
import test from "node:test";
import { controlInput, controlRoute, controlView } from "../../src/transport/control";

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

import { conversationRequest, conversationView } from "../../src/transport/conversations";

test("preference projections preserve client language, sorts and timezone", () => {
    const value = { language: "zh", timeZone: "Asia/Shanghai", sorts: { sessions: "createdAt:desc" } };
    for (const method of ["GET", "PATCH"]) assert.equal(controlView("/account/preferences", method, value), value);
});

test("provider state follows the authorized policy and active aliases", () => {
    const view = (policy: null | { provider: string }) =>
        conversationView("ws", "providers", { providers: ["example"], policy });
    assert.deepEqual(view(null), {
        defaultProviderId: null,
        agentProviderId: null,
        resolvedProviderId: null,
        providerStatus: "UNCONFIGURED",
    });
    assert.deepEqual(view({ provider: "example" }), {
        defaultProviderId: "example",
        agentProviderId: null,
        resolvedProviderId: "example",
        providerStatus: "READY",
    });
    assert.deepEqual(view({ provider: "removed" }), {
        defaultProviderId: "removed",
        agentProviderId: null,
        resolvedProviderId: "removed",
        providerStatus: "UNAVAILABLE",
    });
});

test("private conversation paging keeps search, archive and session scope", () => {
    const root = "/workspaces/ws/agent/sessions";
    const result = conversationRequest(root + "?archived=true&page=2&size=10&q=project+scope", "GET");
    assert.equal(result?.route, "/workspaces/ws/ai/conversations");
    assert.deepEqual(result?.data, { archived: true, page: 2, size: 10, q: "project scope" });
    const page = { items: [{ id: "one", title: "Project scope", archived: 1 }], page: 2, size: 10, total: 11 };
    assert.deepEqual(result?.project(page), {
        ...page,
        items: [{ id: "one", title: "Project scope", workspaceId: "ws", archived: true }],
        totalPages: 2,
    });
    assert.deepEqual(conversationRequest(root + "/one", "PATCH", { title: "new", id: "two" })?.data, {
        id: "one",
        title: "new",
    });
    assert.deepEqual(conversationRequest(root + "/one/turns?page=2&size=50", "GET")?.data, {
        conversationId: "one",
        page: 2,
        size: 50,
    });
    assert.equal(conversationRequest(root + "/one/turns", "POST"), undefined);
});

test("employee identity and personal device policy survive the control projection", () => {
    const identity = {
        accountId: "a",
        displayName: "Test employee",
        systemAdmin: true,
        email: "employee@example.test",
    };
    assert.deepEqual(controlView("/account", "GET", identity), {
        id: "a",
        displayName: "Test employee",
        systemAdmin: true,
        email: identity.email,
        disabled: false,
        createdAt: undefined,
    });
    const item = {
        runtimeId: "d",
        name: "QA Linux",
        online: false,
        ownerId: "a",
        ownerType: "USER",
        canManage: true,
        sharedWithWorkspace: false,
        sharedWithUserIds: ["b"],
        lastSeenAt: "2026-12-02T10:14:00Z",
    };
    const path = "/workspaces/w/runtimes/d";
    assert.equal(controlRoute(path + "/grants", "PUT"), "/workspaces/w/devices/d/grants");
    const device = controlView(path, "GET", item) as Record<string, unknown>;
    for (const field of [
        "ownerId",
        "ownerType",
        "canManage",
        "sharedWithWorkspace",
        "sharedWithUserIds",
        "lastSeenAt",
    ] as const)
        assert.deepEqual(device[field], item[field]);
    assert.deepEqual(controlView(path + "/grants", "PUT", item), device);
});

test("workspace receipts preserve the immutable key, server timestamp and displayed revision", () => {
    const data = {
        workspaceId: "w1",
        key: "qa_1",
        name: "QA",
        role: "ADMIN",
        revision: 2,
        createdAt: "2026-01-01T00:00:00Z",
    };
    const expected = {
        id: "w1",
        key: "qa_1",
        name: "QA",
        role: "ADMIN",
        revision: 2,
        createdAt: data.createdAt,
        archived: false,
    };
    assert.deepEqual(controlView("/workspaces", "POST", data), expected);
    assert.deepEqual(controlView("/workspaces/w1", "PATCH", data), expected);
    assert.deepEqual(controlView("/workspaces/w1", "GET", data), expected);
});

test("workspace operations carry an operation UUID and preserve the selected revision on replay", () => {
    const draft = { key: "qa_1", name: "QA" };
    const create = controlInput("/workspaces", "POST", draft) as { requestId: string };
    assert.match(create.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(controlInput("/workspaces", "POST", create), create);
    const edit = controlInput("/workspaces/w1", "PATCH", { name: "QA2", expectedRevision: 2 }) as {
        requestId: string;
        expectedRevision: number;
    };
    assert.equal(edit.expectedRevision, 2);
    assert.notEqual(edit.requestId, create.requestId);
    assert.equal(controlInput("/workspaces/w1/members", "POST", draft), draft);
});
