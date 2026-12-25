/**
 * Mount the Markdown component used by conversations in real Chromium, verify text formatting and explicit
 * links, and observe whether rendering actively requests remote resources.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { build } from "vite";

test("Agent Markdown renders formatting and links without loading remote assets", async () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    const entry = "virtual:agent-markdown-test";
    const moduleId = `\0${entry}`;
    // Compile the actual component with production dependencies and place it in an empty browser page, keeping
    // the test independent of workspace, backend, and model-provider fixtures.
    const fixture = await build({
        root,
        configFile: false,
        logLevel: "silent",
        esbuild: { jsx: "automatic" },
        plugins: [
            {
                name: "agent-markdown-test",
                resolveId: (id) => (id === entry ? moduleId : undefined),
                load: (id) =>
                    id === moduleId
                        ? [
                              'import { createElement } from "react";',
                              'import { createRoot } from "react-dom/client";',
                              'import { Markdown } from "/src/features/agent/conversation/Markdown.tsx";',
                              'import "/src/app/register-locales.ts";',
                              'import { appI18n } from "/src/i18n/locale.ts";',
                              'const target = document.querySelector("main");',
                              'void appI18n.changeLanguage("en").then(() => createRoot(target).render(',
                              "createElement(Markdown, null, target.textContent)));",
                          ].join("\n")
                        : undefined,
            },
        ],
        build: {
            write: false,
            rollupOptions: { input: entry, output: { format: "iife" } },
        },
    });
    const result = Array.isArray(fixture) ? fixture[0] : fixture;
    assert.ok("output" in result);
    const bundled = result.output.find((asset) => asset.type === "chunk");
    assert.ok(bundled);

    const browser = await chromium.launch(
        process.env.VERIQ_TEST_CHROMIUM ? { executablePath: process.env.VERIQ_TEST_CHROMIUM } : {},
    );
    try {
        const page = await browser.newPage();
        const remote = "https://example.invalid";
        const requests: string[] = [];
        await page.route(`${remote}/**`, (route) => {
            requests.push(route.request().url());
            return route.abort();
        });
        await page.setContent('<main style="width:310px"></main>');
        for (const name of ["control-size", "table-view"]) {
            await page.addStyleTag({
                content: await readFile(new URL(`../../../src/components/${name}.css`, import.meta.url), "utf8"),
            });
        }
        const stylesheet = await readFile(new URL("../../../src/features/agent/agent.css", import.meta.url), "utf8");
        await page.addStyleTag({ content: stylesheet });
        const markdown = [
            "# Draft summary",
            `**Reviewed** [Documentation](${remote}/docs) [Other](ftp://example.invalid/file).`,
            "",
            `- [Unordered documentation](${remote}/unordered)`,
            "",
            `1. [Ordered documentation](${remote}/ordered)`,
            "",
            `![Example](${remote}/chart.png)`,
            "<video poster='https://example.invalid/movie.png'></video>",
            "<span style='background-image: url(https://example.invalid/background.png)'>More notes</span>",
            "",
            "| Item | Detail |",
            "| --- | ---: |",
            `| Alpha | [Table documentation](${remote}/table) |`,
            "| Beta | **Checked** |",
            ...Array.from({ length: 12 }, (_, i) => `| C${i} | entry |`),
            "",
            "| A | B | C | D | E | F |",
            "| --- | --- | --- | --- | --- | --- |",
            "| example | example | example | example | example | example |",
        ].join("\n");
        await page.locator("main").evaluate((target, body) => (target.textContent = body), markdown);
        await page.addScriptTag({ content: bundled.code });
        await page.getByRole("heading", { name: "Draft summary" }).waitFor();
        assert.equal(await page.locator("main strong").getByText("Reviewed", { exact: true }).count(), 1);
        const documentation = page.getByRole("link", { name: "Documentation", exact: true });
        assert.equal(await documentation.getAttribute("href"), `${remote}/docs`);
        assert.equal(await documentation.evaluate((link) => getComputedStyle(link).textDecorationLine), "underline");
        const lists = [
            ["ul", "unordered"],
            ["ol", "ordered"],
        ];
        for (const [list, path] of lists) {
            const link = page.locator(`${list} li`).getByRole("link");
            assert.equal(await link.getAttribute("href"), `${remote}/${path}`);
            assert.equal(await link.evaluate((element) => getComputedStyle(element).textDecorationLine), "none");
        }
        assert.equal(await page.getByRole("link", { name: "Other" }).count(), 0);
        assert.equal(await page.locator("main img, main video, main table [style]").count(), 0);
        assert.equal(await page.getByText("More notes", { exact: true }).getAttribute("style"), null);
        const table = page.getByRole("table", { name: "Message table 1" });
        await table.getByRole("columnheader", { name: "Item" }).waitFor({ timeout: 1500 });
        assert.equal(
            await table.getByRole("link", { name: "Table documentation" }).getAttribute("href"),
            `${remote}/table`,
        );
        assert.deepEqual(await table.getByRole("columnheader").allTextContents(), ["Item", "Detail"]);
        assert.equal(await table.getByRole("row").count(), 15);
        assert.deepEqual(await table.getByRole("row").last().getByRole("cell").allTextContents(), ["C11", "entry"]);
        assert.equal(await table.locator("strong").textContent(), "Checked");
        assert.equal(
            await table
                .locator("td")
                .nth(1)
                .evaluate((cell) => getComputedStyle(cell).textAlign),
            "right",
        );
        assert.equal(await page.locator(".vq-data-table, [data-vq-table], button, input, nav").count(), 0);
        assert.ok(
            await table
                .locator("tbody tr")
                .last()
                .evaluate((row) => row.getBoundingClientRect().height < 48),
        );
        assert.ok(
            await page
                .locator(".vq-agent-md-table")
                .last()
                .evaluate((el) => el.scrollWidth > el.clientWidth),
        );
        assert.ok(await page.locator("main").evaluate((el) => el.scrollWidth <= el.clientWidth));
        assert.deepEqual(requests, []);
    } finally {
        await browser.close();
    }
});
