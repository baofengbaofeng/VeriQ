import { requirePresent } from "@veriq/contracts/required";
import { createRequire } from "node:module";
import { lstat, realpath } from "node:fs/promises";
import { join, posix, relative as relativePath } from "node:path";
import { type DependencyFiles, unsupportedDependency } from "./runtime-dependency-files.ts";
import { decode, fail, limits, relative } from "./runtime-payload-tree.ts";
import type { Edge, PackageInstance, SourceBindingV1 } from "./runtime-payload-inputs.ts";
import type { GeneratedWorkspacePackage } from "./runtime-workspace-packages.ts";

/**
 * Physical-layout records directly reuse the existing CI observer output, and package instances and
 * file ownership keep the original installation path rather than the package name. These records
 * are read only after this run's offline frozen install has completed, and externally supplied JSON
 * records are never treated as an observed local layout.
 */
export type LayoutRecord = {
    kind: string;
    path: string;
    owner?: string | null;
    name?: string;
    version?: string;
    bytes?: number;
    sha256?: string;
    mode?: number;
    target?: string;
};
/**
 * Each closure node stores the installation physical root, final root, actual original manifest, and
 * generated-package selection together, and nested peer instances are not merged by name. Later
 * copying may read only the node's self-owned files, and node_modules subtree ownership belongs to
 * the independent physical instance.
 */
export type ClosurePackage = {
    id: string;
    physicalRoot: string;
    root: string;
    manifest: Record<string, unknown>;
    instance: Omit<PackageInstance, "packageJson" | "ownTreeSha256">;
    generated: GeneratedWorkspacePackage | null;
};
/**
 * Declared edges and source consumers keep the original package-body semantics, with optional
 * overriding dependency and peerMeta deciding which peers may be absent. Both declarations of a
 * repeated alias are retained separately, and final resolution evidence is still uniqued by the
 * actual consumer and specifier.
 */
export type ClosureDeclaration = { alias: string; requested: string; kind: Edge["kind"] };

/**
 * Package dependency fields must be non-empty string maps with no path specifier, and a regular
 * dependency is never replaced by a missing optional declaration. This read result is later
 * cross-checked item by item against the output manifest by the existing verifyPackageContents.
 */
export function dependencyDeclarations(manifest: Record<string, unknown>): ClosureDeclaration[] {
    const read = (key: string) => {
        if (manifest[key] === undefined) return {} as Record<string, string>;
        const value = manifest[key];
        if (!value || typeof value !== "object" || Array.isArray(value)) fail("PAYLOAD_GRAPH_MISMATCH");
        for (const [alias, requested] of Object.entries(value)) {
            relative(alias);
            if (
                alias.startsWith(".") ||
                typeof requested !== "string" ||
                !requested ||
                Buffer.byteLength(requested) > 2048
            )
                fail("PAYLOAD_GRAPH_MISMATCH");
        }
        return value as Record<string, string>;
    };
    const dependencies = read("dependencies"),
        optional = read("optionalDependencies"),
        peers = read("peerDependencies");
    const meta = manifest.peerDependenciesMeta;
    if (meta !== undefined && (!meta || typeof meta !== "object" || Array.isArray(meta)))
        fail("PAYLOAD_GRAPH_MISMATCH");
    return [
        ...Object.entries({ ...dependencies, ...optional }).map(([alias, requested]) => ({
            alias,
            requested,
            kind: Object.hasOwn(optional, alias) ? ("optional" as const) : ("dependency" as const),
        })),
        ...Object.entries(peers).map(([alias, requested]) => {
            const entry = (meta as Record<string, unknown> | undefined)?.[alias];
            if (
                entry !== undefined &&
                (!entry ||
                    typeof entry !== "object" ||
                    Array.isArray(entry) ||
                    ("optional" in entry && typeof entry.optional !== "boolean"))
            )
                fail("PAYLOAD_GRAPH_MISMATCH");
            return {
                alias,
                requested,
                kind:
                    entry && typeof entry === "object" && "optional" in entry && entry.optional === true
                        ? ("optional-peer" as const)
                        : ("peer" as const),
            };
        }),
    ];
}

