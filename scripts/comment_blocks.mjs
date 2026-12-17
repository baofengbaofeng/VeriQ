/**
 * Format only standalone explanatory blocks. Inline comments can affect semicolon insertion and directives can
 * affect tooling, so report the former for manual placement and leave the latter at their original offsets.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join, normalize, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { typeScriptRanges } from "./comment_ranges.mjs";
import { commentRanges as syntaxRanges, CommentSyntaxError } from "./comment_syntax.mjs";
import { inventory, RANGED_FILE_LANGUAGES, TYPESCRIPT_EXTENSIONS } from "./source_inventory.mjs";

const native = new Set([".c", ".h", ".cc", ".hh", ".cxx", ".hxx", ".cpp", ".hpp", ".m", ".mm"]);
const styles = new Set([".scss", ".less"]);
const unsupported = new Set([".go", ".rs", ".swift", ".tpl"]);
const pragma = /^(?:[#!]?@?__(?:PURE|NO_SIDE_EFFECTS)__|@type\b|@ts-|@vite-ignore\b|eslint-|biome-ignore\b)/;
const formatter = /^(?:prettier-ignore\b|[#@]\s*source(?:Mapping)?URL=)/;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class UnsupportedBlockLanguage extends Error {}

function openingOf(comment) {
    return comment.startsWith("/**") || comment.startsWith("/*!") ? comment.slice(0, 3) : "/*";
}

/**
 * Retain the opening kind, blank paragraphs and relative indentation of examples inside documentation.
 * Preserve line endings already present within the block and use the supplied default for a single-line block.
 */
export function normalizeBlock(comment, indent = "", newline = "\n") {
    const opening = openingOf(comment);
    const content = comment
        .slice(opening.length, -2)
        .split("\n")
        .map((row, index) => {
            if (!index) return row.replace(/^ /, "").trimEnd();
            if (row.startsWith(indent)) row = row.slice(indent.length);
            return row.replace(/^ ?\* ?/, "").trimEnd();
        });
    const first = content.findIndex(Boolean);
    const body = first === -1 ? [""] : content.slice(first, content.findLastIndex(Boolean) + 1);
    const lines = body.map((row) => indent + " *" + (row ? " " + row : ""));
    return [opening, ...lines, indent + " */"].join(comment.includes("\r\n") ? "\r\n" : newline);
}

function quotedEnd(text, start) {
    for (let i = start + 1; i < text.length; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === text[start]) return i + 1;
    }
    return text.length;
}

function textBlockEnd(text, start) {
    let end = start + 3;
    for (;;) {
        end = text.indexOf('"""', end);
        if (end < 0) throw new Error("Unterminated text block");
        let cursor = end;
        while (text[cursor - 1] === "\\") cursor--;
        if ((end - cursor) % 2 === 0) return end + 3;
        end += 3;
    }
}

/**
 * Scan native strings and raw delimiters in UTF-16 coordinates so layout edits use native JavaScript slices.
 * Stylesheet URLs may contain double slashes. Their remainder must remain available for real block detection.
 */
export function nativeRanges(text, { styles = false } = {}) {
    const result = [];
    let i = 0;
    const rawOpening = /R"([^ ()\\\t\r\n]{0,16})\(/y;
    while (i < text.length) {
        if (!styles && text.startsWith("//", i)) {
            const end = text.indexOf("\n", i + 2);
            i = end < 0 ? text.length : end + 1;
        } else if (text.startsWith("/*", i)) {
            const end = text.indexOf("*/", i + 2);
            if (end < 0) throw new Error("Unterminated block comment");
            result.push({ offset: i, limit: end + 2 });
            i = end + 2;
        } else if (text.startsWith('"""', i)) {
            i = textBlockEnd(text, i);
        } else if (['"', "'", "`"].includes(text[i])) {
            i = quotedEnd(text, i);
        } else {
            rawOpening.lastIndex = i;
            const match = rawOpening.exec(text);
            if (!match) {
                i++;
                continue;
            }
            const closing = ")" + match[1] + '"';
            const end = text.indexOf(closing, rawOpening.lastIndex);
            if (end < 0) throw new Error("Unterminated raw string");
            i = end + closing.length;
        }
    }
    return result;
}

/**
 * Validate every selected language before writing the first replacement.
 * HTML participates in syntax validation, even though its comment boundaries require no slash-star edits.
 */
export function commentRanges(root, paths, typescript) {
    const scripts = paths.filter((path) => TYPESCRIPT_EXTENSIONS.has(extname(path)));
    const output = typeScriptRanges(root, scripts, typescript);
    for (const path of paths) {
        const suffix = extname(path);
        const language = RANGED_FILE_LANGUAGES[suffix];
        if (language) {
            output[path] = syntaxRanges(readFileSync(join(root, path)), language, path);
        } else if (native.has(suffix) || styles.has(suffix) || unsupported.has(suffix)) {
            const text = decoder.decode(readFileSync(join(root, path)));
            if (unsupported.has(suffix)) {
                if (text.includes("/*")) throw new UnsupportedBlockLanguage(path);
            } else {
                output[path] = nativeRanges(text, { styles: styles.has(suffix) });
            }
        }
    }
    return output;
}

