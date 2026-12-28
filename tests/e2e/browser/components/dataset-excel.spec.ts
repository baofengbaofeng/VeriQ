import { test } from "../support/editor-fixture";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import { acknowledgeOperation, editorScope, saveDraft } from "../support/editor-fixture";
import { installed } from "../support/install-console";

const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const packageRels = "http://schemas.openxmlformats.org/package/2006/relationships";
const documentRels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const contentTypes = "http://schemas.openxmlformats.org/package/2006/content-types";

/**
 * Build a real workbook container that preserves cell native types and row numbers; the browser test reads
 * the complete archive from the file picker.
 */
function workbook(
    rowNumber: number,
    departmentCell: string,
    padding?: { bytes: number; compressed?: boolean },
    header = "employee",
) {
    const rows =
        "<row r='1'>" +
        `<c r='A1' t='inlineStr'><is><t>key</t></is></c>` +
        `<c r='B1' t='inlineStr'><is><t>${header}</t></is></c>` +
        `<c r='C1' t='inlineStr'><is><t>active</t></is></c>` +
        `<c r='D1' t='inlineStr'><is><t>department</t></is></c>` +
        "</row>" +
        `<row r='${rowNumber}'>` +
        `<c r='A${rowNumber}' t='inlineStr'><is><t>reader</t></is></c>` +
        `<c r='B${rowNumber}' t='inlineStr'><is><t>001\n  测试  </t></is></c>` +
        `<c r='C${rowNumber}' t='b'><v>1</v></c>` +
        `<c r='D${rowNumber}' t='n'><v>${departmentCell}</v></c>` +
        "</row>";
    const types =
        `<Types xmlns='${contentTypes}'>` +
        `<Default Extension='rels' ContentType='application/vnd.openxmlformats-package.relationships+xml'/>` +
        `<Default Extension='xml' ContentType='application/xml'/>` +
        `<Default Extension='bin' ContentType='application/octet-stream'/>` +
        `<Override PartName='/xl/workbook.xml' ` +
        `ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml'/>` +
        `<Override PartName='/xl/worksheets/sheet1.xml' ` +
        `ContentType='application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml'/>` +
        `</Types>`;
    return {
        name: "employees.xlsx",
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        buffer: Buffer.from(
            zipSync({
                "[Content_Types].xml": strToU8(types),
                "_rels/.rels": strToU8(
                    `<Relationships xmlns='${packageRels}'>` +
                        `<Relationship Id='rId1' Type='${documentRels}/officeDocument' Target='xl/workbook.xml'/>` +
                        `</Relationships>`,
                ),
                "xl/workbook.xml": strToU8(
                    `<workbook xmlns='${spreadsheet}' xmlns:r='${documentRels}'>` +
                        `<sheets><sheet name='Employees' sheetId='1' r:id='rId1'/></sheets></workbook>`,
                ),
                "xl/_rels/workbook.xml.rels": strToU8(
                    `<Relationships xmlns='${packageRels}'>` +
                        `<Relationship Id='rId1' Type='${documentRels}/worksheet' Target='worksheets/sheet1.xml'/>` +
                        `</Relationships>`,
                ),
                "xl/worksheets/sheet1.xml": strToU8(
                    `<worksheet xmlns='${spreadsheet}'><sheetData>${rows}</sheetData></worksheet>`,
                ),
                ...(padding
                    ? { "xl/media/padding.bin": [new Uint8Array(padding.bytes), { level: padding.compressed ? 6 : 0 }] }
                    : {}),
            }),
        ),
    };
}

/**
 * The user can apply only a workbook that passed preflight; when sparse coordinates exceed the budget the
 * original draft is retained, and a later correct file can import with original types and save.
 */
