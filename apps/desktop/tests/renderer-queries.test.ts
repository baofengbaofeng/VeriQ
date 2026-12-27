import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { bridge, nativeCalls } from "./renderer-host";
import { useSourceAdapters as registerSourceAdapters } from "./source-adapters";

const hooks = registerSourceAdapters();
const [{ localResources, localTables }, { cloudAdapters, DesktopLocalReports, installDesktopTransport, saveOriginal }] =
    await Promise.all([import("../src/renderer/ipc/local-query"), import("../src/renderer/ipc/adapters")]).finally(() =>
        hooks.deregister(),
    );
installDesktopTransport();

const workspaceId = crypto.randomUUID();
const bundleId = crypto.randomUUID();
const resourceId = crypto.randomUUID();
const versionId = crypto.randomUUID();
const scope = { workspaceId, bundleId };
const page = { page: 4, size: 10, q: "x + y & z" };
const file = { path: "tests/a + b.ts", sizeBytes: 3, sha256: createHash("sha256").update("abc").digest("hex") };

const identitySelection = {
    workspaceId,
    table: "adapters" as const,
    language: "en" as const,
    q: "/me",
    sort: "kind:asc",
    total: 1,
    pages: [
        createHash("sha256")
            .update(JSON.stringify([[versionId, false]]))
            .digest("hex"),
    ],
};

test("identity saves exclude extra renderer properties and detach cancellation after settlement", async (t) => {
    const calls = nativeCalls(t);
    const extra = { ...identitySelection, path: "/not-accepted", bytes: [1, 2, 3] };
    const pending = new AbortController();
    await bridge.saveIdentityWorkbook(extra, pending.signal);
    pending.abort();
    await assert.rejects(bridge.saveIdentityWorkbook(extra, pending.signal), { name: "AbortError" });
    const input = calls[0]?.args.input as { requestId: string };
    assert.match(input.requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(calls, [
        { name: "save_identity_workbook", args: { input: { ...identitySelection, requestId: input.requestId } } },
    ]);
});

test("identity cancellation targets only the pending request and preserves host refusal", async (t) => {
    const owner = new AbortController();
    const calls = nativeCalls(t, async (name) => {
        if (name === "save_identity_workbook") {
            owner.abort();
            throw new Error("ARTIFACT_DOWNLOAD_DENIED");
        }
        throw new Error("HOST_UNAVAILABLE");
    });
    await assert.rejects(bridge.saveIdentityWorkbook(identitySelection, owner.signal), /ARTIFACT_DOWNLOAD_DENIED/);
    const { requestId } = calls[0]?.args.input as { requestId: string };
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], { name: "cancel_identity_workbook", args: { requestId } });
});

test("opening an offline bundle requires both the Agent workspace and a successful scope read", async (t) => {
    let workspace: string | undefined;
    const calls = nativeCalls(t, async (name) => {
        if (name === "desktop_state") return { agent: { workspaceId: workspace } };
        throw new Error("BUNDLE_ACCESS_DENIED");
    });
    await assert.rejects(localResources(bundleId), /LOCAL_WORKSPACE_UNAVAILABLE/);
    assert.deepEqual(calls.splice(0), [{ name: "desktop_state", args: {} }]);
    workspace = workspaceId;
    await assert.rejects(localResources(bundleId), /BUNDLE_ACCESS_DENIED/);
    assert.deepEqual(calls, [
        { name: "desktop_state", args: {} },
        { name: "local_catalog", args: { request: { operation: "readResource", ...scope, collection: "scope" } } },
    ]);
});

test("offline selectors keep host totals, exact IDs and full file descriptors without preloading rows", async (t) => {
    const result = { ...page, total: 39, totalPages: 4, items: [] };
    const calls = nativeCalls(t, async (name) => (name === "desktop_state" ? { agent: { workspaceId } } : result));
    const resources = await localResources(bundleId);
    assert.equal(resources.readOnly, true);
    assert.equal(calls.splice(0).length, 2);
    const query = { ...page, resourceId, excludeArchived: true, kind: "ENVIRONMENT" } as const;
    const path = { page: 1, size: 1, exactPath: file.path };
    assert.equal(await resources.versionOptions(query), result);
    await resources.versionOption(versionId);
    await resources.list(page);
    await resources.versions(resourceId, page);
    await resources.dependents(resourceId, page);
    await resources.resource(resourceId);
    await resources.draft(resourceId);
    await resources.version(resourceId, versionId);
    await resources.sourcePage(resourceId, versionId, path);
    await resources.sourceFiles(resourceId, versionId);
    await resources.source(resourceId, versionId, file);
    const reads = [
        { collection: "versionOptions", query },
        { collection: "versionOption", versionId },
        { collection: "resources", query: page },
        { collection: "versions", resourceId, query: page },
        { collection: "dependents", resourceId, query: page },
        { collection: "resource", resourceId },
        { collection: "draft", resourceId },
        { collection: "version", resourceId, versionId },
        { collection: "sourcePage", resourceId, versionId, query: path },
        { collection: "sourceFiles", resourceId, versionId },
    ];
    assert.deepEqual(
        calls.map(({ args }) => args.request),
        [
            ...reads.map((read) => ({ operation: "readResource", ...scope, ...read })),
            { operation: "source", ...scope, resourceId, versionId, file },
        ],
    );
});

