import { createRequire } from "node:module";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const root = new URL("../../../../", import.meta.url);
const ts = createRequire(new URL("apps/web/package.json", root))("typescript");
const controls = new Set([
    "FormDialog",
    "ActionDialog",
    "ConfirmDialog",
    "DialogSurface",
    "Sheet",
    "Dialog",
    "Dialog.Content",
    "dialog",
    "PreviewButton",
    "LibraryPreview",
    "AttachmentPreview",
]);

// Static candidates only. Include nested conditions, even when the containing page has no dialog.
function branches(source, node) {
    const lines = [];
    for (let child = node; child.parent; child = child.parent) {
        const parent = child.parent;
        if (
            (ts.isConditionalExpression(parent) && parent.condition !== child) ||
            (ts.isIfStatement(parent) && parent.expression !== child) ||
            ts.isCaseClause(parent) ||
            ts.isDefaultClause(parent) ||
            (ts.isBinaryExpression(parent) &&
                child === parent.right &&
                [
                    ts.SyntaxKind.AmpersandAmpersandToken,
                    ts.SyntaxKind.BarBarToken,
                    ts.SyntaxKind.QuestionQuestionToken,
                ].includes(parent.operatorToken.kind))
        ) {
            lines.push(source.getLineAndCharacterOfPosition(parent.getStart(source)).line + 1);
        }
    }
    return lines.reverse();
}

const formTag =
    /^(?:input|select|textarea|option|fieldset)$|(?:Field|Fields|Input|Select|SelectItem|Combobox|Picker|Checkbox|Radio|Switch|VersionSelection|JsonValueControl)$/;

// Count each JSX invocation independently, including shared implementations. A visited route
// or another instance of the same component is not evidence for a specific call site.
export function findSurfaces(file, text, mode = "dialogs") {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const imported = new Map();
    for (const item of source.statements) {
        if (!ts.isImportDeclaration(item)) continue;
        const bindings = item.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) continue;
        for (const binding of bindings.elements) {
            imported.set(binding.name.text, binding.propertyName?.text ?? binding.name.text);
        }
    }
    const sites = [];
    function visit(node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const name = node.tagName.getText(source);
            const tag = imported.get(name) ?? name;
            const role = node.attributes.properties.find(
                (a) => ts.isJsxAttribute(a) && a.name.getText(source) === "role",
            );
            const inline = role?.initializer && /^["'](alert)?dialog["']$/.test(role.initializer.getText(source));
            if (mode === "forms") {
                const combobox = role?.initializer && /^["']combobox["']$/.test(role.initializer.getText(source));
                if (formTag.test(tag) || combobox) {
                    const at = source.getLineAndCharacterOfPosition(node.getStart(source));
                    sites.push({
                        site: file + ":" + (at.line + 1) + ":" + (at.character + 1),
                        tag: combobox ? "combobox" : tag,
                        branches: branches(source, node),
                    });
                }
                ts.forEachChild(node, visit);
                return;
            }
            // The Office viewer also has a local spreadsheet tab named Sheet.
            if (inline || (controls.has(tag) && (tag !== "Sheet" || imported.has(name)))) {
                const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
                sites.push({ site: file + ":" + line, tag: inline ? "dialog" : tag });
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    return sites;
}

export function inventory(mode = "dialogs") {
    const sites = [];
    for (const dir of ["apps/web/src", "apps/desktop/src/renderer", "packages/ui/src"]) {
        for (const name of readdirSync(new URL(dir, root), { recursive: true }).sort()) {
            if (!name.endsWith(".tsx")) continue;
            const file = dir + "/" + name;
            sites.push(...findSurfaces(file, readFileSync(new URL(file, root), "utf8"), mode));
        }
    }
    return sites;
}

export function coverage(sites, rows) {
    // Vite Fast Refresh adds a preamble in development. Only normalize when the
    // shared content AND its portal have the same offset as a verified dev build.
    const surface = "packages/ui/src/dialog-surface.tsx:";
    const anchor = sites.find(({ site, tag }) => tag === "Dialog.Content" && site.startsWith(surface));
    const line = Number(anchor?.site.slice(surface.length));
    const seen = new Set();
    for (const row of rows) {
        if (row.state !== "measured") continue;
        const origins = row.result?.origins ?? [];
        const injected = origins.includes(surface + (line + 19)) && origins.includes(surface + (line - 2 + 19));
        for (const location of origins) {
            seen.add(injected ? location.replace(/:(\d+)$/, (_, n) => ":" + (Number(n) - 19)) : location);
        }
    }
    const missing = sites.filter(({ site }) => !seen.has(site));
    const lines = [
        "# 弹窗和推窗入口核对",
        "",
        `共 ${sites.length} 处 JSX 调用，其中 ${missing.length} 处未观测。共用组件和调用方分别计数。`,
        "已观测只表示界面出现过。不同角色、数据、主题和交互结果仍需分别核实。",
        "",
        "| 源码位置 | 组件 | 浏览器记录 |",
        "| --- | --- | --- |",
        ...sites.map(
            ({ site, tag }) => "| " + site + " | " + tag + " | " + (seen.has(site) ? "已观测" : "未观测") + " |",
        ),
    ];
    return { missing, markdown: lines.join("\n") + "\n" };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    if (process.argv[2] === "--forms") {
        const sites = inventory("forms");
        if (!sites.length) throw Error("Empty form inventory");
        const conditional = sites.filter((item) => item.branches.length);
        const folder = new URL("apps/web/test-results/polish/", root);
        mkdirSync(folder, { recursive: true });
        const summary = `共 ${sites.length} 处表单控件调用，其中 ${conditional.length} 处位于显式条件分支内。`;
        const report = [
            "# 动态表单走查清单",
            "",
            summary,
            "",
            "按源码位置列出待核对的控件。条件行从外到内排列。先触发条件，再分别核对展开、编辑、取消或提交后的状态并关联用例。",
            "",
            "此表不计通过率。静态扫描无法枚举接口返回的选项、权限组合、数据量或组件内部生成的所有状态。行号会随源码变化。",
            "",
            "| 代码位置 | 控件 | 条件行 | 操作和验收证据 |",
            "| --- | --- | --- | --- |",
            ...[...conditional, ...sites.filter((item) => !item.branches.length)].map(
                ({ site, tag, branches }) => `| ${site} | ${tag} | ${branches.join(" → ")} | 待核对 |`,
            ),
        ];
        writeFileSync(new URL("form-inventory.md", folder), report.join("\n") + "\n");
        console.log(summary);
        process.exit(0);
    }
    const rows = process.argv.slice(2).flatMap((file) => JSON.parse(readFileSync(file, "utf8")).rows);
    const result = coverage(inventory(), rows);
    process.stdout.write(result.markdown);
    if (result.missing.length) process.exitCode = 1;
}
