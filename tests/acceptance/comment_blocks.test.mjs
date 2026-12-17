/**
 * Check safe layout edits against native strings, real compiler ranges and parser diagnostics.
 * Public command tests compare bytes before and after fixing, including ignored or generated source files.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
    commentRanges,
    inlineViolations,
    nativeRanges,
    normalizeBlock,
    replacements,
} from "../../scripts/comment_blocks.mjs";
import { repository, ROOT, writeSource } from "./comment_audit_support.mjs";

function run(root, ...args) {
    return spawnSync(process.execPath, [join(ROOT, "scripts/comment_blocks.mjs"), "--root", root, ...args], {
        encoding: "utf8",
    });
}

for (const opening of ["/**", "/*", "/*!"]) {
    test(`Normalize ${opening} once and preserve its opening kind`, () => {
        const original = opening + " first line\n * second line */";
        const expected = opening + "\n * first line\n * second line\n */";
        assert.equal(normalizeBlock(original), expected);
        assert.equal(normalizeBlock(expected), expected);
    });
}

test("Normalization preserves relative indentation of examples and blank paragraphs", () => {
    const source = "/** first\n     *\n     *     const value = 1;\n     */";
    const expected = "/**\n     * first\n     *\n     *     const value = 1;\n     */";
    assert.equal(normalizeBlock(source, "    "), expected);
});

test("Existing CRLF bytes and an empty comment body retain stable layouts", () => {
    assert.equal(normalizeBlock("/** first\r\n * second\r\n */"), "/**\r\n * first\r\n * second\r\n */");
    assert.equal(normalizeBlock("/** */"), "/**\n *\n */");
});

for (const source of [
    "const value = /** @type {number} */ (1);",
    "/* prettier-ignore */\nconst value = 1;",
    "/* biome-ignore lint/style: deliberate fixture */\nconst value = 1;",
    "const value = import(/* @vite-ignore */ target);",
    "const value = /* @__PURE__ */ call();",
    "/*# sourceMappingURL=data.map */",
]) {
    test(`Directive stays in place for ${JSON.stringify(source)}`, () => {
        const spans = nativeRanges(source);
        assert.equal(spans.length, 1);
        assert.deepEqual(replacements(source, spans), []);
        assert.deepEqual(inlineViolations(source, spans), []);
    });
}

for (const source of [
    "return /** annotation */ value;",
    "return /** explanation */ value;",
    "const value = 1; /* explanation */",
]) {
    test(`Report inline explanation without inserting a newline in ${source}`, () => {
        const spans = nativeRanges(source);
        assert.deepEqual(inlineViolations(source, spans), [source.indexOf("/*")]);
        assert.deepEqual(replacements(source, spans), []);
    });
}

for (const [index, literal] of [
    'const char* value = "\\" /** literal */";',
    'const char* value = R"tag(/** literal */)tag";',
    'const char* value = u8R"tag(/** literal */)tag";',
    'NSString* value = @"/** literal */";',
    'String value = """\n/** literal */\n""";',
    "// /** literal */",
].entries()) {
    test(`Skip pseudo-comments before the real block, native case ${index + 1}`, () => {
        const source = literal + "\n/** real comment */\n";
        const spans = nativeRanges(source);
        assert.equal(spans.length, 1);
        assert.equal(source.slice(spans[0].offset, spans[0].limit), "/** real comment */");
    });
}

test("Stylesheet URL slashes cannot hide a following comment", () => {
    const source = 'a { background: url("https://example.test/path"); } /** real comment */';
    assert.equal(nativeRanges(source, { styles: true }).length, 1);
});

