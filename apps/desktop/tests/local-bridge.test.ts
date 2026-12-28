import assert from "node:assert/strict";
import test from "node:test";
import { operation } from "../src/renderer/ipc/operation";
import type { LocalOperation } from "../src/shared/bridge";
import { bridge, nativeCalls } from "./renderer-host";

test("local operations use only registered host commands and preserve their business fields", async (t) => {
    const calls = nativeCalls(t);
    const bundleId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const resourceId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const runId = crypto.randomUUID();
    const reference = { issuerId: "issuer", workspaceId, secretRef: "local", versionId };
    const file = { path: "source/test.js", sha256: "0".repeat(64), sizeBytes: 100 };
    const requests: LocalOperation[] = [
        { operation: "bundlePage", workspaceId, query: { size: 10, page: 2, debug: false } },
        { operation: "select", workspaceId },
        { operation: "download", bundleId, debug: true },
        { operation: "clearBundle", bundleId },
        { operation: "readResource", workspaceId, bundleId, collection: "resource", resourceId },
        { operation: "source", workspaceId, resourceId, bundleId, versionId, file },
        { operation: "credentials", bundleId },
        { operation: "setCredential", bundleId, reference, value: { username: "test" } },
        { operation: "removeCredential", bundleId, reference },
        { operation: "migrateCredentials" },
        { operation: "recoverCredentialInitialization" },
        { operation: "operationAuditPage", query: { q: "read" } },
        { operation: "run", bundleId, headed: false, retry: false },
        { operation: "cancel", runId },
        { operation: "cancel", startupId: runId },
        { operation: "upload", runId },
    ];
    for (const request of requests) {
        await bridge.local(request);
        const name = ["run", "cancel", "upload"].includes(request.operation) ? "local_execution" : "local_catalog";
        assert.deepEqual(calls.pop(), { name, args: { request } });
    }
    await assert.rejects(
        bridge.local({ operation: "unknown" } as unknown as LocalOperation),
        /HOST_OPERATION_UNAVAILABLE/,
    );
    assert.equal(calls.length, 0);
});

test("resource and requirement pages preserve decimal bounds and reject invalid scalars before IPC", async (t) => {
    const calls = nativeCalls(t);
    const workspaceId = crypto.randomUUID();
    const resourceId = crypto.randomUUID();
    const documentId = crypto.randomUUID();
    for (const [name, route, ids, maximum] of [
        ["listResources", "resources", {}, 1_000_000],
        ["listVersions", `resources/${resourceId}/versions`, { resourceId }, 10_000_000],
        ["listDependents", `resources/${resourceId}/dependents`, { resourceId }, 1_000_000],
        ["listRequirementDocuments", "requirement-documents", {}, 1_000_000],
        ["listRequirementCaseLinks", `requirement-documents/${documentId}/case-links`, { documentId }, 1_000_000],
        ["listResourceVersionOptions", "resource-version-options", {}, 1_000_000],
    ] as const) {
        const path = `/workspaces/${workspaceId}/${route}`;
        const read = (query: string) => bridge.cloud(operation(`${path}?${query}`, "GET"));
        const q = "版本 + & QA";
        const params = { workspaceId, ...ids };
        await bridge.cloud(operation(path, "GET"));
        assert.deepEqual(calls.pop(), { name: "cloud_request", args: { command: { operation: name, params } } });
        for (const [query, page, size] of [
            ["page=001&size=%2B0100", 1, 100],
            [`page=%2B${maximum}&size=1`, maximum, 1],
        ] as const) {
            await read(`${query}&q=${encodeURIComponent(q)}`);
            const command = { operation: name, params, query: { page, size, q } };
            assert.deepEqual(calls.pop(), { name: "cloud_request", args: { command } });
        }
        for (const query of [
            "page=1&page=2",
            "page=1&%70age=2",
            "size=10&size=10",
            "q=a&q=b",
            `page=${maximum + 1}`,
            "size=101",
        ]) {
            assert.throws(() => read(query), { message: "IPC_PAYLOAD_INVALID" }, `${name} ${query}`);
        }
        for (const key of ["page", "size"]) {
            for (const raw of ["", "0", "-1", "1.0", "1e2", "0x10", "+1", "%201", "1%20", "1%0A", "true", "１"]) {
                const query = `${key}=${raw}`;
                assert.throws(() => read(query), { message: "IPC_PAYLOAD_INVALID" }, `${name} ${query}`);
            }
        }
    }
    assert.deepEqual(calls, []);
});

