import assert from "node:assert/strict";
import test from "node:test";
import { installHostTransport, request, usesHostTransport } from "../../../src/transport/api";
import { workspaceApi } from "../../../src/features/workspaces/adapters";
import { controlInput, controlRoute, controlView } from "../../../src/transport/control";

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

import { callbackLocation, desktopChallenge } from "../../../src/transport/desktop-sign-in";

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

test("preference projections preserve client language, sorts and timezone", () => {
    const value = { language: "zh", timeZone: "Asia/Shanghai", sorts: { sessions: "createdAt:desc" } };
    for (const method of ["GET", "PATCH"]) assert.equal(controlView("/account/preferences", method, value), value);
});

test("assistant settings use the workspace selection with the dedicated provider and image capability", () => {
    const path = "/workspaces/ws/agent/settings";
    const settings = {
        defaultProviderId: "default",
        agentProviderId: "dedicated",
        resolvedProviderId: "dedicated",
        providerStatus: "READY",
        supportsImages: true,
    };
    for (const method of ["GET", "PUT"]) {
        assert.equal(controlRoute(path, method), path);
        assert.equal(controlView(path, method, settings), settings);
    }
});

test("private conversation reads preserve server paging and writes preserve the turn request ID", () => {
    const root = "/workspaces/ws/agent/sessions";
    const path = root + "?archived=true&page=2&size=10&q=project+scope";
    const page = {
        items: [{ id: "one", title: "Project scope", workspaceId: "ws", archived: true }],
        page: 2,
        size: 10,
        total: 11,
        totalPages: 2,
    };
    assert.equal(controlRoute(path, "GET"), path);
    assert.equal(controlView(path, "GET", page), page);
    const data = { requestId: crypto.randomUUID(), text: "Project scope" };
    for (const route of [root + "/one/turns", root + "/one/turns/stream"]) {
        assert.equal(controlRoute(route, "POST"), route);
        assert.equal(controlInput(route, "POST", data), data);
    }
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
    const reported = { os: "linux", arch: "x64", browsers: ["chromium"] };
    const withInventory = { ...item, engineId: "0.1", capabilities: reported };
    assert.deepEqual((controlView(path, "GET", withInventory) as Record<string, unknown>).capabilities, {
        ...reported,
        engineVersion: "0.1",
    });
    const pending = controlView(path, "GET", { ...withInventory, capabilities: null }) as Record<string, unknown>;
    assert.deepEqual(pending.capabilities, { engineVersion: "0.1", browsers: [] });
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
        archivedEnvironment: false,
    };
    assert.deepEqual(controlView("/workspaces", "POST", data), expected);
    assert.deepEqual(controlView("/workspaces/w1", "PATCH", data), expected);
    assert.deepEqual(controlView("/workspaces/w1", "GET", data), expected);
});

test("workspace operations carry an operation UUID and preserve the selected revision on replay", () => {
    const draft = { key: "qa_1", name: "QA" };
    assert.throws(() => controlInput("/workspaces", "POST", draft), /WORKSPACE_REQUEST_ID_REQUIRED/);
    const create = { ...draft, requestId: crypto.randomUUID() };
    assert.equal(controlInput("/workspaces", "POST", create), create);
    const edit = { name: "QA2", expectedRevision: 2, requestId: crypto.randomUUID() };
    assert.equal(controlInput("/workspaces/w1", "PATCH", edit), edit);
    assert.equal(edit.expectedRevision, 2);
    assert.notEqual(edit.requestId, create.requestId);
    assert.equal(controlInput("/workspaces/w1/members", "POST", draft), draft);
});

test("host transport forwards workspace request IDs and plan trigger headers unchanged", async () => {
    const received: unknown[] = [];
    const unexpected = async (): Promise<never> => {
        throw new Error("unexpected transport");
    };
    assert.equal(usesHostTransport(), false);
    installHostTransport({
        json: async (path, method, data, _signal, headers) => {
            received.push([path, method, controlInput(path, method, data), headers]);
            return {};
        },
        stream: unexpected,
        binary: unexpected,
    });
    assert.equal(usesHostTransport(), true);
    const create = { requestId: crypto.randomUUID(), name: "QA", key: "qa" };
    const rename = { requestId: crypto.randomUUID(), name: "QA2", expectedRevision: 2 };
    const trigger = "/workspaces/w1/execution-plans/p/trigger";
    const headers = { "Idempotency-Key": crypto.randomUUID() };
    await workspaceApi.createWorkspace(create);
    await workspaceApi.renameWorkspace("w1", rename);
    await request(trigger, "POST", {}, undefined, headers);
    assert.deepEqual(received, [
        ["/workspaces", "POST", create, {}],
        ["/workspaces/w1", "PATCH", rename, {}],
        [trigger, "POST", {}, headers],
    ]);
});
