/**
 * Comment auditing reuses the TypeScript parser to locate real comments and tool tokens before the first argument,
 * then outputs raw positions, text, and confirmed syntax roles.
 *
 * The Python auditor performs unified language, first-line length, and coverage decisions.
 * Generated-file exclusions are controlled by an explicit list instead of guessing file purpose here.
 * The same comment may belong to multiple nodes, so it is deduplicated by start and end offsets before counting.
 */
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Auditing loads the compiler frozen into the repository by default, while developer tools may explicitly name an
 * existing compiler path, avoiding a second dependency copy or installation just for static scanning.
 */
const compilerPath = process.env.VERIQ_TYPESCRIPT_PATH;
const { default: ts } = await import(
    compilerPath
        ? pathToFileURL(compilerPath).href
        : new URL("../packages/compiler/node_modules/typescript/lib/typescript.js", import.meta.url).href
);
const paths = JSON.parse(readFileSync(0, "utf8"));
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
const sources = [];
let invalid = false;
let diagnosticCount = 0;
/**
 * Parse every file before extracting comments, and keep diagnostics to bounded path positions and codes; a recovered
 * syntax tree must not be treated as a verified source statistics result.
 */
const reject = (path, source, position, code) => {
    invalid = true;
    if (diagnosticCount++ >= 20) return;
    const location = source.getLineAndCharacterOfPosition(position);
    const safePath = JSON.stringify([...path].slice(0, 200).join(""));
    process.stderr.write(`${safePath}:${location.line + 1}:${location.character + 1}: TS${code}\n`);
};
for (const path of paths) {
    const kind = scriptKinds.get(extname(path));
    if (kind === undefined) {
        invalid = true;
        if (diagnosticCount++ < 20) {
            process.stderr.write(`Unsupported source language: ${JSON.stringify([...path].slice(0, 200).join(""))}\n`);
        }
        continue;
    }
    const text = readFileSync(path, "utf8");
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
    for (const diagnostic of source.parseDiagnostics) {
        reject(path, source, diagnostic.start ?? 0, diagnostic.code);
    }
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
    sources.push({ path, text, source, jsxTextRanges });
}
if (invalid) process.exit(1);
const commentsAt = (text, position) => [
    ...(ts.getLeadingCommentRanges(text, position) ?? []),
    ...(ts.getTrailingCommentRanges(text, position) ?? []),
];
const viteIgnore = /^\/\*\s*@vite-ignore\s*\*\/$/u;
const output = Object.create(null);
for (const { path, text, source, jsxTextRanges } of sources) {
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
    output[path] = [...ranges.values()].map((range) => ({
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
process.stdout.write(JSON.stringify(output));