function layout(text, ranges, preserveCrlf) {
    const edits = [];
    const inline = [];
    // Syntax adapters expose code point offsets. Build the conversion table once and only for those adapters.
    let offsets;
    for (const span of ranges) {
        if (span.offset === undefined && !offsets) {
            offsets = [0];
            for (const character of text) offsets.push(offsets.at(-1) + character.length);
        }
        const start = span.offset ?? offsets[span.offsetCodePoint];
        const end = span.limit ?? offsets[span.limitCodePoint];
        const comment = text.slice(start, end);
        if (!comment.startsWith("/*")) continue;
        const body = comment.slice(openingOf(comment).length, -2).trim();
        if (pragma.test(body) || formatter.test(body)) continue;
        const lineStart = text.lastIndexOf("\n", start - 1) + 1;
        let lineEnd = text.indexOf("\n", end);
        if (lineEnd < 0) lineEnd = text.length;
        const indent = text.slice(lineStart, start);
        if (indent.trim() || text.slice(end, lineEnd).trim()) {
            inline.push(start);
            continue;
        }
        const newline = preserveCrlf && text.slice(lineEnd - 1, lineEnd + 1) === "\r\n" ? "\r\n" : "\n";
        const normalized = normalizeBlock(comment, indent, newline);
        if (comment !== normalized) edits.push([start, end, normalized]);
    }
    return { edits, inline };
}

/**
 * Return the UTF-16 slice bounds and replacement text for each safe standalone layout change.
 */
export function replacements(text, ranges, { preserveCrlf = false } = {}) {
    return layout(text, ranges, preserveCrlf).edits;
}

/**
 * Report explanatory blocks that share a line with code and require a human placement decision.
 */
export function inlineViolations(text, ranges) {
    return layout(text, ranges, false).inline;
}

function checkFile(root, name, spans, fix) {
    const path = join(root, name);
    let text = decoder.decode(readFileSync(path));
    const { inline, edits } = layout(text, spans, extname(name) === ".sql");
    const report = (offset, reason) => console.log(`${name}:${text.slice(0, offset).split("\n").length}: ${reason}`);
    for (const start of inline) report(start, "inline explanatory block comment requires manual placement");
    if (fix && edits.length && !basename(name).includes(".generated.")) {
        // Work backwards so earlier source offsets remain valid after a later edit changes the string length.
        for (const [start, end, replacement] of edits.sort((a, b) => b[0] - a[0])) {
            text = text.slice(0, start) + replacement + text.slice(end);
        }
        writeFileSync(path, text);
        return { violations: inline.length, changed: 1 };
    }
    for (const [start] of edits) report(start, "block-comment delimiters and body require separate lines");
    return { violations: inline.length + edits.length, changed: 0 };
}

function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            root: { type: "string" },
            typescript: { type: "string" },
            fix: { type: "boolean" },
            help: { type: "boolean", short: "h" },
        },
    });
    if (values.help) {
        console.log("Usage: node scripts/comment_blocks.mjs [--root dir] [--typescript path] [--fix] [scope ...]");
        return 0;
    }
    const root = resolve(values.root ?? join(import.meta.dirname, ".."));
    const scopes = positionals.map((value) => normalize(value).split(sep).join("/").replace(/\/+$/, ""));
    const paths = inventory(root)
        .map((entry) => entry.path)
        .filter(
            (path) =>
                !scopes.length ||
                scopes.some((scope) => scope === "." || path === scope || path.startsWith(scope + "/")),
        );
    const ranges = commentRanges(root, paths, values.typescript);
    let violations = 0;
    let changed = 0;
    for (const [name, spans] of Object.entries(ranges)) {
        if (extname(name) === ".html") continue;
        const result = checkFile(root, name, spans, values.fix);
        violations += result.violations;
        changed += result.changed;
    }
    console.log(
        `Block-comment layout: ${paths.length} source files, ${violations} violations, ${changed} files formatted.`,
    );
    return violations ? 1 : 0;
}

if (import.meta.main) {
    try {
        process.exitCode = main();
    } catch (error) {
        if (error instanceof UnsupportedBlockLanguage) {
            console.error(`${error.message}: unsupported source language requires a block-comment parser.`);
        } else if (error instanceof CommentSyntaxError) {
            console.error(error.message);
        } else {
            console.error("Block-comment check could not parse the source repository.");
        }
        process.exitCode = 2;
    }
}
