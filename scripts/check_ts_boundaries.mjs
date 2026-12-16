import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { isAbsolute, join, posix } from "node:path";

/**
 * Use the project's locked TypeScript parser to read real imports. Git provides the candidate file scope, including
 * tracked but uncommitted files, and any reference to locally ignored source fails. Value and type dependencies are
 * checked separately, eliminating misses caused by implicit re-exports.
 */
const root = new URL("../", import.meta.url);
const require = createRequire(new URL("packages/contracts/package.json", root));
const ts = require("typescript");
const sourceRoots = ["apps/web/src/", "apps/web/vendor/catalog/", "apps/desktop/src/", "packages/"];
const applications = new Set(["web", "desktop"]);
const desktopEntries = new Map([
    ["@veriq/web/desktop", "apps/web/src/desktop.ts"],
    ["@veriq/web/adapters", "apps/web/src/desktop-adapters.ts"],
    ["@veriq/web/control", "apps/web/src/transport/control.ts"],
]);
const pathFor = (file) => join(fileURLToPath(root), file);
async function candidates() {
    const files = new Set();
    const git = spawn("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
        cwd: root,
        stdio: ["ignore", "pipe", "inherit"],
    });
    const closed = once(git, "close");
    let pending = "";
    for await (const chunk of git.stdout.setEncoding("utf8")) {
        const paths = (pending + chunk).split("\0");
        pending = paths.pop();
        for (const file of paths) if (file) files.add(file);
    }
    const [code] = await closed;
    if (code !== 0 || pending) throw new Error("Incomplete Git candidate list");
    return files;
}
const tracked = await candidates();
const present = (file) => tracked.has(file) && existsSync(pathFor(file));
const failures = new Set();
const edges = new Map();
const sources = [...tracked].filter(
    (file) =>
        sourceRoots.some((prefix) => file.startsWith(prefix)) &&
        (file.startsWith("packages/") ? file.split("/")[2] === "src" : true) &&
        /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) &&
        present(file),
);

function imports(source) {
    const result = [];
    function add(node, typeOnly) {
        if (node && ts.isStringLiteralLike(node)) result.push({ name: node.text, typeOnly, position: node.getStart() });
    }
    function visit(node) {
        if (ts.isImportDeclaration(node)) {
            const clause = node.importClause;
            const named = clause?.namedBindings;
            const typed =
                !clause?.name &&
                named &&
                ts.isNamedImports(named) &&
                named.elements.length > 0 &&
                named.elements.every((item) => item.isTypeOnly);
            add(node.moduleSpecifier, Boolean(clause?.isTypeOnly || typed));
        } else if (ts.isExportDeclaration(node)) {
            const named = node.exportClause;
            const typed =
                named &&
                ts.isNamedExports(named) &&
                named.elements.length > 0 &&
                named.elements.every((item) => item.isTypeOnly);
            add(node.moduleSpecifier, Boolean(node.isTypeOnly || typed));
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
            add(node.argument.literal, true);
        } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            add(node.moduleReference.expression, node.isTypeOnly);
        } else if (
            ts.isCallExpression(node) &&
            (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
                (ts.isIdentifier(node.expression) && node.expression.text === "require"))
        ) {
            add(node.arguments[0], false);
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    return result;
}

/**
 * Resolve relative imports to real source or static assets, accounting for generated extensions and directory entries,
 * then confirm from the candidate file list that the target will ship with the commit.
 */
function relativeTarget(file, specifier) {
    if (!specifier.startsWith(".") || isAbsolute(specifier)) return undefined;
    const raw = posix.normalize(posix.join(posix.dirname(file), specifier.split("?", 1)[0]));
    const exact = pathFor(raw);
    if (existsSync(exact) && lstatSync(exact).isFile()) return raw;
    const suffixes = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];
    const base = raw.replace(/\.(m|c)?js$/u, "");
    const candidates = [...suffixes.map((ext) => base + ext), ...suffixes.map((ext) => posix.join(raw, "index" + ext))];
    return candidates.find((candidate) => existsSync(pathFor(candidate))) ?? raw;
}