test("only a late create keeps its handle for cleanup when the table view closes", async (t) => {
    const controller = new AbortController();
    const receipt = { id: "table", revision: 1, expiresAt: "2027-01-01T00:00:00Z" };
    const calls = nativeCalls(t, async () => {
        controller.abort();
        return receipt;
    });
    const tables = localTables(workspaceId);
    const rows = [{ id: "row", value: "Paris" }];
    const { id } = await tables.create("MESSAGE_TABLE", JSON.stringify(rows), controller.signal);
    await tables.close(id);
    await assert.rejects(tables.create("MESSAGE_TABLE", rows, controller.signal), { name: "AbortError" });
    assert.deepEqual(calls, [
        {
            name: "recording_data",
            args: { table: true, command: { workspaceId, action: "create", kind: "RECORDING_CHOICES", rows } },
        },
        { name: "recording_data", args: { table: true, command: { workspaceId, action: "close", id } } },
    ]);
});

test("bundle tables preserve revisions and pass exact selectors to the host even after paging", async (t) => {
    const controller = new AbortController();
    const signal = controller.signal;
    const tables = localTables(workspaceId, bundleId);
    const id = "saved";
    const rows = [{ id: "row", value: { key: "城市" } }];
    const selector = { choiceField: "sources", stepIndex: 4, exactChoice: "response:cart" } as const;
    const calls = nativeCalls(t, async () => {
        if (calls.length === 4) controller.abort();
        return { id, revision: calls.length };
    });
    await tables.create("MESSAGE_TABLE", rows, signal);
    await tables.replace(id, 1, JSON.stringify(rows), signal);
    await tables.query(id, 2, page.page, page.size, page.q, signal);
    await assert.rejects(tables.query(id, 2, 1, 1, "", signal, selector), { name: "AbortError" });
    assert.deepEqual(
        calls.map(({ args }) => args.command),
        [
            { ...scope, action: "create", kind: "MESSAGE_TABLE", rows },
            { ...scope, action: "replace", id, revision: 1, rows },
            { ...scope, action: "query", id, revision: 2, query: page },
            { ...scope, action: "query", id, revision: 2, query: { page: 1, size: 1, q: "", ...selector } },
        ],
    );
});

test("local report paging uses the selected workspace, run and attempt and drops stale receipts", async (t) => {
    const reports = new DesktopLocalReports(workspaceId);
    const runId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const target = { runId, attemptId };
    const cases = { ...page, status: "FAILED" } as const;
    const controller = new AbortController();
    const calls = nativeCalls(t, async (_name, { request }) => {
        if (request && typeof request === "object" && "operation" in request && request.operation === "auditPage") {
            controller.abort();
        }
        return { items: [], total: 33, totalPages: 4 };
    });
    assert.equal((await reports.list(page)).total, 33);
    await reports.cases(runId, cases);
    await reports.display(runId, attemptId);
    await reports.history(target, 123);
    await reports.artifacts(target, page);
    await assert.rejects(reports.audit(page, controller.signal), { name: "AbortError" });
    await assert.rejects(reports.list(page, controller.signal), { name: "AbortError" });
    assert.deepEqual(
        calls.map(({ name }) => name),
        Array(6).fill("local_report"),
    );
    assert.deepEqual(
        calls.map(({ args }) => args.request),
        [
            { operation: "runPage", workspaceId, query: page },
            { operation: "casesPage", workspaceId, runId, query: cases },
            { operation: "reportDisplay", workspaceId, ...target },
            { operation: "reportEvents", workspaceId, ...target, afterSequence: 123 },
            { operation: "artifactPage", workspaceId, ...target, query: page },
            { operation: "auditPage", workspaceId, query: page },
        ],
    );
});

test("finished local reports stop polling and leave the separately paged case list empty", async (t) => {
    const reports = new DesktopLocalReports(workspaceId);
    const run = { id: crypto.randomUUID(), state: "FINISHED" };
    const calls = nativeCalls(t, async () => ({ run, finishedCaseCount: 17 }));
    const received: unknown[] = [];
    const controller = new AbortController();
    await reports.subscribe(run.id, (report) => received.push(report), controller.signal);
    assert.deepEqual(received, [{ run, cases: [] }]);
    assert.deepEqual(await reports.report(run.id), { run, cases: [] });
    controller.abort();
    await reports.subscribeHeader(run.id, () => assert.fail("subscription revived"), controller.signal);
    assert.equal(calls.length, 2);
});

