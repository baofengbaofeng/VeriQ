/**
 * Exercise repository selection, syntax, coverage, diagnostic privacy and the public report contract.
 * Files are written as raw fixture strings to preserve mixed comment lines, Unicode offsets and EOF behavior.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { audit } from "../../scripts/comment_audit.mjs";
import { assertCounts, LONG, repository, runAuditCli, runBridge, writeSource } from "./comment_audit_support.mjs";

const name = "sample.ts";

for (const [i, source] of [
    `const face = '汉'; /*${LONG}*/`,
    `const face = '😀'; /*${LONG}*/`,
    `/*${LONG}😀*/ const face = '汉';`,
    `/*${LONG}*/ const face = '😀';`,
    `const face = '汉'; //${LONG}😀`,
].entries()) {
    test(`Mixed EOF lines contribute to both counts, Unicode case ${i + 1}`, (t) => {
        const root = repository(t);
        writeSource(root, name, source);
        assertCounts(audit(root), name, 1, 1);
    });
}

for (const newline of ["\n", "\r\n"]) {
    test(`Multiline masks retain raw ${JSON.stringify(newline)} and neighboring code`, (t) => {
        const root = repository(t);
        const source = [
            `const face = '😀'; /*${LONG}`,
            " * 😀continued",
            " */ const tail = 1;",
            `//${LONG}`,
            "const done = 2;",
            "",
        ].join(newline);
        const path = writeSource(root, name, source);
        assert.equal(readFileSync(path, "utf8"), source);
        assertCounts(audit(root), name, 3, 3);
    });
}

test("CRLF offsets preserve following code even with no supplementary characters", (t) => {
    const root = repository(t);
    writeSource(root, name, `const x = 1;\r\n/*${LONG}\r\ncontinued\r\n*/\r\nconst y = 2;\r\n`);
    assertCounts(audit(root), name, 2, 2);
});

test("Literal slashes do not hide the violation after a valid pair of line comments", (t) => {
    const root = repository(t);
    writeSource(
        root,
        name,
        [
            'const text = "//string😀";',
            "const template = `/*template😀*/`;",
            "const regex = /\\/\\/|\\/\\*/;",
            `//${LONG}`,
            "//continuation",
            "",
            "const x = 1; //short",
            "",
        ].join("\n"),
    );
    assertCounts(audit(root), name, 3, 4, [7]);
});

for (const [body, reason] of [
    ["1".repeat(40), "English comment first line must contain English text"],
    ["中".repeat(40), "English comment first line must not contain non-English scripts"],
]) {
    test(reason, (t) => {
        const root = repository(t);
        writeSource(root, name, "//" + body);
        const report = audit(root);
        assert.deepEqual(report.files, [{ path: name, commentLines: 1, codeLines: 0 }]);
        assert.equal(report.ratio, 1);
        assert.equal(report.passed, false);
        assert.deepEqual(report.violations, [{ path: name, line: 1, reason }]);
    });
}

for (const code of [2, 3, 4]) {
    test(`Valid comment bodies pass with two comment lines and ${code} code lines`, (t) => {
        const root = repository(t);
        writeSource(root, name, `//${LONG}\n//continuation\n` + "work();\n".repeat(code));
        assertCounts(audit(root), name, 2, code);
    });
}

test("The audit command reports zero comments without failing or skipping human review", (t) => {
    const root = repository(t);
    writeSource(root, name, "const value = 1;\n");
    const output = join(root, "report.json");
    const result = runAuditCli(root, output);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "Comment ratio: 0.0000%; violations: 0\n");
    const report = JSON.parse(readFileSync(output, "utf8"));
    assertCounts(report, name, 0, 1);
    assert.equal(report.requiresHumanQualityReview, true);
});

