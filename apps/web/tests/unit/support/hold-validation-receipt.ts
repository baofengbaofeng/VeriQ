/**
 * The lifecycle regression uses real local HTTP and Playwright response objects, with only route dispatch
 * controlled by a deterministic stand-in; the stand-in explicitly mimics the auto-continue on uninstall,
 * proving that a receipt is not processed twice after a body failure and checking response, context, and
 * compiler cleanup.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { request, type Page, type Route, type APIResponse } from "@playwright/test";
import { withCleanup } from "../../../../../tests/e2e/browser/support/case-profile-cleanup.js";
import { holdValidationReceipt } from "../../../../../tests/e2e/browser/support/hold-validation-receipt.js";

/**
 * The upstream sends only a fixed non-authentication body, and the real response must be read and released;
 * processing counts are maintained by the stand-in to reproduce the default-uninstall auto-continue, and an
 * independent event sequence records the callback's actual return and compiler shutdown rather than guessing
 * the lifecycle from a request failure flag.
 */
async function fixture(
    faults: {
        fulfill?: boolean;
        unroute?: boolean;
        dispose?: boolean;
        fetch?: boolean;
        compiler?: boolean;
    } = {},
) {
    const events: string[] = [];
    const receiptUrl = "/api/v1/workspaces/owned/jobs/j1/validation-receipt";
    const server = createServer((_request, response) => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end('{"receipt":"synthetic-lifecycle-only"}');
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const upstream = await request.newContext({ baseURL: `http://127.0.0.1:${address.port}` });
    const callbackError = new Error("callback failure");
    const unrouteError = new Error("unroute failure");
    const disposeError = new Error("dispose failure");
    const compilerError = new Error("compiler failure");
    let handler!: (route: Route) => Promise<void>;
    let matcher!: (url: URL) => boolean;
    let task: Promise<void> | undefined;
    let handlingCount = 0;
    let disposed = 0;
    let closed = 0;
    const route = {
        request: () => ({ failure: () => null }),
        fetch: async () => {
            if (faults.fetch) throw callbackError;
            const response = await upstream.get(receiptUrl);
            assert.equal(await response.text(), '{"receipt":"synthetic-lifecycle-only"}');
            const dispose = response.dispose.bind(response);
            response.dispose = async () => {
                disposed++;
                await dispose();
                events.push("dispose");
                if (faults.dispose) throw disposeError;
            };
            return response;
        },
        fulfill: async ({ response }: { response: APIResponse }) => {
            events.push("fulfill");
            handlingCount++;
            if (handlingCount > 1) throw new Error("Route is already handled");
            if (faults.fulfill) throw callbackError;
            assert.equal(response.status(), 200);
            events.push("fulfilled");
        },
    } as unknown as Route;
    const page: Pick<Page, "route" | "unroute"> = {
        route: async (match, callback) => {
            assert.equal(typeof match, "function");
            matcher = match as (url: URL) => boolean;
            handler = callback as (route: Route) => Promise<void>;
            return { dispose: async () => {}, [Symbol.asyncDispose]: async () => {} };
        },
        unroute: async (match, callback) => {
            assert.equal(match, matcher);
            assert.equal(callback, handler);
            events.push("unroute");
            if (task && !events.includes("callback settled")) {
                handlingCount++;
                events.push("auto-continue");
            }
            if (faults.unroute) throw unrouteError;
        },
    };
    return {
        page,
        matches: (url: URL) => url.pathname === receiptUrl,
        start: () => {
            assert.equal(matcher(new URL(`http://127.0.0.1${receiptUrl}`)), true);
            assert.equal(matcher(new URL("http://127.0.0.1/unrelated")), false);
            task = handler(route).finally(() => events.push("callback settled"));
            return task;
        },
        cancel: () => {
            route.request = () =>
                ({ failure: () => ({ errorText: "net::ERR_ABORTED" }) }) as ReturnType<Route["request"]>;
        },
        compiler: {
            close: async () => {
                closed++;
                events.push("compiler close");
                if (faults.compiler) throw compilerError;
            },
        },
        counts: () => ({ handlingCount, disposed, closed }),
        events,
        callbackError,
        unrouteError,
        disposeError,
        compilerError,
        close: async () => {
            await withCleanup(
                async () => {
                    await upstream.dispose();
                    events.push("context close");
                },
                () =>
                    new Promise<void>((resolve, reject) =>
                        server.close((error) => (error ? reject(error) : resolve())),
                    ),
            );
        },
    };
}

/**
 * After the real receipt is held, the body deliberately throws; cleanup must wait for the callback to finish
 * before uninstalling precisely and must shut down the compiler independently. This assertion directly catches
 * the old implementation's auto-continue and duplicate fulfill, and must not conclude the route is still
 * unhandled just because request failure is empty.
 */
test("held receipt body failure settles callback before unroute and closes compiler", async () => {
    const owned = await fixture();
    const barrier = await holdValidationReceipt(owned.page, owned.matches);
    const bodyError = new Error("body failure after held response");
    const callback = owned.start();
    try {
        await assert.rejects(
            withCleanup(
                async () => {
                    await barrier.holding();
                    throw bodyError;
                },
                () =>
                    withCleanup(
                        () => barrier.close(),
                        () => owned.compiler.close(),
                    ),
            ),
            (error: unknown) => error === bodyError,
        );
        await callback;
        assert.deepEqual(owned.events, [
            "fulfill",
            "fulfilled",
            "dispose",
            "callback settled",
            "unroute",
            "compiler close",
        ]);
        assert.deepEqual(owned.counts(), { handlingCount: 1, disposed: 1, closed: 1 });
    } finally {
        barrier.release();
        await withCleanup(
            () => callback,
            () => owned.close(),
        );
    }
    assert.equal(owned.events.at(-1), "context close");
});

/**
 * When the body and the route callback fail together, both original objects and their order must be preserved;
 * a callback exception must neither prevent precise uninstall and compiler shutdown nor escape the dispatch
 * callback to become an extra unhandled rejection or leave a test waiting on the delivered signal pending
 * forever.
 */
test("held body and callback failures preserve both originals while cleanup completes", async () => {
    const owned = await fixture({ fulfill: true });
    const barrier = await holdValidationReceipt(owned.page, owned.matches);
    const bodyError = new Error("body failure after held response");
    const callback = owned.start();
    try {
        await assert.rejects(
            withCleanup(
                async () => {
                    await barrier.holding();
                    throw bodyError;
                },
                () =>
                    withCleanup(
                        () => barrier.close(),
                        () => owned.compiler.close(),
                    ),
            ),
            (error: unknown) => {
                assert.ok(error instanceof AggregateError);
                assert.deepEqual(error.errors, [bodyError, owned.callbackError]);
                assert.equal(error.cause, bodyError);
                return true;
            },
        );
        await callback;
        assert.deepEqual(owned.events, ["fulfill", "dispose", "callback settled", "unroute", "compiler close"]);
        assert.deepEqual(owned.counts(), { handlingCount: 1, disposed: 1, closed: 1 });
    } finally {
        barrier.release();
        await withCleanup(
            () => callback,
            () => owned.close(),
        );
    }
});

/**
 * Normal delivery, an actual cancellation signal, fetch failure, and delivery failure share the wait
 * interface; failure is thrown only once while cleanup still runs. Cancellation reclaims only the real
 * response, calls no artificial abort, and does not disguise the canceled state as a successful delivery to
 * the page.
 */
for (const scenario of ["success", "cancel", "fetch", "fulfill", "dispose"] as const) {
    test(`receipt ${scenario} settles delivery and releases owned resources`, async () => {
        const owned = await fixture({
            fetch: scenario === "fetch",
            fulfill: scenario === "fulfill",
            dispose: scenario === "dispose",
        });
        const barrier = await holdValidationReceipt(owned.page, owned.matches);
        const callback = owned.start();
        try {
            await withCleanup(
                async () => {
                    if (scenario === "fetch") {
                        await assert.rejects(barrier.holding(), (error: unknown) => error === owned.callbackError);
                    } else {
                        await barrier.holding();
                        if (scenario === "cancel") owned.cancel();
                    }
                    barrier.release();
                    if (scenario === "fulfill" || scenario === "dispose") {
                        const original = scenario === "fulfill" ? owned.callbackError : owned.disposeError;
                        await assert.rejects(barrier.delivered(), (error: unknown) => error === original);
                    } else await barrier.delivered();
                },
                () =>
                    withCleanup(
                        () => barrier.close(),
                        () => owned.compiler.close(),
                    ),
            );
            await callback;
            assert.ok(owned.events.indexOf("callback settled") < owned.events.indexOf("unroute"));
            assert.equal(owned.events.includes("auto-continue"), false);
            assert.deepEqual(owned.counts(), {
                handlingCount: scenario === "cancel" || scenario === "fetch" ? 0 : 1,
                disposed: scenario === "fetch" ? 0 : 1,
                closed: 1,
            });
        } finally {
            barrier.release();
            await withCleanup(
                () => callback,
                () => owned.close(),
            );
        }
    });
}

/**
 * Barrier uninstall, response release, and compiler shutdown may each fail; nested settlement must preserve the
 * original identity and occurrence order of all leaf errors. The body's primary cause remains outermost, and
 * no earlier error may deprive a later resource cleanup of its chance to run.
 */
test("body callback disposal unroute and compiler errors retain order and original objects", async () => {
    const owned = await fixture({ fulfill: true, dispose: true, unroute: true, compiler: true });
    const barrier = await holdValidationReceipt(owned.page, owned.matches);
    const bodyError = new Error("body failure after held response");
    const callback = owned.start();
    try {
        await assert.rejects(
            withCleanup(
                async () => {
                    await barrier.holding();
                    throw bodyError;
                },
                () =>
                    withCleanup(
                        () => barrier.close(),
                        () => owned.compiler.close(),
                    ),
            ),
            (error: unknown) => {
                assert.ok(error instanceof AggregateError);
                assert.equal(error.cause, bodyError);
                const errors = (value: unknown): unknown[] =>
                    value instanceof AggregateError ? value.errors.flatMap(errors) : [value];
                assert.deepEqual(errors(error), [
                    bodyError,
                    owned.callbackError,
                    owned.disposeError,
                    owned.unrouteError,
                    owned.compilerError,
                ]);
                return true;
            },
        );
        await callback;
        assert.deepEqual(owned.events, ["fulfill", "dispose", "callback settled", "unroute", "compiler close"]);
        assert.deepEqual(owned.counts(), { handlingCount: 1, disposed: 1, closed: 1 });
    } finally {
        barrier.release();
        await withCleanup(
            () => callback,
            () => owned.close(),
        );
    }
});

test("barrier closes without a captured request and still closes compiler", async () => {
    const owned = await fixture();
    const barrier = await holdValidationReceipt(owned.page, owned.matches);
    try {
        await withCleanup(
            () => barrier.close(),
            () => owned.compiler.close(),
        );
        assert.deepEqual(owned.counts(), { handlingCount: 0, disposed: 0, closed: 1 });
    } finally {
        await owned.close();
    }
});
