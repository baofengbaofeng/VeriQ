/**
 * Mount the message table in a real browser, verifying that the page number and search conditions are handed
 * to the backend boundary and the frontend displays only the records from that response.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { build } from "vite";

test("message tables send page and size and render the backend search result", async () => {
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
                              'import "/src/app/register-locales.ts";',
                              'import { Markdown } from "/src/features/agent/conversation/Markdown.tsx";',
                              'const target = document.querySelector("main");',
                              "function Content() { const {select} = useWorkspace();",
                              `useEffect(() => select(${JSON.stringify(workspace)}), [select]);`,
                              "return createElement(Markdown, null, target.dataset.message); }",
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
        await page.route("https://veriq.test/**", async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: "<main></main>" });
            if (!url.pathname.includes("/table-queries")) return route.fulfill({ status: 404 });
            if (request.method() === "POST") {
                return route.fulfill({
                    json: {
                        data: {
                            id: "22222222-2222-4222-8222-222222222222",
                            revision: 1,
                            expiresAt: "2099-01-01T00:00:00Z",
                        },
                        requestId: "create",
                    },
                });
            }
            if (request.method() === "DELETE") return route.fulfill({ status: 204 });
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
                    data: {
                        items: rows,
                        page: number,
                        size: 25,
                        total: search ? 1 : 61,
                        totalPages: search ? 1 : 3,
                        revision: 1,
                    },
                    requestId: "query",
                },
            });
        });
        await page.goto("https://veriq.test/");
        await page.setContent("<main></main>");
        await page.locator("main").evaluate((target) => {
            target.dataset.message = "| Name |\n| --- |\n| Local source must not be displayed |";
        });
        await page.addScriptTag({ content: bundle.code });
        await page.getByText("Server page 1", { exact: true }).waitFor({ timeout: 10000 });
        assert.equal(requests[0]?.searchParams.get("size"), "25");
        await page.getByRole("navigation").getByRole("button", { name: "3", exact: true }).click();
        await page.getByText("Server page 3", { exact: true }).waitFor();
        assert.equal(requests.at(-1)?.searchParams.get("page"), "3");
        await page.getByRole("searchbox").fill("beyond first page");
        await page.getByText("Only server result", { exact: true }).waitFor();
        assert.equal(requests.at(-1)?.searchParams.get("q"), "beyond first page");
        assert.equal(requests.at(-1)?.searchParams.get("page"), "1");
        assert.equal(await page.getByText("Local source must not be displayed", { exact: true }).count(), 0);
    } finally {
        await browser.close();
    }
});
