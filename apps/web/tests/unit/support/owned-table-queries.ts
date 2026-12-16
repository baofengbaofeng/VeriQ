/**
 * The controlled negative cases of the unified temporary query fixture cover identity, late receipts, overall
 * budget, and error redaction; the real cross-navigation HTTP regression remains in a separate test in the
 * same directory.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { inspect } from "node:util";
import type { Page, Response, Route } from "@playwright/test";
import { withCleanup } from "../../../../../tests/e2e/browser/support/case-profile-cleanup";
import { installTemporaryQueryCleanup } from "../../../../../tests/e2e/browser/support/temporary-query-cleanup";

const origin = "http://127.0.0.1:5617";
const collection = "/api/v1/workspaces/00000000-0000-4000-8000-000000000001/table-queries";
const firstId = "00000000-0000-4000-8000-000000000002";
const secondId = "00000000-0000-4000-8000-000000000003";
const originalToken = "synthetic-original";
const employee = "employee-a";
function response(status: number, value?: unknown) {
    return {
        status: () => status,
        ok: () => status >= 200 && status < 300,
        json: async () => value,
        body: async (): Promise<Buffer> => Buffer.from(JSON.stringify(value ?? {})),
        dispose: async () => {},
    };
}
const session = (userId: string, csrfToken: string) => ({ ...response(200, { accountId: userId }), csrfToken });
async function fixture({
    sessionResult = async (_timeout: number) => session(employee, "synthetic-rotated"),
    release = async (_url: string, _timeout: number) => response(204),
    timeout = 1000,
} = {}) {
    const listeners = new Set<(response: Response) => void>();
    const routes: { matches: (url: URL) => boolean; handler: (route: Route) => Promise<void> }[] = [];
    const calls: { method: string; url: string; timeout: number; token?: string; phase: string }[] = [];
    const page = {
        on: (_event: string, listener: (response: Response) => void) => listeners.add(listener),
        off: (_event: string, listener: (response: Response) => void) => listeners.delete(listener),
        isClosed: () => false,
        route: async (matches: (url: URL) => boolean, handler: (route: Route) => Promise<void>) => {
            routes.push({ matches, handler });
        },
        unroute: async (_matches: unknown, handler: unknown) => {
            const index = routes.findIndex((route) => route.handler === handler);
            if (index >= 0) routes.splice(index, 1);
        },
        context: () => ({ cookies: async () => [{ name: "veriq_csrf", value: "synthetic-rotated" }] }),
        request: {
            get: async (url: string, options: { timeout: number; headers?: Record<string, string> }) => {
                const phase = options.headers?.Cookie === "synthetic-cookie" ? "identity" : "cleanup";
                calls.push({ method: "GET", url, timeout: options.timeout, phase });
                return phase === "identity" ? session(employee, originalToken) : sessionResult(options.timeout);
            },
            delete: async (url: string, options: { timeout: number; headers: Record<string, string> }) => {
                calls.push({
                    method: "DELETE",
                    url,
                    timeout: options.timeout,
                    token: options.headers["X-CSRF-Token"],
                    phase: "cleanup",
                });
                return release(url, options.timeout);
            },
        },
    };
    const cleanup = await installTemporaryQueryCleanup(page as unknown as Page, origin, timeout);
    const query = async (id: string, supplied = response(201, { id }), url = origin + collection) => {
        const route = [...routes].reverse().find((route) => route.matches(new URL(url)));
        let forwarded = false;
        let aborted = false;
        if (route)
            await route.handler({
                request: () => ({
                    method: () => "POST",
                    url: () => url,
                    failure: () => null,
                    headerValue: async (name: string) => (name === "cookie" ? "synthetic-cookie" : originalToken),
                }),
                fetch: async () => {
                    forwarded = true;
                    return supplied;
                },
                fulfill: async () => {},
                fallback: async () => {},
                abort: async () => {
                    aborted = true;
                },
            } as unknown as Route);
        return { forwarded, aborted };
    };
    const dispatch = (method: string, url: string, value: ReturnType<typeof response>, token = originalToken) => {
        for (const listener of listeners)
            listener({
                ...value,
                request: () => ({
                    method: () => method,
                    url: () => url,
                    headerValue: async (name: string) => (name === "cookie" ? "veriq_csrf=" + token : token),
                }),
            } as unknown as Response);
    };
    return { calls, cleanup, query, dispatch };
}
async function failureOf(operation: Promise<void>) {
    return operation.then(
        () => undefined,
        (error: unknown) => error,
    );
}
function failed(error: unknown): asserts error is AggregateError {
    assert(error instanceof AggregateError);
}

test("late temporary receipt is released with the creating employee's rotated session", async () => {
    const { calls, cleanup, query } = await fixture({
        release: async (url) => response(url.endsWith(firstId) ? 204 : 410),
    });
    const late = Promise.withResolvers<Buffer>();
    const first = query(firstId, { ...response(201), body: () => late.promise });
    await query(secondId);
    await query(firstId, response(201, { id: firstId }), "https://elsewhere.example" + collection);
    const settled = cleanup();
    const blocked = await query(firstId);
    assert.deepEqual(blocked, { forwarded: false, aborted: true });
    late.resolve(Buffer.from(JSON.stringify({ id: firstId })));
    await first;
    await settled;
    assert.deepEqual(
        calls
            .filter((call) => call.method === "DELETE")
            .map(({ url, token }) => [url, token])
            .sort(),
        [firstId, secondId].map((id) => [origin + collection + "/" + id, "synthetic-rotated"]),
    );
});

test("an observed same-employee release does not require a live session at teardown", async () => {
    const { calls, cleanup, dispatch, query } = await fixture({ sessionResult: async () => response(401) });
    await query(firstId);
    dispatch("DELETE", origin + collection + "/" + firstId, response(204));
    await cleanup();
    assert.deepEqual(
        calls.filter((call) => call.phase === "cleanup"),
        [],
    );
});

test("another employee's 404 does not allow releasing the original owner's query", async () => {
    const { calls, cleanup, dispatch, query } = await fixture({
        sessionResult: async () => session("employee-b", "different-session"),
    });
    await query(firstId);
    dispatch("GET", origin + "/api/v1/me", session("employee-b", "different-session"), "different-session");
    dispatch("DELETE", origin + collection + "/" + firstId, response(404), "different-session");
    const error = await failureOf(cleanup());
    failed(error);
    assert.match(String(error.errors[0]), /creating employee/);
    assert.deepEqual(
        calls.filter((call) => call.phase === "cleanup").map((call) => call.method),
        ["GET"],
    );
});

test("all cleanup phases share an action budget, with zero never passed to Playwright", async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const { calls, cleanup, query } = await fixture({
        timeout: 100,
        sessionResult: async () => {
            now += 60;
            return session(employee, "synthetic-rotated");
        },
        release: async (_url, remaining) => {
            now += remaining;
            return response(204);
        },
    });
    await query(firstId);
    await query(secondId);
    const error = await failureOf(cleanup());
    failed(error);
    assert.deepEqual(
        calls.filter((call) => call.phase === "cleanup").map(({ method, timeout }) => [method, timeout]),
        [
            ["GET", 100],
            ["DELETE", 40],
        ],
    );
    assert.match(error.message, /1 confirmed contexts remain/);
    assert(calls.every((call) => call.timeout > 0));
});

test("malformed response bodies and Playwright request errors cannot expose credentials", async () => {
    const sentinel = "CSRFKEY";
    const { cleanup, query } = await fixture({
        release: async () => {
            throw new Error("Call log: X-CSRF-Token: " + sentinel);
        },
    });
    await query(firstId, { ...response(201), body: async () => Buffer.from("!" + sentinel) });
    await query(secondId);
    const error = await failureOf(cleanup());
    failed(error);
    assert.equal(inspect(error, { depth: null }).includes(sentinel), false);
    assert(error.errors.some((failure) => /unreadable/.test(String(failure))));
    assert(error.errors.some((failure) => /release/.test(String(failure))));
});

test("a real cleanup failure is visible without losing the original failing test", async () => {
    const { cleanup, query } = await fixture({ release: async () => response(500) });
    await query(firstId);
    const primary = new Error("Original browser assertion");
    const error = await failureOf(
        withCleanup(async () => {
            throw primary;
        }, cleanup),
    );
    failed(error);
    assert.equal(error.cause, primary);
    assert.equal(error.errors[0], primary);
    assert.match(String(error.errors[1].errors[0]), /HTTP 500/);
});

test("cleanup session failures retain no response or authorization fragments", async () => {
    const sentinel = "SESSION_CREDENTIAL_MARKER";
    const { cleanup, query } = await fixture({
        sessionResult: async () => {
            throw new Error(sentinel);
        },
    });
    await query(firstId);
    const error = await failureOf(cleanup());
    failed(error);
    assert.equal(inspect(error, { depth: null }).includes(sentinel), false);
    assert.match(String(error.errors[0]), /session request/);
});

test("unconfirmed and malformed creation receipts cannot authorize an unrelated delete", async () => {
    const { calls, cleanup, query } = await fixture();
    await query(firstId, response(400));
    await query(firstId, response(201, { id: "../../foreign" }));
    const error = await failureOf(cleanup());
    failed(error);
    assert.match(String(error.errors[0]), /confirmed employee or context/);
    assert.equal(calls.filter((call) => call.method === "DELETE").length, 0);
});
