import { test as catalogTest } from "../support/editor-fixture";
import { verifyResourceDirectory } from "../support/resource-pages";
/**
 * Verify the list summary from the real workspace route; updates come from actual save receipts, and the
 * same set of fields and status keeps displaying after switching language.
 */
import { randomUUID } from "node:crypto";
import { tableDownload } from "../support/table-download";
import { test } from "../support/editor-fixture";
import { expect } from "@playwright/test";
import { closeResourceEditor, editorScope, saveDraft } from "../support/editor-fixture";
import { chooseLanguage } from "../support/console-controls";
import { installed } from "../support/install-console";

/**
 * The same list verifies static tables, static trees, and dynamic data at once, confirming that editor save
 * receipts are reflected in the list's size, time, and status.
 */
test("shows dataset format, saved size, time and pending publication", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId, headers } = await editorScope(
        page,
        `dataset-summary-${randomUUID()}`,
        "/resources/element-catalogs",
    );
    const fields = { name: { type: "string", required: true, nullable: false } };
    const fixtures = [
        {
            key: "flat",
            name: "Flat dataset",
            shape: "TABLE",
            source: { kind: "STATIC", rows: [{ key: "one", values: { name: "Entry" } }] },
        },
        {
            key: "tree",
            name: "Tree dataset",
            shape: "TREE",
            source: { kind: "STATIC", rows: [{ key: "root", values: { name: "Root" }, parentKey: null, order: 0 }] },
        },
        {
            key: "remote",
            name: "Remote dataset",
            shape: "TABLE",
            source: {
                kind: "HTTP",
                connectionRef: null,
                environmentVersionId: null,
                method: "GET",
                path: "/items",
                query: [],
                headers: {},
                parameters: {},
                body: null,
                auth: { kind: "NONE" },
                mapping: { rows: "/items", key: "/id", values: { name: "/name" } },
            },
        },
    ];
    for (const { key, name, shape, source } of fixtures) {
        // Write mutually independent drafts through the creation API; a normal list load must not require a
        // preview or external HTTP configuration, so the datasets' origins can be distinguished.
        const response = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
            headers,
            data: {
                key: key.toUpperCase(),
                name,
                kind: "DATASET",
                content: {
                    kind: "DATASET",
                    document: {
                        schemaVersion: "2.0",
                        shape,
                        fields,
                        source,
                    },
                },
            },
        });
        expect(response.status(), await response.text()).toBe(201);
    }
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Datasets" }).click();
    const table = page.getByRole("region", { name: "Resource list" }).getByRole("table");
    await expect(table.getByRole("columnheader")).toHaveText([
        "#",
        "Name",
        "Key",
        "Format",
        "Size",
        "Status",
        "Last saved",
        "",
    ]);
    const flat = table.getByRole("row", { name: /Flat dataset/ });
    const tree = table.getByRole("row", { name: /Tree dataset/ });
    const remote = table.getByRole("row", { name: /Remote dataset/ });
    await expect(flat.getByRole("cell", { name: "Static table", exact: true })).toBeVisible();
    await expect(flat.getByRole("cell", { name: "1 field · 1 row", exact: true })).toBeVisible();
    for (const id of ["datasetSize", "status"]) {
        await expect(table.locator(`th[data-column-id="${id}"]`)).toHaveCSS("text-align", "center");
        await expect(flat.locator(`td[data-column-id="${id}"]`)).toHaveCSS("text-align", "center");
    }
    await expect(tree.getByRole("cell", { name: "Static tree", exact: true })).toBeVisible();
    await expect(tree.getByRole("cell", { name: "1 field · 1 node", exact: true })).toBeVisible();
    await expect(remote.getByRole("cell", { name: "HTTP table", exact: true })).toBeVisible();
    await expect(remote.getByRole("cell", { name: "1 field · Dynamic", exact: true })).toBeVisible();
    await expect(flat.locator("time")).toHaveAttribute("datetime", /T.+Z$/);
    await expect(flat.getByText("Unpublished changes")).toHaveCount(0);
    const nameSize = await table
        .getByRole("columnheader", { name: "Name" })
        .evaluate((el) => getComputedStyle(el).fontSize);
    await expect(table.getByRole("columnheader", { name: "Format" })).toHaveCSS("font-size", nameSize);
    const cellSize = await flat
        .getByRole("cell", { name: "Flat dataset", exact: true })
        .evaluate((el) => getComputedStyle(el).fontSize);
    await expect(flat.getByRole("cell", { name: "Static table", exact: true })).toHaveCSS("font-size", cellSize);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);

    // New editor rows enter the summary only after a successful save, and the time element retains the
    // server-provided UTC time for callers to read and compare.
    await flat.getByRole("link", { name: "Manage Flat dataset (FLAT)" }).click();
    await page.getByRole("main").getByRole("button", { name: "Add row" }).click();
    const adding = page.getByRole("dialog", { name: "Add row", exact: true });
    await adding.getByRole("textbox", { name: "name", exact: true }).fill("Additional dataset row");
    await adding.getByRole("button", { name: "Add row", exact: true }).click();
    await expect(adding).toBeHidden();
    const saved = await saveDraft(page);
    await closeResourceEditor(page);
    await expect(flat.getByRole("cell", { name: "1 field · 2 rows", exact: true })).toBeVisible();
    await expect(flat.getByRole("cell", { name: /Draft.*Unpublished changes/ })).toBeVisible();
    await expect(flat.locator("time")).toHaveAttribute("datetime", saved.updatedAt);

    // Export still uses the visible columns and order of all matching rows; the status hint is exported with
    // the status, and row actions or draft bodies are not mixed into the download.
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const download = await downloading;
    try {
        const sheet = await tableDownload(page, download);
        expect(sheet[0]).toEqual(["Name", "Key", "Format", "Size", "Status", "Last saved"]);
        expect(sheet.map((row) => row.slice(0, 5))).toContainEqual([
            "Flat dataset",
            "FLAT",
            "Static table",
            "1 field · 2 rows",
            "Draft · Unpublished changes",
        ]);
        expect(sheet.flat().join("\n")).not.toContain("Actions");
    } finally {
        await download.delete();
    }

    // Switch to Chinese in the same viewport, verifying that column names and count semantics switch together,
    // while time still uses the same value as draft reads and is shown in the Shanghai time zone.
    await chooseLanguage(page, "zh");
    const chinese = page.getByRole("region", { name: "资源列表" }).getByRole("table");
    await expect(chinese.getByRole("columnheader")).toHaveText([
        "#",
        "名称",
        "标识",
        "格式",
        "规模",
        "状态",
        "最近保存",
        "",
    ]);
    const savedRow = chinese.getByRole("row", { name: /Flat dataset/ });
    await expect(savedRow.getByRole("cell", { name: "1 个字段 · 2 行", exact: true })).toBeVisible();
    await expect(savedRow.getByRole("cell", { name: /草稿.*有待发布变更/ })).toBeVisible();
    await expect(savedRow.locator("time")).toHaveText(
        new Date(saved.updatedAt).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }),
    );
});

catalogTest("dataset creation and search use the real workspace catalog", async ({ page }) => {
    await verifyResourceDirectory(page, "DATASET");
});