test("recording and catalog pickers keep server paging, filters and exact version IDs", async (t) => {
    const calls = nativeCalls(t);
    const workspaceId = crypto.randomUUID();
    const resourceId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    for (const kind of ["ENVIRONMENT", "ELEMENT_CATALOG"] as const) {
        const list = {
            operation: "listResourceVersionOptions" as const,
            params: { workspaceId },
            query: { kind, resourceId, excludeArchived: true, q: "draft", page: 2, size: 10 },
        };
        await bridge.cloud(list);
        assert.deepEqual(calls.pop(), { name: "cloud_request", args: { command: list } });
    }
    const exact = { operation: "getResourceVersionOption" as const, params: { workspaceId, versionId } };
    await bridge.cloud(exact);
    assert.deepEqual(calls.pop(), { name: "cloud_request", args: { command: exact } });
});

test("attachment preview uses the named native read and rejects other channels and invalid replies", async (t) => {
    const command = {
        operation: "downloadLibraryFile" as const,
        params: { workspaceId: crypto.randomUUID(), versionId: crypto.randomUUID() },
    };
    let reply: unknown = new Uint8Array([3, 1, 4]).buffer;
    const calls = nativeCalls(t, async (_name, args) => {
        assert.equal(args.command, command);
        return reply;
    });
    assert.deepEqual(Array.from(await bridge.previewDownload(command)), [3, 1, 4]);
    await assert.rejects(
        bridge.previewDownload({ ...command, operation: "invalid" } as never),
        /HOST_OPERATION_UNAVAILABLE/,
    );
    assert.deepEqual(calls, [{ name: "preview_download", args: { command } }]);
    reply = { path: "unexpected" };
    await assert.rejects(bridge.previewDownload(command), /HOST_OPERATION_UNAVAILABLE/);
});

test("recovery and intake commands derive scope anew and stop when any identity disappears", async (t) => {
    const user = { user: { id: crypto.randomUUID() } };
    const workspace = { id: crypto.randomUUID() };
    const device = { id: crypto.randomUUID(), workspaceId: workspace.id };
    const agent = { device };
    let state: object = {};
    const calls = nativeCalls(t, async (name) => (name === "desktop_state" ? state : undefined));
    for (const missing of [
        { workspace, agent },
        { user, agent },
        { user, workspace, agent: {} },
    ]) {
        state = missing;
        await assert.rejects(bridge.local({ operation: "recover" }), /HOST_OPERATION_UNAVAILABLE/);
        assert.deepEqual(calls.splice(0), [{ name: "desktop_state", args: {} }]);
    }

    for (const [operation, op] of [
        ["recover", "recover"],
        ["onlineStop", "pause"],
        ["onlineStart", "resume"],
    ] as const) {
        const next = { id: crypto.randomUUID() };
        const nextDevice = { id: crypto.randomUUID(), workspaceId: next.id };
        state = { user, workspace: next, agent: { device: nextDevice } };
        // A stale view may supply extra fields. Only the latest host snapshot identifies the target.
        const input = { operation, workspace: workspace.id, device: device.id };
        await bridge.local(input);
        assert.deepEqual(calls.splice(0), [
            { name: "desktop_state", args: {} },
            {
                name: "agent",
                args: { scope: { user: user.user.id, workspace: next.id, device: nextDevice.id }, command: { op } },
            },
        ]);
    }
});

