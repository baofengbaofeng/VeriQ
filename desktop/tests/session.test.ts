import { requirePresent } from "@veriq/contracts/required";
import { employeeAuthorization } from "./support/employee-authorization";
import assert from "node:assert/strict";
import test from "node:test";
import type { Session } from "electron";
import { ApiError, installHostTransport } from "../../web/src/transport/api.ts";
import { CloudReportAdapter, type RunReport } from "../../web/src/features/reports/adapters.ts";
import { HostHttpError, HostSession } from "../src/main/auth/session.ts";
import { openDesktopStream } from "../src/renderer/ipc/stream.ts";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const operation = {
    operation: "streamRunReport" as const,
    params: { workspaceId, runId },
    data: {},
};

/**
 * The host network boundary in unit tests replaces only Electron's fetch and cleanup methods and returns standard
 * Response objects and a real ReadableStream; delayed responses are released explicitly by the test to pin down
 * the exact order in which concurrent requests and session switches occur.
 */
function fixture() {
    const pending: ((response: Response | Error) => void)[] = [];
    const session = {
        fetch: () =>
            new Promise<Response>((resolve, reject) => {
                pending.push((result) => (result instanceof Error ? reject(result) : resolve(result)));
            }),
        clearStorageData: async () => {},
    } as Pick<Session, "fetch" | "clearStorageData">;
    const host = new HostSession(session, "https://platform.example", undefined, employeeAuthorization());
    host.workspace = { id: workspaceId, key: "unit", name: "Unit", role: "OWNER", archived: false };
    return { host, pending };
}

test("directory preflight cannot switch the host or grant a second workspace", async () => {
    const { host, pending } = fixture();
    const other = { ...host.workspace, id: runId };
    const read = host.cloud({ operation: "getWorkspace", params: { workspaceId: runId } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending.shift())(Response.json({ data: other }));
    assert.deepEqual(await read, other);
    assert.equal(host.workspace?.id, workspaceId);
    await assert.rejects(
        host.cloud({ operation: "listAgentSessions", params: { workspaceId: runId } }),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
    await assert.rejects(
        host.cloud({ operation: "createAgentSession", params: { workspaceId: runId }, data: {} }),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
    assert.equal(pending.length, 0);
});

test("original downloads enforce the selected workspace and keep requirement bytes in the host", async () => {
    const { host, pending } = fixture();
    const requirement = {
        operation: "downloadRequirementOriginal" as const,
        params: { workspaceId, documentId: runId },
        query: { attachmentId: workspaceId },
    };
    const defect = {
        operation: "downloadDefectAttachment" as const,
        params: { workspaceId, defectId: runId, attachmentId: workspaceId },
    };
    for (const read of [host.download(requirement), host.cloud(defect)]) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        requirePresent(pending.shift())(new Response(Uint8Array.of(1, 2)));
        assert.deepEqual(await read, Uint8Array.of(1, 2));
    }
    await assert.rejects(host.cloud(requirement), /IPC_OPERATION_DENIED/);
    await assert.rejects(host.download(operation), /IPC_OPERATION_DENIED/);
    await assert.rejects(
        host.cloud({ ...defect, params: { ...defect.params, workspaceId: runId } }),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
    await assert.rejects(
        host.download({ ...requirement, params: { ...requirement.params, workspaceId: runId } }),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
    assert.equal(pending.length, 0);
});

test("a healthy report response still delivers frames on its original handle after 60 seconds", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
        const timer = new AbortController();
        setTimeout(() => timer.abort(new DOMException("Timed out", "TimeoutError")), ms);
        return timer.signal;
    });
    let source!: ReadableStreamDefaultController<Uint8Array>;
    let signal!: AbortSignal;
    const host = new HostSession(
        {
            fetch: async (_url: string | Request, init?: RequestInit) => {
                signal = requirePresent(requirePresent(init).signal);
                return new Response(new ReadableStream<Uint8Array>({ start: (controller) => (source = controller) }));
            },
            clearStorageData: async () => {},
        } as Pick<Session, "fetch" | "clearStorageData">,
        "https://platform.example",
        undefined,
        employeeAuthorization(),
    );
    host.workspace = { id: workspaceId, key: "unit", name: "Unit", role: "OWNER", archived: false };
    const handle = await host.openStream(operation);
    t.mock.timers.tick(75000);
    assert.equal(signal.aborted, false);
    source.enqueue(Uint8Array.of(61));
    assert.deepEqual(await host.pullStream(handle), { done: false, bytes: Uint8Array.of(61) });
    await host.closeStream(handle);
});

test("a stalled report connection times out before response headers and releases its slot", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => (started = resolve));
    const host = new HostSession(
        {
            fetch: (_url: string | Request, init?: RequestInit) =>
                new Promise<Response>((_, reject) => {
                    requirePresent(requirePresent(init).signal).addEventListener(
                        "abort",
                        () => reject(requirePresent(requirePresent(init).signal).reason),
                        { once: true },
                    );
                    started();
                }),
            clearStorageData: async () => {},
        } as Pick<Session, "fetch" | "clearStorageData">,
        "https://platform.example",
        undefined,
        employeeAuthorization(),
    );
    host.workspace = { id: workspaceId, key: "unit", name: "Unit", role: "OWNER", archived: false };
    const rejected = assert.rejects(host.openStream(operation), /STREAM_TRANSPORT_UNAVAILABLE/);
    await dispatched;
    t.mock.timers.tick(60000);
    await rejected;
});

