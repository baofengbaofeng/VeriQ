import type { DatasetV2 } from "@veriq/contracts";
import { unzipSync } from "fflate";
import { readSheet } from "read-excel-file/browser";
import { datasetImportLimit, parseDatasetSpreadsheet, type DatasetImportResult } from "./dataset-import";

const maxExpandedBytes = 16 * 1024 * 1024;
const maxParts = 512;
const maxMaterializedCells = 500_000;

/**
 * Limit the compressed directory and expansion budget before reading, preventing a small file from declaring huge
 * output; check the actual coordinates in the XML to bound the cost of the parser filling sparse cells.
 * The preflight extracts XML only, and the expansion budget covers every entry in the same archive to account for
 * the browser workbook reader's decompression path.
 */
function checkArchive(bytes: Uint8Array) {
    if (bytes.length < 22) throw new Error("INVALID_EXCEL");
    const names = new Set<string>();
    let expanded = 0;
    const parts = unzipSync(bytes, {
        filter: ({ name, size, originalSize, compression }) => {
            if (names.has(name) || Object.hasOwn(Object.prototype, name)) throw new Error("INVALID_EXCEL");
            names.add(name);
            if (names.size > maxParts) throw new Error("DATASET_SIZE_LIMIT");
            expanded += compression === 0 ? size : originalSize;
            if (expanded > maxExpandedBytes) throw new Error("DATASET_SIZE_LIMIT");
            return /\.xml(?:\.rels)?$/u.test(name);
        },
    });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const part of Object.values(parts)) {
        const xml = decoder.decode(part);
        if (/<!DOCTYPE/u.test(xml)) throw new Error("INVALID_EXCEL");
        if (xml.includes("sheetData")) checkSheetRange(xml);
    }
}

/**
 * The Excel reader fills missing positions with empty cells, so the budget is computed from the rectangle formed by
 * coordinates, and format templates need not rely on the unreliable dimension declaration.
 * Validation runs after parsing XML nodes and attributes, so text embedded in comments, CDATA, or attribute entities
 * is not treated as a coordinate boundary.
 */
function checkSheetRange(xml: string) {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("INVALID_EXCEL");
    const rowElements = doc.getElementsByTagNameNS("*", "row");
    const cellElements = doc.getElementsByTagNameNS("*", "c");
    let rows = 0,
        columns = 1;
    for (const element of rowElements) {
        const ref = element.getAttribute("r");
        if (ref !== null && !/^[1-9][0-9]*$/u.test(ref)) throw new Error("INVALID_EXCEL");
        rows = Math.max(rows + 1, Number(ref));
        if (rows > maxMaterializedCells) throw new Error("EXCEL_RANGE_LIMIT");
    }
    for (const element of cellElements) {
        const match = /^([A-Z]{1,3})([1-9][0-9]*)$/u.exec(element.getAttribute("r") ?? "");
        if (!match) throw new Error("INVALID_EXCEL");
        let column = 0;
        for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
        rows = Math.max(rows, Number(match[2]));
        columns = Math.max(columns, column);
        if (rows * columns > maxMaterializedCells) throw new Error("EXCEL_RANGE_LIMIT");
    }
}

/**
 * Reads only the first worksheet, preserving spaces and newlines in text, and converts parse exceptions into
 * separate preflight diagnostics so a corrupted file cannot overwrite the current data rows.
 */
export async function readDatasetExcel(file: File, dataset: DatasetV2): Promise<DatasetImportResult> {
    try {
        if (file.size > datasetImportLimit) throw new Error("DATASET_SIZE_LIMIT");
        if (!/\.xlsx$/iu.test(file.name)) throw new Error("INVALID_EXCEL");
        const bytes = new Uint8Array(await file.arrayBuffer());
        checkArchive(bytes);
        const cells = await readSheet(bytes, 1, {
            trim: false,
            parseNumber: (numberText) => ({ numberText }),
        });
        return parseDatasetSpreadsheet(cells, dataset);
    } catch (error) {
        const limit = error instanceof Error && ["DATASET_SIZE_LIMIT", "EXCEL_RANGE_LIMIT"].includes(error.message);
        return { rows: [], issues: [{ row: 1, field: "Excel", code: limit ? error.message : "INVALID_EXCEL" }] };
    }
}
