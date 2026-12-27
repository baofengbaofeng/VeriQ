import assert from "node:assert/strict";
import test from "node:test";
import { strFromU8, unzipSync } from "fflate";
import { readSheet } from "read-excel-file/node";
import { tableWorkbook, type TableExportColumn } from "../../../src/components/table-export";
import { exportBatches, type TableExportSource } from "../../../src/lib/page-query";

const signal = new AbortController().signal;
const contentType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const cell: TableExportColumn<string> = { label: "Value", value: (value) => value };

test("Excel distinguishes the media types of the workbook and its worksheets", async () => {
    const blob = await tableWorkbook(single("test"), [cell], 1, signal);
    const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    const manifest = strFromU8(files["[Content_Types].xml"]);
    assert.ok(manifest.includes('ContentType="' + contentType + '.main+xml"'));
    const worksheet = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml";
    assert.ok(manifest.includes('PartName="/xl/worksheets/sheet1.xml" ContentType="' + worksheet + '"'));
});

function single(value: string): TableExportSource<string> {
    return {
        key: "single",
        read: async (page, size) => ({ page, size, total: 1, totalPages: 1, items: [value] }),
    };
}

test("Excel readers recover literal formulas, full identifiers and the original cell types", async () => {
    const id = crypto.randomUUID();
    const values = ["=4+2", "+1", "-7", "@sum(A1)", id, "000412", 12.5, false, true, 1e15, -1e15, "a<&>b"];
    const columns = values.map((value, i) => ({ label: `Column ${i}`, value: () => value }));
    const blob = await tableWorkbook(single("hidden"), columns, 1, signal);
    assert.equal(blob.type, contentType);
    const buffer = await blob.arrayBuffer();
    const sheet = strFromU8(unzipSync(new Uint8Array(buffer))["xl/worksheets/sheet1.xml"]);
    assert.doesNotMatch(sheet, /<f[ >]|hidden/);
    assert.match(sheet, /a&lt;&amp;&gt;b/);
    assert.deepEqual(await readSheet(buffer), [
        columns.map((column) => column.label),
        [
            "=4+2",
            "+1",
            "-7",
            "@sum(A1)",
            id,
            "000412",
            12.5,
            false,
            true,
            "1000000000000000",
            "-1000000000000000",
            "a<&>b",
        ],
    ]);
});

test("OOXML distinguishes control characters from literal escape tokens and preserves whitespace", async () => {
    const raw = " _x0041_ \u0000\t\r\n\u000b\uD800 ";
    const columns = Array.from({ length: 27 }, (_, i) => ({
        label: `Data ${i}`,
        value: () => (i === 0 ? null : i === 1 ? undefined : i === 25 ? Number.POSITIVE_INFINITY : raw),
    }));
    const blob = await tableWorkbook(single(""), columns, 1, signal);
    const xml = strFromU8(unzipSync(new Uint8Array(await blob.arrayBuffer()))["xl/worksheets/sheet1.xml"]);
    assert.match(xml, /<c r="A2" t="inlineStr"><is><t xml:space="preserve"><\/t>/);
    assert.match(xml, /<c r="B2" t="inlineStr"><is><t xml:space="preserve"><\/t>/);
    assert.match(xml, /<c r="Z2" t="inlineStr"><is><t xml:space="preserve">Infinity<\/t>/);
    assert.ok(
        xml.includes(
            '<c r="AA2" t="inlineStr"><is><t xml:space="preserve"> _x005F_x0041_ _x0000_\t&#13;\n_x000b__xd800_ </t>',
        ),
    );
});

test("the export reads every server page in order and validates the entire suffix before publishing", async () => {
    const timeline: string[] = [];
    const source: TableExportSource<string> = {
        key: "history",
        async authorize(current) {
            assert.equal(current, signal);
            timeline.push("access");
            return true;
        },
        async read(page, size, current) {
            assert.equal(current, signal);
            assert.equal(size, 100);
            timeline.push(String(page));
            const items = Array.from({ length: page === 3 ? 1 : 100 }, (_, i) => String(100 * (page - 1) + i));
            return { items, page, size, total: 201, totalPages: 3 };
        },
    };
    const blob = await tableWorkbook(
        source,
        async (current) => {
            assert.equal(current, signal);
            timeline.push("columns");
            return [cell];
        },
        201,
        signal,
    );
    assert.deepEqual(timeline, ["columns", "access", "1", "2", "3", "3", "2", "1", "access"]);
    const rows = await readSheet(await blob.arrayBuffer());
    assert.deepEqual(rows, [["Value"], ...Array.from({ length: 201 }, (_, i) => [String(i)])]);
});

test("a wrong page, limit, count, last page or row count rejects the workbook before release", async () => {
    for (const change of [
        { page: 2 },
        { size: 10 },
        { total: 2 },
        { totalPages: 2 },
        { items: [] },
        { items: ["one", "extra"] },
    ]) {
        const original = single("one");
        const read = async (...args: Parameters<typeof original.read>) => ({
            ...(await original.read(...args)),
            ...change,
        });
        await assert.rejects(tableWorkbook({ ...original, read }, [cell], 1, signal), /Inconsistent export page/);
    }
});

test("empty exports, oversized cells and malformed totals never yield a file", async () => {
    const source = single("safe");
    await assert.rejects(tableWorkbook(source, [], 1, signal), /Invalid export/);
    await assert.rejects(tableWorkbook(source, Array(16_385).fill(cell), 1, signal), RangeError);
    for (const invalid of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
        const iterator = exportBatches(source, invalid, signal);
        await assert.rejects(iterator.next(), /Invalid export total/);
    }
    const limit = "x".repeat(32_767);
    assert.ok((await tableWorkbook(single(limit), [cell], 1, signal)).size > 0);
    await assert.rejects(tableWorkbook(single(`${limit}x`), [cell], 1, signal), RangeError);
    await assert.rejects(tableWorkbook(source, [{ ...cell, label: `${limit}x` }], 1, signal), RangeError);
});

test("cancellation while resolving columns or revalidating access prevents the final Blob", async () => {
    for (const stage of ["before", "columns", "authorization"]) {
        const controller = new AbortController();
        let checks = 0;
        const source = single("value");
        source.authorize = async () => {
            if (++checks === 2) controller.abort();
            return true;
        };
        if (stage === "before") controller.abort();
        let selections = 0;
        const workbook = tableWorkbook(
            source,
            async () => {
                selections++;
                if (stage === "columns") controller.abort();
                return [cell];
            },
            1,
            controller.signal,
        );
        await assert.rejects(workbook, { name: "AbortError" });
        assert.equal(selections, stage === "before" ? 0 : 1);
        assert.equal(checks, stage === "authorization" ? 2 : 0);
    }
});
