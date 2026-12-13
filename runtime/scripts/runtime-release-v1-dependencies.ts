import { requirePresent } from "@veriq/contracts/required";
import { constants, type BigIntStats } from "node:fs";
import { mkdir, lstat, open, readdir, readlink, realpath, unlink, symlink, chmod } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { isAbsolute, join, posix, relative as nativeRelative } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalBytes } from "@veriq/contracts";
import { DependencyFiles } from "./runtime-dependency-files.ts";
import { materializeRuntimeWorkspacePackages } from "./runtime-workspace-packages.ts";
import { collectLayoutMetadata } from "./runtime-dependency-layout.mjs";
import { dependencyDeclarations, lockSections, packageAlias, type LayoutRecord } from "./runtime-dependency-closure.ts";
import { scanRuntimeLiteralImports, classifyRuntimeModuleEdge } from "./runtime-payload-graph.ts";
import { renderBinShim } from "./runtime-payload-bins.ts";
import { limits, relative, sha } from "./runtime-payload-tree.ts";
import type { Bin, FileFact, Ref, SourceBindingV1 } from "./runtime-payload-inputs.ts";
import type { HostBuildInvocation, HostBuildObservation } from "./runtime-payload-entries.ts";
import {
    admitReleaseRoot,
    copyReleaseFile,
    inventoryReleaseTree,
    releaseDirectory,
    writeReleaseBytes,
    writeReleaseJson,
} from "./runtime-release-files.ts";
import { observeRuntimeCommand } from "./runtime-release-builds.ts";
import type { RuntimeV1Material } from "./runtime-release-v1.ts";

/**
 * Native v1 dependency preparation uses the original pnpm lock and the independent fixed tool package
 * to genuinely perform the offline frozen production install in this run's exclusive directory. It
 * outputs only the regular physical layout and real resolution evidence, neither fabricating a
 * Darwin DependenciesReceipt nor rewriting Mac Expected from the local platform. pnpmPackage fully
 * binds the tool package, compilerImplementation binds the TypeScript implementation and manifest
 * actually loaded by the C04 emitter, and store provides only offline package bodies allowed by the
 * original lock integrity.
 */
export type RuntimeV1DependencyPreparation = Readonly<{
    pnpmCli: string;
    pnpmPackage: RuntimeV1Material;
    pnpmStore: string;
    compilerImplementation: readonly Ref[];
}>;

/**
 * The dependency-preparation result describes only this run's genuinely generated and fully
 * enumerated production package tree plus independent evidence references and cannot serve as
 * external-material source approval. The caller continues to own the generated tree, and the final
 * v1 manifest and outer review still handle integrity and release identity separately.
 * File paths are relative to the node_modules root, source/lock/tool facts and resolution results
 * remain in the candidate's outer evidence, and tool caches and installation scratch trees never
 * enter the product.
 */
export type RuntimeV1DependencyResult = Readonly<{
    material: RuntimeV1Material;
    evidence: Ref;
    status: "DEPENDENCIES_PRODUCED_UNVERIFIED";
}>;

/**
 * Windows build-input observation does not apply a mode write bit that has no Unix meaning, but
 * still holds a link-free regular file and checks device, inode, link count, time, length, and raw
 * digest. This adaptation serves only this run's source, tools, and package bodies and does not
 * enter private credential or runtime ACL paths.
 * Linux fully reuses the original C04 observer, and the Windows native private-file policy is
 * neither relaxed nor replaced.
 */
class NativeBuildFiles extends DependencyFiles {
    private readonly nativeObserved = new Map<string, { identity: BigIntStats; digest?: string }>();
    override async *chunks(path: string, cap = limits.file): AsyncGenerator<Buffer> {
        if (process.platform !== "win32") {
            yield* super.chunks(path, cap);
            return;
        }
        const before = await lstat(path, { bigint: true });
        if (!before.isFile() || before.size > BigInt(cap)) throw new Error("RUNTIME_V1_INPUT_FILE_INVALID");
        const previous = this.nativeObserved.get(path);
        if (previous && !same(previous.identity, before)) throw new Error("RUNTIME_V1_INPUT_CHANGED");
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const digest = createHash("sha256");
        let count = 0;
        try {
            if (!same(before, await handle.stat({ bigint: true }))) throw new Error("RUNTIME_V1_INPUT_CHANGED");
            while (true) {
                const bytes = Buffer.alloc(65536);
                const { bytesRead } = await handle.read(bytes, 0, bytes.length, count);
                if (!bytesRead) break;
                count += bytesRead;
                if (count > cap || count > Number(before.size)) throw new Error("RUNTIME_V1_INPUT_LIMIT");
                digest.update(bytes.subarray(0, bytesRead));
                yield bytes.subarray(0, bytesRead);
            }
            const value = digest.digest("hex");
            if (
                count !== Number(before.size) ||
                !same(before, await handle.stat({ bigint: true })) ||
                !same(before, await lstat(path, { bigint: true })) ||
                (previous?.digest && previous.digest !== value)
            )
                throw new Error("RUNTIME_V1_INPUT_CHANGED");
            this.nativeObserved.set(path, { identity: before, digest: value });
        } finally {
            await handle.close();
        }
    }
    override async fact(path: string, cap = limits.file): Promise<Ref> {
        if (process.platform !== "win32") return super.fact(path, cap);
        let sizeBytes = 0;
        for await (const bytes of this.chunks(path, cap)) sizeBytes += bytes.length;
        return { path, sizeBytes, sha256: requirePresent(requirePresent(this.nativeObserved.get(path)).digest) };
    }
    override async directory(path: string): Promise<void> {
        if (process.platform !== "win32") return super.directory(path);
        const identity = await lstat(path, { bigint: true }),
            previous = this.nativeObserved.get(path);
        if (!identity.isDirectory() || (previous && !same(previous.identity, identity)))
            throw new Error("RUNTIME_V1_INPUT_DIRECTORY_INVALID");
        this.nativeObserved.set(path, { identity });
    }
    override async finish(): Promise<void> {
        if (process.platform !== "win32") return super.finish();
        for (const [path, observed] of this.nativeObserved) {
            if (!same(observed.identity, await lstat(path, { bigint: true })))
                throw new Error("RUNTIME_V1_INPUT_CHANGED");
            if (observed.digest)
                for await (const _bytes of this.chunks(path, Number(observed.identity.size))) {
                }
        }
    }
}