function packageTarget(specifier) {
    const match = /^@veriq\/([^/]+)(\/.*)?$/u.exec(specifier);
    if (!match) return undefined;
    const key = match[1];
    const folder = applications.has(key) ? `apps/${key}` : `packages/${key}`;
    const manifest = new URL(`${folder}/package.json`, root);
    if (!existsSync(manifest)) return undefined;
    const exports = JSON.parse(readFileSync(manifest, "utf8")).exports ?? {};
    const entry = match[2] ? "." + match[2] : ".";
    const exported = Object.keys(exports).some(
        (pattern) => pattern === entry || (pattern.endsWith("*") && entry.startsWith(pattern.slice(0, -1))),
    );
    const target = exports[entry];
    const source =
        desktopEntries.get(specifier) ??
        (typeof target === "string" && target.startsWith("./src/") ? posix.join(folder, target) : undefined);
    return { folder, exported, source };
}

/**
 * Check source dependencies by the product and process that own the caller; applications use shared capabilities
 * through public package entries, and desktop shared protocols cannot read process-private implementations.
 */
function owner(file) {
    return file.split("/").slice(0, 2).join("/");
}

const catalog = "apps/web/vendor/catalog/";
const preview = "apps/web/src/app/component-preview/";
const tailAdmin = catalog + "tailadmin/";
const sharedConversation = "apps/web/src/features/agent/conversation/AssistantUiPresentation.tsx";
const desktopAgent = "apps/web/src/app/agent-forms/DesktopAgentWorkspaceView.tsx";

