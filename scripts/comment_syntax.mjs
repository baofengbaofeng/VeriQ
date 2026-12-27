/**
 * Provide trusted, original-source comment ranges to the audit and block formatter.
 * Tree-sitter runs local WebAssembly grammars without evaluating the inspected code.
 * All syntax, context and coordinate checks complete before callers receive any ranges.
 */
import fs from "node:fs";
import { nativeSpans } from "./comment_native.mjs";
import { commentSpans as mysqlSpans, MySQLCommentError } from "./comment_mysql.mjs";
import { commentSpans as powershellSpans, PowerShellError } from "./comment_powershell.mjs";

const grammars = {
    shell: { name: "tree-sitter-bash", version: "0.25.1", abi: 15 },
    css: { name: "tree-sitter-css", version: "0.25.0", abi: 15 },
    java: { name: "tree-sitter-java", version: "0.23.5", abi: 14 },
    html: { name: "tree-sitter-html", version: "0.23.2", abi: 14 },
};

/**
 * A parsing failure invalidates the complete report, including any previously valid prefix.
 */
export class CommentSyntaxError extends Error {
    name = "CommentSyntaxError";
}

/**
 * Restrict diagnostics to an escaped path, a fixed category and an optional physical line.
 * Third-party errors can include source text, configuration details or user credentials.
 */
function failure(path, category, line = 1) {
    let name = JSON.stringify(path).replace(
        /[\x7f-\uffff]/g,
        (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"),
    );
    if (name.length > 180) name = name.slice(0, 176) + '..."';
    return new CommentSyntaxError(name + ": " + category + "; line " + line);
}

const unavailable = "Parser dependency unavailable";
const mismatch = "Parser version mismatch";
const abiMismatch = "Parser ABI mismatch";

/**
 * Check distribution metadata before loading executable modules.
 * The core package only exports the runtime and WASM, so its manifest is resolved relative to its entry.
 */
function checkVersion(url, expected) {
    try {
        return JSON.parse(fs.readFileSync(url, "utf8")).version === expected ? null : mismatch;
    } catch {
        return unavailable;
    }
}

/**
 * WASM initialization is asynchronous. Complete it once during module evaluation so both synchronous
 * consumers can parse many files without repeated initialization or background work.
 * Retain only bounded failure categories until a tree-backed source actually needs the dependency.
 */
async function loadGrammars() {
    const loaded = new Map();
    let core;
    try {
        const metadata = new URL("package.json", import.meta.resolve("web-tree-sitter"));
        const error = checkVersion(metadata, "0.26.3");
        if (error) return { error };
        core = await import("web-tree-sitter");
        await core.Parser.init();
        if (core.MIN_COMPATIBLE_VERSION !== 13 || core.LANGUAGE_VERSION !== 15) return { error: abiMismatch };
    } catch {
        return { error: unavailable };
    }
    for (const [language, { name, version, abi }] of Object.entries(grammars)) {
        try {
            const manifest = new URL(import.meta.resolve(name + "/package.json"));
            const error = checkVersion(manifest, version);
            if (error) {
                if (language !== "html") return { error };
                loaded.set(language, { error });
                continue;
            }
            const grammar = await core.Language.load(new URL(name + ".wasm", manifest));
            loaded.set(language, grammar.abiVersion === abi ? { grammar } : { error: abiMismatch });
        } catch {
            loaded.set(language, { error: unavailable });
        }
    }
    return { Parser: core.Parser, loaded };
}

const runtime = await loadGrammars();

/**
 * Keep BOMs and CRLF exactly as stored so offsets continue to index the original bytes.
 */
function decode(source, path) {
    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
    } catch {
        throw failure(path, "Invalid UTF-8");
    }
}

/**
 * Accept sorted, disjoint byte spans only at code point boundaries.
 * Walk the decoded input once, retaining the physical line containing the last character
 * independently from the line on which the next character will begin.
 */