/**
 * Two held observations compare complete file identity, and a replaced source or installation
 * material is not accepted merely because the digest matches. This run's work root is exclusively
 * owned by the caller, and this check claims no atomic whole-tree isolation against malicious
 * same-user concurrent modification. Directory changes start being recorded only after install and
 * workspace projection complete, so normal production actions are not mistaken for external
 * tampering.
 */
function same(a: BigIntStats, b: BigIntStats): boolean {
    return ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every(
        (key) => a[key as keyof BigIntStats] === b[key as keyof BigIntStats],
    );
}

/**
 * Native path containment uses host relative and then converts to portable components, so a Windows
 * drive letter, case, or separator is not misjudged by a fixed slash prefix. Real package lookup and
 * observer ownership must still hit actual regular directories and observed manifests afterward.
 * The return value serves only path mapping inside the same exclusive root and does not become an
 * ability to read external files.
 */
function inside(root: string, path: string): string | null {
    const result = nativeRelative(root, path).replaceAll("\\", "/");
    return result === ".." || result.startsWith("../") || isAbsolute(result) ? null : result;
}

/**
 * External tool inventory checks the full file set and raw digests; fixing only a forwarding CLI
 * while allowing the pnpm dist implementation to be replaced is not allowed. The complete tool
 * package is prepared by an independent job, and production steps only read it and re-verify the
 * same fact set after the actual command finishes.
 * A Unix execute bit is not a Windows trusted identity; the platforms jointly bind path, length,
 * and SHA256, and the actual loader's version output must match the fixed pnpm version verbatim.
 */
async function pinnedTool(material: RuntimeV1Material): Promise<void> {
    await admitReleaseRoot(material.root);
    const inventory = await inventoryReleaseTree(material.root, "dependencies");
    const facts = (items: readonly FileFact[]) =>
        [...items]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map(({ path, sizeBytes, sha256 }) => ({ path, sizeBytes, sha256 }));
    if (JSON.stringify(facts(inventory.files)) !== JSON.stringify(facts(material.files)))
        throw new Error("RUNTIME_V1_PNPM_TOOL_MISMATCH");
}

/**
 * A missing optional package must be proven inapplicable to the current real target by the os/cpu
 * declaration of that exact package version in the original lock; installation absence cannot be
 * interpreted as arbitrary optional success. An optional peer only records a real physical lookup
 * miss, and regular dependencies and required peers can never be omitted. This only reuses C04's
 * fixed lock-block parsing, implements no other YAML or exports interpreter, and remains a failure
 * on an unsupported scalar structure.
 */
