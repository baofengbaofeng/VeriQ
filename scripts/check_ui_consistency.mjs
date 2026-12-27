import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

// Use the Web workspace's pinned parser. A renderer never imports this repository check.
const root = new URL("../", import.meta.url);
const ts = createRequire(new URL("apps/web/package.json", root))("typescript");
const reserved = new Set(["vq-state", "vq-data-table", "vq-sheet", "vq-select-trigger", "vq-btn", "vq-button"]);

export function checkSurface(file, text) {
    const issues = [];
    function add(position, rule, review = false) {
        const line = text.slice(0, position).split("\n").length;
        issues.push({ file, line, rule, review });
    }
    if (file.endsWith(".css")) {
        const css = text.replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, " "));
        for (const match of css.matchAll(
            new RegExp(
                "(?<![\\w-])(font-size\\s*:\\s*[\\d.]+px|transition\\s*:\\s*all\\b" +
                    "|--vq-(?:control-height|control-inline-padding|text-size)\\s*:)",
                "gi",
            ),
        )) {
            const name = match[0].toLowerCase();
            if (name.startsWith("transition")) add(match.index, "all-transition");
            else add(match.index, name.startsWith("--") ? "token-override" : "local-type-size", true);
        }
        return issues;
    }
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    function visit(node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const tag = node.tagName.getText(source);
            const attrs = new Map(
                node.attributes.properties
                    .filter(ts.isJsxAttribute)
                    .map((a) => [a.name.getText(source), a.initializer]),
            );
            const pos = node.getStart(source);
            if (tag === "table" || tag === "select") add(pos, "native-" + tag, true);
            if (tag === "dialog") add(pos, "native-dialog");
            if (/^[a-z]+$/.test(tag) && tag !== "iframe" && attrs.has("title")) add(pos, "native-tooltip");
            if (
                ["div", "span"].includes(tag) &&
                attrs.has("onClick") &&
                !attrs.has("onKeyDown") &&
                !attrs.has("onKeyUp")
            )
                add(pos, "clickable-container", true);
            if (tag === "button" && !attrs.has("hidden") && !attrs.has("role") && !attrs.has("className"))
                add(pos, "native-action", true);
            const attr = attrs.get("className");
            const cls = attr && ts.isJsxExpression(attr) ? attr.expression : attr;
            if (
                cls &&
                ts.isStringLiteralLike(cls) &&
                ["span", "div", "button"].includes(tag) &&
                cls.text.split(/\s+/).some((token) => reserved.has(token))
            )
                add(pos, "shared-class");
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    return issues;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const issues = [];
    let count = 0;
    for (const base of ["apps/web/src/app", "apps/web/src/features", "apps/desktop/src/renderer"]) {
        const folder = new URL(base + "/", root);
        for (const name of readdirSync(folder, { recursive: true }).sort()) {
            if (!/\.(tsx|css)$/.test(name) || /^component-preview[\\/]/.test(name)) continue;
            issues.push(...checkSurface(join(base, name), readFileSync(new URL(name, folder), "utf8")));
            count++;
        }
    }
    const blockers = issues.filter((i) => !i.review);
    const verbose = process.argv.includes("--review");
    for (const i of verbose ? issues : blockers)
        console.log(i.file + ":" + i.line, i.review ? "review" : "error", i.rule);
    console.log(
        count,
        "files,",
        blockers.length,
        "errors,",
        issues.length - blockers.length,
        "manual checks (--review)",
    );
    if (blockers.length || !count) process.exitCode = 1;
}
