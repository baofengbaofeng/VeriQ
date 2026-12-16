// Single-use, bounded compiler worker. Source is never evaluated by the compiler.
import ts from "typescript";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const input = readFileSync(0, "utf8");
const source = ts.createSourceFile("case.ts", input, ts.ScriptTarget.Latest, true);
const entry = source.statements[0];
const reject = (message) => {
    process.stdout.write(JSON.stringify({ diagnostics: [message] }));
    process.exit(0);
};
if (
    source.statements.length !== 1 ||
    !entry ||
    !ts.isFunctionDeclaration(entry) ||
    !entry.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ||
    !entry.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
    !entry.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
)
    reject("Expected one default exported async function");
const denied = new Set([
    "eval",
    "Function",
    "require",
    "process",
    "module",
    "global",
    "globalThis",
    "__dirname",
    "__filename",
    "constructor",
    "__proto__",
    "browser",
    "browserType",
    "launch",
    "connectOverCDP",
    "addInitScript",
    "exposeFunction",
]);
const assertions = [],
    steps = [];
function visit(node) {
    if (
        node.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isImportTypeNode(node) ||
        ts.isImportEqualsDeclaration(node) ||
        (ts.isIdentifier(node) && denied.has(node.text))
    )
        reject("Host or module access denied at " + node.getStart(source));
    if (ts.isCallExpression(node)) {
        const call = node.expression.getText(source);
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        if (call === "expect") assertions.push(line);
        if (call.startsWith("page.")) steps.push(line);
    }
    ts.forEachChild(node, visit);
}
visit(source);
if (/@ts-(ignore|nocheck|expect-error)|<reference\s/i.test(input)) reject("Compiler directives are not allowed");
const file = fileURLToPath(new URL("../../runner-sdk/control-input.ts", import.meta.url));
const src =
    "type Test=(ctx:{page:import('@playwright/test').Page,data:Record<string,any>,expect:typeof import('@playwright/test').expect})=>Promise<void>;\nconst run:Test=" +
    input.slice(entry.modifiers.at(-1).getStart(source)) +
    "\nexport default run;";
const options = {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    types: [],
    skipLibCheck: true,
    noEmitOnError: true,
};
const host = ts.createCompilerHost(options);
// TypeScript normalizes separators, while fileURLToPath uses native paths.
// Match only this virtual entry using the compiler host's case policy.
const canonical = (path) => host.getCanonicalFileName(path.replaceAll("\\", "/"));
const key = canonical(file);
const original = host.readFile;
const exists = host.fileExists;
host.readFile = (name) => (canonical(name) === key ? src : original(name));
host.fileExists = (name) => canonical(name) === key || exists(name);
const program = ts.createProgram([file], options, host);
const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .slice(0, 12)
    .map((d) => ({
        code: d.code,
        line: d.file && d.file.getLineAndCharacterOfPosition(d.start ?? 0).line,
        message: ts.flattenDiagnosticMessageText(d.messageText, " ").slice(0, 512),
    }));
let script;
if (!diagnostics.length)
    program.emit(undefined, (_, text) => {
        script = text;
    });
process.stdout.write(
    JSON.stringify({
        script,
        diagnostics,
        inventory: { compiler: ts.version, node: process.versions.node, steps, assertions },
    }),
);
