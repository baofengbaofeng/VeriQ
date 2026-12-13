import { requirePresent } from "@veriq/contracts/required";
import { builtinModules } from "node:module";
import { posix } from "node:path";
import ts from "typescript";
import { canonicalBytes } from "@veriq/contracts";
import { decode, fail, limits, paths, sha, type InputReader } from "./runtime-payload-tree.ts";
import { equal, nativeBin, setEqual } from "./runtime-payload-receipts.ts";
import type {
    Recipe,
    DependencyGraph,
    NodeReceipt,
    PackageInstance,
    TreeInventory,
    EntriesReceipt,
    DependenciesReceipt,
    Ref,
    BoundTree,
    ModuleEdge,
} from "./runtime-payload-inputs.ts";

const builtins = new Set(builtinModules.map((n) => (n.startsWith("node:") ? n : `node:${n}`)));
type ImportFact = { specifier: string; dynamic: boolean };
/**
 * Static import analysis uses the pinned TypeScript syntax tree for literal import, export, and
 * dynamic import, preventing a regex from treating comments or strings as dependencies. Non-literal
 * dynamic loading stays within the fixed execution-pending boundary and does not pretend to
 * exhaust runtime paths.
 */
function imports(bytes: Buffer, path: string): ImportFact[] {
    try {
        const sourceText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const result = ts.transpileModule(sourceText, {
            fileName: path,
            reportDiagnostics: true,
            compilerOptions: {
                target: ts.ScriptTarget.ESNext,
                module: ts.ModuleKind.ESNext,
                allowJs: true,
            },
        });
        if (result.diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error)) fail("PAYLOAD_GRAPH_MISMATCH");
        const source = ts.createSourceFile(path, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS),
            found: ImportFact[] = [];
        const add = (node: ts.Node | undefined, dynamic: boolean) => {
            if (node && ts.isStringLiteralLike(node)) found.push({ specifier: node.text, dynamic });
        };
        const walk = (node: ts.Node) => {
            if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) add(node.moduleSpecifier, false);
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
                add(node.arguments[0], true);
            ts.forEachChild(node, walk);
        };
        walk(source);
        return [...new Map(found.map((f) => [`${f.dynamic}:${f.specifier}`, f])).values()];
    } catch {
        fail("PAYLOAD_GRAPH_MISMATCH");
    }
}
/**
 * Dependency ownership selects the deepest explicit package instance and excludes that instance's
 * internal node_modules and generated bin directory. A nested package thus cannot be swallowed by
 * its parent, and a subtree of an unlisted instance does not gain ownership automatically from a
 * path prefix.
 */
function owner(graph: DependencyGraph, path: string): PackageInstance | undefined {
    const candidates = graph.instances
        .filter((p) => path.startsWith(p.root + "/"))
        .sort((a, b) => b.root.length - a.root.length);
    const first = candidates[0];
    if (!first) return undefined;
    const suffix = path.slice(first.root.length + 1);
    return suffix === "node_modules" || suffix.startsWith("node_modules/") || suffix.split("/").includes(".bin")
        ? undefined
        : first;
}
/**
 * The unique key of a relation record preserves the source instance, consumer, and specifier and
 * does not merge peer contexts by package name. A duplicate key is rejected even with identical
 * content, preventing a later Map overwrite from hiding a conflict record or weakening edge-coverage
 * requirements.
 */
function unique<T>(values: readonly T[], key: (v: T) => string) {
    const seen = new Set<string>();
    for (const value of values) {
        const k = key(value);
        if (seen.has(k)) fail("PAYLOAD_GRAPH_MISMATCH");
        seen.add(k);
    }
    return seen;
}
/**
 * A package-level dependency edge may prove ownership through a public subpath that real Node
 * resolves successfully, but its package alias must match component by component. An @scope/name
 * edge cannot be confused with @scope/name-other or a parent path, and literal specifiers of the
 * entry and execution source are still checked verbatim in their respective root-binding branches.
 * This function checks only static declaration association; whether exports allows the path and
 * whether resolution really succeeds is still evidenced by the Node producer holding the result
 * file, and a nonexistent root entry is never guessed from this.
 */