/**
 * A subscription that has not yet returned response headers also consumes the four-stream budget, and the fifth
 * must be rejected before it sends a network request; once any actual reader is released a new subscription is
 * allowed, so concurrency resources are not inflated by counting only established connections.
 */
test("pending report streams reserve the same four-slot budget", async () => {
    const { host, pending } = fixture();
    const opened = Array.from({ length: 4 }, () => host.openStream(operation));
    const rejected = assert.rejects(host.openStream(operation), /STREAM_OPERATION_DENIED/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const resolve of pending) resolve(new Response("data: report\n\n"));
    await rejected;
    const ids = await Promise.all(opened);
    assert.equal(pending.length, 4);
    await host.closeStream(requirePresent(ids[0]));
    const replacement = host.openStream(operation);
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending.at(-1))(new Response("data: replacement\n\n"));
    await host.closeStream(await replacement);
    for (const id of ids.slice(1)) await host.closeStream(id);
});

/**
 * The network layer may already have completed the response headers while the cancellation signal has not reached
 * the reader, so session invalidation must recheck the subscription's generation; the old response body must be
 * actually cancelled and cannot be re-registered as a report stream readable by the new session.
 */
test("a late stream response cannot survive session invalidation", async () => {
    const { host, pending } = fixture();
    let cancelled = false;
    const stream = host.openStream(operation);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(stream, /STREAM_SESSION_CHANGED/);
    host.invalidate();
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(
        new Response(
            new ReadableStream({
                cancel() {
                    cancelled = true;
                },
            }),
        ),
    );
    await rejected;
    assert.equal(cancelled, true);
});