test("Tracked and new Git files include tests and ordinary generated names, with only explicit exemptions", (t) => {
    const root = repository(t);
    const selected = ["old.ts", "other.generated.ts", "tests/new.ts"];
    const generated = [
        "apps/desktop/src/shared/operations.generated.ts",
        "apps/web/src/generated/control-client.ts",
        "crates/contracts/worker/src/engine.rs",
        "crates/server/control/src/protocol.rs",
        "crates/server/control/src/routes.rs",
        "packages/contracts/src/api.generated.ts",
        "packages/contracts/src/generated/control-v1.ts",
        "packages/contracts/src/types.generated.ts",
        "packages/runner-worker/src/engine.generated.ts",
    ];
    for (const path of selected) writeSource(root, path, `//${LONG}\n`);
    for (const path of [...generated, "work/private.ts", "ignored.txt"]) writeSource(root, path, "//short\n");
    execFileSync("git", ["add", "--force", "--", "old.ts", ...generated], { cwd: root });
    assert.deepEqual(audit(root), {
        method: "syntax-comments-v1",
        generatedExclusions: generated,
        requiresHumanQualityReview: true,
        ratio: 1,
        observedRatio: 1,
        coverageComplete: true,
        unsupportedPaths: [],
        passed: true,
        files: selected.map((path) => ({ path, commentLines: 1, codeLines: 0 })),
        violations: [],
    });
});

for (const [comment, status] of [
    [LONG + "😀", 0],
    ["x😀", 1],
]) {
    test(`Audit command creates a nested report from another directory and exits ${status}`, (t) => {
        const root = repository(t);
        writeSource(root, name, "//" + comment);
        const output = join(dirname(root), "reports/result.json");
        const result = runAuditCli(root, output);
        assert.equal(result.status, status, result.stderr);
        assert.equal(result.stderr, "");
        assert.equal(result.stdout, `Comment ratio: 100.0000%; violations: ${status}\n`);
        const report = JSON.parse(readFileSync(output, "utf8"));
        assert.equal(report.method, "syntax-comments-v1");
        assert.equal(report.requiresHumanQualityReview, true);
        assertCounts(report, name, 1, 0, status ? [1] : []);
    });
}

test("A missing runtime cannot publish a successful report", (t) => {
    const root = repository(t);
    writeSource(root, name, "//" + LONG);
    const output = join(root, "result.json");
    const result = spawnSync("node", ["scripts/comment_audit.mjs", "--output", output], {
        cwd: root,
        env: { PATH: root },
    });
    assert.equal(result.error?.code, "ENOENT");
    assert.equal(existsSync(output), false);
});

test("A missing pinned compiler fails without publishing a score", (t) => {
    const root = repository(t);
    writeSource(root, name, "//" + LONG);
    unlinkSync(join(root, "packages/compiler/node_modules/typescript"));
    const output = join(root, "result.json");
    const env = { ...process.env };
    delete env.VERIQ_TYPESCRIPT_PATH;
    const result = runAuditCli(root, output, dirname(root), env);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /parser dependencies/);
    assert.equal(result.stdout, "");
    assert.equal(existsSync(output), false);
});

for (const suffix of [".ts", ".cjs", ".mts", ".cts", ".js", ".mjs", ".jsx", ".tsx"]) {
    test(`Bridge rejects a malformed ${suffix} file before publishing any ranges`, (t) => {
        const root = repository(t);
        writeSource(root, "valid.ts", "//" + LONG);
        const bad = "broken" + suffix;
        writeSource(root, bad, "const private_syntax_fixture = ;\n");
        const result = runBridge(root, ["valid.ts", bad]);
        assert.equal(result.status, 1);
        assert.equal(result.stdout, "");
        assert.ok(result.stderr.includes(bad));
        assert.match(result.stderr, /TS1109/);
        assert.doesNotMatch(result.stderr, /private_syntax_fixture/);
    });
}