test("local and cloud evidence use different host scopes and neither exposes raw Blob downloads", async (t) => {
    const calls = nativeCalls(t);
    const target = { runId: crypto.randomUUID(), attemptId: crypto.randomUUID(), artifactId: crypto.randomUUID() };
    const local = new DesktopLocalReports(workspaceId);
    const cloud = cloudAdapters(workspaceId).reports;
    await assert.rejects(local.download(), /NATIVE_ARTIFACT_REQUIRED/);
    await assert.rejects(cloud.download(target.attemptId, target.artifactId), /NATIVE_ARTIFACT_REQUIRED/);
    await assert.rejects(local.nativeArtifact(target, "trace", AbortSignal.abort()), { name: "AbortError" });
    await local.nativeArtifact(target, "preview");
    assert.ok(cloud.nativeArtifact);
    await cloud.nativeArtifact(target, "save");
    assert.deepEqual(calls, [
        { name: "artifact", args: { input: { ...target, action: "preview", local: true } } },
        { name: "artifact", args: { input: { ...target, action: "save", local: false } } },
    ]);
});

test("host errors preserve typed denials, propagate unrelated failures and discard aborted reads", async (t) => {
    const { resources } = cloudAdapters(workspaceId);
    const controller = new AbortController();
    const failure = new Error("transport closed");
    const calls = nativeCalls(t, async () => {
        if (calls.length === 1) throw new Error("HOST_HTTP_403 ACCESS_DENIED");
        if (calls.length === 2) throw failure;
        controller.abort();
        return {};
    });
    await assert.rejects(resources.versionOptions(page), { code: "ACCESS_DENIED", status: 403 });
    await assert.rejects(resources.versionOption(versionId), (error) => error === failure);
    await assert.rejects(resources.list(page, controller.signal), { name: "AbortError" });
    await assert.rejects(resources.list(page, controller.signal), { name: "AbortError" });
    assert.equal(calls.length, 3);
});

test("only attachment paths reach native saves and compiled files must match their descriptor", async (t) => {
    const { resources, conversation } = cloudAdapters(workspaceId);
    const calls = nativeCalls(t, async () => "abc");
    const root = `/workspaces/${workspaceId}`;
    await saveOriginal(`${root}/attachment-library/${versionId}/content`);
    assert.ok(conversation.saveOriginal);
    await conversation.saveOriginal("session", "turn", "attachment");
    await assert.rejects(saveOriginal(`${root}/resources/${resourceId}`), /HOST_OPERATION_UNAVAILABLE/);
    assert.equal(await resources.source(resourceId, versionId, file), "abc");
    await assert.rejects(resources.source(resourceId, versionId, { ...file, sizeBytes: 10 }), /INVALID_ARTIFACT/);
    assert.deepEqual(
        calls.map(({ name }) => name),
        ["save_download", "save_download", "cloud_request", "cloud_request"],
    );
    assert.deepEqual(calls[2]?.args.command, {
        operation: "getPublishedCompiledSource",
        params: { workspaceId, resourceId, versionId },
        query: { path: file.path },
    });
});

test("unreadable snapshot bytes cannot create a native query", async (t) => {
    const calls = nativeCalls(t);
    const rows = new TextEncoder().encode("{invalid");
    assert.throws(() => bridge.localTable({ workspaceId, action: "create", kind: "FORM_ROWS", rows }), SyntaxError);
    assert.equal(calls.length, 0);
});

test("import preflight reports host row issues without creating or modifying a draft", async (t) => {
    const tables = localTables(workspaceId, bundleId);
    const dataset: Parameters<typeof tables.preflight>[0] = {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields: { city: { type: "string", required: true, nullable: false } },
        source: { kind: "STATIC", rows: [{ key: "one", values: {} }] },
    };
    const columns = [{ header: "City", field: "city", type: "string" as const }];
    const issues = [{ row: 1, field: "city", code: "REQUIRED" }];
    const calls = nativeCalls(t, async () => ({ issues }));
    const result = await tables.preflight(dataset, columns, new AbortController().signal);
    assert.deepEqual(result, { issues });
    assert.deepEqual(calls, [
        {
            name: "recording_data",
            args: { table: true, command: { ...scope, action: "preflight", data: { dataset, columns } } },
        },
    ]);
});

test("closing a live report during the polling delay prevents a second host read", async (t) => {
    const report = new DesktopLocalReports(workspaceId);
    const run = { id: crypto.randomUUID(), state: "RUNNING" };
    const calls = nativeCalls(t, async () => ({ run, finishedCaseCount: 0 }));
    const controller = new AbortController();
    const received: string[] = [];
    await report.subscribeHeader(
        run.id,
        (header) => {
            received.push(header.run.id);
            // Abort after the synchronous receiver returns and the delay owns its listener.
            queueMicrotask(() => controller.abort());
        },
        controller.signal,
    );
    assert.deepEqual(received, [run.id]);
    assert.deepEqual(calls, [
        {
            name: "local_report",
            args: { request: { operation: "reportHeader", workspaceId, runId: run.id } },
        },
    ]);
});
