// Generate original documents in memory, including compressed data that exceeds the shared limit.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const { zipSync } = createRequire(new URL("../../e2e/package.json", import.meta.url))("fflate");
const file = (name, data) => ({ name, dataBase64: Buffer.from(data).toString("base64") });
const archive = (name, entries) =>
    file(name, zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, Buffer.from(v)]))));
const word = (title, extra = {}) =>
    archive("scope.docx", {
        "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
            <w:body><w:p><w:r><w:t>${title}</w:t></w:r><w:r><w:t> &amp; Pay</w:t></w:r></w:p>
            <w:tbl><w:tr><w:tc><w:p><w:r><w:t>金额</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
        ...extra,
    });
export const excel = archive("prices.xlsx", {
    "xl/sharedStrings.xml": "<sst><si><t>单价</t></si></sst>",
    "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row>
        <row r="4"><c r="C4"><f>1+1</f><v>42</v></c></row></sheetData></worksheet>`,
    "xl/worksheets/sheet2.xml":
        '<worksheet><sheetData><row><c r="A1" t="inlineStr"><is><t>USD</t></is></c></row></sheetData></worksheet>',
});
const topic = { title: "退款", notes: { plain: { content: "原路退回" } } };
const mind = archive("flow.xmind", {
    "content.json": JSON.stringify([{ rootTopic: { title: "支付", children: { attached: [topic] } } }]),
});
const legacy = archive("old.xmind", {
    "content.xml":
        "<xmap-content><sheet><topic><title>撤销</title><notes><plain>24 " +
        "小时</plain></notes></topic></sheet></xmap-content>",
});

export async function checkDocuments(asset) {
    const key = "DOC_" + randomUUID().toUpperCase();
    const save = (files, expectedRevision, status) =>
        asset("import-requirement", { key, title: key, files, expectedRevision }, status);
    const text = file("flow.txt", "登录\r\n\r\n下单");
    const files = [text, file("spec.md", "# 购买"), word("Review"), excel, mind, legacy];
    const original = await save(files, 0);
    const read = async (id) => (await asset("get-version", { id })).body.anchors;
    const anchors = await read(original.id);
    assert.deepEqual(anchors, {
        "flow.txt#line:1": "登录",
        "flow.txt#line:3": "下单",
        "spec.md#line:1": "# 购买",
        "scope.docx#paragraph:1": "Review & Pay",
        "scope.docx#table:1:1:1": "金额",
        "prices.xlsx#sheet1.xml!A1": "单价",
        "prices.xlsx#sheet1.xml!C4": "42",
        "prices.xlsx#sheet2.xml!A1": "USD",
        "flow.xmind#topic:1": "支付",
        "flow.xmind#topic:1/attached/1": "退款",
        "flow.xmind#topic:1/attached/1:notes": "原路退回",
        "old.xmind#topic:1": "撤销",
        "old.xmind#topic:1:notes": "24 小时",
    });
    const mib = 2 ** 20;
    const limit = async (batch) => assert.equal((await save(batch, 1, 400)).code, "IMPORT_LIMIT");
    await limit(Array.from({ length: 11 }, (_, i) => file(i + ".md", "x")));
    await limit([
        text,
        word("x", Object.fromEntries(Array.from({ length: 256 }, (_, i) => [String(i), "x"]))),
    ]);
    await limit([text, file("long.md", "x\n".repeat(9999))]);
    await limit([text, file("large.md", Buffer.alloc(2 * mib, 97))]);
    await limit([text, file("raw.txt", Buffer.alloc(10 * mib + 1, 32))]);
    const media = Buffer.alloc(8 * mib);
    await limit([
        text,
        word("x", { "word/media/a": media }),
        archive("notes.xmind", {
            "content.xml": "<xmap-content><sheet><topic><title>X</title></topic></sheet></xmap-content>",
            "media/b": media,
        }),
    ]);
    assert.equal((await asset("list-versions", { q: key })).items.length, 1);
    const next = await save([text, file("new.md", "复核"), word("Confirm"), excel, mind, legacy], 1);
    assert.deepEqual(next.diff, {
        added: ["new.md#line:1"],
        removed: ["spec.md#line:1"],
        changed: ["scope.docx#paragraph:1"],
    });
    assert.equal((await read(next.id))["scope.docx#paragraph:1"], "Confirm & Pay");
    assert.deepEqual(await read(original.id), anchors);
    for (const [i, source] of original.sources.entries()) {
        const bytes = Buffer.from(files[i].dataBase64, "base64");
        assert.equal(source.sha256, createHash("sha256").update(bytes).digest("hex"));
        assert.deepEqual(await asset("get-source", { id: source.id, parentId: original.id }), files[i]);
    }
    // Fill the shared citation budget exactly. Verify the last location from each parser.
    const index = Array.from({ length: 2000 }, (_, i) => i + 1);
    const full = await save(
        [
            file("full.txt", index.join("\n")),
            file("full.md", index.join("\n")),
            archive("full.docx", {
                "word/document.xml": `<document><body>${index
                    .map((i) => `<p><r><t>${i}</t></r></p>`)
                    .join("")}</body></document>`,
            }),
            archive("full.xlsx", {
                "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${index
                    .map((i) => `<row r="${i}"><c r="A${i}"><v>${i}</v></c></row>`)
                    .join("")}</sheetData></worksheet>`,
            }),
            archive("full.xmind", {
                "content.json": JSON.stringify([
                    {
                        rootTopic: {
                            title: "1",
                            children: { attached: index.slice(1).map((i) => ({ title: String(i) })) },
                        },
                    },
                ]),
            }),
        ],
        2,
    );
    const all = await read(full.id);
    assert.equal(Object.keys(all).length, 10000);
    for (const location of [
        "full.txt#line:2000",
        "full.md#line:2000",
        "full.docx#paragraph:2000",
        "full.xlsx#sheet1.xml!A2000",
        "full.xmind#topic:1/attached/1999",
    ]) {
        assert.equal(all[location], "2000");
    }
    console.log(
        "PASS mixed requirement formats, original downloads, revision isolation, ZIP and citation limits",
    );
}
