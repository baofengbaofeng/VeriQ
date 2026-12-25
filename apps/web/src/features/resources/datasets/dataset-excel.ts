import type { DatasetV2 } from "@veriq/contracts";
import { checkExcelArchive } from "../../../lib/excel-archive";
import { readSheet } from "read-excel-file/browser";
import { datasetImportLimit, parseDatasetSpreadsheet, type DatasetImportResult } from "./dataset-import";

/**
 * Reads only the first worksheet, preserving spaces and newlines in text, and converts parse exceptions into
 * separate preflight diagnostics so a corrupted file cannot overwrite the current data rows.
 */
export async function readDatasetExcel(buffer: ArrayBuffer, dataset: DatasetV2): Promise<DatasetImportResult> {
    try {
        if (buffer.byteLength > datasetImportLimit) throw new Error("DATASET_SIZE_LIMIT");
        const bytes = new Uint8Array(buffer);
        checkExcelArchive(bytes);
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