function excludedOptional(lock: ReturnType<typeof lockSections>, alias: string, requested: string): unknown {
    const key = `${alias}@${requested}`,
        body = lock.packages.get(key);
    if (!body) throw new Error("RUNTIME_V1_OPTIONAL_LOCK_MISSING");
    const fields: Record<string, string[]> = {};
    for (const name of ["os", "cpu"]) {
        const row = new RegExp(`^ {8}${name}: \\[([^\\]]*)\\]\\s*$`, "m").exec(body);
        if (row) {
            fields[name] = requirePresent(row[1])
                .split(",")
                .map((item) => item.trim().replace(/^['"]|['"]$/g, ""));
            if (requirePresent(fields[name]).some((item) => !/^!?[a-z0-9_-]+$/i.test(item)))
                throw new Error("RUNTIME_V1_OPTIONAL_METADATA_UNSUPPORTED");
        } else if (new RegExp(`^ {8}${name}:`, "m").test(body))
            throw new Error("RUNTIME_V1_OPTIONAL_METADATA_UNSUPPORTED");
    }
    const excluded = (values: string[] | undefined, value: string) =>
        values &&
        (values.includes("!any") ||
            values.includes(`!${value}`) ||
            (values.some((item) => !item.startsWith("!")) && !values.includes("any") && !values.includes(value)));
    if (!excluded(fields.os, process.platform) && !excluded(fields.cpu, process.arch))
        throw new Error("RUNTIME_V1_APPLICABLE_OPTIONAL_MISSING");
    return {
        key,
        rawPackageMetadata: body,
        fields,
        platform: process.platform,
        arch: process.arch,
    };
}

/**
 * v1 output follows the original hoisted installation-domain mapping; nested node_modules keep their
 * physical location and peer context, and source-workspace aliases were already replaced with
 * regular generated packages during the controlled installation projection. Different original
 * domains mapping to the same destination root are rejected explicitly rather than deduplicated by
 * name or version.
 * Only the dependency installation domains of the Runtime, contracts, and SDK are allowed; another
 * workspace cannot become an implicit dependency source for an independent execution root.
 */
function outputRoot(physical: string): string {
    if (physical.startsWith("node_modules/")) return physical;
    if (physical.startsWith("runtime/node_modules/")) return physical.slice("runtime/".length);
    for (const name of ["contracts", "runner-sdk"])
        if (physical.startsWith(`packages/${name}/node_modules/`))
            return `node_modules/@veriq/${name}/${physical.slice(`packages/${name}/`.length)}`;
    throw new Error("RUNTIME_V1_DEPENDENCY_INSTALL_SCOPE_UNSUPPORTED");
}

/**
 * Dependency preparation runs only on a real Linux/Windows x64 host, with source, tools, and the
 * original lock fixed by outer independent identities. Only after a successful install does it
 * generate workspace JS, collect physical observations, select the reachable closure, and actually
 * invoke both target Node resolvers in the final link-free layout. Any unknown close, timeout,
 * truncation, or failure immediately stops later installation-tree observation, retains this run's
 * self-owned root, and neither generates a success receipt nor treats candidate package-body
 * execution as resolution proof. The caller has already built entry/execution, so root import uses
 * the real output AST, with the extra fixed root tsx consistent with the original C04.
 */
export async function prepareRuntimeV1Dependencies(
    options: Readonly<{
        preparation: RuntimeV1DependencyPreparation;
        sourceRoot: string;
        source: SourceBindingV1;
        runtimeRoot: string;
        workRoot: string;
        evidenceRoot: string;
        executable: string;
        nodeIdentity: Ref;
        nodeVersion: string;
        timeoutMs: number;
        run: (invocation: HostBuildInvocation) => Promise<HostBuildObservation>;
    }>,
): Promise<RuntimeV1DependencyResult> {
    const config = structuredClone(options.preparation),
        source = structuredClone(options.source);
    if (!["linux", "win32"].includes(process.platform) || process.arch !== "x64")
        throw new Error("RUNTIME_V1_DEPENDENCY_HOST_UNSUPPORTED");
    for (const path of [
        config.pnpmCli,
        config.pnpmPackage.root,
        config.pnpmStore,
        options.workRoot,
        options.evidenceRoot,
    ])
        if (!isAbsolute(path)) throw new Error("RUNTIME_ABSOLUTE_PATH_REQUIRED");
    for (const path of [
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "package.json",
        "LICENSE",
        "runtime/package.json",
        "runtime/scripts/runtime-release-v1-dependencies.ts",
        "runtime/scripts/runtime-release-v1.ts",
        "runtime/scripts/runtime-release-files.ts",
        "runtime/scripts/runtime-release-builds.ts",
        "runtime/scripts/runtime-workspace-packages.ts",
        "runtime/scripts/runtime-dependency-files.ts",
        "runtime/scripts/runtime-dependency-layout.mjs",
        "runtime/scripts/runtime-dependency-resolver.mjs",
        "runtime/scripts/runtime-dependency-closure.ts",
    ])
        if (!source.files.some((file) => file.path === path)) throw new Error("RUNTIME_V1_DEPENDENCY_SOURCE_MISSING");
    const compilerFiles = new NativeBuildFiles();
    await pinnedTool(config.pnpmPackage);
    const pnpmCli = await realpath(config.pnpmCli),
        toolRelative = inside(config.pnpmPackage.root, pnpmCli);
    if (
        toolRelative !== "bin/pnpm.cjs" ||
        !config.pnpmPackage.files.some((file) => file.path === toolRelative) ||
        !config.pnpmPackage.files.some((file) => file.path === "dist/pnpm.cjs")
    )
        throw new Error("RUNTIME_V1_PNPM_ENTRY_UNBOUND");
    const pnpmManifest = JSON.parse(
        (await compilerFiles.read(join(config.pnpmPackage.root, "package.json"), limits.package)).toString(),
    ) as { name?: string; version?: string };
    if (pnpmManifest.name !== "pnpm" || pnpmManifest.version !== "11.25.0")
        throw new Error("RUNTIME_V1_PNPM_PACKAGE_IDENTITY_MISMATCH");
    await admitReleaseRoot(config.pnpmStore);
    await mkdir(options.workRoot, { mode: 0o700 });
    const installation = join(options.workRoot, "installation"),
        generatedRoot = join(options.workRoot, "generated"),
        layoutRoot = join(options.workRoot, "runtime");
    for (const path of [installation, generatedRoot, layoutRoot]) await mkdir(path, { mode: 0o700 });
    for (const ref of source.files)
        await copyReleaseFile(join(options.sourceRoot, ref.path), installation, ref.path, ref, 0o644);
    // The current actual host implementation must also match the independent source binding; copying
    // only a forged same-shape implementation into installation is not allowed. The import tool and
    // emitter then continue to record the real execution source and TypeScript file identity through
    // held input.
    for (const path of source.files.filter((file) =>
        /^runtime\/scripts\/runtime-(?:release-(?:v1|files|builds)|workspace-packages|dependency-)/.test(file.path),
    )) {
        const local = new URL(path.path.slice("runtime/scripts/".length), import.meta.url);
        const actual = await compilerFiles.fact(fileURLToPath(local));
        if (actual.sizeBytes !== path.sizeBytes || actual.sha256 !== path.sha256)
            throw new Error("RUNTIME_V1_PRODUCER_SOURCE_CHANGED");
    }
    const commandContext = {
        inputRoot: options.evidenceRoot,
        timeoutMs: options.timeoutMs,
        run: options.run,
    };
    const commands: Ref[] = [];
    const command = async (name: string, args: readonly string[], cwd = installation) => {
        const result = await observeRuntimeCommand(
            commandContext,
            `v1-dependencies-${name}`,
            options.executable,
            args,
            cwd,
        );
        commands.push(result.evidence);
        return result;
    };
    if ((await command("pnpm-version", [pnpmCli, "--version"])).stdout.trim() !== "11.25.0")
        throw new Error("RUNTIME_V1_PNPM_VERSION_MISMATCH");
    await command("install", [
        pnpmCli,
        "--filter",
        "@veriq/runtime...",
        "install",
        "--offline",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--prod",
        "--node-linker=hoisted",
        "--package-import-method=copy",
        "--store-dir",
        config.pnpmStore,
    ]);
    const sourceFiles = new NativeBuildFiles();
    for (const ref of source.files) {
        const actual = await sourceFiles.fact(join(installation, ref.path));
        if (actual.sha256 !== ref.sha256 || actual.sizeBytes !== ref.sizeBytes)
            throw new Error("RUNTIME_V1_INSTALL_SOURCE_CHANGED");
    }
    const lockRef = requirePresent(source.files.find((file) => file.path === "pnpm-lock.yaml"));
    const lock = lockSections(await sourceFiles.read(join(installation, lockRef.path)));
    const generated = await materializeRuntimeWorkspacePackages({
        sourceRoot: options.sourceRoot,
        outputRoot: generatedRoot,
        source,
        files: compilerFiles,
    });
    const compilerIdentities = (items: readonly { path: string; sizeBytes: number; sha256: string }[]) =>
        [...items]
            .sort((a, b) => a.path.localeCompare(b.path))
            .map(({ path, sizeBytes, sha256 }) => ({ path, sizeBytes, sha256 }));
    const actualCompiler = generated.compilerImplementation.map(({ absolutePath, ...identity }) => ({
        path: absolutePath,
        ...identity,
    }));
    if (
        JSON.stringify(compilerIdentities(actualCompiler)) !==
        JSON.stringify(compilerIdentities(config.compilerImplementation))
    )
        throw new Error("RUNTIME_V1_TYPESCRIPT_IMPLEMENTATION_MISMATCH");
    const workspaceOrigins = new Map<string, string>(),
        linkEvidence: unknown[] = [];
    // pnpm uses absolute junctions on Windows, while the old observer accepts only portable link
    // text. This removes, only inside the self-owned projection of the closed installation, links
    // that specifically point at the original bound workspace and copies regular generated packages;
    // original source, lock, and tool directories are never modified.
    let projectionMembers = 0;
    const normalize = async (path: string, stack: readonly string[] = []): Promise<void> => {
        if (++projectionMembers > 40000 || path.split("/").length > 64) throw new Error("RUNTIME_V1_DEPENDENCY_LIMIT");
        const absolute = join(installation, path),
            before = await lstat(absolute);
        if (before.isSymbolicLink()) {
            if (path.split("/").includes(".bin")) return;
            const endpoint = inside(installation, await realpath(absolute));
            const manifest = endpoint && source.files.find((file) => file.path === `${endpoint}/package.json`);
            if (
                !endpoint ||
                !manifest ||
                !/^(?:desktop|runtime|web|packages\/[^/]+)$/.test(endpoint) ||
                stack.includes(endpoint)
            )
                throw new Error("RUNTIME_V1_INSTALL_LINK_UNSUPPORTED");
            const originalTarget = await readlink(absolute);
            const generation = generated.packages.find((pkg) => pkg.sourceRoot === endpoint);
            const originals = source.files.filter((file) => file.path.startsWith(endpoint + "/"));
            await unlink(absolute);
            await releaseDirectory(installation, path);
            for (const ref of generation?.files ??
                originals.map((file) => ({ ...file, path: file.path.slice(endpoint.length + 1) })))
                await copyReleaseFile(
                    generation ? join(generation.generatedRoot, ref.path) : join(installation, endpoint, ref.path),
                    installation,
                    `${path}/${ref.path}`,
                    ref,
                    0o644,
                );
            workspaceOrigins.set(path, endpoint);
            linkEvidence.push({
                path,
                originalTarget,
                endpoint,
                generated: Boolean(generation),
                originalManifest: manifest,
            });
            const nested = join(installation, endpoint, "node_modules");
            if (
                (
                    await lstat(nested).catch((error: NodeJS.ErrnoException) => {
                        if (error.code !== "ENOENT") throw error;
                        return null;
                    })
                )?.isDirectory()
            ) {
                // Nested dependencies of the workspace's own installation domain must not be lost
                // when replacing an alias; this finite subtree is copied node by node, known workspace
                // links are recursively projected, and a cycle or unknown directory link is rejected
                // explicitly instead of followed outside.
                const cloneBase = `${endpoint}/node_modules`,
                    projectedBase = `${path}/node_modules`;
                const clone = async (
                    from: string,
                    to: string,
                    depth: number,
                    lineage: readonly string[],
                    mappings: readonly (readonly [string, string])[],
                ): Promise<void> => {
                    if (depth > 64 || ++projectionMembers > 40000) throw new Error("RUNTIME_V1_DEPENDENCY_DEPTH");
                    const info = await lstat(join(installation, from));
                    if (info.isSymbolicLink()) {
                        const target = inside(installation, await realpath(join(installation, from)));
                        if (!target) throw new Error("RUNTIME_V1_INSTALL_LINK_UNSUPPORTED");
                        if (from.split("/").includes(".bin")) {
                            const mapping = [...mappings].reverse().find(([prefix]) => target.startsWith(prefix + "/"));
                            const mapped = mapping ? `${mapping[1]}/${target.slice(mapping[0].length + 1)}` : target;
                            await releaseDirectory(installation, posix.dirname(to));
                            await symlink(posix.relative(posix.dirname(to), mapped), join(installation, to), "file");
                            linkEvidence.push({
                                path: to,
                                originalAlias: from,
                                target: mapped,
                                transform: "OWNED_WORKSPACE_BIN_LINK_PROJECTION",
                            });
                            return;
                        }
                        if (lineage.includes(target)) throw new Error("RUNTIME_V1_INSTALL_LINK_UNSUPPORTED");
                        const selected = generated.packages.find((pkg) => pkg.sourceRoot === target);
                        if (!selected) throw new Error("RUNTIME_V1_INSTALL_LINK_UNSUPPORTED");
                        await releaseDirectory(installation, to);
                        for (const ref of selected.files)
                            await copyReleaseFile(
                                join(selected.generatedRoot, ref.path),
                                installation,
                                `${to}/${ref.path}`,
                                ref,
                                0o644,
                            );
                        workspaceOrigins.set(to, target);
                        const ownNested = await lstat(join(installation, target, "node_modules")).catch(
                            (error: NodeJS.ErrnoException) => {
                                if (error.code !== "ENOENT") throw error;
                                return null;
                            },
                        );
                        if (ownNested)
                            await clone(
                                `${target}/node_modules`,
                                `${to}/node_modules`,
                                depth + 1,
                                [...lineage, target],
                                [...mappings, [`${target}/node_modules`, `${to}/node_modules`]],
                            );
                    } else if (info.isDirectory()) {
                        await releaseDirectory(installation, to);
                        for (const name of await readdir(join(installation, from)))
                            await clone(`${from}/${name}`, `${to}/${name}`, depth + 1, lineage, mappings);
                    } else if (info.isFile())
                        await copyReleaseFile(
                            join(installation, from),
                            installation,
                            to,
                            undefined,
                            process.platform === "win32" || !(info.mode & 0o111) ? 0o644 : 0o755,
                        );
                    else throw new Error("RUNTIME_V1_INSTALL_TYPE_UNSUPPORTED");
                };
                await clone(cloneBase, projectedBase, 0, [...stack, endpoint], [[cloneBase, projectedBase]]);
            }
            return;
        }
        if (before.isDirectory())
            for (const name of await readdir(absolute)) await normalize(path ? `${path}/${name}` : name, stack);
        else if (!before.isFile()) throw new Error("RUNTIME_V1_INSTALL_TYPE_UNSUPPORTED");
    };
    await normalize("");
    const layout = await collectLayoutMetadata({
        root: installation,
        evidenceDir: join(options.workRoot, "observer"),
        workspaceRoots: source.files
            .filter((file) => /^(?:desktop|runtime|web|packages\/[^/]+)\/package\.json$/.test(file.path))
            .map((file) => ({ path: posix.dirname(file.path), sourcePath: file.path })),
    });
    const records: LayoutRecord[] = [];
    const observedFiles = new NativeBuildFiles();
    for (const artifact of layout.artifacts) {
        const bytes = await observedFiles.read(join(options.workRoot, "observer", artifact.path), limits.json);
        if (bytes.length !== artifact.bytes || sha(bytes) !== artifact.sha256)
            throw new Error("RUNTIME_V1_LAYOUT_CHANGED");
        await writeReleaseBytes(options.evidenceRoot, `dependency-layout/${artifact.path}`, bytes);
        if (artifact.kind === "inventory") records.push(...(JSON.parse(bytes.toString()) as LayoutRecord[]));
    }
    const observedPackages = new Map(
        records.filter((record) => record.kind === "package").map((record) => [record.path, record]),
    );
    const packages: Array<{
        id: string;
        physical: string;
        root: string;
        manifest: Record<string, unknown>;
        snapshot: string;
    }> = [];
    const byPhysical = new Map<string, (typeof packages)[number]>(),
        byOutput = new Map<string, string>();
    const discover = async (alias: string, from: string): Promise<(typeof packages)[number] | null> => {
        for (const base of createRequire(join(installation, from, "package.json")).resolve.paths(alias) ?? []) {
            if (inside(installation, base) === null) continue;
            const candidate = join(base, alias),
                info = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
                    return null;
                });
            if (!info) continue;
            const physical = inside(installation, await realpath(candidate));
            if (!physical || !info.isDirectory() || !observedPackages.has(physical))
                throw new Error("RUNTIME_V1_PACKAGE_UNOBSERVED");
            const previous = byPhysical.get(physical);
            if (previous) return previous;
            if (packages.length >= limits.instances) throw new Error("RUNTIME_V1_DEPENDENCY_LIMIT");
            const manifest = JSON.parse(
                (await observedFiles.read(join(candidate, "package.json"), limits.package)).toString(),
            ) as Record<string, unknown>;
            if (!manifest || typeof manifest.name !== "string" || typeof manifest.version !== "string")
                throw new Error("RUNTIME_V1_PACKAGE_IDENTITY_INVALID");
            const root = outputRoot(physical);
            if (byOutput.has(root) && byOutput.get(root) !== physical)
                throw new Error("RUNTIME_V1_INSTALL_SCOPE_COLLISION");
            byOutput.set(root, physical);
            let snapshot: string;
            if (workspaceOrigins.has(physical)) snapshot = `source-workspace:${workspaceOrigins.get(physical)}`;
            else {
                const key = `${manifest.name}@${manifest.version}`;
                let candidates = [...lock.snapshots.keys()].filter(
                    (item) => item === key || item.startsWith(key + "("),
                );
                for (const peer of dependencyDeclarations(manifest).filter(
                    (item) => item.kind === "peer" || item.kind === "optional-peer",
                )) {
                    if (candidates.length <= 1) break;
                    for (const lookup of createRequire(join(candidate, "package.json")).resolve.paths(peer.alias) ??
                        []) {
                        if (inside(installation, lookup) === null) continue;
                        const peerPath = join(lookup, peer.alias, "package.json");
                        const peerBytes = await observedFiles
                            .read(peerPath, limits.package)
                            .catch((error: NodeJS.ErrnoException) => {
                                if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
                                return null;
                            });
                        if (peerBytes) {
                            const version = JSON.parse(peerBytes.toString()).version as string;
                            candidates = candidates.filter(
                                (item) =>
                                    item.includes(`(${peer.alias}@${version})`) ||
                                    item.includes(`(${peer.alias}@${version}(`),
                            );
                            break;
                        }
                    }
                }
                if (candidates.length !== 1) throw new Error("RUNTIME_V1_LOCK_SNAPSHOT_AMBIGUOUS");
                snapshot = requirePresent(candidates[0]);
            }
            const item = { id: `p${packages.length + 1}`, physical, root, manifest, snapshot };
            packages.push(item);
            byPhysical.set(physical, item);
            return item;
        }
        return null;
    };
    const roots: Array<{ consumer: string; specifier: string; to: string }> = [];
    for (const kind of ["entry", "execution"] as const) {
        const inventory = await inventoryReleaseTree(
            join(options.runtimeRoot, kind),
            kind === "entry" ? "entries" : "execution",
        );
        for (const file of inventory.files) {
            if (kind === "entry" && !/\.(?:js|mjs|cjs)$/.test(file.path)) continue;
            const bytes = await observedFiles.read(join(options.runtimeRoot, kind, file.path), limits.javascript);
            for (const fact of scanRuntimeLiteralImports(bytes, file.path)) {
                const edge = classifyRuntimeModuleEdge(fact, file.path, inventory.files, kind === "execution");
                if (edge.kind !== "external") continue;
                const target = await discover(packageAlias(edge.specifier), "runtime");
                if (!target) throw new Error("RUNTIME_V1_ROOT_DEPENDENCY_MISSING");
                if (
                    !roots.some((root) => root.consumer === `${kind}/${file.path}` && root.specifier === edge.specifier)
                )
                    roots.push({
                        consumer: `${kind}/${file.path}`,
                        specifier: edge.specifier,
                        to: target.id,
                    });
            }
        }
    }
    const tsx = await discover("tsx", "runtime");
    if (tsx?.manifest.version !== "4.23.15") throw new Error("RUNTIME_V1_TSX_ROOT_MISSING");
    roots.push({ consumer: "package.json", specifier: "tsx", to: tsx.id });
    const edges: Array<{
        from: string;
        alias: string;
        kind: string;
        requested: string;
        to: string | null;
        absence: unknown;
    }> = [];
    for (let index = 0; index < packages.length; index++) {
        const pkg = requirePresent(packages[index]);
        for (const declaration of dependencyDeclarations(pkg.manifest)) {
            if (edges.length >= limits.edges) throw new Error("RUNTIME_V1_DEPENDENCY_LIMIT");
            const target = await discover(declaration.alias, pkg.physical);
            if (!target && declaration.kind !== "optional" && declaration.kind !== "optional-peer")
                throw new Error("RUNTIME_V1_REQUIRED_DEPENDENCY_MISSING");
            edges.push({
                from: pkg.id,
                ...declaration,
                to: target?.id ?? null,
                absence: target
                    ? null
                    : declaration.kind === "optional"
                      ? excludedOptional(lock, declaration.alias, declaration.requested)
                      : "OPTIONAL_PEER_ABSENT",
            });
        }
    }
    const outputFiles: FileFact[] = [];
    for (const pkg of packages) {
        await releaseDirectory(layoutRoot, pkg.root);
        const own = records.filter(
            (record) =>
                record.owner === pkg.physical &&
                record.path.startsWith(pkg.physical + "/") &&
                !record.path
                    .slice(pkg.physical.length + 1)
                    .split("/")
                    .includes("node_modules"),
        );
        if (own.some((record) => record.kind === "link")) throw new Error("RUNTIME_V1_PACKAGE_LINK_UNSUPPORTED");
        for (const record of own) {
            const path = `${pkg.root}/${record.path.slice(pkg.physical.length + 1)}`;
            if (record.kind === "directory") await releaseDirectory(layoutRoot, path);
            if (record.kind !== "file") continue;
            outputFiles.push(
                await copyReleaseFile(
                    join(installation, record.path),
                    layoutRoot,
                    path,
                    {
                        path: record.path,
                        sizeBytes: requirePresent(record.bytes),
                        sha256: requirePresent(record.sha256),
                    },
                    process.platform === "win32" || !(requirePresent(record.mode) & 0o111) ? 0o644 : 0o755,
                ),
            );
        }
    }
    const bins: Bin[] = [];
    for (const pkg of packages) {
        const raw = pkg.manifest.bin;
        if (raw === undefined) continue;
        const declarations =
            typeof raw === "string" ? { [requirePresent(String(pkg.manifest.name).split("/").at(-1))]: raw } : raw;
        if (!declarations || typeof declarations !== "object" || Array.isArray(declarations))
            throw new Error("RUNTIME_V1_BIN_DECLARATION_INVALID");
        for (const [name, value] of Object.entries(declarations)) {
            relative(name);
            if (
                name.includes("/") ||
                name.toLowerCase() === "node" ||
                typeof value !== "string" ||
                value.startsWith("/") ||
                value.includes("\\")
            )
                throw new Error("RUNTIME_V1_BIN_DECLARATION_INVALID");
            const targetPath = posix.normalize(`${pkg.root}/${value}`),
                target = outputFiles.find((file) => file.path === targetPath);
            if (
                !target ||
                !targetPath.startsWith(pkg.root + "/") ||
                targetPath
                    .slice(pkg.root.length + 1)
                    .split("/")
                    .includes("node_modules")
            )
                throw new Error("RUNTIME_V1_BIN_TARGET_INVALID");
            const header = await observedFiles.header(join(installation, pkg.physical, value));
            const end = header.indexOf(10),
                first = header.subarray(0, end < 0 ? header.length : end).toString();
            const node =
                first === "#!/usr/bin/env node" ||
                first === "#!/usr/bin/node" ||
                (/\.(?:js|cjs|mjs)$/.test(targetPath) && !first.startsWith("#!"));
            let inspection: Ref | null = null;
            if (!node) {
                const elf =
                    header.length >= 20 &&
                    header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) &&
                    header[4] === 2 &&
                    header[5] === 1 &&
                    header.readUInt16LE(18) === 62;
                const peOffset = header.length >= 64 ? header.readUInt32LE(60) : -1;
                const pe =
                    peOffset >= 64 &&
                    peOffset + 6 <= header.length &&
                    header.subarray(0, 2).toString() === "MZ" &&
                    header.subarray(peOffset, peOffset + 4).equals(Buffer.from([80, 69, 0, 0])) &&
                    header.readUInt16LE(peOffset + 4) === 0x8664;
                if (first.startsWith("#!") || (process.platform === "linux" ? !elf : !pe))
                    throw new Error("RUNTIME_V1_NATIVE_BIN_ARCHITECTURE_INVALID");
                inspection = await writeReleaseJson(options.evidenceRoot, `dependency-native-bin-${bins.length}.json`, {
                    kind: "NATIVE_V1_ARCHITECTURE_HEADER",
                    platform: process.platform,
                    arch: process.arch,
                    path: targetPath,
                    sha256: target.sha256,
                    method: process.platform === "linux" ? "HELD_ELF64_X86_64_HEADER" : "HELD_PE_COFF_AMD64_HEADER",
                    boundary: "Architecture header only; no execution, signature or minimum OS acceptance.",
                });
            }
            const install = pkg.root.lastIndexOf("node_modules/");
            bins.push({
                owner: pkg.id,
                name,
                aliasPath: `${pkg.root.slice(0, install)}node_modules/.bin/${name}`,
                sourceAlias: null,
                targetPath,
                targetSha256: target.sha256,
                launcher: node ? "node" : "native",
                inspection,
            });
            if (bins.length > limits.bins) throw new Error("RUNTIME_V1_BIN_LIMIT");
        }
    }
    const binAliases: unknown[] = [];
    for (const alias of new Set(bins.map((bin) => bin.aliasPath))) {
        const group = bins.filter((bin) => bin.aliasPath === alias),
            actualTargets = new Set<string>();
        const originalAliases = records.filter(
            (record) =>
                (record.kind === "link" || record.kind === "file") &&
                record.path.split("/").includes(".bin") &&
                [
                    "node_modules/",
                    "runtime/node_modules/",
                    "packages/contracts/node_modules/",
                    "packages/runner-sdk/node_modules/",
                ].some((prefix) => record.path.startsWith(prefix)) &&
                outputRoot(record.path) === alias,
        );
        for (const record of originalAliases) {
            if (record.kind === "link")
                actualTargets.add(
                    posix.normalize(posix.join(posix.dirname(record.path), requirePresent(record.target))),
                );
            else {
                const bytes = await observedFiles.read(join(installation, record.path), limits.package);
                const lines = bytes
                    .toString()
                    .split("\n")
                    .filter((line) => /^\s*exec\s/.test(line));
                for (const line of lines) {
                    const match = new RegExp(
                        '^\\s*exec\\s+(?:(?:"\\$basedir/node(?:\\.exe)?"|node(?:\\.exe)?)\\s+)?"\\$bas' +
                            'edir/([^"\\r\\n]+)"\\s+"\\$@"\\s*$',
                        "",
                    ).exec(line);
                    if (!match) throw new Error("RUNTIME_V1_BIN_SHIM_UNSUPPORTED");
                    actualTargets.add(
                        posix.normalize(posix.join(posix.dirname(record.path), requirePresent(match[1]))),
                    );
                }
                if (!lines.length) throw new Error("RUNTIME_V1_BIN_SHIM_UNSUPPORTED");
            }
        }
        const winners = group.filter((bin) => {
            const pkg = requirePresent(packages.find((item) => item.id === bin.owner));
            return actualTargets.has(`${pkg.physical}/${bin.targetPath.slice(pkg.root.length + 1)}`);
        });
        if (winners.length !== 1 || actualTargets.size !== 1) throw new Error("RUNTIME_V1_BIN_WINNER_AMBIGUOUS");
        const winner = requirePresent(winners[0]);
        binAliases.push({
            alias,
            owner: winner.owner,
            originals: originalAliases,
            target: winner.targetPath,
        });
        for (const bin of group) {
            const path =
                bin === winner ? alias : `${posix.dirname(alias)}/.veriq/${sha(Buffer.from(bin.owner))}/${bin.name}`;
            const rendered = renderBinShim({ ...bin, aliasPath: path });
            await writeReleaseBytes(
                layoutRoot,
                path,
                process.platform === "win32"
                    ? Buffer.from(
                          Buffer.from(rendered)
                              .toString()
                              .replaceAll("roles/runner/veriq_runner", "roles/runner/veriq_runner.exe"),
                      )
                    : rendered,
            );
            if (process.platform === "win32") {
                const base = posix.dirname(path),
                    runner = posix.relative(base, "roles/runner/veriq_runner.exe").replaceAll("/", "\\"),
                    target = posix.relative(base, bin.targetPath).replaceAll("/", "\\");
                // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters and DEL path input
                if (/[\x00-\x1f%!^&()]/.test(runner + target)) throw new Error("RUNTIME_V1_BIN_CMD_PATH_UNSUPPORTED");
                await writeReleaseBytes(
                    layoutRoot,
                    `${path}.cmd`,
                    Buffer.from(
                        `@echo off\r\n${
                            bin.launcher === "node" ? `@"%~dp0${runner}" "%~dp0${target}"` : `@"%~dp0${target}"`
                        } %*\r\n`,
                    ),
                );
            } else await chmod(join(layoutRoot, path), 0o755);
        }
    }
    // Both actual Node resolutions operate on the final regular layout, and entry and execution files
    // copy only the original build bytes. An edge witness may try the real bin/package.json
    // subpath, but all failures are retained; a path blocked by exports is not guessed to have
    // succeeded.
    for (const kind of ["entry", "execution"] as const) {
        const inventory = await inventoryReleaseTree(
            join(options.runtimeRoot, kind),
            kind === "entry" ? "entries" : "execution",
        );
        for (const file of inventory.files)
            await copyReleaseFile(
                join(options.runtimeRoot, kind, file.path),
                layoutRoot,
                `${kind}/${file.path}`,
                file,
                0o644,
            );
    }
    await writeReleaseJson(layoutRoot, "package.json", { private: true, type: "module" });
    const requests: Array<{ consumer: string; specifier: string }> = [];
    const addRequest = (consumer: string, specifier: string) => {
        if (!requests.some((item) => item.consumer === consumer && item.specifier === specifier))
            requests.push({ consumer, specifier });
    };
    for (const root of roots) addRequest(root.consumer, root.specifier);
    for (const edge of edges.filter((edge) => edge.to !== null)) {
        const from = requirePresent(packages.find((pkg) => pkg.id === edge.from)),
            target = requirePresent(packages.find((pkg) => pkg.id === edge.to));
        addRequest(`${from.root}/package.json`, edge.alias);
        for (const bin of bins.filter((bin) => bin.owner === target.id))
            addRequest(`${from.root}/package.json`, `${edge.alias}/${bin.targetPath.slice(target.root.length + 1)}`);
        addRequest(`${from.root}/package.json`, `${edge.alias}/package.json`);
    }
    const request = await writeReleaseJson(options.workRoot, "resolver-requests.json", requests);
    const resolverRef = requirePresent(
        source.files.find((file) => file.path === "runtime/scripts/runtime-dependency-resolver.mjs"),
    );
    const resolverPath = join(options.sourceRoot, resolverRef.path),
        resultPath = join(options.workRoot, "resolver-result.json");
    const resultCommand = await command(
        "node-resolve",
        [
            "--experimental-import-meta-resolve",
            resolverPath,
            layoutRoot,
            join(options.workRoot, request.path),
            resultPath,
        ],
        layoutRoot,
    );
    const resultBytes = await observedFiles.read(resultPath, limits.json),
        announced = JSON.parse(resultCommand.stdout) as Ref;
    if (announced.sizeBytes !== resultBytes.length || announced.sha256 !== sha(resultBytes))
        throw new Error("RUNTIME_V1_RESOLVER_RESULT_CHANGED");
    type Resolution = {
        consumer: string;
        specifier: string;
        import: { path: string | null; error: string | null };
        require: { path: string | null; error: string | null };
    };
    const result = JSON.parse(resultBytes.toString()) as {
        nodeVersion: string;
        executableSha256: string;
        platform: string;
        arch: string;
        resolutions: Resolution[];
    };
    if (
        result.nodeVersion !== options.nodeVersion ||
        result.executableSha256 !== options.nodeIdentity.sha256 ||
        result.platform !== process.platform ||
        result.arch !== process.arch ||
        result.resolutions.length !== requests.length
    )
        throw new Error("RUNTIME_V1_RESOLVER_IDENTITY_MISMATCH");
    const owner = (path: string) =>
        [...packages]
            .sort((a, b) => b.root.length - a.root.length)
            .find(
                (pkg) =>
                    path.startsWith(pkg.root + "/") &&
                    !path
                        .slice(pkg.root.length + 1)
                        .split("/")
                        .includes("node_modules"),
            );
    const resolvedTo = (row: Resolution, id: string, requireImport: boolean): boolean => {
        if (requireImport && !row.import.path) return false;
        const successes = [row.import, row.require].filter((item) => item.path !== null);
        return (
            successes.length > 0 &&
            successes.every(
                (item) =>
                    owner(requirePresent(item.path))?.id === id && outputFiles.some((file) => file.path === item.path),
            )
        );
    };
    for (const root of roots) {
        const row = result.resolutions.find(
            (item) => item.consumer === root.consumer && item.specifier === root.specifier,
        );
        if (!row || !resolvedTo(row, root.to, true)) throw new Error("RUNTIME_V1_LITERAL_ROOT_RESOLUTION_FAILED");
    }
    for (const edge of edges.filter((edge) => edge.to !== null)) {
        const consumer = `${requirePresent(packages.find((pkg) => pkg.id === edge.from)).root}/package.json`;
        if (
            !result.resolutions.some(
                (row) =>
                    row.consumer === consumer &&
                    packageAlias(row.specifier) === edge.alias &&
                    resolvedTo(row, requirePresent(edge.to), false),
            )
        )
            throw new Error("RUNTIME_V1_EDGE_RESOLUTION_FAILED");
    }
    await writeReleaseBytes(options.evidenceRoot, "dependency-resolutions.json", resultBytes);
    await pinnedTool(config.pnpmPackage);
    await compilerFiles.finish();
    await sourceFiles.finish();
    await observedFiles.finish();
    const inventory = await inventoryReleaseTree(join(layoutRoot, "node_modules"), "dependencies");
    const generatedRef = await writeReleaseJson(
        options.evidenceRoot,
        "dependency-workspace-generation.json",
        generated,
    );
    const inventoryRef = await writeReleaseJson(options.evidenceRoot, "dependency-inventory.json", inventory);
    const graphRef = await writeReleaseJson(options.evidenceRoot, "dependency-graph.json", {
        packages,
        edges,
        roots,
        bins,
        binAliases,
    });
    const toolRef = await writeReleaseJson(options.evidenceRoot, "dependency-tools.json", {
        node: options.nodeIdentity,
        pnpmPackage: config.pnpmPackage,
        pnpmCli,
        typescriptImplementation: config.compilerImplementation,
    });
    const layoutRef = await writeReleaseJson(options.evidenceRoot, "dependency-layout.json", layout);
    const projectionRef = await writeReleaseJson(
        options.evidenceRoot,
        "dependency-workspace-projection.json",
        linkEvidence,
    );
    const evidence = await writeReleaseJson(options.evidenceRoot, "dependency-production.json", {
        schemaVersion: 1,
        kind: "NATIVE_V1_DEPENDENCY_PRODUCTION",
        platform: process.platform,
        arch: process.arch,
        sourceCommit: source.commit,
        sourceBindingSha256: sha(canonicalBytes(source)),
        sourceLock: lockRef,
        tools: toolRef,
        commands,
        layout: layoutRef,
        generated: generatedRef,
        workspaceProjection: projectionRef,
        graph: graphRef,
        inventory: inventoryRef,
        resolutionEvidence: {
            path: "dependency-resolutions.json",
            sizeBytes: resultBytes.length,
            sha256: sha(resultBytes),
        },
        policy: {
            offline: true,
            frozenLockfile: true,
            ignoreScripts: true,
            nodeLinker: "hoisted",
            packageImportMethod: "copy",
        },
        status: "DEPENDENCIES_PRODUCED_UNVERIFIED",
    });
    return {
        material: { root: join(layoutRoot, "node_modules"), files: inventory.files },
        evidence,
        status: "DEPENDENCIES_PRODUCED_UNVERIFIED",
    };
}
