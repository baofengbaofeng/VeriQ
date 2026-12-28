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
        "Key",
        "Name",
        "Format",
        "Fields",
        "Data size",
        "References",
        "Latest version",
        "Status",
        "Last modified by",
        "Last saved",
        "",
    ]);
    const flat = table.getByRole("row", { name: /Flat dataset/ });
    const tree = table.getByRole("row", { name: /Tree dataset/ });
    const remote = table.getByRole("row", { name: /Remote dataset/ });
    await expect(flat.getByRole("cell", { name: "Static table", exact: true })).toBeVisible();
    await expect(flat.getByRole("cell", { name: "1 row", exact: true })).toBeVisible();
    for (const id of ["datasetFormat", "datasetFields", "datasetSize", "datasetReferences", "datasetVersion"]) {
        await expect(table.locator(`th[data-column-id="${id}"]`)).toHaveCSS("text-align", "center");
        await expect(flat.locator(`td[data-column-id="${id}"]`)).toHaveCSS("text-align", "center");
    }
    // Publication and pending changes share a column, even when all rows are single-badge drafts.
    await expect(table.locator('th[data-column-id="status"]')).toHaveCSS("text-align", /^(start|left)$/);
    await expect(flat.locator('td[data-column-id="status"]')).toHaveCSS("text-align", /^(start|left)$/);
    await expect(tree.getByRole("cell", { name: "Static tree", exact: true })).toBeVisible();
    await expect(tree.getByRole("cell", { name: "1 node", exact: true })).toBeVisible();
    await expect(remote.getByRole("cell", { name: "HTTP table", exact: true })).toBeVisible();
    await expect(remote.getByRole("cell", { name: "Dynamic", exact: true })).toBeVisible();
    await expect(flat.locator('[data-column-id="datasetFields"]')).toHaveText("1");
    await expect(flat.locator('[data-column-id="datasetReferences"]')).toHaveText("0");
    await expect(flat.locator('[data-column-id="datasetVersion"]')).toBeEmpty();
    await expect(flat.locator('[data-column-id="datasetModifiedBy"]')).not.toBeEmpty();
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

    // A multi-format selection survives the detail round trip and scopes the exported workbook.
    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("menuitem", { name: "Format", exact: true }).press("ArrowRight");
    for (const name of ["Static table", "HTTP table"]) {
        await page.getByRole("menuitemcheckbox", { name, exact: true }).click();
    }
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(tree).toHaveCount(0);
    await expect(remote).toBeVisible();
    await expect(flat).toBeVisible();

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
    await expect(flat.getByRole("cell", { name: "2 rows", exact: true })).toBeVisible();
    await expect(flat.getByRole("cell", { name: /Draft.*Unpublished changes/ })).toBeVisible();
    await expect(flat.locator("time")).toHaveAttribute("datetime", saved.updatedAt);
    await expect(tree).toHaveCount(0);
    await expect(remote).toBeVisible();

    // Export still uses the visible columns and order of all matching rows; the status hint is exported with
    // the status, and row actions or draft bodies are not mixed into the download.
    const downloading = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download", exact: true }).click();
    const download = await downloading;
    try {
        const sheet = await tableDownload(page, download);
        expect(sheet[0]).toEqual([
            "Key",
            "Name",
            "Format",
            "Fields",
            "Data size",
            "References",
            "Latest version",
            "Status",
            "Last modified by",
            "Last saved",
        ]);
        expect(sheet.map((row) => row.slice(0, 8))).toContainEqual([
            "FLAT",
            "Flat dataset",
            "Static table",
            "1",
            "2 rows",
            "0",
            "",
            "Draft · Unpublished changes",
        ]);
        expect(
            sheet
                .slice(1)
                .map((row) => row[0])
                .sort(),
        ).toEqual(["FLAT", "REMOTE"]);
        expect(sheet.flat().join("\n")).not.toContain("Actions");
    } finally {
        await download.delete();
    }

    await page.getByRole("button", { name: "All", exact: true }).click();
    await expect(tree).toBeVisible();

    // Switch to Chinese in the same viewport, verifying that column names and count semantics switch together,
    // while time still uses the same value as draft reads and is shown in the Shanghai time zone.
    await chooseLanguage(page, "zh");
    const chinese = page.getByRole("region", { name: "资源列表" }).getByRole("table");
    await expect(chinese.getByRole("columnheader")).toHaveText([
        "#",
        "标识",
        "名称",
        "格式",
        "字段数量",
        "数据量",
        "被引用数",
        "最新版本",
        "状态",
        "最近修改人",
        "最近保存时间",
        "",
    ]);
    const savedRow = chinese.getByRole("row", { name: /Flat dataset/ });
    await expect(savedRow.getByRole("cell", { name: "2 行", exact: true })).toBeVisible();
    await expect(savedRow.getByRole("cell", { name: /草稿.*有待发布变更/ })).toBeVisible();
    await expect(savedRow.locator("time")).toHaveText(
        new Date(saved.updatedAt).toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" }),
    );
});

catalogTest("dataset creation and search use the real workspace catalog", async ({ page }) => {
    await verifyResourceDirectory(page, "DATASET");
});

test("dataset copy closes on list access denial and stays closed after retry", async ({ page }) => {
    await installed(page);
    const { workspaceId } = await editorScope(page, `dataset-access-${randomUUID()}`);
    const base = `/api/v1/workspaces/${workspaceId}`;
    let writes = 0;
    page.on("request", (request) => {
        if (request.method() === "POST" && new URL(request.url()).pathname === `${base}/dataset-copies`) writes++;
    });
    await expect(page.getByRole("region", { name: "Resource list" })).toBeVisible();
    const copy = page.getByRole("button", { name: "Copy dataset", exact: true });
    const dialog = page.getByRole("dialog", { name: "Copy dataset", exact: true });
    const key = dialog.getByRole("textbox", { name: "Key", exact: true });
    await copy.press("Enter");
    await key.fill("DRAFT_ONLY");
    const source = dialog.getByRole("combobox", { name: "Source workspace", exact: true });
    await source.click();
    await expect(source).toHaveAttribute("aria-expanded", "true");

    // The directory still permits editing while this list temporarily fails and then denies access.
    const failNextRead = (status: number, code: string) =>
        page.route(
            `**${base}/resources?*`,
            (route) => route.fulfill({ status, json: { code, message: "List read failed" } }),
            { times: 1 },
        );
    const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    const error = page.locator(".vq-resources").getByRole("alert", { includeHidden: true });
    await failNextRead(503, "UNAVAILABLE");
    await refresh();
    await expect(error).toContainText("UNAVAILABLE");
    await expect(key).toHaveValue("DRAFT_ONLY");
    await failNextRead(403, "FORBIDDEN");
    await refresh();
    await expect(error).toContainText("FORBIDDEN");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await expect(copy).toHaveCount(0);
    await expect(page.getByRole("button", { name: "New dataset", exact: true })).toBeDisabled();
    // After denial, only a successful read can make copying available again.
    const retry = error.getByRole("button", { name: "Retry" });
    await failNextRead(503, "UNAVAILABLE");
    await retry.click();
    await expect(error).toContainText("UNAVAILABLE");
    await expect(copy).toHaveCount(0);
    await retry.click();
    await expect(copy).toBeEnabled();
    await expect(dialog).toHaveCount(0);
    await copy.press("Enter");
    await expect(key).toHaveValue("");
    await page.keyboard.press("Escape");
    await expect(copy).toBeFocused();
    expect(writes).toBe(0);
});