export function convertRanges(source, spans, path) {
    const text = decode(source, path);
    let byte = 0;
    let point = 0;
    let unit = 0;
    let line = 1;
    let lastLine = 1;
    function advance(limit) {
        while (byte < limit) {
            const code = text.codePointAt(unit);
            const character = String.fromCodePoint(code);
            unit += character.length;
            byte += Buffer.byteLength(character);
            point++;
            lastLine = line;
            if (character === "\r" && text[unit] === "\n") continue;
            if ("\r\n\v\f\x1c\x1d\x1e\x85\u2028\u2029".includes(character)) line++;
        }
        if (byte !== limit) throw failure(path, "Invalid comment span");
        return point;
    }
    return spans.map(([offsetByte, limitByte, raw]) => {
        if (
            !Number.isInteger(offsetByte) ||
            !Number.isInteger(limitByte) ||
            offsetByte < byte ||
            offsetByte >= limitByte ||
            limitByte > source.length ||
            !Buffer.isBuffer(raw) ||
            !source.subarray(offsetByte, limitByte).equals(raw)
        ) {
            throw failure(path, "Invalid comment span");
        }
        const offsetCodePoint = advance(offsetByte);
        const start = line;
        const limitCodePoint = advance(limitByte);
        return {
            offsetByte,
            limitByte,
            offsetCodePoint,
            limitCodePoint,
            start,
            end: lastLine,
            text: raw.toString("utf8"),
        };
    });
}

/**
 * Web bindings report UTF-16 offsets. Measure each gap and node once, checking the extracted text
 * against the original input even after a stylesheet has been reparsed with a masked query name.
 */
function byteSpans(text, comments, path) {
    let previous = 0;
    let byte = 0;
    return comments.map(({ startIndex, endIndex, text: body }) => {
        if (
            startIndex < previous ||
            endIndex > text.length ||
            body !== text.slice(startIndex, endIndex) ||
            !body.isWellFormed()
        ) {
            throw failure(path, "Invalid comment span");
        }
        const raw = Buffer.from(body);
        const start = byte + Buffer.byteLength(text.slice(previous, startIndex));
        byte = start + raw.length;
        previous = endIndex;
        return [start, byte, raw];
    });
}

/**
 * Traverse in source order and reject recovery nodes before trusting their contents.
 * A root error flag can also signal damage that is invisible in the child list.
 */
function* checkedNodes(root, path) {
    const pending = [root];
    while (pending.length) {
        const node = pending.pop();
        if (node.isMissing || node.isError) {
            throw failure(path, node.isMissing ? "Missing syntax node" : "Syntax ERROR", node.startPosition.row + 1);
        }
        yield node;
        const children = node.children;
        for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
    }
    if (root.hasError) throw failure(path, "Syntax error", root.startPosition.row + 1);
}

/**
 * Accept a contiguous Tailwind prelude only at the start of a stylesheet.
 * These single-line directives cannot contain comment delimiters or escapes.
 * Reparse variant selectors as ordinary rules and retain all original source offsets.
 */
