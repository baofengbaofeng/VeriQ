/**
 * Check the audit's interpretation of trusted markup, stylesheet, Java and shell ranges.
 * The examples use physical separators and literal punctuation at the exact first-line length boundaries.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { audit } from "../../scripts/comment_audit.mjs";
import { assertCounts, LONG, repository, runAuditCli, SEPARATORS, writeSource } from "./comment_audit_support.mjs";

for (const [name, prefix, suffix, code] of [
    ["sample.css", "/*", "*/", 0],
    ["sample.sh", "#!/bin/sh\n#", "", 1],
    ["sample.java", "/*", "*/", 0],
    ["sample.ts", "//", "", 0],
    ["length.html", "<!--*", "--><p>code</p>", 1],
]) {
    for (const [length, valid] of [
        [39, false],
        [40, true],
        [120, true],
        [121, false],
    ]) {
        test(`${name} counts ${length} code points after removing only formal delimiters`, (t) => {
            const root = repository(t);
            const html = name.endsWith(".html");
            const body = "a".repeat(length - 1) + (html ? "" : "😀");
            writeSource(root, name, prefix + body + suffix);
            assertCounts(audit(root), name, 1, code, valid ? [] : [name.endsWith(".sh") ? 2 : 1]);
        });
    }
}

for (const [prefix, suffix] of [
    ["", ""],
    ["/*", "*/"],
    ["#", ""],
    ["*", ""],
]) {
    test(`Java line comments preserve literal punctuation ${prefix} ... ${suffix}`, (t) => {
        const root = repository(t);
        const body = prefix + "a".repeat(40 - prefix.length - suffix.length) + suffix;
        writeSource(root, "sample.java", `//${body}\nclass X {}\n`);
        assertCounts(audit(root), "sample.java", 1, 1);
    });
}

for (const [index, separator] of SEPARATORS.entries()) {
    const label = [...separator].map((c) => c.codePointAt(0).toString(16)).join("-");
    test(`Java masking preserves physical break ${label} before code on a closing line`, (t) => {
        const root = repository(t);
        writeSource(root, "sample.java", "/*a" + separator.repeat(2) + "*/ class X {}");
        assertCounts(audit(root), "sample.java", 1, 1, [1]);
    });
    if (index >= 2) {
        test(`Java line comments preserve physical rows separated by ${label}`, (t) => {
            const root = repository(t);
            const body = "a".repeat(40);
            writeSource(root, "sample.java", `/*${body}*/ // ${separator}${body}\nclass X {}`);
            assertCounts(audit(root), "sample.java", 2, 1);
        });
    }
    for (const [name, source, code] of [
        ["sample.css", "/*" + LONG + separator.repeat(2) + "*/\na{}\n", 1],
        ["sample.sh", "#!/bin/sh\n#" + LONG + separator.repeat(2) + "\nprintf value\n", 2],
    ]) {
        test(`${name} masking preserves physical break ${label} and trailing code`, (t) => {
            const root = repository(t);
            writeSource(root, name, source);
            assertCounts(audit(root), name, 1, code);
        });
    }
}

for (const [index, source] of ["/**/ class X {}", "/*\n *\n */ class X {}", "//\nclass X {}"].entries()) {
    test(`Empty Java delimiters cannot inflate the ratio, case ${index + 1}`, (t) => {
        const root = repository(t);
        writeSource(root, "sample.java", source);
        assertCounts(audit(root), "sample.java", 0, 1, [1]);
    });
}

test("Java counts explanations and code sharing a physical row independently", (t) => {
    const root = repository(t);
    writeSource(root, "sample.java", `class X {} /*${LONG}*/\n/*\n * ${LONG}\n */`);
    assertCounts(audit(root), "sample.java", 2, 1);
});

test("HTML preserves literal comment markers, distinct adjacent checks and physical code positions", (t) => {
    const root = repository(t);
    writeSource(root, "mixed.html", `<p>😀</p><!--\r\n/*#${LONG}\u2028*\r\n*/\r\n--><p>tail</p>\r\n<!---->`);
    assertCounts(audit(root), "mixed.html", 3, 2, [6]);
});

