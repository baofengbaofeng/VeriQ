/**
 * Share the official TypeScript parser between the audit, the formatter and the JSON command.
 * Keep syntax roles and both coordinate systems in the wire format. One comment can belong to multiple nodes,
 * so a range is emitted only once regardless of how often the parser visits it.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Distinguish sanitized compiler diagnostics from failures that might expose raw source in the error message.
 */
export class CompilerDiagnostics extends Error {}

/**
 * Load the pinned compiler on demand and release each syntax tree before parsing the next file.
 * Batch results stay private until all files have passed. Even a recoverable syntax error rejects the batch.
 */
export function typeScriptRanges(root, paths, compilerPath = process.env.VERIQ_TYPESCRIPT_PATH) {
    const output = Object.create(null);
    if (!paths.length) return output;
    const ts = require(
        compilerPath ? resolve(compilerPath) : "../packages/compiler/node_modules/typescript/lib/typescript.js",
    );
    const scriptKinds = new Map([
        [".ts", ts.ScriptKind.TS],
        [".mts", ts.ScriptKind.TS],
        [".cts", ts.ScriptKind.TS],
        [".tsx", ts.ScriptKind.TSX],
        [".js", ts.ScriptKind.JS],
        [".mjs", ts.ScriptKind.JS],
        [".cjs", ts.ScriptKind.JS],
        [".jsx", ts.ScriptKind.JSX],
    ]);

    const diagnostics = [];
    for (const path of paths) {
        const kind = scriptKinds.get(extname(path));
        const safePath = JSON.stringify([...path].slice(0, 200).join(""));
        if (kind === undefined) {
            diagnostics.push(`Unsupported source language: ${safePath}`);
        } else {
            const text = decoder.decode(readFileSync(resolve(root, path)));
            const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
            for (const diagnostic of source.parseDiagnostics) {
                const location = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
                diagnostics.push(`${safePath}:${location.line + 1}:${location.character + 1}: TS${diagnostic.code}`);
                if (diagnostics.length === 20) break;
            }
            if (!diagnostics.length) output[path] = collectComments(ts, source, text);
        }
        if (diagnostics.length === 20) break;
    }
    if (diagnostics.length) throw new CompilerDiagnostics(diagnostics.join("\n"));
    return output;
}

function collectComments(ts, source, text) {
    const jsxTextRanges = [];
    /**
     * Tag text confirmed by the official parser is literal text, so a slash found while walking nodes must not be
     * treated as a comment; range filtering preserves the original syntax and dialect decisions.
     */
    const validate = (node) => {
        if (ts.isJsxText(node)) jsxTextRanges.push([node.pos, node.end]);
        ts.forEachChild(node, validate);
    };
    validate(source);

    const commentsAt = (text, position) => [
        ...(ts.getLeadingCommentRanges(text, position) ?? []),
        ...(ts.getTrailingCommentRanges(text, position) ?? []),
    ];
    const viteIgnore = /^\/\*\s*@vite-ignore\s*\*\/$/u;

    /**
     * Traverse each file's original text once to map valid UTF16 boundaries to Unicode code point positions, advancing
     * a surrogate pair by only one code point; parser comment boundaries never split characters, and raw offsets
     * remain available to existing consumers.
     */
    const codePointOffsets = new Uint32Array(text.length + 1);
    let offset = 0;
    let codePointOffset = 0;
    for (const character of text) {
        offset += character.length;
        codePointOffset += 1;
        codePointOffsets[offset] = codePointOffset;
    }
    const ranges = new Map();
    const directivePositions = new Set();
    const visit = (node) => {
        if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length
        ) {
            // Between the argument-list position from the compiler and the first expression there is only leading
            // whitespace and comments; the token must fall entirely within this range.
            const { pos } = node.arguments;
            const argumentStart = node.arguments[0].getStart(source);
            for (const range of commentsAt(text, pos)) {
                if (
                    range.kind === ts.SyntaxKind.MultiLineCommentTrivia &&
                    range.pos >= pos &&
                    range.end <= argumentStart &&
                    viteIgnore.test(text.slice(range.pos, range.end))
                ) {
                    directivePositions.add(range.pos);
                }
            }
        }
        for (const position of [node.pos, node.end]) {
            for (const range of commentsAt(text, position)) {
                if (!jsxTextRanges.some(([start, end]) => range.pos >= start && range.pos < end)) {
                    ranges.set(`${range.pos}:${range.end}`, range);
                }
            }
        }
        for (const child of node.getChildren(source)) visit(child);
    };
    visit(source);
    return [...ranges.values()].map((range) => ({
        start: source.getLineAndCharacterOfPosition(range.pos).line + 1,
        end: source.getLineAndCharacterOfPosition(range.end - 1).line + 1,
        offset: range.pos,
        limit: range.end,
        offsetCodePoint: codePointOffsets[range.pos],
        limitCodePoint: codePointOffsets[range.end],
        text: text.slice(range.pos, range.end),
        ...(directivePositions.has(range.pos) ? { codeDirective: "vite-ignore" } : {}),
    }));
}

if (import.meta.main) {
    try {
        const paths = JSON.parse(readFileSync(0, "utf8"));
        if (!Array.isArray(paths)) throw new Error("Expected a list of paths");
        process.stdout.write(JSON.stringify(typeScriptRanges(process.cwd(), paths)));
    } catch (error) {
        console.error(error instanceof CompilerDiagnostics ? error.message : "Could not parse TypeScript sources.");
        process.exitCode = 1;
    }
}