/**
 * The two-level block of the fixed pnpm lock extracts only real original snapshot keys and package
 * platform fields and implements no general YAML or exports interpreter. It accepts only the
 * indentation and scalar forms of the current lock generator; new complex syntax is rejected
 * immediately rather than guessed or matched by name.
 */
export function lockSections(bytes: Buffer) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const sections = new Map<string, Map<string, string>>();
    let section = "",
        key = "";
    for (const line of text.split("\n")) {
        const top = /^([A-Za-z][A-Za-z0-9]*):\s*$/.exec(line);
        if (top) {
            section = requirePresent(top[1]);
            sections.set(section, new Map());
            key = "";
            continue;
        }
        if (!["packages", "snapshots"].includes(section)) continue;
        const member = /^ {4}(\S.*?):(?:\s*\{\})?\s*$/.exec(line);
        if (member) {
            const raw = requirePresent(member[1]);
            key = raw.startsWith('"')
                ? JSON.parse(raw)
                : raw.startsWith("'")
                  ? raw.slice(1, -1).replaceAll("''", "'")
                  : raw;
            if (
                typeof key !== "string" ||
                Buffer.byteLength(key) > 2048 ||
                requirePresent(sections.get(section)).has(key)
            )
                fail("PAYLOAD_GRAPH_MISMATCH");
            requirePresent(sections.get(section)).set(key, "");
        } else if (key)
            requirePresent(sections.get(section)).set(
                key,
                requirePresent(requirePresent(sections.get(section)).get(key)) + line + "\n",
            );
    }
    if (!sections.has("packages") || !sections.has("snapshots")) fail("PAYLOAD_GRAPH_MISMATCH");
    return {
        text,
        packages: requirePresent(sections.get("packages")),
        snapshots: requirePresent(sections.get("snapshots")),
    };
}

/**
 * A missing optional must be proven by the exact name and version in the same lock plus an
 * explicitly inapplicable os or cpu; being absent from disk is not enough to claim target exclusion.
 * A range that cannot be parsed, an alias, or a new platform-metadata form remains a failure, while
 * an optional peer is proven separately by a genuine lookup miss.
 */
export function targetExcluded(lock: ReturnType<typeof lockSections>, alias: string, requested: string, arch: string) {
    const key = `${alias}@${requested}`,
        body = lock.packages.get(key);
    if (!body) fail("PAYLOAD_GRAPH_MISMATCH");
    const fields: Record<string, string[]> = {};
    for (const name of ["os", "cpu"]) {
        const row = new RegExp(`^ {8}${name}: \\[([^\\]]*)\\]\\s*$`, "m").exec(body);
        if (row) {
            fields[name] = requirePresent(row[1])
                .split(",")
                .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
                .filter(Boolean);
            if (requirePresent(fields[name]).some((item) => !/^!?[a-z0-9_-]+$/i.test(item)))
                fail("PAYLOAD_GRAPH_MISMATCH");
        } else if (new RegExp(`^ {8}${name}:`, "m").test(body)) fail("PAYLOAD_GRAPH_MISMATCH");
    }
    const excluded = (values: string[] | undefined, target: string) =>
        values &&
        (values.includes("!any") ||
            values.includes(`!${target}`) ||
            (values.some((item) => !item.startsWith("!")) && !values.includes("any") && !values.includes(target)));
    if (!excluded(fields.os, "darwin") && !excluded(fields.cpu, arch)) fail("PAYLOAD_GRAPH_MISMATCH");
    return { lockKey: key, rawPackageMetadata: body, target: { platform: "darwin", arch }, fields };
}

/**
 * The final root preserves the supported hoisted physical nesting relation, and a workspace regular
 * directory becomes an explicit package root without retaining a directory link. If different
 * installation domains map to the same final path, the caller must reject that layout rather than
 * quietly deduplicate or overwrite another peer instance.
 */
function outputRoot(physical: string, generated: GeneratedWorkspacePackage | null) {
    if (generated) return `node_modules/${generated.name}`;
    if (physical.startsWith("node_modules/")) return physical;
    if (physical.startsWith("runtime/node_modules/")) return physical.slice("runtime/".length);
    for (const name of ["contracts", "runner-sdk"])
        if (physical.startsWith(`packages/${name}/node_modules/`))
            return `node_modules/@veriq/${name}/${physical.slice(`packages/${name}/`.length)}`;
    fail("PAYLOAD_GRAPH_MISMATCH");
}

