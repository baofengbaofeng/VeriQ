import { requirePresent } from "@veriq/contracts/required";
import { opendir, lstat, realpath } from "node:fs/promises";
import { dirname, join, relative as relativePath, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { canonicalBytes } from "@veriq/contracts";
import { type DependencyFiles, writeDependencySource } from "./runtime-dependency-files.ts";
import { decode, fail, limits, relative, sha, freeze } from "./runtime-payload-tree.ts";
import type { Ref, SourceBindingV1 } from "./runtime-payload-inputs.ts";

/**
 * The generated-package record explicitly separates original Git source, the original manifest,
 * and the output manifest, and every JS and declaration file comes from this run's real TypeScript
 * emit. Consumers may treat output files only as generated material and must not write them back
 * into SourceBinding to impersonate pre-existing source.
 */
export type GeneratedWorkspacePackage = Readonly<{
    name: string;
    version: string;
    sourceRoot: string;
    generatedRoot: string;
    originalManifest: Ref;
    generatedManifest: Ref;
    originalSourceRefs: readonly Ref[];
    files: readonly Ref[];
}>;

/**
 * Compiler host files retain their actual absolute paths for later same-machine material
 * re-verification, unlike the source-root-relative Refs in SourceBinding. Third-party declarations,
 * the standard library, and compiler implementation all belong to host observation and must not be
 * interpreted as original Git files through a similarly shaped digest structure.
 */
export type WorkspaceCompilerFile = Readonly<{
    absolutePath: string;
    sizeBytes: number;
    sha256: string;
}>;

/**
 * Compilation evidence records the real tool version, options, digests of files read, and all
 * outputs, and original source and generated-package paths keep distinct root semantics. It
 * describes this run's host operation without expanding the source-authentication strength of
 * existing receipts, and it issues neither engine approval nor final release status.
 */
export type WorkspaceGenerationEvidence = Readonly<{
    typescriptVersion: string;
    compilerImplementation: readonly WorkspaceCompilerFile[];
    compilerOptions: Readonly<Record<string, unknown>>;
    compilerReads: readonly WorkspaceCompilerFile[];
    packages: readonly GeneratedWorkspacePackage[];
}>;

/**
 * The recursive source set first confirms every real node type and path budget, then compares
 * fully with the corresponding subtree in the binding; any missing source or asset fails. Links,
 * test directories, and shared node_modules never enter the production workspace generated package
 * through scanning.
 */
async function sourceMembers(root: string, prefix: string, files: DependencyFiles): Promise<string[]> {
    const output: string[] = [];
    const walk = async (path: string) => {
        relative(path);
        if (output.length > limits.entries) fail("PAYLOAD_LIMIT");
        const info = await lstat(join(root, path));
        if (info.isDirectory()) {
            await files.directory(join(root, path));
            const directory = await opendir(join(root, path));
            for await (const entry of directory) await walk(`${path}/${entry.name}`);
        } else if (info.isFile()) output.push(path);
        else fail("PAYLOAD_TREE_MISMATCH");
    };
    await walk(prefix);
    return output.sort();
}

/**
 * Package exports preserve the original conditions and all subpaths, converting only strings that
 * point at emitted TypeScript modules into the corresponding JavaScript. The schemas wildcard and
 * other asset paths are kept verbatim; a simplified manifest with only dot entries must not drop
 * contracts' openapi or schema exports.
 */
function emittedExports(value: unknown): unknown {
    if (typeof value === "string") return value.replace(/(?<!\.d)\.ts$/, ".js");
    if (Array.isArray(value)) return value.map(emittedExports);
    if (value && typeof value === "object")
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, emittedExports(child)]));
    if (value === null || value === undefined) return value;
    fail("PAYLOAD_RECEIPT_MISMATCH");
}

/**
 * The production workspace uses the repository's declared TypeScript API to emit real JS and
 * declaration files for contracts and the SDK, preserving every original manifest and asset. The
 * engine compiler's TS archive and explicit tsx invocation are entirely owned by the existing
 * engine producer, and this function installs no global loader.
 */