test("previews and saves a typed Excel worksheet, rejecting a sparse workbook first", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(
        page,
        `dataset-excel-${randomUUID()}`,
        "/resources/element-catalogs",
    );
    const fields = {
        employee: { type: "string", required: true, nullable: false },
        active: { type: "boolean", required: true, nullable: false },
        department: { type: "integer", required: true, nullable: false },
    };
    const doc = {
        schemaVersion: "2.0",
        shape: "TABLE",
        fields,
        source: {
            kind: "STATIC",
            rows: [{ key: "original", values: { employee: "Original", active: false, department: 1 } }],
        },
    };
    const created = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
        headers,
        data: {
            key: "EMPLOYEE_XLSX",
            name: "Excel employees",
            kind: "DATASET",
            content: { kind: "DATASET", document: doc },
        },
    });
    expect(created.status(), await created.text()).toBe(201);
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Datasets" }).click();
    await page.getByRole("link", { name: "Manage Excel employees (EMPLOYEE_XLSX)" }).click();
    const editor = page.getByRole("article");
    await expect(editor.getByRole("heading", { name: "Dataset fields", exact: true })).toBeVisible();
    await expect(editor.getByRole("radiogroup", { name: "Import format" })).toHaveCount(0);
    await editor.getByRole("tab", { name: "Import", exact: true }).click();
    const importPanel = editor.getByRole("tabpanel", { name: "Import", exact: true });
    const format = importPanel.getByRole("radiogroup", { name: "Import format" });
    await format.getByRole("radio", { name: "Excel", exact: true }).check();
    await expect(importPanel.getByRole("textbox", { name: "Import text" })).toHaveCount(0);
    const file = importPanel.getByLabel("Import file", { exact: true });
    const apply = importPanel.getByRole("button", { name: "Apply import" });
    await expect(file).toHaveAttribute("accept", /\.xlsx/u);
    await file.setInputFiles({ name: "legacy.xls", mimeType: "application/vnd.ms-excel", buffer: Buffer.from("xls") });
    await acknowledgeOperation(page, "save it as .xlsx or export it as CSV", "failed");
    await expect(apply).toBeDisabled();
    await file.setInputFiles(workbook(2, "8", undefined, " "));
    const failure = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(failure).toContainText("Give each column a nonempty text name");
    await expect(failure).not.toContainText("INVALID_EXCEL_HEADER");
    await expect(failure.getByRole("list")).toHaveCount(0);
    await failure.getByRole("button", { name: "OK", exact: true }).click();
    await expect(importPanel.getByRole("button", { name: "Choose import file" })).toBeFocused();
    await expect(importPanel.getByText(/INVALID_EXCEL_HEADER/u)).toHaveCount(0);
    await expect(apply).toBeDisabled();
    await file.setInputFiles(workbook(1_048_576, "8"));
    await acknowledgeOperation(page, /EXCEL_RANGE_LIMIT/u, "failed");
    await expect(apply).toBeDisabled();
    await file.setInputFiles({ ...workbook(2, "8"), buffer: Buffer.from("not a workbook") });
    await acknowledgeOperation(page, /INVALID_EXCEL/u, "failed");
    await expect(apply).toBeDisabled();
    const expandedWorkbook = workbook(2, "8", { bytes: 16 * 1024 * 1024, compressed: true });
    expect(expandedWorkbook.buffer.length).toBeLessThan(10 * 1024 * 1024);
    await file.setInputFiles(expandedWorkbook);
    await acknowledgeOperation(page, /DATASET_SIZE_LIMIT/u, "failed");
    await expect(apply).toBeDisabled();
    const paddedWorkbook = workbook(2, "8", { bytes: 3 * 1024 * 1024 });
    expect(paddedWorkbook.buffer.length).toBeGreaterThan(2 * 1024 * 1024);
    await file.setInputFiles(paddedWorkbook);
    await expect(apply).toBeEnabled();
    await expect(importPanel.getByRole("button", { name: "Choose import file" })).toHaveAccessibleDescription(
        ".xlsx file · up to 10 MiB",
    );
    const previewTable = importPanel.getByRole("table", { name: "Import preview" });
    await expect(previewTable.getByRole("columnheader", { name: "department (Integer)", exact: true })).toBeVisible();
    await expect(
        previewTable.getByRole("row", { name: /^\d+ reader/u }).locator("td:not(.vq-table-row-number)"),
    ).toHaveText(["reader", "001\n  测试  ", "true", "8"]);
    await importPanel.getByRole("combobox", { name: "Search row keys" }).fill("absent");
    await expect(previewTable.getByRole("columnheader")).toHaveCount(5);
    await expect(previewTable.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await editor.getByRole("tab", { name: "Data (Form)", exact: true }).click();
    await expect(editor.getByRole("textbox", { name: "employee", exact: true })).toHaveValue("Original");
    await editor.getByRole("tab", { name: "Import", exact: true }).click();
    await expect(previewTable).toBeVisible();
    await apply.click();
    await acknowledgeOperation(page, "Import applied to the draft. Save the draft to keep the changes");
    await expect(importPanel).toBeVisible();
    await expect(importPanel.getByRole("button", { name: "Save draft", exact: true })).toBeFocused();
    expect((await saveDraft(page)).content).toEqual({
        kind: "DATASET",
        document: {
            ...doc,
            source: {
                kind: "STATIC",
                rows: [{ key: "reader", values: { employee: "001\n  测试  ", active: true, department: 8 } }],
            },
        },
    });
});

