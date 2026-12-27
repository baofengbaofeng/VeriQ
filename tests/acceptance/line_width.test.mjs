/**
 * Test the public checker and its CLI against actual Git entries.
 * Body text may contain secrets, so even failing checks may report only locations and column counts.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkSources, displayWidth, sourcePaths } from "../../scripts/line_width.mjs";
import { reportWidth } from "../../scripts/check_source_width_ci.mjs";
import { ROOT, writeSource } from "./comment_audit_support.mjs";

// Keep the fixtures free of installed parsers or generated contracts that could affect the inventory.
function repository(t) {
    const root = mkdtempSync(join(tmpdir(), "veriq-width-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", "--template=", root]);
    return root;
}

function run(root) {
    return spawnSync(process.execPath, [join(ROOT, "scripts/line_width.mjs"), "--root", root], { encoding: "utf8" });
}

// Hand-count marks, formatting controls, supplementary ideographs and tab stops independently of the implementation.
for (const [text, columns] of [
    ["中".repeat(60), 120],
    ["中".repeat(61), 122],
    ["Ａ".repeat(60), 120],
    ["e\u0301".repeat(60), 60],
    ["a\u200db", 2],
    ["a\u20dd", 1],
    ["中文ascii", 9],
    [`    # ${"中".repeat(57)}`, 120],
    ["\t中", 6],
    ["a\t中", 6],
    ["abcd\t中", 10],
    ["𠀀·", 3],
]) {
    test(`editor columns for ${JSON.stringify(text)}`, () => assert.equal(displayWidth(text), columns));
}

test("generated and native files stay in scope alongside ordinary source", (t) => {
    const root = repository(t);
    const sources = [
        "apps/source.mjs",
        "app.tsx",
        "generated/api.generated.ts",
        "native/source.cc",
        "native/source.mm",
        "native/source.hxx",
        "setup.ps1",
        "install.nsi",
        "style.scss",
        "Makefile",
        "CMakeLists.txt",
        "Dockerfile.OE",
        "deploy/recovery/veriq-recovery",
    ].sort();
    for (const name of sources) writeSource(root, name, `${"中".repeat(61)}\n`);
    writeSource(root, ".gitignore", "node_modules/\nignored.mjs\n");
    for (const name of ["README.md", "schema.json", "pnpm-lock.yaml", "node_modules/dependency.ts", "ignored.mjs"]) {
        writeSource(root, name, `${"中".repeat(61)}\n`);
    }
    assert.deepEqual(sourcePaths(root), sources);
    assert.deepEqual(
        checkSources(root),
        sources.map((name) => [name, 1, 122]),
    );
});

test("tracked files stay subject to checks after an ignore change", (t) => {
    const root = repository(t);
    writeSource(root, "source.ts", `${"中".repeat(61)}\n`);
    execFileSync("git", ["add", "source.ts"], { cwd: root });
    writeSource(root, ".gitignore", "source.ts\n");
    assert.deepEqual(checkSources(root), [["source.ts", 1, 122]]);
});

test("CLI reports the first overrun without leaking any source text", (t) => {
    const root = repository(t);
    const marker = "sensitive_fixture_value";
    const boundary = `${"中".repeat(60)}\r\n`;
    writeSource(root, "source.mjs", `${boundary + marker + "中".repeat(61)}\n`);
    const result = run(root);
    assert.equal(result.status, 1);
    assert.ok(result.stdout.includes("source.mjs:2: display width 145 exceeds 120 columns"));
    assert.ok(!(result.stdout + result.stderr).includes(marker));
    writeSource(root, "source.mjs", boundary);
    assert.equal(run(root).status, 0);
});

test("imports receive no width exemption", (t) => {
    const root = repository(t);
    writeSource(root, "source.ts", `import value from "${"a".repeat(121)}";\n`);
    assert.equal(run(root).status, 1);
});

// Embedded line separators must consume a column without resetting the physical line number.
for (const separator of ["\u2028", "\u0085", "\f"]) {
    test(`keep embedded separator U+${separator.codePointAt(0).toString(16)}`, (t) => {
        const root = repository(t);
        writeSource(root, "source.ts", `${"a".repeat(60) + separator + "b".repeat(60)}\n`);
        const result = run(root);
        assert.equal(result.status, 1);
        assert.ok(result.stdout.includes("source.ts:1: display width 121 exceeds 120 columns"));
    });
}

test("missing repositories and malformed UTF-8 fail closed", (t) => {
    const root = repository(t);
    writeSource(root, "invalid.ts", Buffer.from([0xff]));
    for (const path of [root, join(root, "missing")]) {
        const result = run(path);
        assert.equal(result.status, 2);
        assert.match(result.stderr, /could not read the repository/);
    }
});

test("CI reports frozen SQL and rejects 121 columns in both new migrations and generated code", (t) => {
    const root = repository(t);
    cpSync(join(ROOT, "database/mysql"), join(root, "database/mysql"), { recursive: true });
    const lines = [];
    const baseline = reportWidth(root, (line) => lines.push(line));
    assert.ok(lines.some((line) => line.includes("immutable migration")));
    const generated = "apps/web/src/generated/control-client.ts";
    const next = "database/mysql/migrations/9999_new/up.sql";
    for (const name of [generated, next]) writeSource(root, name, "A".repeat(121));
    assert.equal(reportWidth(root, () => {}), baseline + 2);
    assert.equal(run(root).status, 1);
    writeSource(root, "database/mysql/assets.sql", "A".repeat(122));
    assert.throws(() => reportWidth(root), /Released SQL changed/);
    writeSource(root, "database/mysql/versions.tsv", "1\tunexpected");
    assert.throws(() => reportWidth(root), /manifest changed/);
});