export async function materializeRuntimeWorkspacePackages(
    options: Readonly<{
        sourceRoot: string;
        outputRoot: string;
        source: SourceBindingV1;
        files: DependencyFiles;
    }>,
): Promise<WorkspaceGenerationEvidence> {
    const { sourceRoot, outputRoot, source, files } = options;
    if (ts.version !== "5.9.3") fail("PAYLOAD_RECEIPT_MISMATCH");
    const compilerModule = await realpath(fileURLToPath(import.meta.resolve("typescript")));
    const compilerManifest = join(dirname(compilerModule), "../package.json");
    const compilerPackage = decode(await files.read(compilerManifest, limits.package)) as {
        name?: string;
        version?: string;
    };
    if (compilerPackage.name !== "typescript" || compilerPackage.version !== ts.version)
        fail("PAYLOAD_RECEIPT_MISMATCH");
    const compilerImplementation = [] as WorkspaceCompilerFile[];
    for (const path of [compilerModule, compilerManifest]) {
        const fact = await files.fact(path);
        compilerImplementation.push({
            absolutePath: fact.path,
            sizeBytes: fact.sizeBytes,
            sha256: fact.sha256,
        });
    }
    const refs = new Map(source.files.map((ref) => [ref.path, ref]));
    const names = ["contracts", "runner-sdk"];
    const roots: string[] = [];
    const originals = new Map<string, Ref[]>();
    for (const name of names) {
        const prefix = `packages/${name}`;
        const members = await sourceMembers(sourceRoot, `${prefix}/src`, files);
        if (name === "contracts") members.push(...(await sourceMembers(sourceRoot, `${prefix}/schemas`, files)));
        members.push(`${prefix}/package.json`, "LICENSE");
        const expected = source.files
            .filter(
                (ref) =>
                    ref.path.startsWith(`${prefix}/src/`) ||
                    (name === "contracts" && ref.path.startsWith(`${prefix}/schemas/`)),
            )
            .map((ref) => ref.path);
        if (expected.length !== members.length - 2 || expected.some((path) => !members.includes(path)))
            fail("PAYLOAD_RECEIPT_MISMATCH");
        const bound: Ref[] = [];
        for (const path of members) {
            const ref = refs.get(path);
            if (!ref) fail("PAYLOAD_RECEIPT_MISMATCH");
            const bytes = await files.read(join(sourceRoot, path), limits.javascript);
            if (bytes.length !== ref.sizeBytes || sha(bytes) !== ref.sha256) fail("PAYLOAD_SOURCE_CHANGED");
            bound.push(ref);
            if (path.startsWith(`${prefix}/src/`) && path.endsWith(".ts")) roots.push(join(sourceRoot, path));
        }
        originals.set(name, bound);
    }
    const compilerOptions: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2023,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        declaration: true,
        strict: true,
        skipLibCheck: true,
        resolveJsonModule: true,
        esModuleInterop: true,
        noEmitOnError: true,
        outDir: outputRoot,
        rootDir: join(sourceRoot, "packages"),
        typeRoots: [join(sourceRoot, "packages/runner-sdk/node_modules/@types")],
    };
    // The compiler's synchronous host records only bytes actually read, and an independent binding
    // must exist when reading a source package. Third-party declarations and the TypeScript standard
    // library also keep digests, so later verification can identify real host tool input without
    // falsely calling them original Git source.
    const host = ts.createCompilerHost(compilerOptions);
    const originalRead = host.readFile.bind(host);
    const compilerReads = new Map<string, WorkspaceCompilerFile>();
    host.readFile = (path) => {
        const text = originalRead(path);
        if (text === undefined) return undefined;
        const bytes = Buffer.from(text),
            rel = relativePath(sourceRoot, path).replaceAll("\\", "/");
        if (!rel.startsWith("../") && !rel.split("/").includes("node_modules")) {
            const expected = refs.get(rel);
            if (!expected || expected.sizeBytes !== bytes.length || expected.sha256 !== sha(bytes))
                fail("PAYLOAD_SOURCE_CHANGED");
        }
        compilerReads.set(path, {
            absolutePath: path,
            sizeBytes: bytes.length,
            sha256: sha(bytes),
        });
        return text;
    };
    const outputs = new Map<string, Uint8Array>();
    host.writeFile = (path, text) => {
        const rel = relativePath(outputRoot, path).replaceAll("\\", "/");
        relative(rel);
        if (!names.some((name) => rel.startsWith(`${name}/`)) || outputs.has(rel)) fail("PAYLOAD_PATH");
        outputs.set(rel, Buffer.from(text));
    };
    const program = ts.createProgram(roots, compilerOptions, host);
    if (ts.getPreEmitDiagnostics(program).some((item) => item.category === ts.DiagnosticCategory.Error))
        fail("PAYLOAD_RECEIPT_MISMATCH");
    const emission = program.emit();
    if (emission.emitSkipped || emission.diagnostics.some((item) => item.category === ts.DiagnosticCategory.Error))
        fail("PAYLOAD_RECEIPT_MISMATCH");
    const packages: GeneratedWorkspacePackage[] = [];
    for (const name of names) {
        const prefix = `packages/${name}`,
            original = requirePresent(refs.get(`${prefix}/package.json`));
        const manifest = decode(await files.read(join(sourceRoot, original.path), limits.package)) as Record<
            string,
            unknown
        >;
        if (manifest.name !== `@veriq/${name}` || typeof manifest.version !== "string")
            fail("PAYLOAD_RECEIPT_MISMATCH");
        const generated = { ...manifest, exports: emittedExports(manifest.exports) };
        const json = canonicalBytes(generated);
        outputs.set(`${name}/package.json`, json);
        for (const ref of requirePresent(originals.get(name))) {
            if (ref.path === "LICENSE") outputs.set(`${name}/LICENSE`, await files.read(join(sourceRoot, ref.path)));
            else if ((!ref.path.endsWith(".ts") || ref.path.endsWith(".d.ts")) && ref.path !== original.path)
                outputs.set(
                    `${name}/${ref.path.slice(prefix.length + 1)}`,
                    await files.read(join(sourceRoot, ref.path)),
                );
        }
        const outputRefs: Ref[] = [];
        for (const [path, bytes] of [...outputs].sort(([a], [b]) => (a < b ? -1 : 1))) {
            if (!path.startsWith(`${name}/`)) continue;
            await writeDependencySource(outputRoot, path, bytes);
            outputRefs.push({
                path: path.slice(name.length + 1),
                sizeBytes: bytes.length,
                sha256: sha(bytes),
            });
        }
        if (
            !outputRefs.some((ref) => ref.path === "src/index.js") ||
            (name === "contracts" && !outputRefs.some((ref) => ref.path === "src/api.generated.js"))
        )
            fail("PAYLOAD_RECEIPT_MISMATCH");
        packages.push({
            name: String(manifest.name),
            version: manifest.version,
            sourceRoot: prefix,
            generatedRoot: resolve(outputRoot, name),
            originalManifest: original,
            generatedManifest: requirePresent(outputRefs.find((ref) => ref.path === "package.json")),
            originalSourceRefs: requirePresent(originals.get(name)),
            files: outputRefs,
        });
    }
    // After emit, all source, declaration, and tool files actually read by the compiler are re-held,
    // so synchronous read records do not go stale after waiting for output. Text input requires
    // identical raw UTF8 bytes, and a BOM or encoding change must not be masked by TypeScript's
    // decoding leniency.
    for (const ref of compilerReads.values()) {
        const bytes = await files.read(ref.absolutePath, limits.javascript);
        if (bytes.length !== ref.sizeBytes || sha(bytes) !== ref.sha256) fail("PAYLOAD_SOURCE_CHANGED");
    }
    return freeze({
        typescriptVersion: ts.version,
        compilerImplementation,
        compilerOptions: { ...compilerOptions },
        compilerReads: [...compilerReads.values()],
        packages,
    });
}
