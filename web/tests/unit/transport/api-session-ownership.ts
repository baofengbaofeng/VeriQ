/**
 * Transport unit cases use a controlled fetch to observe request cancellation, global events, and CSRF header
 * ownership, without constructing reports, jobs, or domain receipts; they cannot prove when the browser
 * applies a real Set-Cookie, which is left separately to the V01 real-session acceptance.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountApi } from "../../../src/features/accounts/adapters.js";
import {
    ApiError,
    binaryRequest,
    request,
    streamRequest,
    streamAuthorizationError,
} from "../../../src/transport/api.js";

function envelope(data: unknown, status = 200): Response {
    return Response.json(status === 200 ? { data } : data, { status });
}
function deferred() {
    let deliver!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => {
        deliver = resolve;
    });
    return { response, deliver };
}
const credentials = { email: "owner@example.com", password: "test-password-only" };
const expired = {
    code: "AUTHENTICATION_REQUIRED",
    message: "Please sign in",
    requestId: "owner-test",
};

test("transport side effects belong to the current session and request lifetime", async (context) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
    const events = new EventTarget();
    Object.defineProperty(globalThis, "window", { value: events, configurable: true });
    let expiries = 0;
    events.addEventListener("veriq:session-expired", () => {
        expiries += 1;
    });
    try {
        // Old JSON, SSE, download, and installation-probe responses are all started before the new login and
        // are returned unchanged after it; the requests keep real error semantics, but global expiry events
        // and CSRF tokens may only be owned by the current identity.
        await context.test("stale responses cannot expire a newer login or replace its token", async (t) => {
            const oldJson = deferred(),
                oldStream = deferred(),
                oldBinary = deferred(),
                oldSetup = deferred();
            let sentToken: string | null = null;
            t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
                if (url.endsWith("/old-json")) return oldJson.response;
                if (url.endsWith("/old-stream")) return oldStream.response;
                if (url.endsWith("/old-binary")) return oldBinary.response;
                if (url.endsWith("/setup")) return oldSetup.response;
                if (url.endsWith("/api/v1/login")) return envelope({ csrfToken: "current-token" });
                sentToken = new Headers(init?.headers).get("X-CSRF-Token");
                return envelope({});
            });
            const json = request("/old-json").catch((error: unknown) => error);
            const stream = streamRequest("/old-stream", {}, new AbortController().signal).catch(
                (error: unknown) => error,
            );
            const binary = binaryRequest("/old-binary");
            const setup = accountApi.setup();
            await accountApi.login(credentials);
            oldJson.deliver(envelope(expired, 401));
            oldStream.deliver(envelope(expired, 401));
            oldBinary.deliver(envelope(expired, 401));
            oldSetup.deliver(envelope({ initialized: true, csrfToken: "old-token" }));
            assert.ok((await json) instanceof ApiError);
            assert.ok((await stream) instanceof ApiError);
            assert.equal((await binary).status, 401);
            await setup;
            await request("/write", "POST", {});
            assert.equal(sentToken, "current-token");
            assert.equal(expiries, 0);
        });
        await context.test("JSON and stream writes follow the current Rust CSRF cookie on each request", async (t) => {
            const old = Object.getOwnPropertyDescriptor(globalThis, "document");
            const jar = { cookie: "unrelated=1; veriq_csrf=first-cookie" };
            const sent: (string | null)[] = [];
            try {
                Object.defineProperty(globalThis, "document", { value: jar, configurable: true });
                t.mock.method(globalThis, "fetch", async (_url: string, init?: RequestInit) => {
                    sent.push(new Headers(init?.headers).get("X-CSRF-Token"));
                    return Response.json({});
                });
                await request("/notifications/read-all", "POST", {});
                jar.cookie = "veriq_csrf=replaced-cookie; ignored=1";
                await streamRequest("/notifications/stream", {}, new AbortController().signal);
                assert.deepEqual(sent, ["first-cookie", "replaced-cookie"]);
            } finally {
                if (old) Object.defineProperty(globalThis, "document", old);
                else Reflect.deleteProperty(globalThis, "document");
            }
        });
        for (const [path, data] of [
            ["/workspaces/receipt/table-queries", {}],
            ["/workspaces/receipt/resources/resource/http-preview", { samplePage: {} }],
        ] as const)
            await context.test("temporary create receipts cannot be reused by a new login at " + path, async (t) => {
                const response = deferred();
                const calls: string[] = [];
                const deadlines: number[] = [];
                const timeout = AbortSignal.timeout.bind(AbortSignal);
                t.mock.method(AbortSignal, "timeout", (ms: number) => {
                    deadlines.push(ms);
                    return timeout(ms);
                });
                t.mock.method(globalThis, "fetch", async (url: string) => {
                    calls.push(url);
                    return url.endsWith("/api/v1/login") ? envelope({ csrfToken: "new-owner" }) : response.response;
                });
                await assert.rejects(request(path, "POST", data, AbortSignal.abort()), { name: "AbortError" });
                assert.equal(calls.length, 0);
                const controller = new AbortController();
                const pending = request(path, "POST", data, controller.signal);
                controller.abort();
                await accountApi.login(credentials);
                response.deliver(envelope({ id: "previous-owner" }));
                await assert.rejects(pending, { name: "AbortError" });
                assert.deepEqual(deadlines, [60000]);
            });
        await context.test(
            "credential errors stay local and current authentication expiry remains active",
            async (t) => {
                let code = "INVALID_CREDENTIALS";
                t.mock.method(globalThis, "fetch", async () => envelope({ ...expired, code }, 401));
                for (const path of ["/auth/login", "/runtime/enrollments/inspect", "/service-account-check"]) {
                    await assert.rejects(request(path, "POST", {}), ApiError);
                }
                assert.equal(expiries, 0);
                code = "AUTHENTICATION_REQUIRED";
                await assert.rejects(accountApi.session(), ApiError);
                assert.equal(expiries, 1);
                await assert.rejects(streamRequest("/current-stream", {}, new AbortController().signal), ApiError);
                assert.equal(expiries, 2);
                assert.equal((await binaryRequest("/current-binary")).status, 401);
                assert.equal(expiries, 3);
            },
        );
        await context.test(
            "SSE expiry is a domain end and authentication frames retain request ownership",
            async (t) => {
                t.mock.method(globalThis, "fetch", async (url: string) =>
                    url.endsWith("/api/v1/login")
                        ? envelope({ csrfToken: "stream-owner-token" })
                        : new Response("", { status: 200 }),
                );
                const before = expiries;
                const response = await streamRequest("/events/stream", {}, new AbortController().signal);
                const expiredReport = streamAuthorizationError(response, {
                    code: "REPORT_EXPIRED",
                });
                assert.equal(expiredReport.code, "REPORT_EXPIRED");
                assert.equal(expiredReport.status, 410);
                assert.equal(expiries, before);
                const forbidden = streamAuthorizationError(response, {
                    code: "WORKSPACE_ACCESS_DENIED",
                });
                assert.equal(forbidden.status, 403);
                assert.equal(expiries, before);
                await accountApi.login(credentials);
                assert.equal(streamAuthorizationError(response, expired).status, 401);
                assert.equal(expiries, before);
                const current = await streamRequest("/events/stream", {}, new AbortController().signal);
                assert.equal(streamAuthorizationError(current, expired).status, 401);
                assert.equal(expiries, before + 1);
            },
        );
        for (const path of ["/account/password", "/account/sessions/revoke"])
            await context.test(
                "confirmed account changes can finish before background expiry at " + path,
                async (t) => {
                    const heldWrite = deferred();
                    const before = expiries;
                    t.mock.method(globalThis, "fetch", async (url: string) =>
                        url.endsWith(path) ? heldWrite.response : envelope(expired, 401),
                    );
                    const write = request(path, "POST", {});
                    await assert.rejects(accountApi.account(), ApiError);
                    assert.equal(expiries, before);
                    heldWrite.deliver(envelope({}));
                    await write;
                    assert.equal(expiries, before);
                    await assert.rejects(accountApi.session(), ApiError);
                    assert.equal(expiries, before + 1);
                },
            );
        await context.test("failed account change still publishes an observed session expiry", async (t) => {
            const heldWrite = deferred();
            const before = expiries;
            t.mock.method(globalThis, "fetch", async (url: string) =>
                url.endsWith("/account/password") ? heldWrite.response : envelope(expired, 401),
            );
            const write = assert.rejects(request("/account/password", "POST", {}), ApiError);
            await assert.rejects(accountApi.account(), ApiError);
            assert.equal(expiries, before);
            heldWrite.deliver(envelope({ code: "WRITE_FAILED" }, 500));
            await write;
            assert.equal(expiries, before + 1);
        });
        // A new authentication request must first cancel a still-waiting old logout; the old response may only
        // end as an AbortError even if the test delivers it. This verifies controller ordering and is not
        // equivalent to the browser network layer having already excluded the Cookie header.
        await context.test("new login cancels a pending logout before sending its request", async (t) => {
            const pending = deferred();
            let logoutSignal: AbortSignal | undefined;
            t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
                if (url.endsWith("/api/v1/logout")) {
                    logoutSignal = init?.signal ?? undefined;
                    return pending.response;
                }
                assert.equal(logoutSignal?.aborted, true);
                return envelope({ csrfToken: "next-token" });
            });
            const logout = accountApi.logout().catch((error: unknown) => error);
            await accountApi.login(credentials);
            pending.deliver(envelope({}));
            const outcome = await logout;
            assert.ok(outcome instanceof DOMException);
            assert.equal(outcome.name, "AbortError");
        });
    } finally {
        if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
        else Reflect.deleteProperty(globalThis, "window");
    }
});
