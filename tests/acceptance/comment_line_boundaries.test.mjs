/**
 * Exercise the raw TypeScript bridge and the published audit with the same on-disk examples.
 * Expected positions are literal coordinates independent of the compiler's mapping implementation.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { audit } from "../../scripts/comment_audit.mjs";
import { assertCounts, repository, runBridge, writeSource } from "./comment_audit_support.mjs";

const name = "sample.ts";
const body = "Comment checks validate docstrings and code.";

for (const [source, offset, limit, offsetCodePoint, limitCodePoint, line, text] of [
    ["'汉';/*中文*/", 4, 10, 4, 10, 1, "/*中文*/"],
    ["'😀';/*中😀文*/", 5, 13, 4, 11, 1, "/*中😀文*/"],
    ["/*中😀文*/'😀';", 0, 8, 0, 7, 1, "/*中😀文*/"],
    ["'😀';\r\n//中😀文", 7, 13, 6, 11, 2, "//中😀文"],
]) {
    test(`UTF-16 and code point offsets identify the same comment in ${JSON.stringify(source)}`, (t) => {
        const root = repository(t);
        writeSource(root, name, source);
        const result = runBridge(root, [name]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout)[name], [
            { offset, limit, offsetCodePoint, limitCodePoint, start: line, end: line, text },
        ]);
        assert.equal([...source].slice(offsetCodePoint, limitCodePoint).join(""), text);
        assert.equal(source.slice(offset, limit), text);
    });
}

for (const separator of ["\f", "\v", "\x1c", "\x1d", "\x1e", "\x85"]) {
    test(`U+${separator.codePointAt(0).toString(16)} inside a literal and comment adds no compiler row`, (t) => {
        const root = repository(t);
        writeSource(root, name, `//${body}${separator}continued\nconst literal="x${separator}😀";\n\n`);
        assertCounts(audit(root), name, 1, 1);
    });
}

for (const newline of ["\u2028", "\u2029", "\r"]) {
    test(`Compiler terminator U+${newline.codePointAt(0).toString(16)} survives masking`, (t) => {
        const root = repository(t);
        const text = `/*${body}${newline}${newline}*/`;
        const source = text + "\nconst a='😀';\nconst b=2;\n";
        writeSource(root, name, source);
        const result = runBridge(root, [name]);
        assert.equal(result.status, 0);
        assert.equal(result.stderr, "");
        assert.deepEqual(JSON.parse(result.stdout)[name], [
            { start: 1, end: 3, offset: 0, limit: 50, offsetCodePoint: 0, limitCodePoint: 50, text },
        ]);
        assert.equal(source.slice(0, 50), text);
        assert.equal([...source].slice(0, 50).join(""), text);
        assertCounts(audit(root), name, 1, 2);
    });
}

// Count content on closing lines and preserve literal markers inside line comments.
// Switching comment kind or inserting a blank line begins a new first-line check.
for (const [description, source, comments, code, issues] of [
    ["empty inline block", "const x=1; /**/\n", 0, 1, [1]],
    ["empty inline comment", "const x=1; //\n", 0, 1, [1]],
    ["inline block with body", `const x=1; /*${body}*/\n`, 1, 1, []],
    ["closer with body and code", `/*${body}😀\n * continued line */ const x=1;\n`, 2, 1, []],
    ["literal block markers", "///*" + "a".repeat(36) + "*/\nconst x=1;\n", 1, 1, []],
    ["multiline block then line", `/*\n * ${body}\n */\n//short\nconst x=1;\n`, 2, 1, [4]],
    ["single-line block then line", `/*${body}*/\n//short\nconst x=1;\n`, 2, 1, [2]],
    ["line then block", `//${body}\n/*short*/\nconst x=1;\n`, 2, 1, [2]],
    [
        "adjacent lines, gaps and code prefixes",
        `const x=1; //${body}\n   //continued\n\n//${body}\n\n//short\n//${body}\nconst x=1;\n//short\n`,
        6,
        2,
        [6, 9],
    ],
]) {
    test(`First-line boundaries for ${description}`, (t) => {
        const root = repository(t);
        writeSource(root, name, source);
        assertCounts(audit(root), name, comments, code, issues);
    });
}
