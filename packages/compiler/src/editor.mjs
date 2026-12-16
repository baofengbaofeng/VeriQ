// The distribution ships TypeScript workspace sources and no development loader.
// Resolve relative .js imports only in the compiler and contract source trees.
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { readFileSync } from "node:fs";
const roots = [new URL("./", import.meta.url).href, new URL("./", import.meta.resolve("@veriq/contracts")).href];
const owned = (url) => roots.some((root) => url?.startsWith(root));
registerHooks({
    resolve(specifier, context, next) {
        if (owned(context.parentURL) && specifier.startsWith(".") && specifier.endsWith(".js")) {
            const url = new URL(specifier.slice(0, -3) + ".ts", context.parentURL).href;
            if (owned(url)) return { url, shortCircuit: true };
        }
        return next(specifier, context);
    },
    load(url, context, next) {
        if (owned(url) && url.endsWith(".ts"))
            return {
                shortCircuit: true,
                format: "module",
                source: stripTypeScriptTypes(readFileSync(new URL(url), "utf8")),
            };
        return next(url, context);
    },
});
const { analyze } = await import("./validate.ts");
const { safeDiagnostics } = await import("./diagnostics.ts");
const { registration, projectConnectedSource, COMPILER_VERSION } = await import("./compile.ts");
const { canonicalBytes } = await import("@veriq/contracts");
const { default: ts } = await import("typescript");
const snapshot = JSON.parse(readFileSync(0, "utf8"));
const diagnosticLimit = 12;
const { issues, cases } = analyze(snapshot, diagnosticLimit);
const fail = (diagnostics) => {
    process.stdout.write(JSON.stringify({ diagnostics: safeDiagnostics(diagnostics.slice(0, diagnosticLimit)) }));
    process.exit(0);
};
if (issues.length) fail(issues);
// Only compiler-generated static imports and JSON data enter the program.
// Emit declaration-checked JS for the connected runner's two-argument ABI.
const text = new TextDecoder();
const files = new Map();
const connected = projectConnectedSource(snapshot);
files.set(
    "/source/context.ts",
    "export const source = JSON.parse(" + JSON.stringify(text.decode(canonicalBytes(connected))) + ");\n",
);
files.set(
    "/runner.d.ts",
    'declare module "@veriq/runner-sdk" {export function registerCase(plan:object,source:object):void;}',
);
for (const entry of cases) files.set("/cases/" + entry.caseVersionId + ".ts", text.decode(registration(entry)));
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
const original = host.readFile;
host.readFile = (name) => files.get(name) ?? original(name);
const exists = host.fileExists;
host.fileExists = (name) => files.has(name) || exists(name);
const directory = host.directoryExists;
host.directoryExists = (name) => name === "/source" || name === "/cases" || directory(name);
const program = ts.createProgram([...files.keys()], options, host);
const errors = ts.getPreEmitDiagnostics(program);
if (errors.length) fail(errors.map((error) => ({ code: "TS_" + error.code, path: "" })));
const emitted = {};
const result = program.emit(undefined, (name, value) => {
    emitted[name.slice(1)] = value;
});
if (result.emitSkipped || !emitted["source/context.js"]) fail([{ code: "EMIT_FAILED", path: "" }]);
const bundle = {
    schemaVersion: "1.0",
    sourceHash: snapshot.sourceHash,
    engineVersion: snapshot.engineVersion,
    compilerVersion: COMPILER_VERSION,
    typescript: ts.version,
    node: process.versions.node,
    files: emitted,
    cases,
};
process.stdout.write(JSON.stringify({ diagnostics: [], bundle: text.decode(canonicalBytes(bundle)) }));