// Both grammars must preserve supplementary characters before the range and literals containing the same delimiter.
for (const [path, source, raw, formatted] of [
    [
        "sample.ts",
        [
            'const face = "😀";',
            "const pattern = /\\/\\*\\* literal \\*\\//g;",
            `const template = \`/** literal */ \${1 + 2}\`;`,
            "/** real comment */",
            "export const value = 1;",
            "",
        ].join("\n"),
        "/** real comment */",
        "/**\n * real comment\n */",
    ],
    [
        "sample.java",
        'class X { String s = """\r\n/*literal😀*/\r\n"""; }\r\n/**真实*/',
        "/**真实*/",
        "/**\n * 真实\n */",
    ],
]) {
    test(`Locate only the actual standalone block after literals in ${path}`, (t) => {
        const root = repository(t);
        writeSource(root, path, source);
        const spans = commentRanges(root, [path])[path];
        assert.equal(spans.length, 1);
        const edits = replacements(source, spans);
        assert.equal(edits.length, 1);
        const [start, end, replacement] = edits[0];
        assert.equal(source.slice(start, end), raw);
        assert.equal(source.slice(0, start) + replacement + source.slice(end), source.replace(raw, formatted));
    });
}

test("Fixes are idempotent and confined to the selected Git scope", (t) => {
    const root = repository(t);
    const path = writeSource(root, "selected/source.java", "/** actual documentation */\nclass Example {}\n");
    const other = writeSource(root, "other.java", "/** other documentation */\nclass Other {}\n");
    const dep = writeSource(root, "vendor/dependency.java", "/** dependency documentation */\nclass Dependency {}\n");
    writeSource(root, ".gitignore", "scripts/\npackages/\nnode_modules/\nvendor/\n");
    assert.equal(run(root, "selected").status, 1);
    for (let i = 0; i < 2; i++) {
        const result = run(root, "--fix", "selected");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(path, "utf8"), "/**\n * actual documentation\n */\nclass Example {}\n");
    }
    assert.equal(readFileSync(other, "utf8"), "/** other documentation */\nclass Other {}\n");
    assert.equal(readFileSync(dep, "utf8"), "/** dependency documentation */\nclass Dependency {}\n");
    const remaining = run(root);
    assert.equal(remaining.status, 1);
    assert.match(remaining.stdout, /other\.java:1:/);
    assert.doesNotMatch(remaining.stdout, /dependency\.java/);
});

test("The explicit compiler path is required when supplied and preserves the file on a failed load", (t) => {
    const root = repository(t);
    const original = "/** first */\nconst value = 1;\n/** second */\n";
    const path = writeSource(root, "sample.ts", original);
    const missing = run(root, "--typescript", join(root, "missing.js"), "--fix", "sample.ts");
    assert.equal(missing.status, 2);
    assert.equal(readFileSync(path, "utf8"), original);
    const compiler = join(ROOT, "packages/compiler/node_modules/typescript/lib/typescript.js");
    const result = run(root, "--typescript", compiler, "--fix", "sample.ts");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path, "utf8"), "/**\n * first\n */\nconst value = 1;\n/**\n * second\n */\n");
});

test("Generated violations are reported while generated bytes stay unchanged", (t) => {
    const root = repository(t);
    const original = "/** generated documentation */\nclass Generated {}\n";
    const path = writeSource(root, "schema.generated.java", original);
    const result = run(root, "--fix");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /schema\.generated\.java:1:/);
    assert.equal(readFileSync(path, "utf8"), original);
});

test("An unterminated native comment fails the scan", (t) => {
    const root = repository(t);
    writeSource(root, "broken.cc", "/** unterminated");
    const result = run(root);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /could not parse/);
});

test("An inline explanation needs manual placement even with automatic fixes enabled", (t) => {
    const root = repository(t);
    const original = "int value = 1; /** explanation */\n";
    const path = writeSource(root, "inline.cc", original);
    const result = run(root, "--fix");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /inline explanatory block comment requires manual placement/);
    assert.equal(readFileSync(path, "utf8"), original);
});

for (const extension of [".html", ".go", ".rs", ".swift", ".tpl"]) {
    test(`Unsupported block context in ${extension} fails before writing`, (t) => {
        const root = repository(t);
        const marker = "/** documentation marker */\n";
        const html = extension === ".html";
        const original = html ? "<script>" + marker + "</script>" : marker;
        const path = writeSource(root, "source" + extension, original);
        const result = run(root, "--fix");
        assert.equal(result.status, 2);
        assert.match(
            result.stderr,
            html ? /Unsupported inline script/ : /unsupported source language requires a block-comment parser/,
        );
        assert.equal(readFileSync(path, "utf8"), original);
    });
}

