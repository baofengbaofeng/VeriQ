/**
 * The production engine candidate generator compiles real SDK and contract source into installable packages.
 * It collects the actual bytes of current frozen dependencies and outputs a complete inventory of an independent
 * version; this command has no issuer configuration and never promotes a candidate into an approved release.
 * The compiler archive preserves the src/index.ts path currently required by Runtime compile-entry.
 * npm generates the lock file, and tar handles archives with fixed ordering, time, and owner.
 * Existing directories for the same version cannot be overwritten, and the release identity of old signed packages is
 * preserved.
 * All temporary copies happen only under work and do not modify shared node_modules files.
 */
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import {
    cpSync,
    mkdirSync,
    readFileSync,
    writeFileSync,
    readdirSync,
    realpathSync,
    existsSync,
    renameSync,
    rmSync,
    mkdtempSync,
    lstatSync,
} from "node:fs";
import { dirname, join, resolve, relative } from "node:path";
import { execFileSync } from "node:child_process";
import ts from "../packages/compiler/node_modules/typescript/lib/typescript.js";
import { canonicalBytes, validateSchema } from "../packages/contracts/src/index.js";
import { archive } from "../runtime/src/execution/archive.mjs";
import { containedPath, developmentExecutionPaths } from "../runtime/src/execution/paths.ts";
import { COMPILER_VERSION } from "../packages/compiler/src/index.js";

const root = resolve(import.meta.dirname, "..");
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version))
    throw new Error("Explicit engine version required");
const output = resolve(process.argv[3] ?? join(root, "work/engines", version));
// The output directory and all existing parents must be real directories; a symlink that is lexically under work may
// still point to external state, so reject linked components level by level before creating a temporary directory or
// writing any candidate bytes.
for (let ancestor = output; dirname(ancestor) !== ancestor; ancestor = dirname(ancestor)) {
    if (lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("Linked engine output path is forbidden");
    }
}
if (!containedPath(join(root, "work"), output) || existsSync(output))
    throw new Error("Engine output must be a new work directory");
mkdirSync(dirname(output), { recursive: true });
const work = mkdtempSync(join(dirname(output), ".engine-"));
const built = join(work, "built");
const release = join(work, "release");
mkdirSync(release);

/**
 * The source file set contains only production TypeScript inputs; declaration files are archived with compiler output,
 * and test fixtures do not enter the engine. Confirm node types before recursion so source linked outside the
 * workspace cannot become trusted release input. Runtime's Node24 type-stripping path still loads the compiler
 * itself. SDK and contract output ordinary JavaScript for generated Playwright tests to import.
 */
function sources(path: string): string[] {
    return readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
        if (entry.isSymbolicLink()) throw new Error("Linked engine source is forbidden");
        const child = join(path, entry.name);
        return entry.isDirectory() ? sources(child) : entry.name.endsWith(".ts") ? [child] : [];
    });
}