test("a timed-out report stream retries failed connections with the same cursor until access is revoked", async () => {
    const { host, pending } = fixture();
    const path = `/workspaces/${workspaceId}/runs/${runId}/events/stream`;
    const requests: { path: string; data: unknown }[] = [];
    const states: string[] = [];
    let source: ReadableStreamDefaultController<Uint8Array>;
    let oldHandle: string | undefined;
    const frame = (state: "RUNNING" | "FINISHED", cursor: string) => {
        const gate = { passed: state === "FINISHED", reasons: [] };
        const report: RunReport = {
            run: {
                id: runId,
                workspaceId,
                state,
                source: "CONNECTED_LOCAL",
                snapshotHash: "a".repeat(64),
                createdAt: "2026-12-02T00:00:00Z",
            },
            cases: [],
            gateAtExecution: gate,
            gateNow: gate,
            statistics: { caseCount: 0, firstPassCount: 0, retryPassCount: 0, infrastructureErrorCount: 0 },
        };
        return `event: report\nid: ${cursor}\ndata: ${JSON.stringify({ report })}\n\n`;
    };
    installHostTransport({
        json: async () => assert.fail("unexpected JSON request"),
        binary: async () => assert.fail("unexpected binary request"),
        stream: async (target, data, signal) => {
            requests.push({ path: target, data });
            const sequence = requests.length;
            const first = sequence === 1;
            const response = openDesktopStream(
                {
                    streamOpen: async (request) => {
                        const handle = await host.openStream(request);
                        if (first) oldHandle = handle;
                        return handle;
                    },
                    streamPull: (handle) => host.pullStream(handle),
                    streamClose: (handle) => host.closeStream(handle),
                },
                { ...operation, data: data as { cursor?: string } },
                signal,
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (sequence === 2) {
                requirePresent(pending.at(-1))(new TypeError("Failed to fetch"));
                return response;
            }
            if (sequence === 3) {
                requirePresent(pending.at(-1))(new Response("Gateway unavailable", { status: 503 }));
                return response;
            }
            requirePresent(pending.at(-1))(
                first
                    ? new Response(
                          new ReadableStream<Uint8Array>({
                              start(controller) {
                                  source = controller;
                                  controller.enqueue(new TextEncoder().encode(frame("RUNNING", "first")));
                              },
                          }),
                      )
                    : new Response(
                          frame("FINISHED", "second") +
                              'event: authorization\ndata: {"code":"WORKSPACE_FORBIDDEN"}\n\n',
                      ),
            );
            return response;
        },
    });
    const adapter = new CloudReportAdapter(workspaceId);
    await assert.rejects(
        adapter.subscribe(
            runId,
            ({ run }) => {
                assert.equal(run.id, runId);
                states.push(run.state);
                if (run.state === "RUNNING") source.error(new DOMException("response expired", "TimeoutError"));
            },
            AbortSignal.timeout(12000),
        ),
        (error) => error instanceof ApiError && error.status === 403 && error.code === "WORKSPACE_FORBIDDEN",
    );
    assert.deepEqual(states, ["RUNNING", "FINISHED"]);
    assert.deepEqual(requests, [
        { path, data: {} },
        { path, data: { cursor: "first" } },
        { path, data: { cursor: "first" } },
        { path, data: { cursor: "first" } },
    ]);
    assert.ok(oldHandle);
    await assert.rejects(host.pullStream(oldHandle), /STREAM_NOT_FOUND/);
});

test("invalidating an in-flight stream read does not mark it reconnectable", async () => {
    const { host, pending } = fixture();
    const opened = host.openStream(operation);
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(new Response(new ReadableStream<Uint8Array>()));
    const reading = host.pullStream(await opened);
    const rejected = assert.rejects(reading, /STREAM_NOT_FOUND/);
    host.invalidate();
    await rejected;
});

test("a late JSON authentication failure cannot invalidate the newly signed-in workspace", async () => {
    const { host, pending } = fixture();
    const old = host.cloud({ operation: "getAccount" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(old, /HOST_SESSION_CHANGED/);
    const workspace = host.workspace;
    host.invalidate();
    const newUser = {
        user: { id: runId, email: "next@example.com", displayName: "Next", disabled: false },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    host.user = newUser;
    host.workspace = workspace;
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(Response.json({ code: "AUTHENTICATION_REQUIRED" }, { status: 401 }));
    await rejected;
    assert.equal(host.user, newUser);
    assert.equal(host.workspace, workspace);
});

test("a late successful JSON response is withheld after a workspace change", async () => {
    const { host, pending } = fixture();
    const list = host.cloud({ operation: "listProviders", params: { workspaceId } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(list, /HOST_SESSION_CHANGED/);
    host.invalidate(false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(Response.json({ data: { items: [{ id: runId }] } }));
    await rejected;
});

test("successful account replacement retires outstanding workspace requests", async () => {
    const { host, pending } = fixture();
    const previous = {
        user: { id: workspaceId, email: "old@example.com", displayName: "Old", disabled: false },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    host.user = previous;
    const old = host.cloud({ operation: "listProviders", params: { workspaceId } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(old, /HOST_SESSION_CHANGED/);
    const next = host.login();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[1])(
        Response.json({
            data: {
                user: { id: runId, email: "next@example.com", displayName: "Next", disabled: false },
                expiresAt: previous.expiresAt,
                csrfToken: "new-session",
            },
        }),
    );
    assert.equal((await next).user.id, runId);
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(Response.json({ data: { items: [] } }));
    await rejected;
    assert.equal(host.workspace, undefined);
});

test("a signed-in replacement starts only after the older logout has cleared cookies", async () => {
    const { host, pending } = fixture();
    const logout = host.logout();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const login = host.login();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pending.length, 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(Response.json({ data: {} }));
    await logout;
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[1])(
        Response.json({
            data: {
                user: { id: runId, email: "next@example.com", displayName: "Next", disabled: false },
                expiresAt: "2030-01-01T00:00:00Z",
                csrfToken: "new-session",
            },
        }),
    );
    assert.equal((await login).user.id, runId);
    assert.equal(host.user?.user.id, runId);
});

test("archive keeps the workspace selected and publishes its committed read-only state", async () => {
    const { host, pending } = fixture();
    const before = host.workspace;
    const archive = host.cloud({ operation: "archiveWorkspace", params: { workspaceId } });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(host.workspace?.archived, false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(Response.json({ data: {} }));
    assert.deepEqual(await archive, {});
    assert.deepEqual(host.workspace, { ...before, archived: true });
});

test("replacing the control origin drains old authentication and refuses new requests on the old host", async () => {
    const { host, pending } = fixture();
    const logout = assert.rejects(host.logout(), /HOST_SESSION_CHANGED/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const retired = host.retire();
    const lateLogout = assert.rejects(host.logout(), /HOST_SESSION_CHANGED/);
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(Response.json({ data: {} }));
    await Promise.all([logout, retired, lateLogout]);
    assert.equal(pending.length, 1);
    assert.equal(host.workspace, undefined);
});

/**
 * An invalid device code cannot revoke an employee's ordinary Cookie session, and only an ordinary authentication
 * failure clears the host user and workspace; here two responses with the same real HTTP status but different
 * domain errors are each sent through the unified JSON handling path.
 */
test("enrollment rejection preserves ordinary authentication but session rejection clears it", async () => {
    const { host, pending } = fixture();
    host.user = {
        user: { id: runId, email: "unit@example.com", displayName: "Unit", disabled: false },
        expiresAt: "2030-01-01T00:00:00Z",
    };
    const original = host.user;
    const first = host.cloud({ operation: "getAccount" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[0])(Response.json({ code: "ENROLLMENT_INVALID" }, { status: 401 }));
    await assert.rejects(first, (error) => {
        assert.ok(error instanceof HostHttpError);
        assert.equal(error.status, 401);
        assert.equal(error.code, "ENROLLMENT_INVALID");
        return true;
    });
    assert.equal(host.user, original);
    assert.equal(host.workspace?.id, workspaceId);
    const second = host.cloud({ operation: "getAccount" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    requirePresent(pending[1])(Response.json({ code: "SESSION_EXPIRED" }, { status: 401 }));
    await assert.rejects(second, /SESSION_EXPIRED/);
    assert.equal(host.user, undefined);
    assert.equal(host.workspace, undefined);
});

/**
 * Ordinary logout must actually send the empty JSON object required by the shared contract and complete the server
 * revocation path only after success; clearing only the local user summary must not count as a successful sign-out,
 * and a network failure must likewise clear the host Cookie and old scope unconditionally.
 */
test("logout sends canonical empty JSON and always clears the ordinary session", async () => {
    let requests = 0;
    let cleared = 0;
    let unavailable = false;
    const host = new HostSession(
        {
            fetch: async (_url, init) => {
                requests++;
                assert.equal(init?.method, "POST");
                assert.equal(init?.body, "{}");
                if (unavailable) throw new Error("CONTROL_OFFLINE");
                return Response.json({ data: {} });
            },
            clearStorageData: async () => {
                cleared++;
            },
        },
        "https://platform.example",
        undefined,
        employeeAuthorization(),
    );
    await host.logout();
    assert.equal(requests, 1);
    assert.equal(cleared, 1);
    unavailable = true;
    await assert.rejects(host.logout(), /CONTROL_OFFLINE/);
    assert.equal(requests, 2);
    assert.equal(cleared, 2);
});

/**
 * Historical routes are bound to the currently selected workspace through the real host and policy; a same-shaped
 * request for another workspace must be rejected before touching the network while the response still uses the
 * original data envelope.
 */
test("employee cloud transport reads conversation history only through the selected workspace", async () => {
    const { host, pending } = fixture();
    const request = { operation: "listAgentTurns" as const, params: { workspaceId, sessionId: runId } };
    const read = host.cloud(request);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const rejected = assert.rejects(
        host.cloud({ ...request, params: { ...request.params, workspaceId: runId } }),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
    try {
        assert.equal(pending.length, 1);
        await new Promise<void>((resolve) => setImmediate(resolve));
        requirePresent(pending[0])(Response.json({ data: { items: [], page: 1, size: 25, total: 0, totalPages: 0 } }));
        assert.deepEqual(await read, { items: [], page: 1, size: 25, total: 0, totalPages: 0 });
        await rejected;
    } finally {
        // Consume the rejection of the raw request on the RED path where the allowlist is not yet wired in, keeping
        // the test failure attributable to the expected host policy.
        await Promise.allSettled([read, rejected]);
    }
});

/**
 * While report HTTP has not yet switched to an event stream it can still deny access, and the host passes only a
 * stable code to the report card and releases the failed response and subscription slot.
 */
test("opening reports preserves access-loss status without exposing response content", async () => {
    for (const [status, code] of [
        [401, "AUTHENTICATION_REQUIRED"],
        [403, "WORKSPACE_FORBIDDEN"],
        [404, "RUN_NOT_FOUND"],
        [410, "REPORT_EXPIRED"],
    ] as const) {
        const { host, pending } = fixture();
        let cancelled = false;
        const error = assert.rejects(host.openStream(operation), { message: code });
        await new Promise<void>((resolve) => setImmediate(resolve));
        requirePresent(pending[0])(
            new Response(
                new ReadableStream({
                    cancel() {
                        cancelled = true;
                    },
                }),
                { status },
            ),
        );
        await error;
        assert.equal(cancelled, true);
        assert.equal(host.workspace?.id, status === 401 ? undefined : workspaceId);
    }
});

test("only an issued temporary create survives workspace changes for host-owned cleanup", async () => {
    const requests: { url: string; init: RequestInit; reply: (res: Response) => void }[] = [];
    const transport = {
        fetch: (url: string, init: RequestInit) =>
            new Promise<Response>((reply) => requests.push({ url, init, reply })),
        clearStorageData: async () => {},
    } as Pick<Session, "fetch" | "clearStorageData">;
    const host = new HostSession(transport, "https://platform.example", undefined, employeeAuthorization());
    const ws = {
        id: workspaceId,
        key: "unit",
        name: "Unit",
        role: "OWNER" as const,
        archived: false,
        createdAt: "2026-01-01T00:00:00Z",
    };
    host.workspace = ws;
    const create = {
        operation: "createTableQuery" as const,
        params: { workspaceId },
        data: { kind: "MESSAGE_TABLE" as const, rows: [] },
    };
    const old = assert.rejects(host.cloud(create), /HOST_SESSION_CHANGED/);
    const alternate = host.select(runId);
    await turn();
    requirePresent(requests[1]).reply(Response.json({ data: { ...ws, id: runId } }));
    await alternate;
    assert.equal(requirePresent(requests[0]).init.signal?.aborted, false);
    const id = "33333333-3333-4333-8333-333333333333";
    await assert.rejects(
        host.cloud({ operation: "closeTableQuery", params: { workspaceId, queryId: id } }),
        /WORKSPACE_SCOPE_MISMATCH/,
    );
    const again = host.select(workspaceId);
    await turn();
    requirePresent(requests[2]).reply(Response.json({ data: ws }));
    await again;
    requirePresent(requests[0]).reply(Response.json({ data: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(requests[3]?.init.method, "DELETE");
    assert.equal(
        requests[3]?.url,
        "https://platform.example/api/v1/workspaces/" + workspaceId + "/table-queries/" + id,
    );
    requests[3].reply(new Response(null, { status: 204 }));
    await old;
    const previous = assert.rejects(host.cloud(create), /HOST_SESSION_CHANGED/);
    await turn();
    host.invalidate();
    host.workspace = ws;
    assert.equal(requirePresent(requests[4]).init.signal?.aborted, true);
    requirePresent(requests[4]).reply(Response.json({ data: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } }));
    await previous;
    assert.equal(requests.length, 5);
    const retired = assert.rejects(host.cloud(create), /HOST_SESSION_CHANGED/);
    await turn();
    await host.retire();
    assert.equal(requirePresent(requests[5]).init.signal?.aborted, true);
    requirePresent(requests[5]).reply(Response.json({ data: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } }));
    await retired;
    assert.equal(requests.length, 6);
});

const tableOrigin = "https://platform.example";
const tableWorkspace = (id: string) => ({
    id,
    key: "unit",
    name: "Unit",
    role: "OWNER" as const,
    archived: false,
    createdAt: "2026-01-01T00:00:00Z",
});
const receipt = (id: string, revision = 1) =>
    Response.json({
        data: { id, revision, expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() },
    });
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const createTable = {
    operation: "createTableQuery" as const,
    params: { workspaceId },
    data: { kind: "MESSAGE_TABLE" as const, rows: [] },
};
const tableParams = (queryId: string) => ({ workspaceId, queryId });

/**
 * The fixture takes over only Electron transport and hands out standard responses in send order, so it can
 * separately control the arrival order of issuance and selection receipts. A close request returns a 204 with no
 * body by default, and special statuses and pending responses are specified individually by each test.
 */
function tableFixture() {
    const requests: { url: string; init: RequestInit }[] = [];
    const replies: Promise<Response>[] = [];
    const host = new HostSession(
        {
            async fetch(url, init) {
                requests.push({ url: String(url), init: requirePresent(init) });
                const queued = replies.shift();
                if (queued) return queued;
                if (init?.method === "DELETE") return new Response(null, { status: 204 });
                throw new Error("UNEXPECTED_TABLE_REQUEST");
            },
            async clearStorageData() {},
        },
        tableOrigin,
        undefined,
        employeeAuthorization(),
    );
    host.workspace = tableWorkspace(workspaceId);
    const answer = (res: Response | Promise<Response>) => replies.push(Promise.resolve(res));
    const issue = async (id: string) => {
        answer(receipt(id));
        await host.cloud(createTable);
    };
    const select = (id: string) => {
        answer(Response.json({ data: tableWorkspace(id) }));
        return host.select(id);
    };
    const deleted = () => requests.filter(({ init }) => init.method === "DELETE").map(({ url }) => url);
    return { host, requests, answer, issue, select, deleted };
}

for (const timing of ["before selection", "during selection"]) {
    test("host closes an issued table " + timing + " and preserves the next generation", async () => {
        const f = tableFixture();
        const id = crypto.randomUUID();
        const next = crypto.randomUUID();
        const reply = Promise.withResolvers<Response>();
        f.answer(reply.promise);
        const creating = f.host.cloud(createTable);
        const selected = Promise.withResolvers<Response>();
        f.answer(selected.promise);
        if (timing === "before selection") {
            reply.resolve(receipt(id));
            await creating;
        }
        const selecting = f.host.select(runId);
        if (timing === "during selection") {
            reply.resolve(receipt(id));
            await creating;
        }
        assert.deepEqual(f.deleted(), []);
        selected.resolve(Response.json({ data: tableWorkspace(runId) }));
        await selecting;
        await turn();
        const prefix = tableOrigin + "/api/v1/workspaces/" + workspaceId + "/table-queries/";
        assert.deepEqual(f.deleted(), [prefix + id]);
        await assert.rejects(
            f.host.cloud({ operation: "closeTableQuery", params: tableParams(next) }),
            /WORKSPACE_SCOPE_MISMATCH/,
        );
        await f.select(workspaceId);
        await f.issue(next);
        f.answer(Response.json({ data: { revision: 1, items: [] } }));
        assert.deepEqual(
            await f.host.cloud({ operation: "queryTableRows", params: tableParams(next), query: { revision: 1 } }),
            { revision: 1, items: [] },
        );
        await f.host.cloud({ operation: "closeTableQuery", params: tableParams(next) });
        await f.select(runId);
        assert.deepEqual(f.deleted(), [prefix + id, prefix + next]);
        for (const { init } of f.requests.filter(({ init }) => init.method === "DELETE")) {
            assert.equal(init.redirect, "error");
            assert.equal(init.credentials, "omit");
            const headers = new Headers(init.headers);
            assert.equal(headers.get("Authorization"), "Bearer synthetic-access");
            assert.equal(headers.get("Origin"), null);
            assert.equal(headers.get("X-CSRF-Token"), null);
        }
    });
}

for (const status of [204, 404, 410, 503]) {
    test("a pending renderer close settles across selection with status " + status, async () => {
        const f = tableFixture();
        const id = crypto.randomUUID();
        await f.issue(id);
        const reply = Promise.withResolvers<Response>();
        f.answer(reply.promise);
        const closing = assert.rejects(
            f.host.cloud({ operation: "closeTableQuery", params: tableParams(id) }),
            /HOST_SESSION_CHANGED/,
        );
        await f.select(runId);
        assert.equal(f.deleted().length, 1);
        assert.equal(requirePresent(f.requests[1]).init.signal?.aborted, false);
        const codes: Record<number, string> = {
            404: "TABLE_QUERY_NOT_FOUND",
            410: "TABLE_QUERY_EXPIRED",
            503: "UNAVAILABLE",
        };
        reply.resolve(
            status === 204 ? new Response(null, { status }) : Response.json({ code: codes[status] }, { status }),
        );
        await closing;
        await turn();
        assert.equal(f.deleted().length, status === 503 ? 2 : 1);
        assert.ok(f.deleted().every((url) => url.endsWith("/" + id)));
    });
}

test("table ownership follows activity and releases expired, absent and closed receipts", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = tableFixture();
    const read = crypto.randomUUID();
    const write = crypto.randomUUID();
    const idle = crypto.randomUUID();
    const absent = crypto.randomUUID();
    const closed = crypto.randomUUID();
    for (const id of [read, write, idle, absent, closed]) await f.issue(id);
    await f.host.cloud({ operation: "closeTableQuery", params: tableParams(closed) });
    f.answer(Response.json({ code: "TABLE_QUERY_NOT_FOUND" }, { status: 404 }));
    await assert.rejects(
        f.host.cloud({ operation: "queryTableRows", params: tableParams(absent), query: { revision: 1 } }),
        /TABLE_QUERY_NOT_FOUND/,
    );
    now += 25 * 60_000;
    f.answer(Response.json({ data: { revision: 1, items: [] } }));
    await f.host.cloud({ operation: "queryTableRows", params: tableParams(read), query: { revision: 1 } });
    f.answer(receipt(write, 2));
    await f.host.cloud({
        operation: "replaceTableQuery",
        params: tableParams(write),
        data: { revision: 1, rows: [] },
    });
    now += 10 * 60_000;
    await f.select(runId);
    await turn();
    assert.deepEqual(
        f
            .deleted()
            .map((url) => url.split("/").at(-1))
            .sort(),
        [closed, read, write].sort(),
    );
});

test("table admission bounds pending creates and releases expired slots", async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const f = tableFixture();
    const replies = Array.from({ length: 32 }, () => Promise.withResolvers<Response>());
    const pending = replies.map((reply) => {
        f.answer(reply.promise);
        return f.host.cloud(createTable);
    });
    try {
        await assert.rejects(f.host.cloud(createTable), /TABLE_QUERY_LIMIT/);
        assert.equal(f.requests.length, 32);
    } finally {
        for (const reply of replies) reply.resolve(receipt(crypto.randomUUID()));
        await Promise.all(pending);
    }
    await assert.rejects(f.host.cloud(createTable), /TABLE_QUERY_LIMIT/);
    now += 31 * 60_000;
    await f.issue(crypto.randomUUID());
    await f.select(runId);
    assert.equal(f.deleted().length, 1);
});

test("failed selection keeps issued receipts and identity revocation releases them", async () => {
    for (const revoke of ["invalidate", "retire"] as const) {
        const f = tableFixture();
        await f.issue(crypto.randomUUID());
        f.answer(Response.json({ code: "WORKSPACE_FORBIDDEN" }, { status: 403 }));
        await assert.rejects(f.host.select(runId), /WORKSPACE_FORBIDDEN/);
        assert.equal(f.host.workspace?.id, workspaceId);
        assert.deepEqual(f.deleted(), []);
        await f.host[revoke]();
        if (revoke === "invalidate") await f.select(runId);
        assert.deepEqual(f.deleted(), []);
    }
});

test("unverified receipts and renderer-supplied ids never register cleanup authority", async () => {
    const f = tableFixture();
    const foreign = crypto.randomUUID();
    f.answer(Response.json({ data: { id: foreign } }));
    await assert.rejects(f.host.cloud(createTable), /INVALID_HOST_RESPONSE/);
    f.answer(Response.json({ data: { items: [], revision: 1, page: 1, size: 25, total: 0, totalPages: 0 } }));
    await f.host.cloud({ operation: "queryTableRows", params: tableParams(foreign), query: { revision: 1 } });
    f.answer(receipt(foreign, 2));
    await f.host.cloud({
        operation: "replaceTableQuery",
        params: tableParams(foreign),
        data: { revision: 1, rows: [] },
    });
    await f.select(runId);
    assert.deepEqual(f.deleted(), []);
});

test("retiring an identity aborts its pending cleanup without retrying on another identity", async () => {
    for (const revoke of ["invalidate", "retire"] as const) {
        const f = tableFixture();
        await f.issue(crypto.randomUUID());
        const reply = Promise.withResolvers<Response>();
        const selection = f.select(runId);
        f.answer(reply.promise);
        await selection;
        const signal = requirePresent(f.requests.at(-1)).init.signal;
        assert.equal(f.deleted().length, 1);
        await f.host[revoke]();
        assert.equal(signal?.aborted, true);
        reply.resolve(Response.json({ code: "UNAVAILABLE" }, { status: 503 }));
        await turn();
        if (revoke === "invalidate") await f.select(workspaceId);
        assert.equal(f.deleted().length, 1);
    }
});

test("failed compensation releases its slot and does not retry on later selections", async () => {
    const f = tableFixture();
    const old = crypto.randomUUID();
    await f.issue(old);
    const selection = f.select(runId);
    f.answer(Response.json({ code: "UNAVAILABLE" }, { status: 503 }));
    await selection;
    await turn();
    await f.select(workspaceId);
    for (let i = 0; i < 32; i++) await f.issue(crypto.randomUUID());
    await f.select(runId);
    assert.equal(f.deleted().filter((url) => url.endsWith("/" + old)).length, 1);
    assert.equal(f.deleted().length, 33);
});

const sampleRequest: Parameters<HostSession["cloud"]>[0] = {
    operation: "previewHttpDataset",
    params: { workspaceId, resourceId: runId },
    data: {
        document: {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { label: { type: "string", nullable: false, required: true } },
            source: {
                kind: "HTTP",
                connectionRef: workspaceId,
                environmentVersionId: runId,
                method: "GET",
                path: "/items",
                query: [],
                headers: {},
                parameters: {},
                body: null,
                auth: { kind: "NONE" },
                mapping: { rows: "/items", key: "/id", values: { label: "/label" } },
            },
        },
        arguments: {},
        samplePage: {},
    },
};

test("sample issuance retains the late receipt and selection closes it without another preview", async () => {
    const f = tableFixture();
    const id = crypto.randomUUID();
    const reply = Promise.withResolvers<Response>();
    f.answer(reply.promise);
    const pending = assert.rejects(f.host.cloud(sampleRequest), /HOST_SESSION_CHANGED/);
    await f.select(runId);
    assert.equal(f.requests[0]?.init.signal?.aborted, false);
    reply.resolve(
        Response.json({ data: { rowCount: 12, context: { id, revision: 1, expiresAt: "2099-01-01T00:00:00Z" } } }),
    );
    await pending;
    assert.deepEqual(f.deleted(), [tableOrigin + "/api/v1/workspaces/" + workspaceId + "/table-queries/" + id]);
    assert.equal(f.requests.filter(({ url }) => url.endsWith("/http-preview")).length, 1);
});

for (const operation of [createTable, sampleRequest]) {
    test(
        operation.operation + " sends no creation after the requesting workspace changed during token refresh",
        async () => {
            const selection = Promise.withResolvers<Response>();
            const pendingToken = Promise.withResolvers<string>();
            const sent: string[] = [];
            let tokenReads = 0;
            const auth = employeeAuthorization();
            auth.accessToken = async () => (++tokenReads === 1 ? "selection-token" : pendingToken.promise);
            const host = new HostSession(
                {
                    async fetch(_url, init) {
                        const method = init?.method ?? "GET";
                        sent.push(method);
                        if (method === "GET") return selection.promise;
                        if (method === "DELETE") return new Response(null, { status: 204 });
                        const context = { id: runId, revision: 1, expiresAt: "2099-01-01T00:00:00Z" };
                        return Response.json({ data: operation === createTable ? context : { rowCount: 0, context } });
                    },
                    async clearStorageData() {},
                },
                tableOrigin,
                undefined,
                auth,
            );
            host.workspace = tableWorkspace(workspaceId);
            const switching = host.select(runId);
            await turn();
            const abandoned = assert.rejects(host.cloud(operation), /HOST_SESSION_CHANGED/);
            assert.equal(tokenReads, 2);
            selection.resolve(Response.json({ data: tableWorkspace(runId) }));
            await switching;
            pendingToken.resolve("creation-token");
            await abandoned;
            assert.equal(host.workspace?.id, runId);
            assert.deepEqual(sent, ["GET"]);
        },
    );
}

test("cancelling four pending opens releases their slots before any response headers", async () => {
    const { host, pending } = fixture();
    const handles = Array.from({ length: 4 }, () => crypto.randomUUID());
    const denied = handles.map((id) => assert.rejects(host.openStream(operation, id), /STREAM_SESSION_CHANGED/));
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const id of handles) await host.closeStream(id);
    const reopened = host.openStream(operation, handles[0]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const resolve of pending) resolve(new Response("event: report\n\n"));
    await Promise.all(denied);
    assert.equal(await reopened, handles[0]);
    await host.closeStream(await reopened);
});

test("native evidence uses fixed employee routes and rejects invalid queries or foreign scope", async () => {
    const observed: { url: string; method?: string; body?: string }[] = [];
    const host = new HostSession(
        {
            fetch: async (input: string | Request, init?: RequestInit) => {
                observed.push({
                    url: String(input),
                    method: init?.method,
                    body: typeof init?.body === "string" ? init.body : undefined,
                });
                return Response.json({ data: { items: [], plans: [] } });
            },
            clearStorageData: async () => {},
        } as Pick<Session, "fetch" | "clearStorageData">,
        "https://platform.example",
        undefined,
        employeeAuthorization(),
    );
    host.workspace = { id: workspaceId, key: "qa", name: "QA", role: "OWNER", archived: false };
    const attemptId = "33333333-3333-4333-8333-333333333333";
    const params = { workspaceId, runId };
    const data = { attemptId, connectionId: workspaceId, object: "orders", rule: "paid", requestId: runId };
    await host.cloud({ operation: "getRunDatabaseEvidence", params, query: { attemptId } });
    await host.cloud({ operation: "verifyRunDatabaseEvidence", params, data });
    const strict = { ...data, connectionRevision: 2 };
    await host.cloud({ operation: "verifyRunDatabaseEvidenceV2", params, data: strict });
    await host.cloud({ operation: "getRunDatabaseEvidence", params, query: { includeObservedAt: true } });
    await assert.rejects(
        host.cloud({ operation: "verifyRunDatabaseEvidenceV2", params, data: { ...strict, connectionRevision: 0 } }),
        /IPC_PAYLOAD_INVALID/,
    );
    await assert.rejects(
        host.cloud({ operation: "getRunDatabaseEvidence", params, query: { attemptId: "unknown" } }),
        /IPC_PAYLOAD_INVALID/,
    );
    await assert.rejects(
        host.cloud({ operation: "getRunDatabaseEvidence", params: { workspaceId: runId, runId } }),
        /WORKSPACE/,
    );
    await assert.rejects(
        host.cloud({ operation: "verifyRunDatabaseEvidence", params, data: { ...data, object: "orders()" } }),
        /IPC_PAYLOAD_INVALID/,
    );
    const base = `https://platform.example/api/v1/workspaces/${workspaceId}/runs/${runId}/database-evidence`;
    assert.deepEqual(
        observed.map(({ url, method }) => [url, method]),
        [
            [base + "?attemptId=" + attemptId, "GET"],
            [base + "/verify", "POST"],
            [base + "/verify-v2", "POST"],
            [base + "?includeObservedAt=true", "GET"],
        ],
    );
    assert.deepEqual(JSON.parse(requirePresent(requirePresent(observed[1]).body)), data);
    assert.deepEqual(JSON.parse(requirePresent(requirePresent(observed[2]).body)), strict);
});
