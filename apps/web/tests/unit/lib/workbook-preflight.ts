import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import { checkExcelArchive } from "../../../src/lib/excel-archive";

test("workbook metadata and relationships must be valid UTF-8 without document type declarations", () => {
    assert.throws(() => checkExcelArchive(new Uint8Array(21)), /INVALID_EXCEL/);
    for (const path of ["xl/workbook.xml", "xl/_rels/workbook.xml.rels"]) {
        assert.throws(
            () => checkExcelArchive(zipSync({ [path]: strToU8("<!DOCTYPE workbook><workbook/>") })),
            /INVALID_EXCEL/,
        );
        assert.throws(() => checkExcelArchive(zipSync({ [path]: new Uint8Array([0xff]) })), TypeError);
    }
    assert.throws(() => checkExcelArchive(zipSync({ constructor: strToU8("metadata") })), /INVALID_EXCEL/);
});

test("the archive entry limit counts excluded binary assets without treating their bytes as XML", () => {
    const assets = Object.fromEntries(
        Array.from({ length: 511 }, (_, n) => [`xl/media/${n}.png`, new Uint8Array([0xff])]),
    );
    const archive = { ...assets, "xl/workbook.xml": strToU8("<workbook/>") };
    assert.doesNotThrow(() => checkExcelArchive(zipSync(archive, { level: 0 })));
    const excess = { ...archive, "xl/media/extra.png": new Uint8Array([0]) };
    assert.throws(() => checkExcelArchive(zipSync(excess, { level: 0 })), /DATASET_SIZE_LIMIT/);
});