function boundary(file, target, specifier) {
    // The gallery is a consumer of both libraries, never an entry point for a product view.
    if (target.startsWith(preview) && !file.startsWith(preview) && file !== "apps/web/src/main.tsx")
        return "product code imports a preview example";
    if (target === desktopAgent && file !== "apps/web/src/desktop.ts")
        return "desktop Agent workspace must be reached through the desktop export";
    if (
        target === sharedConversation &&
        file !== "apps/web/src/features/agent/WebAgentWorkspaceView.tsx" &&
        !file.startsWith(preview)
    )
        return "existing Web Agent adapter is restricted to the conversation";
    if (target.startsWith(catalog)) {
        if (file.startsWith(catalog)) {
            if (file.startsWith(tailAdmin) !== target.startsWith(tailAdmin) && !target.startsWith(catalog + "assets/"))
                return "TailAdmin and assistant-ui implementations must stay independent";
        } else if (!file.startsWith(preview)) {
            if (target.startsWith(tailAdmin)) {
                if (!file.startsWith("apps/web/src/app/") || file.startsWith("apps/web/src/app/agent-forms/"))
                    return "TailAdmin additions belong to browser views";
            } else if (!target.startsWith(catalog + "assistant/") || file !== desktopAgent)
                return "assistant-ui additions belong to desktop Agent mode";
        }
    }
    if (file.startsWith(catalog) && !target.startsWith(catalog))
        return "third-party presentation code must not load application code";
    if (file.startsWith("packages/") && /^(apps|crates)(?:\/|$)/u.test(target))
        return "shared implementation imports an application";
    if (file.startsWith("apps/web/src/") && /^(apps\/(?!web\/)[^/]+|crates)(?:\/|$)/u.test(target))
        return "Web implementation imports another application";
    if (
        file.startsWith("apps/web/src/") &&
        !file.startsWith("apps/web/src/app/") &&
        file !== "apps/web/src/main.tsx" &&
        file !== "apps/web/src/desktop.ts" &&
        target.startsWith("apps/web/src/app/")
    )
        return "Web implementation imports application assembly";
    if (
        /^(apps|packages)\//u.test(file) &&
        /^(apps|packages)\//u.test(target) &&
        owner(file) !== owner(target) &&
        specifier.startsWith(".")
    )
        return "cross-package relative import bypasses package exports";
    if (/^apps\/web\/src\/(components|transport|i18n)\//u.test(file) && target.startsWith("apps/web/src/features/"))
        return "Web infrastructure depends on a feature";
    if (file.startsWith("apps/desktop/src/shared/") && /^apps\/desktop\/src\/(renderer|recording)\//u.test(target))
        return "desktop IPC contract depends on a process";
    if (file.startsWith("apps/desktop/src/renderer/") && target.startsWith("apps/desktop/src/recording/"))
        return "renderer imports the isolated recorder";
    if (file.startsWith("apps/desktop/src/recording/") && target.startsWith("apps/desktop/src/renderer/"))
        return "isolated recorder depends on the renderer";
    return undefined;
}

/**
 * Find file-level cycles through actual value imports and output the source paths that form each cycle; pure type
 * exports still pass boundary checks but do not enter the initialization dependency graph.
 */
function circularEdges(graph) {
    const result = [];
    const marked = new Set();
    const stack = [];
    const active = new Set();
    function walk(node) {
        if (marked.has(node)) return;
        marked.add(node);
        active.add(node);
        stack.push(node);
        for (const child of graph.get(node) ?? []) {
            if (active.has(child)) result.push([...stack.slice(stack.indexOf(child)), child]);
            else walk(child);
        }
        stack.pop();
        active.delete(node);
    }
    for (const node of graph.keys()) walk(node);
    return result;
}

for (const file of sources.sort()) {
    const source = ts.createSourceFile(file, readFileSync(pathFor(file), "utf8"), ts.ScriptTarget.Latest, true);
    for (const edge of imports(source)) {
        const location = source.getLineAndCharacterOfPosition(edge.position).line + 1;
        if (
            /^apps\/desktop\/src\/(renderer|shared)\//u.test(file) &&
            !edge.typeOnly &&
            (edge.name === "electron" || isBuiltin(edge.name))
        )
            failures.add(`${file}:${location} ${edge.name} — renderer or IPC contract loads a host module`);
        const local = relativeTarget(file, edge.name);
        const dependency = local ? undefined : packageTarget(edge.name);
        const target = local ?? dependency?.folder;
        const report = (reason) => failures.add(`${file}:${location} ${edge.name} — ${reason}`);
        if (/^@veriq\//u.test(edge.name) && !dependency) report("unknown workspace package");
        if (dependency && !dependency.exported) report("workspace package does not export this entry");
        if (dependency?.source && !present(dependency.source))
            report("workspace export points to a file outside the Git candidate");
        if (
            edge.name.startsWith("@assistant-ui/") &&
            (!file.startsWith(catalog) || file.startsWith(tailAdmin)) &&
            !file.startsWith(preview) &&
            file !== sharedConversation &&
            file !== desktopAgent &&
            !file.startsWith("apps/desktop/src/renderer/features/agent/")
        )
            report("assistant-ui runtime outside the Agent presentation");
        if (!target) continue;
        if (!edge.typeOnly) {
            const sourceTarget = local ?? dependency?.source;
            if (sourceTarget) {
                const imported = edges.get(file) ?? new Set();
                imported.add(sourceTarget);
                edges.set(file, imported);
            }
        }
        if (local && !present(local)) report("relative import does not resolve to a Git-visible file");
        const reason = boundary(file, target, edge.name);
        if (reason) report(reason);
    }
}
// Catch indirect imports through otherwise allowed browser assembly modules, including lazy ones.
const desktopReachable = new Set([...desktopEntries.values(), "apps/desktop/src/renderer/src.tsx"]);
for (const source of desktopReachable) {
    for (const target of edges.get(source) ?? []) {
        if (target.startsWith(tailAdmin) || target.startsWith(preview) || target.startsWith(catalog + "demo/")) {
            failures.add(`${source} → ${target} — browser-only component in the desktop export graph`);
            continue;
        }
        desktopReachable.add(target);
    }
}
for (const cycle of circularEdges(edges)) failures.add(`value import cycle: ${cycle.join(" → ")}`);
if (failures.size) {
    console.error([...failures].sort().join("\n"));
    process.exitCode = 1;
} else {
    console.log(`TypeScript dependency boundaries passed for ${sources.length} source files.`);
}