test("SQL layout retains optimizer hints, quoted markers and CRLF bytes", (t) => {
    const root = repository(t);
    const statement = "SELECT /*+ MAX_EXECUTION_TIME(50) */ '/* 字符串 */';\r\n";
    const path = writeSource(root, "schema.sql", statement + "/* 真实说明 */\r\n");
    const result = run(root, "--fix");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(path, "utf8"), statement + "/*\r\n * 真实说明\r\n */\r\n");
});

test("CSS formatting skips strings and unquoted URL paths and remains idempotent", (t) => {
    const root = repository(t);
    const source = 'a { x: url(https://a/中//path); content: "/*数据😀*/"; }\r\n/** real comment */\r\n';
    const path = writeSource(root, "sample.css", source);
    const spans = commentRanges(root, ["sample.css"])["sample.css"];
    assert.deepEqual(
        spans.map((item) => item.text),
        ["/** real comment */"],
    );
    for (let i = 0; i < 2; i++) {
        const result = run(root, "--fix");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(path, "utf8"), source.replace("/** real comment */", "/**\n * real comment\n */"));
    }
});

// A parse error must leave all files intact, including previously scanned files and earlier valid ranges.
for (const [index, [extension, source, guard]] of [
    ["css", '/* valid */ a{x:"hidden_secret}'],
    ["css", "/*hidden_secret"],
    ["css", "/** safe */\na { x: url(foo/*hidden_secret*/bar); }\n", "Unsupported CSS comment context"],
    ["java", "//hidden_secret\\u000a class X {}", "Unsupported Java Unicode escape"],
    ["java", "/*safe*/ /*hidden_secret"],
    ["java", 'class X { String s = """\nhidden_secret'],
    ["java", "class X {}\r/** hidden_secret */\rclass Y {}", "Unsupported Java bare carriage return"],
    ["html", '<!-- valid --><div title="<!--hidden_secret-->"></div>', "Unsupported HTML comment context"],
    ["ts", "const hidden_secret = ;"],
].entries()) {
    test(`Rejected ${extension} input leaves the entire batch untouched, case ${index + 1}`, (t) => {
        const root = repository(t);
        const good = writeSource(root, "a.css", "/* would format */");
        const java = writeSource(root, "a.java", "/** actual documentation */\nclass X {}\n");
        const name = "z." + extension;
        const bad = writeSource(root, name, source);
        const before = [good, java, bad].map((path) => readFileSync(path));
        const result = run(root, "--fix");
        assert.equal(result.status, 2);
        assert.equal(result.stdout, "");
        assert.doesNotMatch(result.stderr, /hidden_secret/);
        if (guard) assert.ok(result.stderr.includes(`"${name}": ${guard}`), result.stderr);
        if (guard && extension === "java") assert.equal(result.stderr, `"${name}": ${guard}; line 1\n`);
        assert.deepEqual(
            [good, java, bad].map((path) => readFileSync(path)),
            before,
        );
    });
}

for (const newline of ["\n", "\r\n"]) {
    test(`Java layout preserves existing ${JSON.stringify(newline)} line breaks`, (t) => {
        const root = repository(t);
        const source = ["class X {}", "/** documentation", " */", "class Y {}"].join(newline);
        const path = writeSource(root, "sample.java", source);
        const result = run(root, "--fix");
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
            readFileSync(path, "utf8"),
            ["class X {}", "/**", " * documentation", " */", "class Y {}"].join(newline),
        );
    });
}

test("HTML comments are validated without rewriting embedded style markers", (t) => {
    const root = repository(t);
    const raw = Buffer.from('<div title="/*数据*/">😀</div><!-- /*真实*/\r\n#* -->');
    const path = writeSource(root, "page.html", raw);
    const result = run(root, "--fix");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /0 files formatted/);
    assert.deepEqual(readFileSync(path), raw);
    const spans = commentRanges(root, ["page.html"])["page.html"];
    assert.equal(spans.length, 1);
    const [span] = spans;
    assert.equal(span.text, "<!-- /*真实*/\r\n#* -->");
    assert.deepEqual([span.start, span.end], [1, 2]);
    assert.deepEqual(raw.subarray(span.offsetByte, span.limitByte), Buffer.from(span.text));
});
