import assert from "node:assert/strict";
import { test } from "node:test";
import { coverage, evidenceRows, findSurfaces } from "./surface-inventory.mjs";

test("only real dialog actions on a passing final attempt supplement workspace observations", () => {
    const attempt = (status, action, site) => ({
        status,
        attachments: [
            { name: "veriq-dialog-actions", contentType: "application/json", path: "/never/read/paths" },
            {
                name: "veriq-dialog-actions",
                contentType: "application/json",
                body: Buffer.from(JSON.stringify([{ action, origins: [site] }])).toString("base64"),
            },
        ],
    });
    const run = (...results) => ({ expectedStatus: "passed", results });
    const tests = [
        run(attempt("failed", "click", "f:1")),
        run(attempt("passed", "hover", "f:2")),
        run(attempt("failed", "keydown", "f:1"), attempt("passed", "click", "f:3")),
        run(attempt("passed", "keydown", "f:3")),
        run(attempt("passed", "click", "f:1"), attempt("skipped", "click", "f:2")),
        { expectedStatus: "failed", results: [attempt("passed", "click", "f:1")] },
    ];
    const report = { suites: [{ suites: [{ specs: [{ id: "test-id", tests }] }] }] };
    const sites = [1, 2, 3].map((line) => ({ site: "f:" + line, tag: "Sheet" }));
    const workspace = { rows: [{ state: "measured", result: { origins: ["f:2"] } }] };
    const result = coverage(sites, [...evidenceRows(report), ...evidenceRows(workspace)]);
    assert.deepEqual(result.missing, [sites[0]]);
    assert.deepEqual(result.actions, new Map([["f:3", new Set(["click test-id", "keydown test-id"])]]));
    assert.throws(() => evidenceRows({}), /Expected/);
});

test("track independent openers, imported aliases and inline dialogs without counting spreadsheet sheets", () => {
    const sites = findSurfaces(
        "example.tsx",
        `import { Sheet as Drawer } from "./Sheet";
        const list = <>
          <Drawer />
          <Sheet />
          <FormDialog />
          <FormDialog />
          <div role="alertdialog" />
        </>`,
    );
    assert.deepEqual(
        sites.map(({ site }) => site),
        [3, 5, 6, 7].map((line) => "example.tsx:" + line),
    );
    const rows = [
        { state: "measured", result: { origins: ["example.tsx:5"] } },
        { state: "open-timeout", result: { origins: ["example.tsx:6"] } },
        { state: "measured", result: {} },
    ];
    assert.deepEqual(coverage(sites, rows).missing, [sites[0], sites[2], sites[3]]);
});
test("match Fast Refresh locations only with paired content and portal anchors", () => {
    const root = "packages/ui/src/dialog-surface.tsx:";
    const sites = [
        { site: root + 55, tag: "Dialog.Content" },
        { site: "form.tsx:10", tag: "FormDialog" },
    ];
    const origins = [root + 74, "form.tsx:29"];
    const rows = [{ state: "measured", result: { origins } }];
    assert.equal(coverage(sites, rows).missing.length, 2);
    origins.push(root + 72);
    assert.equal(coverage(sites, rows).missing.length, 0);
});

test("inline fields include nested conditions, aliased controls and separate same-line alternatives", () => {
    const text = `import { VersionSelection as Version } from "./controls";
function Form({ready, signed, mode}) {
    if (ready) return <>
        <Version />
        {signed && (mode ? <JsonValueControl /> : <input />)}
        <span>input</span>
    </>;
    return <select><option /></select>;
}`;
    const entries = findSurfaces("form.tsx", text, "forms");
    assert.deepEqual(
        entries.map((item) => item.tag),
        ["VersionSelection", "JsonValueControl", "input", "select", "option"],
    );
    assert.deepEqual(
        entries.map((item) => item.branches),
        [[3], [3, 5, 5], [3, 5, 5], [], []],
    );
    assert.notEqual(entries[1].site, entries[2].site);
    assert.deepEqual(findSurfaces("form.tsx", text), []);
});
