import { unzipSync } from "fflate";

// Bound three independent costs of opening a workbook. Expanded bytes limit archive contents, entry
// count limits directory work and cell count limits the dense grid constructed after XML parsing.
const maxExpandedBytes = 16 * 1024 * 1024;
const maxParts = 512;
const maxMaterializedCells = 500_000;

/**
 * Limit the compressed directory and expansion budget before reading, preventing a small file from declaring huge
 * output; check the actual coordinates in the XML to bound the cost of the parser filling sparse cells.
 * The preflight extracts XML only, and the expansion budget covers every entry in the same archive to account for
 * the browser workbook reader's decompression path.
 */
export function checkExcelArchive(bytes: Uint8Array) {
    if (bytes.length < 22) throw new Error("INVALID_EXCEL");
    const names = new Set<string>();
    let expanded = 0;
    const parts = unzipSync(bytes, {
        filter: ({ name, size, originalSize, compression }) => {
            // Reject duplicate names before extraction could overwrite an earlier part. Names inherited
            // from Object.prototype are also unsafe as keys in the decoder's result object.
            if (names.has(name) || Object.hasOwn(Object.prototype, name)) throw new Error("INVALID_EXCEL");
            names.add(name);
            if (names.size > maxParts) throw new Error("DATASET_SIZE_LIMIT");
            // For stored entries the payload length itself is the expansion size. Charge every entry
            // against the budget even when this preflight only needs to decode its XML metadata.
            expanded += compression === 0 ? size : originalSize;
            if (expanded > maxExpandedBytes) throw new Error("DATASET_SIZE_LIMIT");
            return /\.xml(?:\.rels)?$/u.test(name);
        },
    });
    // Reject malformed UTF-8 instead of repairing bytes before inspecting XML. The preflight and
    // workbook reader must not derive different structures from replacement characters.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const part of Object.values(parts)) {
        const xml = decoder.decode(part);
        // Workbook metadata does not need document type declarations. Reject them before parsing so
        // entity declarations cannot expand into additional document content.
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
    // Match local names across namespace prefixes. A prefixed worksheet can describe the same grid as
    // one using a default namespace.
    const rowElements = doc.getElementsByTagNameNS("*", "row");
    const cellElements = doc.getElementsByTagNameNS("*", "c");
    let rows = 0,
        columns = 1;
    for (const element of rowElements) {
        const ref = element.getAttribute("r");
        if (ref !== null && !/^[1-9][0-9]*$/u.test(ref)) throw new Error("INVALID_EXCEL");
        // Rows can omit their numeric index. Count such rows in document order and preserve any forward
        // jump made by an explicit coordinate.
        rows = Math.max(rows + 1, Number(ref));
        if (rows > maxMaterializedCells) throw new Error("EXCEL_RANGE_LIMIT");
    }
    for (const element of cellElements) {
        const match = /^([A-Z]{1,3})([1-9][0-9]*)$/u.exec(element.getAttribute("r") ?? "");
        if (!match) throw new Error("INVALID_EXCEL");
        let column = 0;
        // Column labels use one-based base 26. A is the first column and AA follows Z, so retaining the
        // full prefix is essential when estimating sparse allocations.
        for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
        // A cell reference can extend past the coordinates declared by its row. Track independent
        // maxima because the furthest row and column may occur in different cells.
        rows = Math.max(rows, Number(match[2]));
        columns = Math.max(columns, column);
        if (rows * columns > maxMaterializedCells) throw new Error("EXCEL_RANGE_LIMIT");
    }
}