/**
 * Instance discovery uses the real package lookup paths and physical manifests provided by Node and
 * does not resolve exports to guess installation ownership. A workspace link may point only at an
 * already-bound original workspace root, final output copies the real generated package, and any
 * other directory link or out-of-bounds endpoint is rejected.
 */
export async function collectRuntimeDependencyClosure(
    options: Readonly<{
        installation: string;
        source: SourceBindingV1;
        records: readonly LayoutRecord[];
        generated: readonly GeneratedWorkspacePackage[];
        roots: readonly { consumer: string; specifier: string }[];
        files: DependencyFiles;
        lock: ReturnType<typeof lockSections>;
        arch: string;
    }>,
) {
    const { installation, records, generated, files, lock, arch } = options;
    const observed = new Map(
        records.filter((record) => record.kind === "package").map((record) => [record.path, record]),
    );
    const packages: ClosurePackage[] = [],
        byPhysical = new Map<string, ClosurePackage>(),
        byOutput = new Map<string, string>();
    const discover = async (alias: string, from: string): Promise<ClosurePackage | null> => {
        const lookup = createRequire(join(installation, from, "package.json")).resolve.paths(alias);
        if (!lookup) fail("PAYLOAD_GRAPH_MISMATCH");
        for (const base of lookup) {
            const candidate = join(base, alias);
            if (!candidate.startsWith(installation + "/")) continue;
            let info: import("node:fs").Stats;
            try {
                info = await lstat(candidate);
            } catch (error) {
                if (
                    (error as NodeJS.ErrnoException).code === "ENOENT" ||
                    (error as NodeJS.ErrnoException).code === "ENOTDIR"
                )
                    continue;
                throw error;
            }
            const physical = relativePath(installation, await realpath(candidate)).replaceAll("\\", "/");
            relative(physical);
            const workspace = generated.find((item) => item.sourceRoot === physical) ?? null;
            if (
                (info.isSymbolicLink() && !workspace) ||
                (!info.isDirectory() && !info.isSymbolicLink()) ||
                !observed.has(physical)
            )
                fail("PAYLOAD_GRAPH_MISMATCH");
            const prior = byPhysical.get(physical);
            if (prior) return prior;
            if (packages.length >= limits.instances) fail("PAYLOAD_LIMIT");
            const manifest = decode(
                await files.read(join(installation, physical, "package.json"), limits.package),
            ) as Record<string, unknown>;
            if (
                !manifest ||
                typeof manifest !== "object" ||
                typeof manifest.name !== "string" ||
                typeof manifest.version !== "string"
            )
                fail("PAYLOAD_GRAPH_MISMATCH");
            const root = outputRoot(physical, workspace),
                collision = byOutput.get(root);
            if (collision && collision !== physical) unsupportedDependency("DEPENDENCY_INSTALL_SCOPE_COLLISION");
            byOutput.set(root, physical);
            let snapshot: string;
            if (workspace) {
                snapshot = `link:${posix.relative("runtime", workspace.sourceRoot)}`;
                if (!lock.text.includes(`version: ${snapshot}`)) fail("PAYLOAD_GRAPH_MISMATCH");
            } else {
                const baseKey = `${manifest.name}@${manifest.version}`;
                let candidates = [...lock.snapshots.keys()].filter(
                    (key) => key === baseKey || key.startsWith(baseKey + "("),
                );
                // Multiple peer snapshots are disambiguated by the version of each really installed
                // peer, and the parenthesized text only serves as the lock's exact key comparison. When
                // a unique choice is impossible it fails explicitly, never forging a context identity
                // from a name or the first candidate.
                if (candidates.length > 1) {
                    const peers = dependencyDeclarations(manifest).filter(
                        (item) => item.kind === "peer" || item.kind === "optional-peer",
                    );
                    for (const peer of peers) {
                        const paths =
                            createRequire(join(installation, physical, "package.json")).resolve.paths(peer.alias) ?? [];
                        let peerVersion: string | null = null;
                        for (const peerBase of paths) {
                            if (!peerBase.startsWith(installation + "/")) continue;
                            try {
                                const resolvedPeer = await realpath(join(peerBase, peer.alias));
                                if (!resolvedPeer.startsWith(installation + "/")) fail("PAYLOAD_PATH");
                                const body = decode(
                                    await files.read(join(resolvedPeer, "package.json"), limits.package),
                                ) as Record<string, unknown>;
                                peerVersion = typeof body.version === "string" ? body.version : null;
                                break;
                            } catch (error) {
                                if (
                                    (error as NodeJS.ErrnoException).code !== "ENOENT" &&
                                    (error as NodeJS.ErrnoException).code !== "ENOTDIR"
                                )
                                    throw error;
                            }
                        }
                        if (peerVersion)
                            candidates = candidates.filter(
                                (key) =>
                                    key.includes(`(${peer.alias}@${peerVersion})`) ||
                                    key.includes(`(${peer.alias}@${peerVersion}(`),
                            );
                    }
                }
                if (candidates.length !== 1) unsupportedDependency("DEPENDENCY_SNAPSHOT_AMBIGUOUS");
                snapshot = requirePresent(candidates[0]);
            }
            const id = `p${packages.length + 1}`;
            const item: ClosurePackage = {
                id,
                physicalRoot: physical,
                root,
                manifest,
                generated: workspace,
                instance: {
                    id,
                    root,
                    name: manifest.name,
                    version: manifest.version,
                    lockSnapshot: snapshot,
                },
            };
            packages.push(item);
            byPhysical.set(physical, item);
            return item;
        }
        return null;
    };
    const rootBindings: { consumer: string; specifier: string; to: string }[] = [];
    for (const root of options.roots) {
        const pkg = await discover(packageAlias(root.specifier), "runtime");
        if (!pkg) fail("PAYLOAD_GRAPH_MISMATCH");
        rootBindings.push({ ...root, to: pkg.id });
    }
    const edges: Edge[] = [],
        decisions: {
            from: string;
            alias: string;
            action: "include" | "exclude-target" | "absent-optional-peer";
            detail: unknown;
        }[] = [];
    for (let index = 0; index < packages.length; index++) {
        const pkg = requirePresent(packages[index]);
        for (const declaration of dependencyDeclarations(pkg.manifest)) {
            if (edges.length >= limits.edges) fail("PAYLOAD_LIMIT");
            const target = await discover(declaration.alias, pkg.physicalRoot);
            if (!target && declaration.kind !== "optional" && declaration.kind !== "optional-peer")
                fail("PAYLOAD_GRAPH_MISMATCH");
            const absence = target
                ? null
                : declaration.kind === "optional"
                  ? "TARGET_NOT_APPLICABLE"
                  : "OPTIONAL_PEER_ABSENT";
            edges.push({ ...declaration, from: pkg.id, to: target?.id ?? null, absence });
            if (declaration.kind === "optional" || declaration.kind === "optional-peer")
                decisions.push({
                    from: pkg.id,
                    alias: declaration.alias,
                    action: target
                        ? "include"
                        : declaration.kind === "optional"
                          ? "exclude-target"
                          : "absent-optional-peer",
                    detail: target
                        ? { physicalRoot: target.physicalRoot }
                        : declaration.kind === "optional"
                          ? targetExcluded(lock, declaration.alias, declaration.requested, arch)
                          : {
                                physicalRoot: pkg.physicalRoot,
                                lookup: "ABSENT_IN_PHYSICAL_INSTALL",
                            },
                });
        }
    }
    return { packages, rootBindings, edges, decisions };
}

/**
 * Root import permits a legal package subpath and extracts the installation alias, while the whole
 * original specifier stays for target Node resolution. This rewrites no subpath, conditional
 * export, or npm alias, and the real target package identity is confirmed later from the physical
 * manifest and resolution ownership.
 */
export function packageAlias(specifier: string) {
    relative(specifier);
    const parts = specifier.split("/");
    return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : requirePresent(parts[0]);
}