/**
 * Edit a visible second-page row of the table and then filter; saving must modify the original record in the
 * complete document, and the previous page must not be replaced.
 */
test("keeps dataset row identity across page size and search changes", async ({ page }) => {
    await installed(page);
    const { workspaceId, headers } = await editorScope(
        page,
        `dataset-paging-${randomUUID()}`,
        "/resources/element-catalogs",
    );
    const rows = Array.from({ length: 7 }, (_, index) => ({
        key: `employee_${index + 1}`,
        values: { name: `Employee ${index + 1}` },
    }));
    const created = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
        headers,
        data: {
            key: "EMPLOYEE_PAGES",
            name: "Paged employees",
            kind: "DATASET",
            content: {
                kind: "DATASET",
                document: {
                    schemaVersion: "2.0",
                    shape: "TABLE",
                    fields: { name: { type: "string", required: true, nullable: false } },
                    source: { kind: "STATIC", rows },
                },
            },
        },
    });
    expect(created.status(), await created.text()).toBe(201);
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Datasets" }).click();
    await page.getByRole("link", { name: "Manage Paged employees (EMPLOYEE_PAGES)" }).click();
    const editor = page.getByRole("article");
    const table = editor.getByRole("table", { name: "Dataset rows" });
    const size = editor.getByRole("combobox", { name: "Dataset rows per page", includeHidden: true });
    await expect(size).toBeEnabled();
    await size.press("ArrowDown");
    await expect(size).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("listbox").getByRole("option", { name: "5", exact: true }).click();
    await expect(table.getByRole("row")).toHaveCount(6);
    const pagination = editor.getByRole("navigation", { name: "Dataset row pagination" });
    await pagination.getByRole("button", { name: "Next", exact: true }).click();
    await expect(table.getByRole("row")).toHaveCount(3);
    const rowKey = table.getByRole("textbox", { name: "Row key" }).first();
    await expect(rowKey).toHaveValue("employee_6");
    await rowKey.fill("updated_employee");
    const search = editor.getByRole("searchbox", { name: "Search row keys" });
    await search.fill("updated");
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(rowKey).toHaveValue("updated_employee");
    const toolbar = editor
        .locator(".vq-data-table-toolbar")
        .filter({ has: page.getByRole("searchbox", { name: "Search row keys" }) });
    await toolbar.getByRole("button", { name: "All", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(table.getByRole("row")).toHaveCount(6);
    await expect(rowKey).toHaveValue("employee_1");
    const saved = await saveDraft(page);
    expect(saved.content).toMatchObject({
        document: {
            source: {
                rows: rows.map((row, index) => (index === 5 ? { ...row, key: "updated_employee" } : row)),
            },
        },
    });
});

/**
 * On the actual detail page, measure sections, tabs, and dropdown options, then drag in a table file to go
 * through the original preflight, apply, and draft-save path.
 */
