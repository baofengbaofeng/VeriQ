/**
 * Measure effective comment coverage and validate the first explanatory line of each block.
 * Syntax determines which text is documentation. A mixed line contributes to both counts,
 * while a confirmed tool directive contributes only to code. Reviewers still judge explanatory quality.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { byModule } from "./comment_modules.mjs";
import { CompilerDiagnostics, typeScriptRanges } from "./comment_ranges.mjs";
import { commentRanges, CommentSyntaxError } from "./comment_syntax.mjs";
import { GENERATED, inventory, TYPESCRIPT_EXTENSIONS } from "./source_inventory.mjs";

const compilerRows = /\r\n|[\r\n\u2028\u2029]/u;
const informationSeparators = "\x1c\x1d\x1e";
const physicalRows = new RegExp(`\r\n|[\r\n\v\f${informationSeparators}\x85\u2028\u2029]`, "u");
const literalBodies = new Set([".java", ".sql", ".html", ".ps1"]);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// The audit also treats information separators as whitespace. A byte order mark in a string remains data.
const space = new RegExp(`[\\p{White_Space}${informationSeparators}\x1f]`, "u");

function trim(row) {
    let start = 0;
    let end = row.length;
    while (start < end && space.test(row[start])) start++;
    while (end > start && space.test(row[end - 1])) end--;
    return row.slice(start, end);
}

function countCode(text, spans, rows) {
    if (!spans.length) return text.split(rows).filter(trim).length;
    // Every adapter supplies code point coordinates, even when the original parser used UTF-8 or UTF-16.
    // Keep the owning language's actual line breaks inside comments so later code cannot shift to an earlier row.
    const residual = [...text];
    for (const { offsetCodePoint, limitCodePoint } of spans) {
        for (let i = offsetCodePoint; i < limitCodePoint; i++) {
            if (!rows.test(residual[i])) residual[i] = " ";
        }
    }
    return residual.join("").split(rows).filter(trim).length;
}

function blockBody(raw, rows) {
    const opening = /^\/\*[*!]/.test(raw) && raw.length > 4 ? 3 : 2;
    return raw
        .slice(opening, -2)
        .split(rows)
        .map((row, index) => (index ? trim(row).replace(/^\*/, "") : row));
}

