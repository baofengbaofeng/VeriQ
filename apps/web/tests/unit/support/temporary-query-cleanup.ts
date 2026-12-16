/**
 * The minimal real browser regression refreshes the page after the server has committed but before the
 * receipt body is delivered, verifying that cancellation of the original request can still precisely clean up
 * this test's successful query.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { chromium, type Browser } from "@playwright/test";
import { installTemporaryQueryCleanup } from "../../../../../tests/e2e/browser/support/temporary-query-cleanup.js";

const workspace = "00000000-0000-4000-8000-000000000001";
const owned = "00000000-0000-4000-8000-000000000002";
const foreign = "00000000-0000-4000-8000-000000000003";
const path = `/api/v1/workspaces/${workspace}/table-queries`;
const payload = JSON.stringify({ kind: "FORM_ROWS", rows: [] });

test(
    "a reload cannot lose the owned receipt or change request credentials while foreign queries stay live",
    { timeout: 20_000 },
    async () => {
        let committed!: () => void;
        let release!: () => void;
        const headersSent = new Promise<void>((resolve) => {
            committed = resolve;
        });
        const bodyReleased = new Promise<void>((resolve) => {
            release = resolve;
        });
        const records = new Set([foreign]);
        const creates: { cookie?: string; csrf?: string; origin?: string; body: string }[] = [];
        const deletes: string[] = [];
        const aborted: string[] = [];
        let denyCleanup = false;
        const server = createServer(async (request, response) => {
            if (request.url === path && request.method === "POST") {
                const chunks: Buffer[] = [];
                for await (const chunk of request) chunks.push(Buffer.from(chunk));
                creates.push({
                    cookie: request.headers.cookie,
                    csrf: request.headers["x-csrf-token"] as string | undefined,
                    origin: request.headers.origin,
                    body: Buffer.concat(chunks).toString("utf8"),
                });
                records.add(owned);
                response.writeHead(201, { "Content-Type": "application/json" });
                response.write(" ");
                committed();
                await bodyReleased;
                response.end(JSON.stringify({ id: owned, revision: 1, expiresAt: "2099-01-01T00:00:00Z" }));
                return;
            }
            if (request.method === "DELETE" && request.url?.startsWith(path + "/")) {
                assert.equal(request.headers.cookie, "veriq_session=receipt-fixture; veriq_csrf=receipt-csrf");
                assert.equal(request.headers["x-csrf-token"], "receipt-csrf");
                const id = request.url.slice(path.length + 1);
                if (denyCleanup) {
                    response.writeHead(403, { "Content-Type": "application/json" }).end('{"code":"FORBIDDEN"}');
                    return;
                }
                deletes.push(id);
                records.delete(id);
                response.writeHead(204).end();
                return;
            }
            if (request.method === "GET" && request.url === "/api/v1/me") {
                response.writeHead(200, { "Content-Type": "application/json" }).end(
                    JSON.stringify({
                        accountId: "receipt-employee",
                    }),
                );
                return;
            }
            response.writeHead(200, { "Content-Type": "text/html" });
            response.end("<!doctype html><title>Receipt navigation fixture</title>");
        });
        let browser: Browser | undefined;
        try {
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            const address = server.address();
            assert.ok(address && typeof address !== "string");
            const origin = `http://127.0.0.1:${address.port}`;
            browser = await chromium.launch(
                process.env.VERIQ_TEST_CHROMIUM ? { executablePath: process.env.VERIQ_TEST_CHROMIUM } : {},
            );
            const context = await browser.newContext();
            await context.addCookies([
                { name: "veriq_session", value: "receipt-fixture", url: origin },
                { name: "veriq_csrf", value: "receipt-csrf", url: origin },
            ]);
            const page = await context.newPage();
            page.on("requestfailed", (request) => {
                if (request.url() === origin + path && request.method() === "POST")
                    aborted.push(request.failure()?.errorText ?? "");
            });
            const cleanup = await installTemporaryQueryCleanup(page, origin);
            let latePassThrough = 0;
            await page.route(origin + "/api/v1/**", async (route) => {
                latePassThrough++;
                await route.fallback();
            });
            await page.goto(origin);
            await page.evaluate(
                ({ path, payload }) => {
                    void fetch(path, {
                        method: "POST",
                        headers: { "Content-Type": "application/json", "X-CSRF-Token": "receipt-csrf" },
                        body: payload,
                    }).catch(() => undefined);
                },
                { path, payload },
            );
            await headersSent;
            await page.reload();
            await page.evaluate(() => fetch("/api/v1/unrelated").then((response) => response.text()));
            release();
            await cleanup();
            assert.deepEqual(creates, [
                {
                    cookie: "veriq_session=receipt-fixture; veriq_csrf=receipt-csrf",
                    csrf: "receipt-csrf",
                    origin,
                    body: payload,
                },
            ]);
            assert.equal(latePassThrough, 2);
            assert.deepEqual(deletes, [owned]);
            assert.deepEqual([...records], [foreign]);
            assert.equal(aborted.length, 1);
            assert.match(aborted[0], /ERR_ABORTED/);
            assert.deepEqual(
                (await context.cookies()).map(({ name, value }) => [name, value]),
                [
                    ["veriq_session", "receipt-fixture"],
                    ["veriq_csrf", "receipt-csrf"],
                ],
            );
            denyCleanup = true;
            const deniedCleanup = await installTemporaryQueryCleanup(page, origin);
            const created = await page.evaluate(
                async ({ path, payload }) => {
                    const response = await fetch(path, {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "X-CSRF-Token": "receipt-csrf",
                        },
                        body: payload,
                    });
                    return response.status;
                },
                { path, payload },
            );
            assert.equal(created, 201);
            await assert.rejects(deniedCleanup, (failure) => {
                assert.ok(failure instanceof AggregateError);
                assert.equal(failure.cause, failure.errors[0]);
                assert.match(String(failure.errors[0]), /403/);
                assert.match(String(failure.errors[0]), /FORBIDDEN/);
                return true;
            });
            assert.deepEqual([...records].sort(), [foreign, owned].sort());
            assert.deepEqual(deletes, [owned]);
        } finally {
            release();
            try {
                await browser?.close();
            } finally {
                server.closeAllConnections();
                if (server.listening)
                    await new Promise<void>((resolve, reject) =>
                        server.close((error) => (error ? reject(error) : resolve())),
                    );
            }
        }
    },
);
