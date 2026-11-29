import { strict as assert } from "node:assert";
import { test } from "node:test";
import { inspect } from "node:util";
import type { BrowserContext, Request, Route } from "@playwright/test";
import { withCleanup } from "../support/case-profile-cleanup";
import { trackOwnedTableQueries } from "../support/owned-table-queries";

const origin = "http://127.0.0.1:5617";
const collection = "/api/v1/workspaces/00000000-0000-4000-8000-000000000001/table-queries";
const firstId = "00000000-0000-4000-8000-000000000002";
const secondId = "00000000-0000-4000-8000-000000000003";
const originalToken = "synthetic-original";
const employee = "employee-a";

function response(status: number, data?: unknown) {
    return { status: () => status, ok: () => status >= 200 && status < 300, json: async () => ({ data }) };
}

function session(userId: string, csrfToken: string) {
    return response(200, { user: { id: userId }, csrfToken });
}

function fixture({
    sessionResult = async (_timeout: number) => session(employee, "synthetic-rotated"),
    release = async (_url: string, _timeout: number) => response(204),
    timeout = 1000,
} = {}) {
    let observe: ((request: Request) => void) | undefined;
    let block: { matches: (url: URL) => boolean; handle: (route: Route) => Promise<void> } | undefined;
    const calls: { method: string; url: string; timeout: number; csrf?: string }[] = [];
    const context = {
        on: (_event: "request", listener: (request: Request) => void) => {
            observe = listener;
        },
        off: (_event: "request", listener: (request: Request) => void) => {
            if (observe === listener) observe = undefined;
        },
        route: async (matches: (url: URL) => boolean, handle: (route: Route) => Promise<void>) => {
            block = { matches, handle };
        },
        request: {
            get: async (url: string, options: { timeout: number }) => {
                calls.push({ method: "GET", url, timeout: options.timeout });
                return sessionResult(options.timeout);
            },
            delete: async (url: string, options: { timeout: number; headers: Record<string, string> }) => {
                calls.push({
                    method: "DELETE",
                    url,
                    timeout: options.timeout,
                    csrf: options.headers["X-CSRF-Token"],
                });
                return release(url, options.timeout);
            },
        },
    };
    const cleanup = trackOwnedTableQueries(context as unknown as BrowserContext, origin, timeout);
    const dispatch = (
        method: string,
        path: string,
        result: ReturnType<typeof response> | Promise<ReturnType<typeof response>> | null,
        token = originalToken,
    ) => {
        observe?.({
            url: () => (path.startsWith("http") ? path : origin + path),
            method: () => method,
            response: async () => result,
            headerValue: async () => token,
        } as unknown as Request);
    };
    const query = (id: string, token = originalToken) => dispatch("POST", collection, response(201, { id }), token);
    const gate = async (url: string, method: string) => {
        if (!block?.matches(new URL(url))) return "released";
        let result = "released";
        await block.handle({
            request: () => ({ method: () => method }),
            abort: async () => {
                result = "blocked";
            },
            fallback: async () => {},
        } as unknown as Route);
        return result;
    };
    dispatch("POST", "/api/v1/auth/login", session(employee, originalToken));
    return { calls, cleanup, dispatch, gate, query };
}

function failureOf(cleanup: Promise<void>) {
    return cleanup.then(
        () => undefined,
        (error: unknown) => error,
    );
}

function failed(error: unknown): asserts error is AggregateError {
    assert(error instanceof AggregateError);
}

test("late temporary receipt is released with the creating employee's rotated session", async () => {
    const { calls, cleanup, dispatch, gate, query } = fixture();
    const late = Promise.withResolvers<ReturnType<typeof response>>();
    dispatch("POST", collection, late.promise);
    query(secondId);
    dispatch("POST", `${collection}/import-preview`, response(201, { id: firstId }));
    dispatch("POST", `https://elsewhere.example${collection}`, response(201, { id: firstId }));
    assert.equal(await gate(origin + collection, "POST"), "released");
    const settled = cleanup();
    await Promise.resolve();
    assert.equal(await gate(origin + collection, "POST"), "blocked");
    assert.equal(await gate(origin + collection, "GET"), "released");
    assert.deepEqual(calls, []);
    late.resolve(response(201, { id: firstId }));
    await settled;
    assert.deepEqual(
        calls
            .filter((entry) => entry.method === "DELETE")
            .map(({ url, csrf }) => [url, csrf])
            .sort(),
        [firstId, secondId].map((id) => [`${origin}${collection}/${id}`, "synthetic-rotated"]),
    );
});

test("an observed same-employee release does not require a live session at teardown", async () => {
    const { calls, cleanup, dispatch, query } = fixture({ sessionResult: async () => response(401) });
    query(firstId);
    const late = Promise.withResolvers<ReturnType<typeof response>>();
    dispatch("DELETE", `${collection}/${firstId}`, late.promise);
    const settled = cleanup();
    late.resolve(response(204));
    await settled;
    assert.deepEqual(calls, []);
});

test("another employee's 404 does not allow releasing the original owner's query", async () => {
    const { calls, cleanup, dispatch, query } = fixture({
        sessionResult: async () => session("employee-b", "different-session"),
    });
    query(firstId);
    dispatch("GET", "/api/v1/auth/session", session("employee-b", "different-session"));
    dispatch("DELETE", `${collection}/${firstId}`, response(404), "different-session");
    const error = await failureOf(cleanup());
    failed(error);
    assert.match(String(error.errors[0]), /creating employee/);
    assert.deepEqual(
        calls.map((item) => item.method),
        ["GET"],
    );
});

test("all cleanup phases share an action budget, with zero never passed to Playwright", async (t) => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const { calls, cleanup, query } = fixture({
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
    query(firstId);
    query(secondId);
    const error = await failureOf(cleanup());
    failed(error);
    assert.deepEqual(
        calls.map(({ method, timeout }) => [method, timeout]),
        [
            ["GET", 100],
            ["DELETE", 40],
        ],
    );
    assert.match(error.message, /1 confirmed temporary query/);
});

test("malformed response bodies and Playwright request errors cannot expose credentials", async () => {
    const sentinel = "CSRFKEY";
    const malformed = {
        ...response(201),
        json: async () => JSON.parse(`!${sentinel}`),
    };
    const { cleanup, dispatch, query } = fixture({
        release: async () => {
            throw new Error(`Call log: X-CSRF-Token: ${sentinel}`);
        },
    });
    dispatch("POST", collection, malformed);
    query(secondId);
    const error = await failureOf(cleanup());
    failed(error);
    assert.equal(inspect(error, { depth: null }).includes(sentinel), false);
    assert(error.errors.some((failure) => /unreadable/.test(String(failure))));
    assert(error.errors.some((failure) => /release/.test(String(failure))));
});

test("a real cleanup failure is visible without losing the original failing test", async () => {
    const { cleanup, query } = fixture({ release: async () => response(500) });
    query(firstId);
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
