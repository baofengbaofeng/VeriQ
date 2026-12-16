import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { isAbsolute, posix } from "node:path";

/**
 * Use the project's locked TypeScript parser to read real imports. Git provides the candidate file scope, including
 * tracked but uncommitted files, and any reference to locally ignored source fails. Value and type dependencies are
 * checked separately, eliminating misses caused by implicit re-exports.
 */
const root = new URL("../", import.meta.url);
const require = createRequire(new URL("packages/contracts/package.json", root));
const ts = require("typescript");
// Apply the domain rules below to logical names, and resolve physical entry
// points under apps/ without weakening cross-application import checks.
const location = (path) => /^(web|desktop)\//u.test(path) ? "apps/"+path : path;
const domain = (path) => path.replace(/^apps\/(?=(web|desktop)\/)/u, "");
const sourceRoots = ["web/src/", "web/vendor/catalog/", "desktop/src/", "runtime/src/", "packages/"];
const workspaceRoots = ["web", "desktop", "runtime", "packages"];
const tracked = new Set(
    execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd: root })
        .toString("utf8")
        .split("\0")
        .filter((file) => file && existsSync(new URL(file, root)))
        .map(domain),
);
const failures = new Set();
const edges = new Map();
const sources = [...tracked].filter(
    (file) =>
        sourceRoots.some((prefix) => file.startsWith(prefix)) &&
        (file.startsWith("packages/") ? file.split("/")[2] === "src" : true) &&
        /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file),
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
    const raw = domain(posix.normalize(posix.join(posix.dirname(location(file)), specifier.split("?", 1)[0])));
    const exact = new URL(location(raw), root);
    if (existsSync(exact) && lstatSync(exact).isFile()) return raw;
    const suffixes = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs"];
    const base = raw.replace(/\.(m|c)?js$/u, "");
    const candidates = [...suffixes.map((ext) => base + ext), ...suffixes.map((ext) => posix.join(raw, "index" + ext))];
    return candidates.find((candidate) => existsSync(new URL(location(candidate), root))) ?? raw;
}

function packageTarget(specifier) {
    const match = /^@veriq\/([^/]+)(\/.*)?$/u.exec(specifier);
    if (!match) return undefined;
    const key = match[1];
    const folder = workspaceRoots.includes(key) ? key : `packages/${key}`;
    const manifest = new URL(location(`${folder}/package.json`), root);
    if (!existsSync(manifest)) return undefined;
    const exports = JSON.parse(readFileSync(manifest, "utf8")).exports ?? {};
    const entry = match[2] ? "." + match[2] : ".";
    const exported = Object.keys(exports).some(
        (pattern) => pattern === entry || (pattern.endsWith("*") && entry.startsWith(pattern.slice(0, -1))),
    );
    const target = exports[entry];
    const source = typeof target === "string" && target.startsWith("./src/") ? posix.join(folder, target) : undefined;
    return { folder, exported, source };
}

/**
 * Check source dependencies by the product and process that own the caller; applications use shared capabilities
 * through public package entries, and desktop shared protocols cannot read process-private implementations.
 */
function owner(file) {
    return file
        .split("/")
        .slice(0, file.startsWith("packages/") ? 2 : 1)
        .join("/");
}

const catalog = "web/vendor/catalog/";
const preview = "web/src/app/component-preview/";
const tailAdmin = catalog + "tailadmin/";
const sharedConversation = "web/src/features/agent/conversation/AssistantUiPresentation.tsx";
const desktopAgent = "web/src/app/agent-forms/DesktopAgentWorkspaceView.tsx";