function bodyRows(raw, suffix, typescript, shell) {
    if (suffix === ".rs") {
        return raw.startsWith("//") ? [raw.replace(/^\/\/[!/]?/, "")] : blockBody(raw, physicalRows);
    }
    if (typescript) return raw.startsWith("//") ? [raw.slice(2)] : blockBody(raw, compilerRows);
    if (suffix === ".java" || suffix === ".sql") {
        if (raw.startsWith("/*")) return blockBody(raw, physicalRows);
        return raw.slice(raw.startsWith("#") ? 1 : 2).split(physicalRows);
    }
    if (suffix === ".html") return raw.slice(4, -3).split(physicalRows);
    if (suffix === ".ps1") return (raw.startsWith("<#") ? raw.slice(2, -2) : raw.slice(1)).split(physicalRows);
    if (shell) return trim(raw.replace(/^#/, "")).split(physicalRows);
    // Preserve the stylesheet rule for decorative stars independently of script and markup bodies.
    return raw
        .replace(/^\/\//, "")
        .replace(/^\/\*/, "")
        .replace(/\*\/$/, "")
        .replace(/^[* ]+/, "")
        .split(physicalRows);
}

function firstLineIssue(first) {
    const length = [...first].length;
    if (length < 40 || length > 120) return "English comment first line must contain 40 to 120 characters";
    if (/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/u.test(first)) {
        return "English comment first line must not contain non-English scripts";
    }
    if (!/[A-Za-z]/.test(first)) return "English comment first line must contain English text";
}

/**
 * Account for a validated source using its language's body and line rules.
 * Merging changes only the first-line checks. Distinct nonempty body lines count once even across overlapping rows.
 */
export function countFile({ path, language }, text, ranges) {
    const suffix = extname(path);
    const typescript = language === "typescript";
    const shell = ["shell", "dockerfile", "dockerignore"].includes(language);
    const literal = typescript || suffix === ".rs" || literalBodies.has(suffix);
    const spans = ranges
        .filter((span) => !typescript || span.codeDirective !== "vite-ignore")
        .sort((a, b) => a.offsetCodePoint - b.offsetCodePoint);
    const comments = new Set();
    const checks = [];
    let previous;
    for (const { start, end, text: raw } of spans) {
        const body = bodyRows(raw, suffix, typescript, shell).map(trim);
        let first = "";
        for (const [index, row] of body.entries()) {
            if (literal ? row : /[^#/*"' ]/.test(row)) comments.add(start + index);
            if (!first && (literal || /[^* ]/.test(row))) {
                first = literal || shell ? row : row.replace(/^[* ]+/, "");
            }
        }

        // Only adjacent double-slash comments can share a TypeScript first line.
        // In the other adapters a following single-line range can continue a block, except in HTML.
        const line = raw.startsWith("//");
        const continuation =
            typescript || suffix === ".rs" ? line && previous?.line : suffix !== ".html" && start === end;
        if (continuation && previous && start === previous.end + 1) {
            checks.at(-1).first ||= first;
        } else {
            checks.push({ start, first });
        }
        previous = { line, end };
    }
    const violations = [];
    for (const { start, first } of checks) {
        const reason = firstLineIssue(first);
        if (reason) violations.push({ path, line: start, reason });
    }
    const codeLines = countCode(text, spans, typescript ? compilerRows : physicalRows);
    return { row: { path, commentLines: comments.size, codeLines }, violations };
}

/**
 * Audit tracked and non-ignored sources. Only the registered generated contracts and private work area are excluded.
 * Preserve partial measurements for remediation but withhold a repository ratio if any adapter is unsupported.
 */
export function audit(root) {
    const selected = [];
    const unsupportedPaths = [];
    for (const entry of inventory(root)) {
        const { path, language, generated, unsupportedReason } = entry;
        if (generated || path.startsWith("work/")) continue;
        if (unsupportedReason !== null) unsupportedPaths.push({ path, language, reason: unsupportedReason });
        else selected.push(entry);
    }
    const scripts = selected.filter(({ path }) => TYPESCRIPT_EXTENSIONS.has(extname(path))).map(({ path }) => path);
    const ranges = typeScriptRanges(root, scripts);
    const files = [];
    const violations = [];
    let comments = 0;
    let code = 0;
    for (const entry of selected) {
        const { path, language } = entry;
        const raw = readFileSync(join(root, path));
        const spans = ranges[path] ?? commentRanges(raw, language, path);
        const result = countFile(entry, decoder.decode(raw), spans);
        files.push(result.row);
        comments += result.row.commentLines;
        code += result.row.codeLines;
        for (const violation of result.violations) violations.push(violation);
    }

    const observedRatio = comments + code ? comments / (comments + code) : 0;
    const coverageComplete = unsupportedPaths.length === 0;
    return {
        method: "syntax-comments-v1",
        generatedExclusions: [...GENERATED].sort(),
        requiresHumanQualityReview: true,
        ratio: coverageComplete ? observedRatio : null,
        observedRatio,
        coverageComplete,
        unsupportedPaths,
        passed: coverageComplete && violations.length === 0,
        files,
        violations,
    };
}

function main() {
    const {
        values: { output, modules, help },
    } = parseArgs({
        options: { output: { type: "string" }, modules: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    if (help || !output) {
        console.log("Usage: node scripts/comment_audit.mjs --output <report.json> [--modules <modules.json>]");
        return help ? 0 : 2;
    }
    if (modules && resolve(modules) === resolve(output)) throw new Error("Choose separate audit outputs");
    const report = audit(resolve(import.meta.dirname, ".."));
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
    if (modules) {
        mkdirSync(dirname(modules), { recursive: true });
        writeFileSync(modules, JSON.stringify(byModule(report), null, 2) + "\n");
    }
    const summary = report.coverageComplete
        ? `Comment ratio: ${(report.ratio * 100).toFixed(4)}%`
        : `Comment ratio unavailable: ${report.unsupportedPaths.length} unsupported source paths`;
    console.log(`${summary}; violations: ${report.violations.length}`);
    return report.passed ? 0 : 1;
}

if (import.meta.main) {
    try {
        process.exitCode = main();
    } catch (error) {
        const safe = error instanceof CommentSyntaxError || error instanceof CompilerDiagnostics;
        console.error(
            safe ? error.message : "Comment audit failed. Check arguments, parser dependencies and source files.",
        );
        process.exitCode = 2;
    }
}