function stylesheetInput(text) {
    const lines = text.split("\n");
    if (!/^@import "[\w.-]+" source\(none\);\r?$/.test(lines[0])) return text;
    lines[0] = lines[0].replace(" source(none)", " ".repeat(" source(none)".length));
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (/^@source "[\w./-]+";\r?$/.test(line)) {
            lines[i] = line.replace(/[^\r]/g, " ");
            continue;
        }
        const variant = /^(@custom-variant [\w-]+ \()(&:[:\w,. *()\[\]="-]+)\);(\r?)$/.exec(line);
        if (!variant) break;
        lines[i] = " ".repeat(variant[1].length) + variant[2] + "{}" + variant[3];
    }
    return lines.join("\n");
}

/**
 * The Bash grammar closes a test early after an absolute glob and splits a read-write redirect.
 * Normalize only the specific tokens implicated by these recovery nodes. The second parse must
 * validate the entire enclosing expression, redirect target and remaining file.
 */
function normalizeShell(node, text, normalized) {
    const parent = node.parent;
    if (
        node.isMissing &&
        node.type === "]]" &&
        parent?.type === "test_command" &&
        /^\[\[[ \t]+\$[a-zA-Z_]\w*[ \t]+=[ \t]+\/\*$/.test(parent.text) &&
        /^[ \t]+(?:&&|\|\|)[ \t]/.test(text.slice(node.startIndex))
    ) {
        normalized.fill("x", node.startIndex - 2, node.startIndex);
    } else if (
        node.isError &&
        node.text === ">" &&
        parent?.type === "file_redirect" &&
        /^\d+<$/.test(text.slice(parent.startIndex, node.startIndex)) &&
        parent.endIndex > node.endIndex
    ) {
        normalized[node.startIndex - 1] = ">";
    }
}

/**
 * A named container query can trigger an error at the name alone.
 * Mask only that ASCII identifier, preserving every original index during the second parse.
 */
function parseTree(parser, source, language) {
    // Preserve all offsets when qualifying named width comparisons. The pinned
    // grammar understands colon queries but predates range comparison syntax.
    const text = language === "css"
        ? stylesheetInput(source).replace(
              /^([ \t]*@container[ \t]+[\w-]+[ \t]+\(width[ \t]+)[<>]([ \t]+\d+(?:px|rem)\)[ \t]*\{[ \t]*)$/gm,
              "$1:$2",
          )
        : source;
    const tree = parser.parse(text);
    if (!tree.rootNode.hasError || (language !== "shell" && language !== "css")) return tree;
    const normalized = text.split("");
    try {
        const pending = [tree.rootNode];
        while (pending.length) {
            const node = pending.pop();
            if (language === "shell" && (node.isMissing || node.isError)) {
                normalizeShell(node, text, normalized);
            } else if (node.isError) {
                const parent = node.parent;
                if (
                    parent?.type === "at_rule" &&
                    /^@container[ \t]+$/.test(text.slice(parent.startIndex, node.startIndex)) &&
                    /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(node.text)
                ) {
                    normalized.fill(" ", node.startIndex, node.endIndex);
                }
            } else if (node.hasError) {
                for (const child of node.children) pending.push(child);
            }
        }
    } finally {
        tree.delete();
    }
    return parser.parse(normalized.join(""));
}

/**
 * An unquoted URL body can look like a comment. Only stylesheet and block children
 * outside every function argument list qualify, even for escaped function names.
 */
function checkCssContext(node, path) {
    let parent = node.parent;
    if (!["stylesheet", "block"].includes(parent?.type)) {
        throw failure(path, "Unsupported CSS comment context", node.startPosition.row + 1);
    }
    while (parent) {
        if (["call_expression", "arguments"].includes(parent.type)) {
            throw failure(path, "Unsupported CSS comment context", node.startPosition.row + 1);
        }
        parent = parent.parent;
    }
}

const templates = ["{{", "}}", "{%", "%}", "<%", "%>", "<?", "?>", "${", "<#", "[#"];
const elements = new Set(
    (
        "a abbr address area article aside audio b bdi bdo blockquote body br button canvas caption " +
        "cite code col colgroup data datalist dd del details dfn dialog div dl dt em fieldset " +
        "figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input " +
        "ins kbd label legend li link main map mark menu meta meter nav ol optgroup option output " +
        "p picture pre progress q rp rt ruby s samp script section select small source span strong " +
        "sub summary sup table tbody td th thead time title tr track u ul var video wbr"
    ).split(" "),
);
const tags = new Set(["start_tag", "end_tag", "self_closing_tag"]);
const htmlNodes = new Set([
    ...tags,
    "attribute",
    "attribute_name",
    "attribute_value",
    "comment",
    "doctype",
    "document",
    "element",
    "entity",
    "quoted_attribute_value",
    "raw_text",
    "script_element",
    "style_element",
    "tag_name",
    "text",
]);
const scriptAttributes = new Set([
    "src",
    "type",
    "async",
    "defer",
    "nomodule",
    "integrity",
    "crossorigin",
    "referrerpolicy",
]);
const scriptTypes = new Set(["", "module", "text/javascript", "application/javascript"]);
const scriptSrc = /^(?:\/|\.\/|\.\.\/)[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const htmlSpace = /^[ \t\r\n\f]*$/;

/**
 * Tree-sitter can recognize comment nodes in attribute values.
 * Check every apparent comment's direct context and delimiters before interpreting any tags.
 */
function checkHtmlComment(node, path) {
    const line = node.startPosition.row + 1;
    if (!["document", "element"].includes(node.parent?.type)) {
        throw failure(path, "Unsupported HTML comment context", line);
    }
    const raw = node.text;
    const body = raw.slice(4, -3);
    if (
        !raw.startsWith("<!--") ||
        !raw.endsWith("-->") ||
        raw.length < 7 ||
        body.startsWith(">") ||
        body.startsWith("->") ||
        body.endsWith("<!-") ||
        ["<!--", "-->", "--!>"].some((marker) => body.includes(marker))
    ) {
        throw failure(path, "Unsupported HTML comment delimiter", line);
    }
}

/**
 * Read the spelling of each attribute directly from its original source.
 * Decoding entities or trimming a quoted value could turn a disallowed script path into an allowed one.
 */
function htmlAttribute(node, text, path) {
    const line = node.startPosition.row + 1;
    const parts = node.children;
    const name = parts[0];
    const key = name.text.toLowerCase();
    if (
        name.type !== "attribute_name" ||
        !/^[a-z][a-z0-9-]*$/i.test(name.text) ||
        key.startsWith("on") ||
        ["srcdoc", "xmlns", "is", "style", "http-equiv"].includes(key)
    ) {
        throw failure(path, "Unsupported HTML attribute", line);
    }
    if (parts.length === 1) return [key, ""];
    const value = parts.at(-1);
    if (parts.length !== 3 || !/^[ \t\r\n\f]*=[ \t\r\n\f]*$/.test(text.slice(name.endIndex, value.startIndex))) {
        throw failure(path, "Unsupported HTML attribute boundary", line);
    }
    const raw = value.text;
    if (value.type === "quoted_attribute_value") return [key, raw.slice(1, -1)];
    if (value.type !== "attribute_value" || !/^[^ \t\r\n\f"'<>`=]+$/.test(raw)) {
        throw failure(path, "Unsupported HTML attribute boundary", line);
    }
    return [key, raw];
}

/**
 * A static SVG icon may contain geometry and gradients, with no embedded HTML or comments.
 * The enclosing element must provide the SVG context for every descendant path.
 */
function staticSvg(node, tag) {
    if (!["svg", "path", "rect", "g", "defs", "lineargradient", "stop"].includes(tag)) return false;
    let parent = node.parent;
    while (parent?.type === "element") {
        if (/^<svg/i.test(parent.firstNamedChild.text)) {
            return !/<(?!\/?(?:svg|path|rect|g|defs|lineargradient|stop)(?:[ \t\r\n\/>]))/i.test(parent.text);
        }
        parent = parent.parent;
    }
    return false;
}

/**
 * The grammar tolerates some extra whitespace in tags. Require HTML whitespace at actual
 * attribute boundaries and reject duplicate attributes on elements with embedded contexts.
 */
function htmlTag(node, text, path) {
    const line = node.startPosition.row + 1;
    const [opening, name, ...remaining] = node.children;
    const closing = remaining.pop();
    const tag = name.text.toLowerCase();
    if (name.type !== "tag_name" || !/^[a-z0-9]+$/i.test(name.text) || (!elements.has(tag) && !staticSvg(node, tag))) {
        throw failure(path, "Unsupported HTML element", line);
    }
    if (opening.endIndex !== name.startIndex) throw failure(path, "Unsupported HTML tag boundary", line);
    const attributes = new Map();
    let last = name.endIndex;
    for (const attribute of remaining) {
        const gap = text.slice(last, attribute.startIndex);
        if (attribute.type !== "attribute" || !gap || !htmlSpace.test(gap)) {
            throw failure(path, "Unsupported HTML tag boundary", line);
        }
        const [key, value] = htmlAttribute(attribute, text, path);
        if ((tag === "script" || tag === "iframe") && attributes.has(key)) {
            throw failure(path, "Duplicate " + tag + " attribute", line);
        }
        attributes.set(key, value);
        last = attribute.endIndex;
    }
    if (!htmlSpace.test(text.slice(last, closing.startIndex)))
        throw failure(path, "Unsupported HTML tag boundary", line);
    return { tag, attributes };
}

/**
 * Accept only external scripts with an empty body and explicitly closed tags.
 * Keep paths local to the documented asset roots and reject data bodies or type aliases.
 */
function checkScript(start, attributes, text, path) {
    const line = start.startPosition.row + 1;
    const parent = start.parent;
    const children = parent.namedChildren;
    if (parent.type !== "script_element" || children.map((node) => node.type).join() !== "start_tag,raw_text,end_tag") {
        throw failure(path, "Unsupported script boundary", line);
    }
    if (!htmlSpace.test(text.slice(start.endIndex, children.at(-1).startIndex))) {
        throw failure(path, "Unsupported inline script or data body", line);
    }
    for (const name of attributes.keys()) {
        if (!scriptAttributes.has(name)) throw failure(path, "Unsupported script attribute", line);
    }
    const src = attributes.get("src") ?? "";
    if (
        !scriptSrc.test(src) ||
        src
            .split("/")
            .slice(1)
            .some((component) => component === "." || component === "..")
    ) {
        throw failure(path, "Unsupported external script src spelling", line);
    }
    if (!scriptTypes.has(attributes.get("type") ?? "")) throw failure(path, "Unsupported script type", line);
}

/**
 * Unknown nodes might introduce an embedded language. Restrict the accepted tree
 * before counting any comments, including those outside the embedded context.
 */
function checkHtmlNode(node, text, path) {
    const line = node.startPosition.row + 1;
    if (node.isNamed && !htmlNodes.has(node.type)) throw failure(path, "Unsupported HTML syntax context", line);
    if (node.type === "doctype" && node.isNamed && !/^<!doctype[ \t\r\n\f]+html[ \t\r\n\f]*>$/i.test(node.text)) {
        throw failure(path, "Unsupported HTML doctype", line);
    }
    if (!tags.has(node.type)) return;
    const { tag, attributes } = htmlTag(node, text, path);
    if (node.type === "end_tag") return;
    if (tag === "title") {
        // Titles have special character-data rules and need explicit delimiters around text or entities.
        const children = node.parent.namedChildren;
        if (
            node.type !== "start_tag" ||
            children.at(-1)?.type !== "end_tag" ||
            children.slice(1, -1).some((child) => !["text", "entity"].includes(child.type))
        ) {
            throw failure(path, "Unsupported title RCDATA context", line);
        }
    } else if (tag === "iframe") {
        // The help index uses a sandboxed frame with no external source or fallback body.
        const children = node.parent.namedChildren;
        if (
            children.map((child) => child.type).join() !== "start_tag,end_tag" ||
            !htmlSpace.test(text.slice(node.endIndex, children.at(-1).startIndex)) ||
            [...attributes.keys()].some((key) => !["id", "title", "sandbox", "hidden"].includes(key)) ||
            attributes.get("sandbox") !== "allow-scripts"
        ) {
            throw failure(path, "Unsupported HTML element (iframe context)", line);
        }
    } else if (tag === "script") {
        checkScript(node, attributes, text, path);
    }
}

/**
 * Validate the full HTML tree before checking individual attributes, where a false
 * comment node could otherwise be mistaken for an ordinary quoted value.
 * Ignore a shell interpreter directive only at the start of the original source.
 */
function commentsFor(root, text, language, path) {
    const nodes = checkedNodes(root, path);
    if (language === "html") {
        const all = [...nodes];
        const comments = all.filter((node) => node.type === "comment");
        for (const node of comments) checkHtmlComment(node, path);
        for (const node of all) checkHtmlNode(node, text, path);
        return comments;
    }
    const kinds = language === "java" ? ["line_comment", "block_comment"] : ["comment"];
    const comments = [];
    for (const node of nodes) {
        if (!kinds.includes(node.type)) continue;
        if (language === "css") checkCssContext(node, path);
        if (language === "shell" && node.startIndex === 0 && node.text.startsWith("#!")) continue;
        comments.push(node);
    }
    return comments;
}

/**
 * Reject raw Java preprocessor escapes and bare carriage returns before constructing the parser.
 * Either can turn a real declaration into apparent comment text in the unprocessed grammar.
 * HTML template markers likewise require an unsupported preprocessing step.
 */
function treeSpans(text, language, path) {
    if (language === "java" && text.includes("\\u")) throw failure(path, "Unsupported Java Unicode escape");
    if (language === "java" && /\r(?!\n)/.test(text)) throw failure(path, "Unsupported Java bare carriage return");
    if (language === "html" && templates.some((marker) => text.includes(marker))) {
        throw failure(path, "Unsupported HTML template marker");
    }
    if (runtime.error) throw failure(path, runtime.error);
    const { grammar, error } = runtime.loaded.get(language);
    if (error) throw failure(path, error);
    let parser;
    let tree;
    try {
        parser = new runtime.Parser();
        parser.setLanguage(grammar);
        tree = parseTree(parser, text, language);
        return byteSpans(text, commentsFor(tree.rootNode, text, language, path), path);
    } catch (cause) {
        if (cause instanceof CommentSyntaxError) throw cause;
        throw failure(path, "Syntax error");
    } finally {
        tree?.delete();
        parser?.delete();
    }
}

/**
 * Return original byte and code point ranges with inclusive physical line numbers.
 * Every scanner reports the same bounded error contract when it cannot qualify a file.
 */
export function commentRanges(source, language, path) {
    if (["rust", "dockerfile", "dockerignore"].includes(language)) {
        try {
            return convertRanges(source, nativeSpans(source, language), path);
        } catch {
            throw failure(path, "Invalid native source or unavailable grammar");
        }
    }
    if (language === "html" && path === "apps/desktop/src-tauri/src/auth/callback.html") {
        // The callback inserts independently compiled assets into these two
        // exact slots. Leave every other tag and byte subject to normal checks.
        let text = decode(source, path);
        for (const slot of ["<script>{script}</script>", "<style>{style}</style>"]) {
            if (text.split(slot).length !== 2) throw failure(path, "Invalid callback template");
            text = text.replace(slot, " ".repeat(slot.length));
        }
        return convertRanges(source, treeSpans(text, language, path), path);
    }
    if (language === "sql" || language === "powershell") {
        const scan = language === "sql" ? mysqlSpans : powershellSpans;
        try {
            return convertRanges(source, scan(source), path);
        } catch (error) {
            if (error instanceof MySQLCommentError || error instanceof PowerShellError) {
                throw failure(path, error.message, error.line);
            }
            throw error;
        }
    }
    if (!Object.hasOwn(grammars, language)) throw failure(path, "Unsupported source language");
    return convertRanges(source, treeSpans(decode(source, path), language, path), path);
}