function edgeWitness(specifier: string, alias: string): boolean {
    if (specifier === alias) return true;
    const parts = specifier.split("/");
    const count = specifier.startsWith("@") ? 2 : 1;
    return (
        parts.length > count &&
        parts.slice(0, count).join("/") === alias &&
        parts.slice(count).every((part) => !!part && part !== "." && part !== ".." && !/[\\:%?#]/.test(part))
    );
}
/**
 * The graph-structure closure verifies all endpoints, absence semantics, and tool targets before
 * reading any package body, and the npm pending graph must also satisfy these bounded declaration
 * rules. Executing Node resolve and checking real npm files inside the archive do not happen here.
 */
async function graphReferences(graph: DependencyGraph, recipe: Recipe, reader: InputReader, npm: NodeReceipt | null) {
    unique(graph.instances, (p) => p.id);
    paths(graph.instances.map((p) => p.root));
    unique(graph.edges, (e) => `${e.from}:${e.kind}:${e.alias}`);
    unique(graph.rootBindings, (b) => `${b.consumer}:${b.specifier}`);
    unique(graph.bins, (b) => b.aliasPath);
    unique(graph.resolutionProof.resolutions, (r) => `${r.from}:${r.consumer}:${r.specifier}`);
    const byId = new Map(graph.instances.map((p) => [p.id, p]));
    for (const p of graph.instances) {
        if (!npm && !/^(node_modules|entry\/node_modules|execution\/node_modules)\//.test(p.root))
            fail("PAYLOAD_GRAPH_MISMATCH");
        if (npm) {
            if (p.root !== "npm" && !p.root.startsWith("npm/node_modules/")) fail("PAYLOAD_GRAPH_MISMATCH");
            const relative = p.root === "npm" ? "." : p.root.slice(4);
            if (p.lockSnapshot !== `node-archive:${recipe.node.file.sha256}:${relative}`)
                fail("PAYLOAD_GRAPH_MISMATCH");
        }
    }
    for (const e of graph.edges) {
        if (!byId.has(e.from) || e.alias.includes("\\") || e.alias.startsWith(".") || e.alias.includes(":"))
            fail("PAYLOAD_GRAPH_MISMATCH");
        if (e.to !== null) {
            if (!byId.has(e.to) || e.absence !== null) fail("PAYLOAD_GRAPH_MISMATCH");
        } else if (
            !(
                (e.kind === "optional" && e.absence === "TARGET_NOT_APPLICABLE") ||
                (e.kind === "optional-peer" && e.absence === "OPTIONAL_PEER_ABSENT")
            )
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
    }
    for (const b of graph.rootBindings) if (!byId.has(b.to)) fail("PAYLOAD_GRAPH_MISMATCH");
    // Every instance must be reachable from an explicit consumer through declared non-empty dependency
    // edges, and a bin cannot bootstrap an extra production root. The iterative queue preserves peer
    // context by instance id, the visited set permits legal cycles, and the schema's instance-edge
    // budget bounds it.
    const reached = new Set(graph.rootBindings.map((b) => b.to)),
        queue = [...reached],
        adjacency = new Map<string, string[]>();
    for (const edge of graph.edges)
        if (edge.to !== null) {
            const list = adjacency.get(edge.from) ?? [];
            list.push(edge.to);
            adjacency.set(edge.from, list);
        }
    for (let index = 0; index < queue.length; index++)
        for (const target of adjacency.get(requirePresent(queue[index])) ?? [])
            if (!reached.has(target)) {
                reached.add(target);
                queue.push(target);
            }
    if (graph.instances.some((p) => !reached.has(p.id))) fail("PAYLOAD_GRAPH_MISMATCH");
    const proof = graph.resolutionProof;
    if (
        proof.nodeVersion !== recipe.target.nodeVersion ||
        proof.nodeExecutableSha256 !== recipe.tools.find((t) => t.name === "node")?.artifactSha256 ||
        !equal(proof.target, { platform: "darwin", arch: recipe.target.arch })
    )
        fail("PAYLOAD_GRAPH_MISMATCH");
    await reader.ref(proof.evidence);
    for (const r of proof.resolutions) {
        const target = byId.get(r.to);
        if (!target || owner(graph, r.resolvedFile)?.id !== target.id) fail("PAYLOAD_GRAPH_MISMATCH");
        if (r.from.startsWith("p")) {
            if (
                owner(graph, r.consumer)?.id !== r.from ||
                !graph.edges.some((e) => e.from === r.from && edgeWitness(r.specifier, e.alias) && e.to === r.to)
            )
                fail("PAYLOAD_GRAPH_MISMATCH");
        } else if (
            !graph.rootBindings.some(
                (b) => b.consumer === r.consumer && b.specifier === r.specifier && b.to === r.to,
            ) ||
            r.from !==
                (npm
                    ? "$npm"
                    : r.consumer === "package.json"
                      ? "$root"
                      : r.consumer.startsWith("execution/")
                        ? "$execution"
                        : "$entry")
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
    }
    for (const e of graph.edges)
        if (
            e.to !== null &&
            !proof.resolutions.some((r) => r.from === e.from && edgeWitness(r.specifier, e.alias) && r.to === e.to)
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
    for (const b of graph.rootBindings)
        if (!proof.resolutions.some((r) => r.consumer === b.consumer && r.specifier === b.specifier && r.to === b.to))
            fail("PAYLOAD_GRAPH_MISMATCH");
    const publicAlias = (owner: PackageInstance, name: string): string | null => {
        const install = owner.root.lastIndexOf("node_modules/");
        return install >= 0
            ? `${owner.root.slice(0, install)}node_modules/.bin/${name}`
            : npm && owner.root === "npm"
              ? `npm/.bin/${name}`
              : null;
    };
    for (const b of graph.bins) {
        const p = byId.get(b.owner);
        if (!p || owner(graph, b.targetPath)?.id !== p.id || b.name.includes("/") || b.name.toLowerCase() === "node")
            fail("PAYLOAD_BIN_UNSUPPORTED");
        const alias = publicAlias(p, b.name);
        const privateAlias = alias ? `${posix.dirname(alias)}/.veriq/${sha(Buffer.from(p.id))}/${b.name}` : null;
        const siblings = graph.bins.filter((candidate) => {
            const owner = byId.get(candidate.owner);
            return owner && publicAlias(owner, candidate.name) === alias;
        });
        // Same-name commands at the same layer must keep a single owner of the actual public alias, and
        // other declarations may only enter a reserved namespace derived from the complete owner.id
        // digest. A private alias does not gain public-command winner identity, and an arbitrary
        // directory, truncated digest, or pseudo-private alias of an exclusive command is rejected.
        if (
            !alias ||
            (b.aliasPath !== alias && (siblings.length < 2 || b.aliasPath !== privateAlias)) ||
            (b.sourceAlias !== null && b.sourceAlias !== b.aliasPath) ||
            siblings.filter((candidate) => candidate.aliasPath === alias).length !== 1 ||
            (siblings.length > 1 && siblings.find((candidate) => candidate.aliasPath === alias)?.sourceAlias !== alias)
        )
            fail("PAYLOAD_BIN_UNSUPPORTED");
        if (b.launcher === "node") {
            if (b.inspection !== null) fail("PAYLOAD_BIN_UNSUPPORTED");
        } else {
            if (b.inspection === null) fail("PAYLOAD_BIN_UNSUPPORTED");
            await nativeBin(reader, b.inspection, recipe, b.targetPath, b.targetSha256);
        }
    }
    if (npm) {
        const root = graph.instances.filter((p) => p.root === "npm");
        if (
            root.length !== 1 ||
            requirePresent(root[0]).name !== "npm" ||
            requirePresent(root[0]).version !== npm.npmVersion ||
            !equal(requirePresent(root[0]).packageJson, npm.npmPackageJson)
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
        if (
            !graph.rootBindings.some(
                (b) => b.consumer === "npm/bin/npm-cli.js" && b.to === requirePresent(root[0]).id,
            ) ||
            graph.rootBindings.some((b) => !owner(graph, b.consumer))
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
        paths(npm.inputLinks.map((l) => l.path));
        for (const l of npm.inputLinks) {
            if (!l.path.startsWith(recipe.node.topDirectory + "/")) fail("PAYLOAD_GRAPH_MISMATCH");
        }
    }
}

/**
 * The package.json dependency fields keep the raw npm text, optionalDependencies overrides a
 * same-name regular dependency, and peerMeta decides nullable peers. After reading the real body,
 * declarations are overwritten item by item; an external graph is never allowed to prove by itself
 * that no edge is missing.
 */
function declarations(pkg: Record<string, unknown>) {
    const read = (key: string) => {
        const value = pkg[key];
        if (value === undefined) return {} as Record<string, string>;
        if (!value || typeof value !== "object" || Array.isArray(value)) fail("PAYLOAD_GRAPH_MISMATCH");
        const result: Record<string, string> = {};
        for (const [name, requested] of Object.entries(value)) {
            if (typeof requested !== "string" || !requested || Buffer.byteLength(requested) > 2048)
                fail("PAYLOAD_GRAPH_MISMATCH");
            result[name] = requested;
        }
        return result;
    };
    const deps = read("dependencies"),
        optional = read("optionalDependencies"),
        peers = read("peerDependencies"),
        meta = pkg.peerDependenciesMeta;
    const output: { alias: string; kind: string; requested: string }[] = [];
    for (const [alias, requested] of Object.entries({ ...deps, ...optional }))
        output.push({
            alias,
            requested,
            kind: Object.hasOwn(optional, alias) ? "optional" : "dependency",
        });
    if (meta !== undefined && (!meta || typeof meta !== "object" || Array.isArray(meta)))
        fail("PAYLOAD_GRAPH_MISMATCH");
    for (const [alias, requested] of Object.entries(peers)) {
        const value = (meta as Record<string, unknown> | undefined)?.[alias];
        if (
            value !== undefined &&
            (!value ||
                typeof value !== "object" ||
                Array.isArray(value) ||
                ("optional" in value && typeof value.optional !== "boolean"))
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
        output.push({
            alias,
            requested,
            kind:
                value && typeof value === "object" && "optional" in value && value.optional === true
                    ? "optional-peer"
                    : "peer",
        });
    }
    return output;
}
/**
 * The self-owned tree digest uses the contract-specified JCS file facts, with paths made
 * package-relative and sorted by ASCII and nested node_modules and generated bin excluded. The real
 * package body's name/version and exact digest must also match the instance declaration together.
 */
export async function verifyPackageContents(
    graph: DependencyGraph,
    inventory: TreeInventory,
    tree: BoundTree,
    reader: InputReader,
) {
    const manifestMap = new Map<string, Record<string, unknown>>();
    for (const p of graph.instances) {
        const fact = inventory.files.find((f) => f.path === `${p.root}/package.json`);
        if (!fact || fact.sizeBytes !== p.packageJson.sizeBytes || fact.sha256 !== p.packageJson.sha256)
            fail("PAYLOAD_GRAPH_MISMATCH");
        const raw = decode(await reader.member(tree, fact, limits.package));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("PAYLOAD_GRAPH_MISMATCH");
        const pkg = raw as Record<string, unknown>;
        if (pkg.name !== p.name || pkg.version !== p.version) fail("PAYLOAD_GRAPH_MISMATCH");
        manifestMap.set(p.id, pkg);
        const own = (path: string) => owner(graph, path)?.id === p.id;
        const sort = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
        const files = inventory.files
            .filter((f) => own(f.path))
            .map((f) => ({ ...f, path: f.path.slice(p.root.length + 1) }))
            .sort(sort);
        const directories = inventory.directories
            .filter(
                (d) =>
                    own(d) &&
                    d !== p.root &&
                    !d
                        .slice(p.root.length + 1)
                        .split("/")
                        .includes("node_modules"),
            )
            .map((d) => d.slice(p.root.length + 1))
            .sort();
        if (sha(canonicalBytes({ directories, files })) !== p.ownTreeSha256) fail("PAYLOAD_GRAPH_MISMATCH");
        // Every command declared by the package must retain an explicit bin plan; the whole list
        // cannot be deleted to skip entry-ownership checks. The string shorthand expands by the
        // unscoped npm package name, while the object form preserves each original command name and
        // relative target declaration.
        const bins = pkg.bin;
        if (bins !== undefined) {
            const names =
                typeof bins === "string"
                    ? [requirePresent(p.name.split("/").pop())]
                    : bins && typeof bins === "object" && !Array.isArray(bins)
                      ? Object.keys(bins)
                      : fail("PAYLOAD_BIN_UNSUPPORTED");
            if (
                !setEqual(
                    graph.bins.filter((b) => b.owner === p.id).map((b) => b.name),
                    names,
                )
            )
                fail("PAYLOAD_BIN_UNSUPPORTED");
        } else if (graph.bins.some((b) => b.owner === p.id)) fail("PAYLOAD_BIN_UNSUPPORTED");
        const declared = declarations(pkg),
            edges = graph.edges.filter((e) => e.from === p.id);
        if (
            declared.length !== edges.length ||
            declared.some(
                (d) => !edges.some((e) => e.alias === d.alias && e.kind === d.kind && e.requested === d.requested),
            )
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
    }
    for (const f of inventory.files)
        if (!owner(graph, f.path) && !graph.bins.some((b) => b.sourceAlias === f.path)) fail("PAYLOAD_GRAPH_MISMATCH");
    for (const link of inventory.links)
        if (!graph.bins.some((b) => b.sourceAlias === link.path)) fail("PAYLOAD_BIN_UNSUPPORTED");
    for (const r of graph.resolutionProof.resolutions) {
        if (
            !inventory.files.some((f) => f.path === r.resolvedFile) ||
            (r.from.startsWith("p") && !inventory.files.some((f) => f.path === r.consumer))
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
    }
    for (const b of graph.bins) {
        const pkg = requirePresent(manifestMap.get(b.owner));
        let declared = pkg.bin;
        if (typeof declared === "string") declared = { [requirePresent(String(pkg.name).split("/").pop())]: declared };
        if (!declared || typeof declared !== "object" || Array.isArray(declared)) fail("PAYLOAD_BIN_UNSUPPORTED");
        const target = (declared as Record<string, unknown>)[b.name];
        if (
            typeof target !== "string" ||
            target.startsWith("/") ||
            target.includes("\\") ||
            posix.normalize(`${requirePresent(graph.instances.find((p) => p.id === b.owner)).root}/${target}`) !==
                b.targetPath
        )
            fail("PAYLOAD_BIN_UNSUPPORTED");
        const fact = inventory.files.find((f) => f.path === b.targetPath);
        if (!fact || fact.sha256 !== b.targetSha256) fail("PAYLOAD_BIN_UNSUPPORTED");
        const existing =
            inventory.files.find((f) => f.path === b.aliasPath) || inventory.links.find((l) => l.path === b.aliasPath);
        if (Boolean(existing) !== (b.sourceAlias !== null)) fail("PAYLOAD_BIN_UNSUPPORTED");
        const link = inventory.links.find((l) => l.path === b.sourceAlias);
        if (link && posix.normalize(posix.join(posix.dirname(link.path), link.target)) !== b.targetPath)
            fail("PAYLOAD_BIN_UNSUPPORTED");
        if (b.launcher === "node") {
            const content = await reader.header(tree, fact);
            const end = content.indexOf(10),
                line = content.subarray(0, end < 0 ? content.length : end).toString(),
                nodeHeader = line === "#!/usr/bin/env node" || line === "#!/usr/bin/node";
            // The existing JS-extension rule still holds, and a command without an extension accepts
            // only the two exact Node first lines from the held raw bytes. Other extensions, env with
            // arguments, shell, and binaries cannot obtain Node execution identity through a launcher
            // declaration and do not change the real package path.
            if (!/\.(?:mjs|cjs|js)$/.test(b.targetPath) && (posix.extname(b.targetPath) !== "" || !nodeHeader))
                fail("PAYLOAD_BIN_UNSUPPORTED");
            if (content.subarray(0, 2).toString() === "#!") {
                if (!nodeHeader) fail("PAYLOAD_BIN_UNSUPPORTED");
            }
        }
    }
}

/**
 * Import classification keeps the boundary between runtime-relative consumers and real in-tree
 * files, and node built-ins allow only the explicit node-prefix allowlist of the currently pinned
 * Node24. A relative target must exist, and the controlled compiler Attempt path has only the
 * existing fixed exception.
 */
function edgeFor(fact: ImportFact, consumer: string, files: readonly Ref[], execution = false): ModuleEdge {
    const specifier = fact.specifier;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters and DEL path input
    if (!specifier || Buffer.byteLength(specifier) > 2048 || /[\x00-\x1f\x7f]/.test(specifier))
        fail("PAYLOAD_GRAPH_MISMATCH");
    if (specifier.startsWith("node:")) {
        if (!builtins.has(specifier)) fail("PAYLOAD_GRAPH_MISMATCH");
        return { ...fact, kind: "builtin", target: specifier };
    }
    if (specifier.startsWith(".")) {
        const target = posix.normalize(posix.join(posix.dirname(consumer), specifier));
        if (
            !files.some((f) => f.path === target) &&
            !(execution && consumer === "compile-entry.mjs" && specifier === "./engine/compiler/src/index.ts")
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
        return { ...fact, kind: "relative", target };
    }
    if (
        specifier.startsWith("/") ||
        specifier.includes(":") ||
        specifier.includes("\\") ||
        specifier === "electron" ||
        specifier.startsWith("electron/") ||
        specifier.startsWith("@veriq/desktop") ||
        builtins.has(`node:${specifier}`)
    )
        fail("PAYLOAD_GRAPH_MISMATCH");
    return { ...fact, kind: "external", target: specifier };
}
/**
 * The two-tree input producer reuses the same static syntax analysis and edge-classification rules
 * without copying a parser or changing complete five-tree graph verification. An alias exposes only
 * existing behavior, and the caller must still independently verify workspace embedding and real
 * output ownership before accepting the entry receipt.
 */
export { imports as scanRuntimeLiteralImports, edgeFor as classifyRuntimeModuleEdge };
/**
 * The final static graph ties the real output AST, package bodies, edges, and ownership into one
 * input observation, while the original npm archive graph only completes the declaration closure
 * and stays pending. The return value carries no resolver capability and loads or executes no input
 * module.
 */
export async function verifyGraph(
    recipe: Recipe,
    reader: InputReader,
    trees: {
        entries: { inventory: TreeInventory; receipt: EntriesReceipt };
        execution: { inventory: TreeInventory };
        dependencies: { inventory: TreeInventory; receipt: DependenciesReceipt };
    },
    node: NodeReceipt,
) {
    const graph = trees.dependencies.receipt.graph;
    await graphReferences(graph, recipe, reader, null);
    await graphReferences(node.npmGraph, recipe, reader, node);
    await verifyPackageContents(graph, trees.dependencies.inventory, recipe.dependencies, reader);
    const optional = graph.edges.filter((e) => e.kind === "optional" || e.kind === "optional-peer"),
        decisions = trees.dependencies.receipt.optionalDecisions;
    unique(decisions, (d) => `${d.from}:${d.alias}`);
    if (optional.length !== decisions.length) fail("PAYLOAD_GRAPH_MISMATCH");
    for (const e of optional) {
        const action = e.to !== null ? "include" : e.kind === "optional" ? "exclude-target" : "absent-optional-peer";
        if (!decisions.some((d) => d.from === e.from && d.alias === e.alias && d.action === action))
            fail("PAYLOAD_GRAPH_MISMATCH");
    }
    const required: { consumer: string; specifier: string }[] = [{ consumer: "package.json", specifier: "tsx" }];
    const outputs = trees.entries.receipt.outputs;
    unique(outputs, (o) => o.path);
    if (
        !setEqual(
            outputs.map((o) => o.path),
            trees.entries.inventory.files.map((f) => f.path),
        ) ||
        !setEqual(
            outputs.filter((o) => o.kind === "entry").map((o) => o.path),
            ["agent.js", "cli.js"],
        )
    )
        fail("PAYLOAD_GRAPH_MISMATCH");
    for (const output of outputs) {
        if (output.kind === "asset") {
            if (output.imports.length) fail("PAYLOAD_GRAPH_MISMATCH");
            if (/\.(?:js|mjs|cjs)$/.test(output.path)) {
                const file = requirePresent(trees.entries.inventory.files.find((f) => f.path === output.path));
                if (imports(await reader.script(recipe.entries, file), file.path).length)
                    fail("PAYLOAD_GRAPH_MISMATCH");
            }
            continue;
        }
        const file = requirePresent(trees.entries.inventory.files.find((f) => f.path === output.path));
        const actual = imports(await reader.script(recipe.entries, file), file.path).map((f) =>
            edgeFor(f, file.path, trees.entries.inventory.files),
        );
        unique(output.imports, (e) => `${e.dynamic}:${e.specifier}`);
        if (actual.length !== output.imports.length || actual.some((a) => !output.imports.some((e) => equal(a, e))))
            fail("PAYLOAD_GRAPH_MISMATCH");
        for (const edge of actual)
            if (edge.kind === "external") required.push({ consumer: `entry/${file.path}`, specifier: edge.specifier });
    }
    for (const file of trees.execution.inventory.files) {
        for (const edge of imports(await reader.script(recipe.execution, file), file.path).map((f) =>
            edgeFor(f, file.path, trees.execution.inventory.files, true),
        ))
            if (edge.kind === "external")
                required.push({ consumer: `execution/${file.path}`, specifier: edge.specifier });
    }
    const uniqueRequired = [...new Map(required.map((b) => [`${b.consumer}:${b.specifier}`, b])).values()];
    if (
        uniqueRequired.length !== graph.rootBindings.length ||
        uniqueRequired.some(
            (b) => !graph.rootBindings.some((r) => r.consumer === b.consumer && r.specifier === b.specifier),
        )
    )
        fail("PAYLOAD_GRAPH_MISMATCH");
    const tsx = graph.rootBindings.find((b) => b.consumer === "package.json" && b.specifier === "tsx");
    if (
        !tsx ||
        !graph.instances.some(
            (p) => p.id === tsx.to && p.name === "tsx" && p.version === "4.23.15" && p.root === "node_modules/tsx",
        ) ||
        !graph.resolutionProof.resolutions.some(
            (r) =>
                r.from === "$root" &&
                r.consumer === "package.json" &&
                r.specifier === "tsx" &&
                r.to === tsx.to &&
                r.resolvedFile === "node_modules/tsx/dist/loader.mjs",
        )
    )
        fail("PAYLOAD_GRAPH_MISMATCH");
}
