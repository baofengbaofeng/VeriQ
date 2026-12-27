import { readFile } from "node:fs/promises";
import { expect, type Download, type Page } from "@playwright/test";
import { strFromU8, unzipSync } from "fflate";

/**
 * Inspect the delivered workbook independently of the writer, including cell boundaries and formula safety.
 */
export async function tableDownload(page: Page, download: Download) {
    expect(download.suggestedFilename()).toMatch(/-\d{8}-\d{6}\.xlsx$/u);
    const files = unzipSync(await readFile(await download.path()));
    expect(strFromU8(files["[Content_Types].xml"])).toContain("spreadsheetml.sheet.main+xml");
    expect(strFromU8(files["[Content_Types].xml"])).toContain("spreadsheetml.worksheet+xml");
    expect(strFromU8(files["xl/_rels/workbook.xml.rels"])).toContain("worksheets/sheet1.xml");
    return page.evaluate((xml) => {
        const doc = new DOMParser().parseFromString(xml, "application/xml");
        if (doc.querySelector("parsererror, f")) throw new Error("Invalid worksheet or unexpected formula");
        return Array.from(doc.querySelectorAll("sheetData > row"), (row) =>
            Array.from(row.querySelectorAll("c"), (cell) => cell.textContent ?? ""),
        );
    }, strFromU8(files["xl/worksheets/sheet1.xml"]));
}