test("A perfect partial CJS score cannot pass with native files and an unknown shell dialect", (t) => {
    const root = repository(t);
    writeSource(root, "sample.cjs", "//" + LONG);
    for (const path of ["native.c", "native.cc"]) writeSource(root, path, "int value;\n");
    writeSource(root, "sample.sh", `cat <<'EOF'\n#${LONG}\nEOF\n`);
    const report = audit(root);
    assert.deepEqual(report.files, [{ path: "sample.cjs", commentLines: 1, codeLines: 0 }]);
    assert.equal(report.observedRatio, 1);
    assert.equal(report.ratio, null);
    assert.equal(report.coverageComplete, false);
    assert.equal(report.passed, false);
    assert.deepEqual(
        report.unsupportedPaths.map((item) => item.path),
        ["native.c", "native.cc", "sample.sh"],
    );
    assert.ok(report.unsupportedPaths.every((item) => item.reason));
});

test("The public command reports an unavailable ratio for unsupported syntax", (t) => {
    const root = repository(t);
    writeSource(root, name, "//" + LONG);
    writeSource(root, "style.scss", "body {}\n");
    const output = join(root, "report.json");
    const result = runAuditCli(root, output);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /Comment ratio unavailable/);
    assert.doesNotMatch(result.stdout, /100\.0000%/);
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(report.ratio, null);
    assert.equal(report.passed, false);
    assert.deepEqual(
        report.unsupportedPaths.map((item) => item.path),
        ["style.scss"],
    );
});

for (const suffix of [".jsx", ".tsx", ".cts", ".cjs", ".js", ".mjs"]) {
    test(`Compiler dialect for ${suffix} keeps pseudo-comments in JSX tag text as data`, (t) => {
        const root = repository(t);
        const path = "sample" + suffix;
        const rhs = suffix === ".cts" ? "1" : "<div>/* literal 😀 */</div>";
        writeSource(root, path, `//${LONG}\nconst element = ${rhs};\r\n`);
        assertCounts(audit(root), path, 1, 1);
    });
}

test("Plain TypeScript input retains the compiler's JSX parse error", (t) => {
    const root = repository(t);
    writeSource(root, name, "const element = <div />;\n");
    assert.throws(() => audit(root), /TS\d+/);
});

test("A Unicode path with spaces and a newline survives Git enumeration and range lookup", (t) => {
    const root = repository(t);
    const path = "空 格/换\n行.cjs";
    writeSource(root, path, `//${LONG}\nconst value = '😀';\r\n`);
    execFileSync("git", ["add", "--", path], { cwd: root });
    assertCounts(audit(root), path, 1, 1);
});

test("The bridge keeps an absolute path as its original output key", (t) => {
    const root = repository(t);
    const path = writeSource(root, name, "// sample");
    const result = runBridge(root, [path]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(report), [path]);
    assert.equal(report[path][0].text, "// sample");
});

test("The TypeScript bridge refuses native source even when its contents parse as a script", (t) => {
    const root = repository(t);
    writeSource(root, "native.c", "value;\n");
    const result = runBridge(root, ["native.c"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Unsupported source language/);
});

test("Diagnostics escape path newlines, cap path length and stop at twenty errors", (t) => {
    const root = repository(t);
    const short = "换\n行.ts";
    const long = ("segment".repeat(10) + "/").repeat(4) + short;
    const invalid = "const hidden_diagnostic_marker = ;\n";
    writeSource(root, short, invalid);
    writeSource(root, long, invalid.repeat(30));
    const result = runBridge(root, [short, long]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    const lines = result.stderr.trimEnd().split("\n");
    assert.ok(lines[0].startsWith(JSON.stringify(short) + ":"));
    assert.equal(lines.length, 20);
    assert.ok(lines.every((line) => line.length < 240));
    assert.doesNotMatch(result.stderr, /hidden_diagnostic_marker/);
});

test("Delimiter-only blocks cannot raise the observed ratio", (t) => {
    const root = repository(t);
    writeSource(root, name, "/**\n *\n\n */\nconst value = 1;\n");
    assertCounts(audit(root), name, 0, 1, [1]);
});

test("Invalid UTF-8 fails the command without publishing replacement characters as source", (t) => {
    const root = repository(t);
    writeSource(root, name, Buffer.concat([Buffer.from("//" + LONG), Buffer.from([255])]));
    const output = join(root, "report.json");
    const result = runAuditCli(root, output);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(existsSync(output), false);
});