try {
    const packages = join(root, "packages");
    const program = ts.createProgram(
        [...sources(join(packages, "runner-sdk/src")), ...sources(join(packages, "contracts/src"))],
        {
            target: ts.ScriptTarget.ES2023,
            module: ts.ModuleKind.NodeNext,
            moduleResolution: ts.ModuleResolutionKind.NodeNext,
            declaration: true,
            strict: true,
            skipLibCheck: true,
            resolveJsonModule: true,
            esModuleInterop: true,
            outDir: built,
            rootDir: packages,
            typeRoots: [join(packages, "runner-sdk/node_modules/@types")],
        },
    );
    const diagnostics = ts.getPreEmitDiagnostics(program);
    if (diagnostics.length)
        throw new Error(
            ts.formatDiagnosticsWithColorAndContext(diagnostics, {
                getCanonicalFileName: (value) => value,
                getCurrentDirectory: () => root,
                getNewLine: () => "\n",
            }),
        );
    if (program.emit().emitSkipped) throw new Error("Engine TypeScript emission failed");
    const collected = new Map<
        string,
        {
            dir: string;
            pkg: {
                version: string;
                veriqConnectedDatasets?: string;
                veriqHttpDatasets?: string;
                dependencies?: Record<string, string>;
            };
        }
    >();

    /**
     * Dependency resolution reuses Node's location results for the frozen installation tree and fails on same-name
     * different-version conflicts instead of choosing a version itself; this release supports only audited
     * single-version closures, and future multi-version requirements need separate design and verification. Workspace
     * SDK and contracts switch to the just-compiled directories and retain actual version numbers.
     * Third-party files are copied without changing metadata or licenses. Workspace reference replacement uses the
     * actual version of the referenced package and never hardcodes a product number.
     */
    function collect(name: string, from: string): void {
        const local =
            name === "@veriq/runner-sdk" ? "runner-sdk" : name === "@veriq/contracts" ? "contracts" : undefined;
        let directory: string;
        if (local) {
            directory = join(built, local);
            const manifest = JSON.parse(readFileSync(join(packages, local, "package.json"), "utf8"));
            const dependencies = Object.fromEntries(
                Object.entries(manifest.dependencies as Record<string, string>).map(([key, value]) => [
                    key,
                    value.startsWith("workspace:")
                        ? JSON.parse(
                              readFileSync(join(packages, key.slice(key.indexOf("/") + 1), "package.json"), "utf8"),
                          ).version
                        : value,
                ]),
            );
            writeFileSync(
                join(directory, "package.json"),
                JSON.stringify({
                    name,
                    version: manifest.version,
                    ...(manifest.veriqHttpDatasets ? { veriqHttpDatasets: manifest.veriqHttpDatasets } : {}),
                    ...(manifest.veriqConnectedDatasets
                        ? { veriqConnectedDatasets: manifest.veriqConnectedDatasets }
                        : {}),
                    type: "module",
                    license: manifest.license,
                    exports: {
                        ".": { types: "./src/index.d.ts", default: "./src/index.js" },
                        ...(local === "contracts"
                            ? { "./required": { types: "./src/required.d.ts", default: "./src/required.js" } }
                            : {}),
                    },
                    dependencies,
                }),
            );
            cpSync(join(root, "LICENSE"), join(directory, "LICENSE"));
            if (local === "contracts")
                cpSync(join(packages, local, "schemas"), join(directory, "schemas"), {
                    recursive: true,
                });
        } else {
            const lookup = createRequire(join(from, "package.json"));
            directory = dirname(lookup.resolve(name + "/package.json"));
        }
        directory = realpathSync(directory);
        const pkg = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
        const previous = collected.get(name);
        if (previous) {
            if (previous.pkg.version !== pkg.version)
                throw new Error("Multiple engine dependency versions require an explicit release design");
            return;
        }
        /**
         * The current engine closure has no native optional dependencies; platform-specific tsx and esbuild belong to
         * the outer Runtime. Future dependencies that add optionalDependencies must first define a cross-platform
         * collection strategy and cannot silently omit them while still claiming the same inventory can execute
         * offline.
         */
        if (Object.keys(pkg.optionalDependencies ?? {}).length)
            throw new Error("Engine optional dependencies require an explicit target closure");
        collected.set(name, { dir: directory, pkg });
        for (const dependency of Object.keys(pkg.dependencies ?? {}))
            collect(dependency, local ? join(packages, local) : directory);
    }

    collect("@veriq/runner-sdk", root);
    collect("typescript", join(packages, "compiler"));
    const dependencies: { name: string; version: string; integrity: string }[] = [];
    const direct: Record<string, string> = {};
    for (const [name, { dir, pkg }] of [...collected].sort(([a], [b]) => a.localeCompare(b))) {
        const filename = `vendor/${name.replaceAll("/", "-").replaceAll("@", "")}-${pkg.version}.tgz`;
        const packed = join(work, "pack");
        cpSync(dir, join(packed, "package"), {
            recursive: true,
            dereference: true,
            filter: (path) => !relative(dir, path).split(/[\\/]/).includes("node_modules"),
        });
        await archive(packed, ["package"], join(release, filename));
        rmSync(packed, { recursive: true });
        const content = readFileSync(join(release, filename));
        dependencies.push({
            name,
            version: pkg.version,
            integrity: "sha512-" + createHash("sha512").update(content).digest("base64"),
        });
        direct[name] = "file:" + filename;
    }
    writeFileSync(
        join(release, "package.json"),
        JSON.stringify(
            {
                name: "veriq-generated",
                version,
                type: "module",
                private: true,
                dependencies: direct,
            },
            null,
            4,
        ) + "\n",
    );
    execFileSync(
        process.execPath,
        [
            developmentExecutionPaths().npmCli,
            "install",
            "--package-lock-only",
            "--offline",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--update-notifier=false",
            "--cache",
            join(work, "npm-cache"),
        ],
        { cwd: release, stdio: "inherit" },
    );
    writeFileSync(join(release, "dependencies.json"), canonicalBytes(dependencies));
    const compiler = join(work, "compiler");
    cpSync(join(packages, "compiler/src"), join(compiler, "src"), { recursive: true });
    cpSync(join(packages, "compiler/package.json"), join(compiler, "package.json"));
    cpSync(join(root, "LICENSE"), join(compiler, "LICENSE"));
    await archive(compiler, ["src", "package.json", "LICENSE"], join(release, "engine/compiler.tgz"));
    const members = [
        "package.json",
        "package-lock.json",
        "dependencies.json",
        "engine/compiler.tgz",
        ...Object.values(direct).map((value) => value.slice(5)),
    ];
    const sdk = collected.get("@veriq/runner-sdk");
    if (!sdk) throw new Error("Runner SDK is missing from the engine closure");
    const compilerPackage = JSON.parse(readFileSync(join(packages, "compiler/package.json"), "utf8"));
    const engine = {
        engineVersion: version,
        compilerVersion: COMPILER_VERSION,
        ...(compilerPackage.veriqHttpDatasets === "1.0" ? { compilerHttpDatasets: "1.0" } : {}),
        ...(sdk.pkg.veriqHttpDatasets === "1.0" ? { runnerSdkHttpDatasets: "1.0" } : {}),
        ...(compilerPackage.veriqConnectedDatasets === "2.0" ? { compilerConnectedDatasets: "2.0" } : {}),
        ...(sdk.pkg.veriqConnectedDatasets === "2.0" ? { runnerSdkConnectedDatasets: "2.0" } : {}),
        runnerSdkVersion: sdk.pkg.version,
        dependencies,
        files: members.sort().map((path) => {
            const bytes = readFileSync(join(release, path));
            return {
                path,
                sha256: createHash("sha256").update(bytes).digest("hex"),
                sizeBytes: bytes.length,
            };
        }),
    };
    const inventory = { schemaVersion: "1.0", engines: [engine] };
    if (validateSchema("ApprovedEngineInventoryV1", inventory).length)
        throw new Error("Invalid engine candidate inventory");
    writeFileSync(join(release, "inventory.json"), canonicalBytes(inventory));
    renameSync(release, output);
    process.stdout.write(
        JSON.stringify({
            engineVersion: version,
            inventoryHash: createHash("sha256").update(canonicalBytes(engine)).digest("hex"),
            output,
        }) + "\n",
    );
} finally {
    rmSync(work, { recursive: true, force: true });
}