test("keeps dataset import controls aligned and accepts file drops", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installed(page);
    const { workspaceId, headers } = await editorScope(page, `dataset-drop-${randomUUID()}`);
    const fields = { title: { type: "string", required: false, nullable: false } };
    const created = await page.request.post(`/api/v1/workspaces/${workspaceId}/resources`, {
        headers,
        data: {
            key: "DROP_TREE",
            name: "Drop tree",
            kind: "DATASET",
            content: {
                kind: "DATASET",
                document: { schemaVersion: "2.0", shape: "TREE", fields, source: { kind: "STATIC", rows: [] } },
            },
        },
    });
    expect(created.status(), await created.text()).toBe(201);
    const { id } = await created.json();
    await page.goto(`/resources/datasets/${id}?workspaceId=${workspaceId}`);
    const editor = page.getByRole("article");
    const tabs = editor.getByRole("tablist", { name: "Dataset editor" });
    const formTab = tabs.getByRole("tab", { name: "Data (Form)", exact: true });
    const importTab = tabs.getByRole("tab", { name: "Import", exact: true });
    await expect(formTab).toHaveAttribute("aria-selected", "true");
    const heading = editor.getByRole("heading", { name: "Dataset fields" });
    const fieldHeadingBox = await heading.boundingBox();
    const fieldActionBox = await editor.getByRole("button", { name: "Add field", exact: true }).boundingBox();
    if (!fieldHeadingBox || !fieldActionBox) throw new Error("Expected a field heading and action");
    expect(fieldActionBox.x).toBeGreaterThan(fieldHeadingBox.x + fieldHeadingBox.width);
    expect(
        Math.abs(fieldActionBox.y + fieldActionBox.height / 2 - fieldHeadingBox.y - fieldHeadingBox.height / 2),
    ).toBeLessThan(2);
    const rowsHeading = editor.getByRole("heading", { name: "Dataset rows", exact: true });
    const rowButton = editor.getByRole("button", { name: "Add row", exact: true });
    const rowTable = editor.locator(".vq-dataset-row-section .vq-data-table");
    const download = rowTable.getByRole("button", { name: "Download", exact: true });
    // Loading also renders the toolbar. Its disabled download trigger is replaced
    // when the empty tree arrives, so use the row result as the measurement boundary.
    await expect(rowTable.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await expect(rowButton).toBeEnabled();
    const controls = [rowsHeading, download, rowButton, rowTable];
    for (const control of controls) await expect(control).toBeVisible();
    const [rowHeadingBox, downloadBox, rowBox, tableBox] = await Promise.all(
        controls.map((control) => control.boundingBox()),
    );
    if (!rowHeadingBox || !rowBox || !downloadBox || !tableBox) throw new Error("Expected dataset row controls");
    expect(rowBox.y).toBeGreaterThan(rowHeadingBox.y);
    expect(rowBox.x).toBeGreaterThanOrEqual(downloadBox.x + downloadBox.width);
    expect(rowBox.y).toBeCloseTo(downloadBox.y, 0);
    for (const name of ["Save draft", "Publish version"]) {
        const box = await editor.getByRole("button", { name, exact: true }).boundingBox();
        if (!box) throw new Error(`Missing the ${name} draft action`);
        expect(box.height).toBe(rowBox.height);
        expect(box.y).toBeGreaterThanOrEqual(tableBox.y + tableBox.height);
    }
    await tabs.getByRole("tab", { name: "Settings & references", exact: true }).click();
    const [renameBox, archiveBox] = await Promise.all(
        ["Rename", "Archive"].map((name) => editor.getByRole("button", { name, exact: true }).boundingBox()),
    );
    if (!renameBox || !archiveBox) throw new Error("Expected both resource settings actions");
    expect(renameBox.height).toBe(archiveBox.height);
    await importTab.click();
    const section = editor.getByRole("tabpanel", { name: "Import", exact: true });
    const importBody = section.locator(".vq-dataset-import-body");
    const format = section.getByRole("radiogroup", { name: "Import format" });
    const csv = format.getByRole("radio", { name: "CSV", exact: true });
    const json = format.getByRole("radio", { name: "JSON", exact: true });
    const excel = format.getByRole("radio", { name: "Excel", exact: true });
    const text = format.getByRole("radio", { name: "Text", exact: true });
    await expect(section.getByText("Import rows", { exact: true })).toHaveCount(0);
    expect((await importBody.boundingBox())?.x).toBeCloseTo(fieldHeadingBox.x, 0);
    await expect(section.getByText(/header.*inferred.*parentKey.*values\./i)).toBeVisible();
    await expect(format.getByRole("radio")).toHaveCount(4);
    await expect(csv).toBeChecked();
    await csv.press("ArrowRight");
    await expect(json).toBeFocused();
    await expect(json).toBeChecked();
    await json.press("ArrowRight");
    await expect(excel).toBeChecked();
    await excel.press("ArrowRight");
    await expect(text).toBeChecked();
    const paste = section.getByRole("textbox", { name: "Import text" });
    const guidanceText = "Paste CSV with headers or a JSON array of row objects. Up to 10 MiB.";
    const guidance = section.getByText(guidanceText, { exact: true });
    await expect(paste).toHaveAccessibleDescription(guidanceText);
    await expect(guidance).toHaveCSS("font-size", "12px");
    const [pasteBox, guidanceBox] = await Promise.all([paste.boundingBox(), guidance.boundingBox()]);
    if (!pasteBox || !guidanceBox) throw new Error("Expected the text area and visible import guidance");
    expect(guidanceBox.y + guidanceBox.height).toBeLessThanOrEqual(pasteBox.y);
    expect(pasteBox.height).toBeGreaterThanOrEqual(132);
    await expect(section.getByRole("button", { name: "Choose import file" })).toHaveCount(0);
    await paste.fill("key,parentKey\nmetadata_only,\n");
    const previewTable = section.getByRole("table", { name: "Import preview" });
    await expect(previewTable.getByRole("columnheader")).toHaveText(["#", "Row key", "Parent node", "Sibling order"]);
    await expect(previewTable.getByRole("cell", { name: "metadata_only", exact: true })).toBeVisible();
    const previewCells = previewTable.locator("tbody tr").first().getByRole("cell");
    await expect(previewCells.nth(2)).toBeEmpty();
    await expect(previewCells.nth(3)).toHaveText("0");
    await text.press("ArrowRight");
    await expect(csv).toBeChecked();
    await expect(section.getByRole("textbox", { name: "Import text" })).toHaveCount(0);
    const radioBoxes = await Promise.all([csv, json, excel, text].map((option) => option.boundingBox()));
    const csvPosition = radioBoxes[0];
    if (!csvPosition) throw new Error("Expected the CSV radio control");
    for (const bounds of radioBoxes) {
        if (!bounds) throw new Error("Expected visible import format radios");
        expect(bounds.y).toBeCloseTo(csvPosition.y, 0);
        expect(bounds.width).toBe(bounds.height);
    }

    const drop = section.getByRole("button", { name: "Choose import file" });
    await expect(drop).toHaveCSS("border-top-style", "dashed");
    for (const option of [json, excel, csv]) {
        await option.check();
        const [dropBox, iconBox, hintBox] = await Promise.all([
            drop.boundingBox(),
            drop.locator(".vq-dataset-upload-icon").boundingBox(),
            drop.locator(".vq-dataset-upload-hint").boundingBox(),
        ]);
        if (!dropBox || !iconBox || !hintBox) throw new Error("Expected the upload area and its visible contents");
        expect(dropBox.height).toBeCloseTo(pasteBox.height, 0);
        const contentsCenter = (iconBox.y + hintBox.y + hintBox.height) / 2;
        expect(contentsCenter).toBeCloseTo(dropBox.y + dropBox.height / 2, 0);
    }
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), drop.press("Enter")]);
    const content = "key,parentKey,order,title\nroot,,0,Dropped tree";
    await chooser.setFiles({ name: "chosen.csv", mimeType: "text/csv", buffer: Buffer.from(content) });
    await expect(section.getByText("chosen.csv", { exact: true })).toBeVisible();
    await csv.focus();

    const dataTransfer = await page.evaluateHandle((value) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([value], "dropped.csv", { type: "text/csv" }));
        return transfer;
    }, content);
    const initialBackground = await drop.evaluate((node) => getComputedStyle(node).backgroundColor);
    await drop.dispatchEvent("dragover", { dataTransfer });
    await expect(drop).not.toHaveCSS("background-color", initialBackground);
    await drop.dispatchEvent("drop", { dataTransfer });
    await dataTransfer.dispose();
    await expect(section.getByText("dropped.csv", { exact: true })).toBeVisible();
    await expect(section.getByRole("textbox", { name: "Import text" })).toHaveCount(0);
    await section.getByRole("button", { name: "Apply import" }).click();
    await acknowledgeOperation(page, "Import applied to the draft. Save the draft to keep the changes");
    const saved = await saveDraft(page);
    expect(saved.content.document).toMatchObject({
        source: { rows: [{ key: "root", parentKey: null, order: 0, values: { title: "Dropped tree" } }] },
    });
});