test("an unavailable Agent, pending enrollment and a revoked device are distinct states", async (t) => {
    const device = { id: crypto.randomUUID(), workspaceId: crypto.randomUUID() };
    let state: object = {};
    const calls = nativeCalls(t, async (name) => {
        if (name === "desktop_state") return state;
        return { runtimeId: device.id, online: true, revoked: true };
    });
    await assert.rejects(bridge.local({ operation: "status" }), /AGENT_OFFLINE/);
    state = { agent: { online: false } };
    await assert.rejects(bridge.local({ operation: "device" }), /HOST_OPERATION_UNAVAILABLE/);
    await assert.rejects(bridge.local({ operation: "pollEnrollment" }), /HOST_OPERATION_UNAVAILABLE/);
    assert.deepEqual(
        calls.map(({ name }) => name),
        ["desktop_state", "desktop_state", "desktop_state"],
    );
    state = { agent: { device } };
    assert.deepEqual(await bridge.local({ operation: "pollEnrollment" }), device);
    assert.deepEqual(await bridge.local({ operation: "status" }), { device });
    const detail = await bridge.local({ operation: "device" });
    assert.partialDeepStrictEqual(detail, { id: device.id, status: "REVOKED", canManage: false });
    assert.deepEqual(calls.at(-1), {
        name: "cloud_request",
        args: {
            command: { operation: "getRuntime", params: { workspaceId: device.workspaceId, runtimeId: device.id } },
        },
    });
});

test("unregistered methods and cross-channel commands cannot reach native invoke", async (t) => {
    const calls = nativeCalls(t);
    const download = { operation: "downloadLibraryFile", params: { workspaceId: "w", versionId: "v" } } as const;
    const request = { operation: "getAccount" } as const;
    const denied = /HOST_OPERATION_UNAVAILABLE/;
    const unknown = Reflect.get(bridge, "unregistered");
    await assert.rejects(unknown(), denied);
    await assert.rejects(bridge.cloud(download as never), denied);
    await assert.rejects(bridge.saveDownload(request as never), denied);
    await assert.rejects(bridge.streamOpen(request as never), denied);
    assert.equal(calls.length, 0);
    await bridge.saveDownload(download);
    assert.deepEqual(calls, [{ name: "save_download", args: { command: download } }]);
});

test("workspace writes require a request ID and preserve the host's effective membership", async (t) => {
    const workspaceId = crypto.randomUUID();
    const data = { name: "New name", key: "NEW", requestId: crypto.randomUUID() };
    const calls = nativeCalls(t, async () => ({ workspaceId, name: data.name, role: "EDITOR", archived: true }));
    await assert.rejects(
        bridge.cloud({ operation: "createWorkspace", data: { name: "invalid" } as never }),
        /WORKSPACE_REQUEST_ID_REQUIRED/,
    );
    assert.equal(calls.length, 0);
    const create = { operation: "createWorkspace", data } as const;
    const rename = {
        operation: "renameWorkspace",
        params: { workspaceId },
        data: { name: data.name, requestId: crypto.randomUUID(), expectedRevision: 8 },
    } as const;
    for (const command of [create, rename]) {
        assert.partialDeepStrictEqual(await bridge.cloud(command), { id: workspaceId, role: "EDITOR", archived: true });
        assert.deepEqual(calls.splice(0), [{ name: "cloud_request", args: { command } }]);
    }
});

test("source manifests stay structured while file and JUnit reads require text", async (t) => {
    const params = { workspaceId: "workspace", resourceId: "resource", versionId: "version" };
    const manifest = { operation: "getPublishedCompiledSource", params } as const;
    const file = { ...manifest, query: { path: "index.ts" } };
    const junit = { operation: "getCIJUnit", params: { workspaceId: "workspace", runId: "run" } } as const;
    let value: unknown = { files: [] };
    nativeCalls(t, async () => value);
    assert.deepEqual(await bridge.cloud(manifest), value);
    await assert.rejects(bridge.cloud(file), /INVALID_SOURCE_BYTES/);
    await assert.rejects(bridge.cloud(junit), /INVALID_SOURCE_BYTES/);
    value = "résumé";
    for (const command of [file, junit]) {
        assert.deepEqual(await bridge.cloud(command), new TextEncoder().encode("résumé"));
    }
});

