// LOG04. Only the transport fixture is served by Playwright. All control calls reach Rust over TCP.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { isolatedApi } from "../../integration/distributed/isolated-api.mjs";
import { checkConsole, normalize } from "./verify.mjs";
import expectedRecords from "./expected.json" with { type: "json" };

const { chromium } = createRequire(new URL("../../e2e/package.json", import.meta.url))("@playwright/test");
const modules = new Map([
    ["/logging", "apps/web/src/transport/browser-logging.ts"],
    ["/transport", "apps/web/src/transport/traced-fetch.ts"],
    ["/format", "packages/contracts/src/log-format.ts"],
]);
let stderr = "";
const lines = [];
const observations = [];
await isolatedApi(
    async ({ api }) => {
        // Invalid IDs and unrecognized paths must never echo caller-controlled text into logs.
        await fetch(api + "/api/v1/hidden");
        await fetch(api + "/api/v1/reports/hidden/artifacts/hidden");
        const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
        try {
            const page = await browser.newPage();
            page.on("console", (e) => {
                if (e.text().includes("||source=web||")) lines.push(e.text());
            });
            await page.route("**/*", (route) => {
                const url = new URL(route.request().url());
                if (url.origin !== api) return route.abort();
                if (url.pathname === "/log-probe")
                    return route.fulfill({
                        contentType: "text/html",
                        body:
                            '<script type="importmap">{"imports":{"@veriq/contracts/log-format":"/' +
                            'format","/browser-logging":"/logging"}}</script>',
                    });
                const src = modules.get(url.pathname);
                if (src)
                    return route.fulfill({
                        contentType: "text/javascript",
                        body: stripTypeScriptTypes(
                            readFileSync(new URL("../../../" + src, import.meta.url), "utf8"),
                        ),
                    });
                return route.continue();
            });
            await page.goto(api + "/log-probe");
            const results = await page.evaluate(async () => {
                const { installBrowserDiagnostics } = await import("/logging");
                const { tracedFetch } = await import("/transport");
                installBrowserDiagnostics("web");
                console.debug("suppress");
                console.warn("see /api/private?q=hidden");
                window.dispatchEvent(new Event("unhandledrejection"));
                console.log("key=1||second=2\nline\tend");
                console.info("");
                console.error("password=hidden user@example.test");
                console.log("字🚀|".repeat(500));
                const results = await Promise.all(
                    Array.from({ length: 12 }, async (_, i) => {
                        const path = i % 2 ? "/me" : "/setup";
                        const trace = (i + 1).toString(16).padStart(32, "0");
                        // Exercise success, missing authorization, and a rejected
                        // query without allowing the query to enter either log.
                        const probe = i % 3 !== 0;
                        const response = await tracedFetch("web.api.json", path + (probe ? "?token=hidden" : ""), {
                            headers: { "x-trace-id": trace.toUpperCase(), "x-request-id": "hidden" },
                        });
                        return {
                            path,
                            probe,
                            trace,
                            status: response.status,
                            echo: response.headers.get("x-trace-id"),
                            span: response.headers.get("x-cspanid"),
                            id: response.headers.get("x-request-id"),
                        };
                    }),
                );
                const failed = await tracedFetch("web.api.json", "/setup", { signal: AbortSignal.abort() }).catch(
                    (e) => e.name,
                );
                if (failed !== "AbortError") throw Error("Missing abort");
                return results;
            });
            observations.push(...results);
            await page.waitForFunction(() => document.readyState === "complete");
        } finally {
            await browser.close();
        }
    },
    (s) => {
        stderr += s;
    },
);
assert.doesNotMatch(stderr, /hidden/);
checkConsole("web", lines.slice(0, 6));
assert.equal(lines.length, 19);
assert.equal(normalize(lines.at(-1)), expectedRecords.web.at(-1));
const distinct = (key) => new Set(observations.map((r) => r[key])).size;
for (const name of ["trace", "span", "id"]) assert.equal(distinct(name), 12);
for (const { path, probe, trace, status, echo, span, id } of observations) {
    assert.equal(echo, trace);
    assert.match(id, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    assert.equal(status, path === "/setup" ? (probe ? 422 : 200) : 401);
    const [client] = lines.filter((line) => line.includes("||traceid=" + trace + "||"));
    assert.ok(client.includes("||cspanid=" + span + "||"));
    const expected = expectedRecords.web[status === 200 ? 2 : 3]
        .replace(/\|\|response_spanid=d{16}/, "")
        .replace("status=204", "status=200")
        .replace("errno=429", "errno=" + status);
    assert.equal(normalize(client), expected);
    const rows = stderr
        .split("\n")
        .filter((line) => line.includes("||request_id=" + id + "||") && line.includes(" _com_request_"));
    assert.equal(rows.length, 2);
    for (const row of rows) assert.ok(row.includes("||traceid=" + trace + "||spanid=" + span + "||"));
    assert.deepEqual(
        rows.map((row) => normalize(row).replace(id, "req")),
        [expectedRecords.server[0], expectedRecords.server[2]].map((row) =>
            row.replace("health.live", "/api/v1" + path).replace("errno=200", "errno=" + status),
        ),
    );
}
console.log(
    "PASS Chromium console, cancellation, 12 parallel request pairs, Rust server correlation and redaction",
);