// Put a valid file first to prove a failure cannot publish earlier counts or disclose input text.
for (const [index, [suffix, source, category]] of [
    ["java", "//hidden_secret\\u000a class X {}", "Unsupported Java Unicode escape"],
    ["java", "/*safe*/ /*hidden_secret"],
    ["java", 'class X { String s = """\nhidden_secret'],
    ["java", "// hidden_secret\rclass X {}", "Unsupported Java bare carriage return"],
    ["html", `<!--${LONG}--><div title="<!--hidden_secret-->"></div>`, "Unsupported HTML comment context"],
    ["html", `<!--${LONG}--><script src="/x.js">hidden_secret</script>`, "Unsupported inline script or data body"],
    ["css", '/*valid*/ a {x:"hidden_secret}'],
    ["sh", "#!/bin/sh\n#valid\ncat <<'EOF'\nhidden_secret"],
].entries()) {
    test(`The audit CLI rejects unsafe ${suffix} input without a partial report, case ${index + 1}`, (t) => {
        const root = repository(t);
        const name = "z." + suffix;
        writeSource(
            root,
            "a." + suffix,
            { java: "class A {}\n", html: "<p>code</p>", sh: "#!/bin/sh\n", css: "a {}" }[suffix],
        );
        writeSource(root, name, source);
        const output = join(root, "report.json");
        const result = runAuditCli(root, output);
        assert.equal(result.status, 2, result.stderr);
        assert.equal(existsSync(output), false);
        assert.equal(result.stdout, "");
        assert.doesNotMatch(result.stderr, /hidden_secret/);
        assert.ok(result.stderr.includes(name), result.stderr);
        assert.match(result.stderr, /line/);
        if (category) assert.equal(result.stderr, `"${name}": ${category}; line 1\n`);
    });
}

for (const newline of ["\n", "\r\n"]) {
    test(`Shebang and heredoc hashes are code with ${JSON.stringify(newline)}`, (t) => {
        const root = repository(t);
        const source = ["#!/bin/sh", "cat <<'EOF'", "#" + LONG, "data😀", "EOF", "printf '#data' #" + LONG, ""].join(
            newline,
        );
        writeSource(root, "sample.sh", source);
        assertCounts(audit(root), "sample.sh", 1, 6);
    });
    test(`CSS literals and empty separators do not add coverage with ${JSON.stringify(newline)}`, (t) => {
        const root = repository(t);
        const source = [
            'a { content: "/*data😀*/"; x: url(https://a/a//path); }',
            "/**/",
            "/*",
            " *",
            " */",
            "a {} /*" + LONG + "*/",
        ].join(newline);
        writeSource(root, "sample.css", source);
        assertCounts(audit(root), "sample.css", 1, 2, [2]);
    });
}

for (const [name, source, comments, code, lines] of [
    ["empty.css", "a {} /**/", 0, 1, [1]],
    ["empty.sh", "#!/bin/sh\nprintf value # ***", 0, 2, [2]],
    ["mixed.css", "a {} /*first\n * continued\n */ a {}", 2, 2, [1]],
    ["sample.ts", "//#" + "a".repeat(39), 1, 0, []],
    ["sample.css", "/*#" + "a".repeat(39) + "*/", 1, 0, []],
]) {
    test(`Only effective body text counts for ${name}`, (t) => {
        const root = repository(t);
        writeSource(root, name, source);
        assertCounts(audit(root), name, comments, code, lines);
    });
}

test("Ambiguous markers in unquoted CSS URLs invalidate the entire audit", (t) => {
    const root = repository(t);
    writeSource(root, "ambiguous.css", "/*" + LONG + "*/ a{x:url(foo/*data*/bar)}");
    assert.throws(() => audit(root), /Unsupported CSS comment context/);
});

for (const body of [
    "/*" + "a".repeat(38),
    "a".repeat(38) + "*/",
    "*" + "a".repeat(39),
    "//" + "a".repeat(38),
    "#" + "a".repeat(39),
]) {
    test(`Shell comments retain literal markers ${body.replaceAll("a", "")} at the forty-character boundary`, (t) => {
        const root = repository(t);
        writeSource(root, "sample.sh", "#!/bin/sh\n#" + body);
        assertCounts(audit(root), "sample.sh", 1, 1);
    });
}