test("recording closes only the current session after draining events to subscribed listeners", async (t) => {
    const sessionId = crypto.randomUUID();
    const input = { workspaceId: crypto.randomUUID(), resourceId: crypto.randomUUID(), versionId: crypto.randomUUID() };
    const event = { type: "navigation", path: "/checkout", id: "event", navigation: 2 };
    const events = [event];
    const calls = nativeCalls(t, async (name, { request }) => {
        assert.equal(name, "recording");
        const { op } = request as { op: string };
        if (op === "open") return { sessionId };
        if (op === "poll") return { events: events.splice(0) };
    });
    const received: unknown[] = [];
    const unsubscribe = bridge.recordingEvents((message) => received.push(message));
    const removed = bridge.recordingEvents(() => assert.fail("detached listener received an event"));
    removed();
    const opened = await bridge.recordingOpen(input);
    assert.equal(opened.sessionId, sessionId);
    try {
        await assert.rejects(bridge.recordingPrepare("other"), /VIEW_CLOSED/);
        await assert.rejects(bridge.recordingClose("other"), /VIEW_CLOSED/);
        await bridge.recordingPrepare(sessionId);
        assert.deepEqual(received, [{ ...event, sessionId }]);
    } finally {
        unsubscribe();
        await bridge.recordingClose(sessionId);
    }
    assert.deepEqual(
        calls.map(({ args }) => args.request),
        [
            {
                op: "open",
                workspace: input.workspaceId,
                resource: input.resourceId,
                version: input.versionId,
                path: "/",
            },
            { op: "prepare", id: sessionId },
            { op: "poll", id: sessionId },
            { op: "poll", id: sessionId },
            { op: "close", id: sessionId },
        ],
    );
});

test("preview keeps paging and capture IDs separate from the explicit recording read", async (t) => {
    const calls = nativeCalls(t);
    const id = crypto.randomUUID();
    const capture = crypto.randomUUID();
    const query = { page: 3, size: 10, q: "São Paulo" };
    await bridge.recordingMode(id, "annotate");
    await bridge.recordingAnnotationAction(id, "target", "extractData");
    await bridge.recordingPreview(id, capture, query);
    await bridge.recordingCapture(id, capture);
    await bridge.recordingNavigate(id, "/checkout");
    await bridge.recordingBounds(id, null);
    assert.deepEqual(
        calls.map(({ args }) => args.request),
        [
            { op: "mode", id, mode: "annotate" },
            { op: "choose", id, target: "target", action: "extractData" },
            { op: "preview", id, capture, query },
            { op: "capture", id, capture },
            { op: "navigate", id, path: "/checkout" },
        ],
    );
});

test("draft recovery carries the editor scope and never retries a host permission rejection as a write", async (t) => {
    const owner = "editor";
    const workspaceId = crypto.randomUUID();
    const page = { workspaceId, owner, action: "page", query: { page: 2, size: 10, q: "Checkout" } } as const;
    const read = { workspaceId, owner, action: "get", id: crypto.randomUUID() } as const;
    const calls = nativeCalls(t, async () => {
        throw new Error("WORKSPACE_DENIED");
    });
    await assert.rejects(bridge.recordingDraft(page), /WORKSPACE_DENIED/);
    await assert.rejects(bridge.recordingDraft(read), /WORKSPACE_DENIED/);
    assert.deepEqual(calls, [
        { name: "recording_data", args: { table: false, command: page } },
        { name: "recording_data", args: { table: false, command: read } },
    ]);
});

test("account, enrollment and workspace discovery use dedicated host authorities", async (t) => {
    const calls = nativeCalls(t);
    const workspaceId = crypto.randomUUID();
    const enrollmentId = crypto.randomUUID();
    const query = { page: 3, size: 25, q: "active" };
    const data = { workspaceId, private: true, sharedWithUserIds: [], userCode: "SAMPLE" };
    await bridge.cloud({ operation: "getAccount" });
    await bridge.cloud({ operation: "getAccountPreferences" });
    await bridge.cloud({ operation: "listWorkspaces", query });
    await bridge.cloud({ operation: "getWorkspace", params: { workspaceId } });
    await bridge.cloud({ operation: "approveEnrollment", params: { enrollmentId }, data });
    assert.deepEqual(calls, [
        { name: "account", args: {} },
        { name: "preferences", args: {} },
        { name: "workspaces", args: { query } },
        { name: "workspace_detail", args: { workspace: workspaceId } },
        { name: "approve_device", args: { approval: { ...data, enrollmentId } } },
    ]);
});
