import { strToU8, Zip, ZipDeflate } from "fflate";
import { exportBatches, type TableExportSource } from "../lib/page-query";

type Cell = string | number | boolean | null | undefined;
export type TableExportColumn<Row> = { label: string; value: (row: Row) => Cell };
export type TableExportColumns<Row> =
    | readonly TableExportColumn<Row>[]
    | ((signal: AbortSignal) => Promise<readonly TableExportColumn<Row>[]>);

const spreadsheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const relationships = "http://schemas.openxmlformats.org/package/2006/relationships";
const documentRels = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const spreadsheetType = "application/vnd.openxmlformats-officedocument.spreadsheetml";
const mime = spreadsheetType + ".sheet";
const sheetCapacity = 1_048_575; // Reserve the first row of every worksheet for the column names.

function columnName(index: number) {
    let name = "";
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
        name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
    }
    return name;
}

/**
 * Use literal inline strings for all text, including formula markers, UUIDs and leading zeroes.
 */
function cell(address: string, value: Cell) {
    if (typeof value === "boolean") return `<c r="${address}" t="b"><v>${Number(value)}</v></c>`;
    // Excel rounds numbers past 15 significant digits. Preserve long integer identifiers as text.
    if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e15)
        return `<c r="${address}" t="n"><v>${value}</v></c>`;
    const text = String(value ?? "");
    if (text.length > 32767) throw new RangeError("Excel size limit");
    // Escape literal OOXML tokens first. Doing this after inserting control
    // codes would turn those codes back into visible text on the next read.
    const escaped = text
        .replace(/_(?=x[0-9a-f]{4}_)/giu, "_x005F_")
        .replace(
            /[^\t\n\r\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu,
            (ch) => `_x${ch.charCodeAt(0).toString(16).padStart(4, "0")}_`,
        )
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll("\r", "&#13;");
    return `<c r="${address}" t="inlineStr"><is><t xml:space="preserve">${escaped}</t></is></c>`;
}

/**
 * Compress each batch before requesting another one. A failed or interrupted read never returns a partial file.
 */
export async function tableWorkbook<Row>(
    source: TableExportSource<Row>,
    selection: TableExportColumns<Row>,
    total: number,
    signal: AbortSignal,
) {
    signal.throwIfAborted();
    const columns = typeof selection === "function" ? await selection(signal) : selection;
    if (!columns.length) throw new Error("Invalid export");
    if (columns.length > 16384) throw new RangeError("Excel size limit");
    const parts: BlobPart[] = [];
    const zip = new Zip((error, bytes) => {
        if (error) throw error;
        parts.push(bytes.slice());
    });
    function add(path: string, xml: string) {
        const file = new ZipDeflate(path);
        zip.add(file);
        file.push(strToU8(xml), true);
    }
    const sheets = Array.from({ length: Math.ceil(total / sheetCapacity) }, (_, i) => i + 1);
    add(
        "[Content_Types].xml",
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
            `<Override PartName="/xl/workbook.xml" ContentType="${mime}.main+xml"/>` +
            sheets
                .map(
                    (n) =>
                        `<Override PartName="/xl/worksheets/sheet${n}.xml" ` +
                        `ContentType="${spreadsheetType}.worksheet+xml"/>`,
                )
                .join("") +
            "</Types>",
    );
    add(
        "_rels/.rels",
        `<Relationships xmlns="${relationships}">` +
            `<Relationship Id="rId1" Type="${documentRels}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    );
    add(
        "xl/workbook.xml",
        `<workbook xmlns="${spreadsheet}" xmlns:r="${documentRels}"><sheets>` +
            sheets.map((n) => `<sheet name="Sheet${n}" sheetId="${n}" r:id="rId${n}"/>`).join("") +
            "</sheets></workbook>",
    );
    add(
        "xl/_rels/workbook.xml.rels",
        `<Relationships xmlns="${relationships}">` +
            sheets
                .map(
                    (n) =>
                        `<Relationship Id="rId${n}" Type="${documentRels}/worksheet" ` +
                        `Target="worksheets/sheet${n}.xml"/>`,
                )
                .join("") +
            "</Relationships>",
    );

    const names = columns.map((_, i) => columnName(i));
    function row(number: number, values: Cell[]) {
        return `<row r="${number}">${values.map((value, i) => cell(names[i] + number, value)).join("")}</row>`;
    }
    const header = row(
        1,
        columns.map((column) => column.label),
    );
    let sheet: ZipDeflate | undefined;
    let written = 0;
    for await (const items of exportBatches(source, total, signal)) {
        let xml = "";
        for (const item of items) {
            if (!sheet) {
                sheet = new ZipDeflate(`xl/worksheets/sheet${1 + written / sheetCapacity}.xml`, { level: 3 });
                zip.add(sheet);
                xml = `<worksheet xmlns="${spreadsheet}"><sheetData>${header}`;
            }
            xml += row(
                2 + (written % sheetCapacity),
                columns.map((column) => column.value(item)),
            );
            written++;
            if (written === total || written % sheetCapacity === 0) {
                sheet.push(strToU8(`${xml}</sheetData></worksheet>`), true);
                sheet = undefined;
                xml = "";
            }
        }
        if (sheet) sheet.push(strToU8(xml));
    }
    // Even the last worksheet may already be compressed when the iterator
    // rechecks access. Finalize the archive only after that check succeeds.
    zip.end();
    return new Blob(parts, { type: mime });
}