function boundary(file, target, specifier, typeOnly) {
    // The gallery is a consumer of both libraries, never an entry point for a product view.
    if (target.startsWith(preview) && !file.startsWith(preview) && file !== "web/src/main.tsx")
        return "product code imports a preview example";
    if (target === desktopAgent && file !== "web/src/desktop.ts")
        return "desktop Agent workspace must be reached through the desktop export";
    if (
        target === sharedConversation &&
        file !== "web/src/features/agent/WebAgentWorkspaceView.tsx" &&
        !file.startsWith(preview)
    )
        return "existing Web Agent adapter is restricted to the conversation";
    if (target.startsWith(catalog)) {
        if (file.startsWith(catalog)) {
            if (file.startsWith(tailAdmin) !== target.startsWith(tailAdmin) && !target.startsWith(catalog + "assets/"))
                return "TailAdmin and assistant-ui implementations must stay independent";
        } else if (!file.startsWith(preview)) {
            if (target.startsWith(tailAdmin)) {
                if (!file.startsWith("web/src/app/") || file.startsWith("web/src/app/agent-forms/"))
                    return "TailAdmin additions belong to browser views";
            } else if (!target.startsWith(catalog + "assistant/") || file !== desktopAgent)
                return "assistant-ui additions belong to desktop Agent mode";
        }
    }
    if (file.startsWith(catalog) && !target.startsWith(catalog))
        return "third-party presentation code must not load application code";
    if (file.startsWith("packages/") && /^(desktop|runtime|web|srv)(?:\/|$)/u.test(target))
        return "shared implementation imports an application";
    if (file.startsWith("runtime/src/") && /^(desktop|web|srv)(?:\/|$)/u.test(target))
        return "Runtime implementation imports another application";
    if (file.startsWith("web/src/") && /^(desktop|runtime|srv)(?:\/|$)/u.test(target))
        return "Web implementation imports another application";
    if (
        file.startsWith("web/src/") &&
        !file.startsWith("web/src/app/") &&
        file !== "web/src/main.tsx" &&
        file !== "web/src/desktop.ts" &&
        target.startsWith("web/src/app/")
    )
        return "Web implementation imports application assembly";
    if (
        /^(web|desktop|runtime|packages)\//u.test(file) &&
        /^(web|desktop|runtime|packages)\//u.test(target) &&
        owner(file) !== owner(target) &&
        specifier.startsWith(".")
    )
        return "cross-package relative import bypasses package exports";
    if (/^web\/src\/(components|transport|i18n)\//u.test(file) && target.startsWith("web/src/features/"))
        return "Web infrastructure depends on a feature";
    if (file.startsWith("desktop/src/shared/") && /^desktop\/src\/(main|renderer|preload|agent)\//u.test(target))
        return "desktop IPC contract depends on a process";
    if (/^desktop\/src\/(renderer|preload)\//u.test(file) && /^desktop\/src\/(main|installation|agent)\//u.test(target))
        return "Electron bridge is bypassed";
    if (file.startsWith("desktop/src/renderer/") && target.startsWith("desktop/src/preload/"))
        return "renderer imports preload implementation";
    if (file.startsWith("desktop/src/renderer/") && target === "runtime" && !typeOnly)
        return "renderer imports runtime code outside the preload bridge";
    if (
        file.startsWith("desktop/src/shared/") &&
        target === "runtime" &&
        !typeOnly &&
        specifier !== "@veriq/runtime/local-retention"
    )
        return "desktop IPC contract loads Runtime code";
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
    const source = ts.createSourceFile(file, readFileSync(new URL(location(file), root), "utf8"), ts.ScriptTarget.Latest, true);
    for (const edge of imports(source)) {
        const location = source.getLineAndCharacterOfPosition(edge.position).line + 1;
        if (
            /^desktop\/src\/(renderer|shared)\//u.test(file) &&
            !edge.typeOnly &&
            (edge.name === "electron" || isBuiltin(edge.name))
        )
            failures.add(`${file}:${location} ${edge.name} — renderer or IPC contract loads a host module`);
        const local = relativeTarget(file, edge.name);
        const dependency = local ? undefined : packageTarget(edge.name);
        const target = local ?? dependency?.folder;
        const report = (reason) => failures.add(`${file}:${location} ${edge.name} — ${reason}`);
        if (dependency && !dependency.exported) report("workspace package does not export this entry");
        if (dependency?.source && !tracked.has(dependency.source))
            report("workspace export points to a file outside the Git candidate");
        if (
            edge.name.startsWith("@assistant-ui/") &&
            (!file.startsWith(catalog) || file.startsWith(tailAdmin)) &&
            !file.startsWith(preview) &&
            file !== sharedConversation &&
            file !== desktopAgent &&
            !file.startsWith("desktop/src/renderer/features/agent/")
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
        // The frozen engine used by the compilation entry is assembled by release tooling; the standalone artifact
        // graph verifies that directory and file ownership, and the candidate source phase keeps this deferred path.
        const stagedCompiler =
            file === "runtime/src/execution/compile-entry.mjs" && edge.name === "./engine/compiler/src/index.ts";
        if (local && !tracked.has(local) && !stagedCompiler)
            report("relative import does not resolve to a Git-visible file");
        const reason = boundary(file, target, edge.name, edge.typeOnly);
        if (reason) report(reason);
    }
}
// Catch indirect imports through otherwise allowed browser assembly modules, including lazy ones.
const desktopReachable = new Set(["web/src/desktop.ts", "desktop/src/renderer/src.tsx"]);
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
