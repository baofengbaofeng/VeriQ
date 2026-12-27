/**
 * Mount the temporary query controls in a real browser, verifying that the page number and search conditions are handed
 * to the backend boundary and the frontend displays only the records from that response.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { build } from "vite";

test("temporary tables send page and size and render the backend search result", async () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const entry = "virtual:temporary-table-request-test";
    const id = `\0${entry}`;
    const workspace = "11111111-1111-4111-8111-111111111111";
    const fixture = await build({
        root,
        configFile: false,
        logLevel: "silent",
        esbuild: { jsx: "automatic" },
        plugins: [
            {
                name: "temporary-table-request-test",
                resolveId: (value) => (value === entry ? id : undefined),
                load: (value) =>
                    value === id
                        ? [
                              'import { createElement, useEffect, StrictMode } from "react";',
                              'import { createRoot } from "react-dom/client";',
                              "import { WorkspaceProvider, useWorkspace }",
                              'from "/src/features/workspaces/WorkspaceContext.tsx";',
                              'import "/src/app/register-locales.ts";',
                              'import { useTemporaryTable } from "/src/features/temporary-tables/temporary-table.tsx";',
                              'import { DataTable } from "/src/components/table-view.tsx";',
                              'const rows = [{rowId:"local", cells:[{id:"column-0",' +
                                  'text:"Local source must not be displayed"}]}];',
                              'const target = document.querySelector("main");',
                              "function Content() { const {select} = useWorkspace();",
                              `useEffect(() => select(${JSON.stringify(workspace)}), [select]);`,
                              'const {view,busy}=useTemporaryTable(rows, {kind:"MESSAGE_TABLE",rowId:row=>row.rowId});',
                              'return createElement(DataTable,{label:"Temporary results",' +
                                  'searchLabel:"Search",view,busy},',
                              'view.rows.map(row=>createElement("p",{key:row.rowId},row.cells[0].text))); }',

                              "createRoot(target).render(createElement(StrictMode, null,",
                              "createElement(WorkspaceProvider, null, createElement(Content))));",
                          ].join("\n")
                        : undefined,
            },
        ],
        build: { write: false, rollupOptions: { input: entry, output: { format: "iife" } } },
    });
    const output = Array.isArray(fixture) ? fixture[0] : fixture;
    assert.ok("output" in output);
    const bundle = output.output.find((item) => item.type === "chunk");
    assert.ok(bundle);
    const browser = await chromium.launch(
        process.env.VERIQ_TEST_CHROMIUM
            ? {
                  executablePath: process.env.VERIQ_TEST_CHROMIUM,
              }
            : {},
    );
    try {
        const page = await browser.newPage();
        const requests: URL[] = [];
        const released: string[] = [];
        await page.route("https://veriq.test/**", async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<main></main>" });
            if (!url.pathname.includes("/table-queries")) return route.fulfill({ status: 404 });
            if (request.method() === "POST") {
                return route.fulfill({
                    json: {
                        id: "22222222-2222-4222-8222-222222222222",
                        revision: 1,
                        expiresAt: "2099-01-01T00:00:00Z",
                    },
                });
            }
            if (request.method() === "DELETE") {
                released.push(url.pathname);
                return route.fulfill({ status: 204 });
            }
            requests.push(url);
            const search = url.searchParams.get("q");
            const number = Number(url.searchParams.get("page"));
            const rows = search
                ? [
                      {
                          id: "row-60",
                          value: {
                              rowId: "row-60",
                              cells: [{ id: "column-0", text: "Only server result", html: "Only server result" }],
                          },
                      },
                  ]
                : [
                      {
                          id: `page-${number}`,
                          value: {
                              rowId: `page-${number}`,
                              cells: [{ id: "column-0", text: `Server page ${number}`, html: `Server page ${number}` }],
                          },
                      },
                  ];
            return route.fulfill({
                json: {
                    items: rows,
                    page: number,
                    size: 10,
                    total: search ? 1 : 61,
                    totalPages: search ? 1 : 7,
                    revision: 1,
                },
            });
        });
        await page.goto("https://veriq.test/");
        await page.setContent("<main></main>");
        await page.addScriptTag({ content: bundle.code });
        await page.getByText("Server page 1", { exact: true }).waitFor({ timeout: 10000 });
        assert.equal(requests[0]?.searchParams.get("size"), "10");
        assert.equal(requests[0]?.searchParams.get("revision"), "1");
        assert.ok(requests[0]?.pathname.endsWith("/table-queries/22222222-2222-4222-8222-222222222222"));
        await page.getByRole("navigation").getByRole("button", { name: "3", exact: true }).click();
        await page.getByText("Server page 3", { exact: true }).waitFor();
        assert.equal(requests.at(-1)?.searchParams.get("page"), "3");
        await page.getByRole("searchbox").fill("beyond first page");
        await page.getByText("Only server result", { exact: true }).waitFor();
        assert.equal(requests.at(-1)?.searchParams.get("q"), "beyond first page");
        assert.equal(requests.at(-1)?.searchParams.get("page"), "1");
        assert.equal(await page.getByText("Local source must not be displayed", { exact: true }).count(), 0);
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })));
        assert.deepEqual(released, []);
        const cleanup = page.waitForRequest((request) => request.method() === "DELETE", { timeout: 3000 });
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
        const closing = await cleanup;
        assert.equal(new URL(closing.url()).pathname, requests[0]?.pathname);
    } finally {
        await browser.close();
    }
});
