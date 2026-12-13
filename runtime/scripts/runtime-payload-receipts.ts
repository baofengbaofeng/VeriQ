import { requirePresent } from "@veriq/contracts/required";
import { canonicalBytes, validateSchema, type ApprovedEngineInventoryV1 } from "@veriq/contracts";
import { isNode24Version } from "../src/distribution/node-version.ts";
import {
    admitContent,
    contentLimit,
    decode,
    fail,
    freeze,
    limits,
    paths,
    relative,
    sha,
    type InputReader,
} from "./runtime-payload-tree.ts";
import type {
    Recipe,
    ExpectedPayloadInputs,
    SourceBindingV1,
    TreeInventory,
    Build,
    EntriesReceipt,
    ExecutionReceipt,
    DependenciesReceipt,
    NativeReceipt,
    EngineReceipt,
    NodeReceipt,
    ChromeReceipt,
    ChromeLayoutReceipt,
    NativeBinInspection,
    Ref,
    TreeKind,
} from "./runtime-payload-inputs.ts";

/**
 * A validator checks only already bounded-decoded JSON values and performs no type conversion,
 * default filling, or unknown-field removal. The combinator keeps the exact field contract, and the
 * single final type assertion happens only after complete structural validation succeeds.
 */
type Check = (value: unknown) => void;
/**
 * An exact object must be a plain JSON object with all specified fields, and inherited properties and
 * unknown fields cannot be used to complete the contract. Its sub-validators still run one by one,
 * preventing a shallowly correct shape from hiding a wrong nested Ref.
 */
function object(shape: Record<string, Check>): Check {
    return (value) => {
        if (
            !value ||
            typeof value !== "object" ||
            Array.isArray(value) ||
            Object.getPrototypeOf(value) !== Object.prototype ||
            Object.getOwnPropertySymbols(value).length > 0
        )
            fail("PAYLOAD_INPUT_INVALID");
        const record = value as Record<string, unknown>,
            keys = Object.keys(record);
        if (keys.length !== Object.keys(shape).length || Object.keys(shape).some((k) => !Object.hasOwn(record, k)))
            fail("PAYLOAD_INPUT_INVALID");
        for (const [key, check] of Object.entries(shape)) {
            const descriptor = Object.getOwnPropertyDescriptor(record, key);
            if (!descriptor || !("value" in descriptor)) fail("PAYLOAD_INPUT_INVALID");
            check(record[key]);
        }
    };
}
/**
 * An array declaration checks the fixed count cap before its members, keeping a large list out of a
 * more expensive path or graph-closure stage. Nullability is decided by specific semantics, and
 * structural checking never automatically replaces a missing field with an empty array.
 */
function array(check: Check, max: number = limits.entries): Check {
    return (value) => {
        if (!Array.isArray(value)) fail("PAYLOAD_INPUT_INVALID");
        if (value.length > max) fail("PAYLOAD_LIMIT");
        for (const item of value) check(item);
    };
}
/**
 * Strings are charged by UTF8 bytes rather than JavaScript character count, and control characters
 * and empty strings are rejected by default. Actual versions, package names, and paths use dedicated
 * predicates; a generic string check cannot replace the corresponding contract.
 */
function text(max = 2048): Check {
    return (value) => {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters and DEL path input
        if (typeof value !== "string" || !value || /[\x00-\x1f\x7f]/.test(value)) fail("PAYLOAD_INPUT_INVALID");
        if (Buffer.byteLength(value) > max) fail("PAYLOAD_LIMIT");
    };
}
/**
 * Enums use strict value comparison with no conversion among booleans, numbers, and strings, and
 * null is allowed only in explicitly listed nullable fields. This keeps every kind and fixed platform
 * marker in a distinguishable type after decoding.
 */
function one(...values: unknown[]): Check {
    return (value) => {
        if (!values.includes(value)) fail("PAYLOAD_INPUT_INVALID");
    };
}
/**
 * Regex checks are used only for explicit finite marker syntax and do not perform JavaScript import
 * analysis or archive parsing. Whole-string anchors reject trailing newlines, and the length budget
 * runs first, preventing an oversized declaration from wasting parse and match resources.
 */
function match(pattern: RegExp, max = 2048): Check {
    return (value) => {
        text(max)(value);
        if (!pattern.test(value as string)) fail("PAYLOAD_INPUT_INVALID");
    };
}
/**
 * A nullable field must literally contain null; omission cannot be guessed as absence by the
 * program. A non-null value still passes the original validator, and in particular native bin
 * inspection and optional edge cannot bypass their kind constraints through null.
 */
function nullable(check: Check): Check {
    return (value) => {
        if (value !== null) check(value);
    };
}
const hash = match(/^[a-f0-9]{64}$/),
    commit = match(/^[a-f0-9]{40}$/),
    version = match(/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/, 128),
    id = match(/^p[0-9]{1,4}$/),
    path: Check = (v) => {
        relative(v);
    };
const size: Check = (value) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) fail("PAYLOAD_INPUT_INVALID");
    if (value > limits.file) fail("PAYLOAD_LIMIT");
};
const digestShape = { sizeBytes: size, sha256: hash };
const refShape = { path, ...digestShape };
const digest = object(digestShape),
    ref = object(refShape),
    file = object({ ...refShape, mode: one(292, 420, 365, 493) }),
    link = object({
        path,
        target: (v) => {
            relative(v, true);
        },
    });
const toolName = one("node", "pnpm", "tar", "yauzl", "vite", "electron-vite", "node-gyp", "clang"),
    arch = one("x64", "arm64"),
    targetSmall = object({ platform: one("darwin"), arch });
const target = object({
    platform: one("darwin"),
    arch,
    productVersion: version,
    nodeVersion: (v) => {
        if (!isNode24Version(v)) fail("PAYLOAD_INPUT_INVALID");
    },
    engineVersion: version,
});
const buildShape = {
    commit,
    sourceBindingSha256: hash,
    pnpmLockSha256: hash,
    target: targetSmall,
    producer: ref,
    config: ref,
    toolNames: array(toolName, 8),
    commandEvidence: ref,
};
const base = (kind: string) => ({
    schemaVersion: one(1),
    kind: one(kind),
    build: object(buildShape),
    treeInventorySha256: hash,
});
const bin = object({
    owner: id,
    name: path,
    aliasPath: path,
    sourceAlias: nullable(path),
    targetPath: path,
    targetSha256: hash,
    launcher: one("node", "native"),
    inspection: nullable(ref),
});
const graph = object({
    instances: array(
        object({
            id,
            root: path,
            name: text(),
            version,
            lockSnapshot: text(),
            packageJson: digest,
            ownTreeSha256: hash,
        }),
        limits.instances,
    ),
    edges: array(
        object({
            from: id,
            alias: text(),
            kind: one("dependency", "peer", "optional", "optional-peer"),
            requested: text(),
            to: nullable(id),
            absence: one(null, "TARGET_NOT_APPLICABLE", "OPTIONAL_PEER_ABSENT"),
        }),
        limits.edges,
    ),
    rootBindings: array(object({ consumer: path, specifier: text(), to: id }), limits.edges),
    bins: array(bin, limits.bins),
    resolutionProof: object({
        method: one("NODE_RESOLVE"),
        nodeVersion: version,
        nodeExecutableSha256: hash,
        target: targetSmall,
        resolutions: array(
            object({
                from: match(/^(p[0-9]{1,4}|\$root|\$entry|\$execution|\$npm)$/),
                consumer: path,
                specifier: text(),
                resolvedFile: path,
                to: id,
            }),
            limits.edges,
        ),
        evidence: ref,
    }),
});
const archive = object({
    file: ref,
    format: one("tar.gz", "zip"),
    topDirectory: path,
    upstream: object({
        url: (v) => {
            text()(v);
            try {
                const u = new URL(v as string);
                if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash)
                    fail("PAYLOAD_INPUT_INVALID");
            } catch {
                fail("PAYLOAD_INPUT_INVALID");
            }
        },
        version: text(128),
        checksumEvidence: ref,
    }),
    receipt: ref,
});
const bound = object({ root: path, inventory: ref, buildReceipt: ref });
/**
 * The concrete schema covers all required fields of the recipe, source, and each receipt kind, and
 * nested objects reject unknown members. Graph arrays express static declarations only; later closure
 * and real package-body verification still run in dedicated modules.
 */
export const schemas = {
    expected: object({
        recipeSha256: hash,
        target,
        commit,
        sourceBindingSha256: hash,
        pnpmLockSha256: hash,
        chromeLayoutSha256: hash,
    }),
    recipe: object({
        schemaVersion: one(1),
        kind: one("MAC_RUNTIME_PAYLOAD_INPUTS"),
        target,
        source: object({ commit, archive: ref, binding: ref, pnpmLock: ref }),
        tools: array(object({ name: toolName, version: text(128), artifactSha256: hash, evidence: ref }), 8),
        node: archive,
        chrome: archive,
        chromeLayout: ref,
        entries: bound,
        execution: bound,
        dependencies: bound,
        native: bound,
        engine: bound,
    }),
    source: object({
        schemaVersion: one(1),
        kind: one("SOURCE_BINDING"),
        commit,
        files: array(ref),
    }),
    inventory: object({
        schemaVersion: one(1),
        kind: one("PAYLOAD_INPUT_TREE"),
        treeKind: one("entries", "execution", "dependencies", "native", "engine"),
        directories: array(path),
        files: array(file),
        links: array(link, limits.links),
    }),
    entries: object({
        ...base("ENTRIES_BUILD"),
        entrypoints: object({ agent: one("agent.js"), cli: one("cli.js") }),
        outputs: array(
            object({
                path,
                kind: one("entry", "chunk", "asset"),
                imports: array(
                    object({
                        specifier: text(),
                        kind: one("relative", "external", "builtin"),
                        target: text(),
                        dynamic: one(true, false),
                    }),
                    limits.edges,
                ),
            }),
        ),
        embeddedWorkspaces: array(object({ name: text(), version, sourcePaths: array(path) }), limits.instances),
    }),
    execution: object({
        ...base("EXECUTION_SOURCE_COPY"),
        members: array(object({ path, sourcePath: path, sha256: hash }), 8),
    }),
    dependencies: object({
        ...base("PRODUCTION_DEPENDENCIES"),
        graph,
        linker: object({
            name: one("pnpm"),
            version: one("11.25.0"),
            mode: one("hoisted"),
            sourceLockSha256: hash,
            lockAfterSha256: hash,
            ignoreScripts: one(true),
            offline: one(true),
            frozenLockfile: one(true),
        }),
        optionalDecisions: array(
            object({
                from: id,
                alias: text(),
                action: one("include", "exclude-target", "absent-optional-peer"),
                evidence: ref,
            }),
            limits.edges,
        ),
    }),
    native: object({
        ...base("NATIVE_PRODUCTION_BUILD"),
        outputs: array(
            object({
                path: one("veriq_private_files.node", "vault/veriq_agent"),
                targetName: one("veriq_private_files", "veriq_agent"),
                defines: array(text(), 256),
                sourceFiles: array(ref),
                sha256: hash,
                architecture: one("x86_64", "arm64"),
                minimumOs: one("15.0"),
                sdk: object({ version: text(128), settingsEvidence: ref }),
                inspectionEvidence: ref,
            }),
            2,
        ),
    }),
    engine: object({
        ...base("ENGINE_PAYLOAD"),
        engineVersion: version,
        compilerVersion: version,
        runnerSdkVersion: version,
        inventory: object({ ...digestShape, path: one("inventory.json") }),
        entrySha256: hash,
        files: array(ref, 1000),
        dependencies: array(object({ name: text(), version, integrity: text() }), 1000),
    }),
    node: object({
        schemaVersion: one(1),
        kind: one("NODE_ARCHIVE_INPUT"),
        archiveSha256: hash,
        nodeVersion: version,
        npmVersion: version,
        nodeMember: path,
        npmRoot: path,
        npmPackageJson: digest,
        npmGraph: graph,
        inputLinks: array(link, limits.links),
        inspectionEvidence: ref,
    }),
    chrome: object({
        schemaVersion: one(1),
        kind: one("CHROME_ARCHIVE_INPUT"),
        archiveSha256: hash,
        browserVersion: one("158.0.8127.18"),
        revision: one("1254"),
        playwrightVersion: one("1.65.0"),
        layoutSha256: hash,
        inspectionEvidence: ref,
    }),
    layout: object({
        schemaVersion: one(1),
        kind: one("CHROME_LAYOUT"),
        archiveSha256: hash,
        layout: object({
            bundlePath: path,
            executablePath: path,
            frameworkRoots: array(path, 32),
            allowedLinks: array(link, 256),
        }),
        reviewEvidence: ref,
    }),
    nativeBin: object({
        schemaVersion: one(1),
        kind: one("NATIVE_BIN_INSPECTION"),
        platform: one("darwin"),
        arch,
        path,
        sha256: hash,
        minimumOs: match(/^\d+\.\d+(?:\.\d+)?$/, 128),
        inspectionEvidence: ref,
    }),
};
/**
 * The single conversion point for existing types runs the complete exact schema first and then
 * freezes the decoded object; a caller cannot treat an unverified copy as a parse result. An ordinary
 * package.json deliberately does not use this closed DTO entry because npm allows other valid fields.
 */
export function checked<T>(value: unknown, check: Check): T {
    check(value);
    return freeze(value) as T;
}
/**
 * A referenced file must first pass a real byte-by-byte read and digest match, and only then may it
 * be decoded as JSON of the corresponding kind. Different kinds cannot be exchanged even with
 * similar fields, and an oversized declaration is rejected before allocating a body.
 */
export async function document<T>(reader: InputReader, ref: Ref, check: Check): Promise<T> {
    return checked<T>(decode(await reader.ref(ref, true)), check);
}
/**
 * Structural equivalence uses the existing JCS implementation to remove object key-order
 * differences while preserving explicit array order. It compares semantic content only and cannot
 * replace the raw file digest, and in particular must not confuse engine inventory and entry
 * identities.
 */
export const equal = (a: unknown, b: unknown) =>
    a !== undefined && b !== undefined && Buffer.from(canonicalBytes(a)).equals(Buffer.from(canonicalBytes(b)));
/**
 * Set comparison rejects duplicate values and ignores legal ordering of the tool list, fitting the
 * exact name set specified by the frozen contract. A repeated tool in the array still fails; Set
 * deduplication must not silently repair illegal input.
 */
export function setEqual(a: readonly string[], b: readonly string[]) {
    return new Set(a).size === a.length && a.length === b.length && a.every((v) => b.includes(v));
}

/**
 * After recipe structure verification, all independent expected fields are bound synchronously; tree
 * roots and evidence paths must not overlap or create a self-hash. This step performs no I/O at all,
 * making it suitable for fixing source policy before verify's first await.
 */
export function recipePolicy(recipe: Recipe, expected: ExpectedPayloadInputs) {
    if (
        !equal(recipe.target, expected.target) ||
        recipe.source.commit !== expected.commit ||
        recipe.source.binding.sha256 !== expected.sourceBindingSha256 ||
        recipe.source.pnpmLock.sha256 !== expected.pnpmLockSha256 ||
        recipe.chromeLayout.sha256 !== expected.chromeLayoutSha256
    )
        fail("PAYLOAD_EXPECTED_MISMATCH");
    const roots = (["entries", "execution", "dependencies", "native", "engine"] as const).map((k) => recipe[k].root);
    paths(roots);
    for (const a of roots)
        for (const b of roots) if (a !== b && (a.startsWith(b + "/") || b.startsWith(a + "/"))) fail("PAYLOAD_PATH");
    if (new Set(roots).size !== 5) fail("PAYLOAD_PATH");
    const tools = recipe.tools;
    if (new Set(tools.map((t) => t.name)).size !== tools.length) fail("PAYLOAD_INPUT_INVALID");
    const versions = {
        tar: "7.5.22",
        yauzl: "3.4.0",
        pnpm: "11.25.0",
        node: recipe.target.nodeVersion,
    };
    for (const [name, v] of Object.entries(versions))
        if (tools.find((t) => t.name === name)?.version !== v) fail("PAYLOAD_RECEIPT_MISMATCH");
    if (
        recipe.node.format !== "tar.gz" ||
        recipe.node.topDirectory !== `node-v${recipe.target.nodeVersion}-darwin-${recipe.target.arch}` ||
        recipe.node.upstream.version !== recipe.target.nodeVersion ||
        recipe.chrome.format !== "zip" ||
        recipe.chrome.topDirectory !== `chrome-mac-${recipe.target.arch}` ||
        recipe.chrome.upstream.version !== "158.0.8127.18"
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
}

/**
 * Receipt reading and verification share the same reader, binding the source copy, tool evidence,
 * and original archive digest to the recipe; an externally self-reported hash is not trusted alone.
 * Opaque evidence content proves only that real reads agree, not that the tool actually executed or
 * the source identity.
 */
export async function verifyReceipts(recipe: Recipe, reader: InputReader) {
    const source = await document<SourceBindingV1>(reader, recipe.source.binding, schemas.source);
    if (source.commit !== recipe.source.commit) fail("PAYLOAD_RECEIPT_MISMATCH");
    paths(source.files.map((f) => f.path));
    admitContent(source.files);
    const sourceMap = new Map(source.files.map((f) => [f.path, f]));
    const boundSource = async (ref: Ref) => {
        const declared = sourceMap.get(ref.path);
        if (!declared || !equal(declared, ref)) fail("PAYLOAD_RECEIPT_MISMATCH");
        await reader.ref(ref, false, contentLimit(ref.path), false);
    };
    if (
        !equal(sourceMap.get("pnpm-lock.yaml"), {
            ...recipe.source.pnpmLock,
            path: "pnpm-lock.yaml",
        }) ||
        recipe.source.pnpmLock.path !== "pnpm-lock.yaml"
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    for (const file of source.files) await reader.ref(file, false, contentLimit(file.path), false);
    await reader.ref(recipe.source.archive, false, limits.file);
    await boundSource(recipe.source.pnpmLock);
    for (const tool of recipe.tools) await reader.ref(tool.evidence);
    for (const archive of [recipe.node, recipe.chrome]) {
        await reader.ref(archive.file, false, limits.file);
        await reader.ref(archive.upstream.checksumEvidence);
    }
    const node = await document<NodeReceipt>(reader, recipe.node.receipt, schemas.node),
        chrome = await document<ChromeReceipt>(reader, recipe.chrome.receipt, schemas.chrome),
        layout = await document<ChromeLayoutReceipt>(reader, recipe.chromeLayout, schemas.layout);
    if (
        node.archiveSha256 !== recipe.node.file.sha256 ||
        node.nodeVersion !== recipe.target.nodeVersion ||
        node.nodeMember !== `${recipe.node.topDirectory}/bin/node` ||
        node.npmRoot !== `${recipe.node.topDirectory}/lib/node_modules/npm`
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    if (
        chrome.archiveSha256 !== recipe.chrome.file.sha256 ||
        chrome.layoutSha256 !== recipe.chromeLayout.sha256 ||
        layout.archiveSha256 !== recipe.chrome.file.sha256
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    await reader.ref(node.inspectionEvidence);
    await reader.ref(chrome.inspectionEvidence);
    await reader.ref(layout.reviewEvidence);
    const bundle = `browser/chrome-mac-${recipe.target.arch}/Google Chrome for Testing.app`;
    if (
        layout.layout.bundlePath !== bundle ||
        layout.layout.executablePath !== `${bundle}/Contents/MacOS/Google Chrome for Testing`
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    paths(layout.layout.frameworkRoots);
    paths(layout.layout.allowedLinks.map((l) => l.path));
    for (const root of layout.layout.frameworkRoots)
        if (
            !root.startsWith(`${bundle}/Contents/Frameworks/`) ||
            root.slice(`${bundle}/Contents/Frameworks/`.length).includes("/") ||
            !root.endsWith(".framework")
        )
            fail("PAYLOAD_RECEIPT_MISMATCH");
    for (const l of layout.layout.allowedLinks)
        if (!layout.layout.frameworkRoots.some((r) => l.path.startsWith(r + "/"))) fail("PAYLOAD_RECEIPT_MISMATCH");
    const load = async <R>(kind: TreeKind, check: Check) => {
        const tree = recipe[kind],
            inventory = await document<TreeInventory>(reader, tree.inventory, schemas.inventory),
            receipt = await document<R & { build: Build; treeInventorySha256: string }>(
                reader,
                tree.buildReceipt,
                check,
            );
        if (inventory.treeKind !== kind || receipt.treeInventorySha256 !== tree.inventory.sha256)
            fail("PAYLOAD_RECEIPT_MISMATCH");
        const b = receipt.build;
        if (
            b.commit !== recipe.source.commit ||
            b.sourceBindingSha256 !== recipe.source.binding.sha256 ||
            b.pnpmLockSha256 !== recipe.source.pnpmLock.sha256 ||
            !equal(b.target, { platform: "darwin", arch: recipe.target.arch })
        )
            fail("PAYLOAD_RECEIPT_MISMATCH");
        await boundSource(b.producer);
        await boundSource(b.config);
        await reader.ref(b.commandEvidence);
        const counts = {
            fileCount: inventory.files.length,
            directoryCount: inventory.directories.length,
            linkCount: inventory.links.length,
            fileBytes: inventory.files.reduce((n, f) => n + f.sizeBytes, 0),
        };
        return {
            inventory,
            receipt,
            inventorySha256: tree.inventory.sha256,
            receiptSha256: tree.buildReceipt.sha256,
            ...counts,
        };
    };
    const entries = await load<EntriesReceipt>("entries", schemas.entries),
        execution = await load<ExecutionReceipt>("execution", schemas.execution),
        dependencies = await load<DependenciesReceipt>("dependencies", schemas.dependencies),
        native = await load<NativeReceipt>("native", schemas.native),
        engine = await load<EngineReceipt>("engine", schemas.engine);
    // All inventory declarations first check total member, link, and regular-content budgets
    // uniformly; the five trees are not each granted a full allowance. This precheck reads only
    // bounded JSON and creates no directory for an over-budget declaration or waits for a later
    // physical-tree failure.
    const inventories = [
        entries.inventory,
        execution.inventory,
        dependencies.inventory,
        native.inventory,
        engine.inventory,
    ];
    for (const inventory of inventories) admitContent(inventory.files);
    if (
        inventories.reduce((n, i) => n + i.directories.length + i.files.length + i.links.length, 0) > limits.entries ||
        inventories.reduce((n, i) => n + i.links.length, 0) > limits.links ||
        inventories.reduce((n, i) => n + i.files.reduce((sum, f) => sum + f.sizeBytes, 0), 0) > limits.total
    )
        fail("PAYLOAD_LIMIT");
    // All AST file declarations and the cross-tree total budget are checked before any tree body is
    // read, avoiding treating large JS as four-MiB JSON or rejecting only after allocation. JS inside
    // an asset also needs literal-import checking; a role marker cannot bypass graph integrity.
    const codeOutputs = entries.receipt.outputs.filter((o) => o.kind !== "asset" || /\.(?:js|mjs|cjs)$/.test(o.path));
    reader.planScripts(
        recipe.entries,
        codeOutputs.map((o) => {
            const file = entries.inventory.files.find((f) => f.path === o.path);
            if (!file) fail("PAYLOAD_GRAPH_MISMATCH");
            return file;
        }),
    );
    reader.planScripts(recipe.execution, execution.inventory.files);
    for (const [kind, inspection] of [
        ["entries", entries],
        ["execution", execution],
        ["dependencies", dependencies],
        ["native", native],
        ["engine", engine],
    ] as const)
        await reader.tree(recipe[kind], inspection.inventory, kind);
    const all = [entries, execution, dependencies, native, engine];
    if (
        !setEqual(entries.receipt.build.toolNames, ["node", "vite"]) &&
        !setEqual(entries.receipt.build.toolNames, ["node", "vite", "electron-vite"])
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    for (const [r, names] of [
        [execution, ["node"]],
        [dependencies, ["node", "pnpm"]],
        [native, ["node", "node-gyp", "clang"]],
        [engine, ["node", "pnpm"]],
    ] as const)
        if (!setEqual(r.receipt.build.toolNames, names)) fail("PAYLOAD_RECEIPT_MISMATCH");
    const names = [...new Set(["node", "pnpm", "tar", "yauzl", ...all.flatMap((r) => r.receipt.build.toolNames)])];
    if (
        !setEqual(
            recipe.tools.map((t) => t.name),
            names,
        )
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    const members = execution.receipt.members,
        executionPaths = [
            "worker",
            "provider",
            "compile-entry",
            "archive",
            "controlled-command",
            "controlled-child",
            "controlled-child-protocol",
            "controlled-child-preload",
        ].map((n) => `${n}.mjs`);
    if (
        !setEqual(
            members.map((m) => m.path),
            executionPaths,
        ) ||
        !setEqual(
            execution.inventory.files.map((f) => f.path),
            executionPaths,
        )
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    for (const m of members) {
        const f = execution.inventory.files.find((f) => f.path === m.path),
            sourceRef = sourceMap.get(m.sourcePath);
        if (
            m.sourcePath !== `runtime/src/execution/${m.path}` ||
            !f ||
            !sourceRef ||
            f.sha256 !== m.sha256 ||
            sourceRef.sha256 !== m.sha256 ||
            sourceRef.sizeBytes !== f.sizeBytes
        )
            fail("PAYLOAD_RECEIPT_MISMATCH");
    }
    for (const workspace of entries.receipt.embeddedWorkspaces) {
        if (!workspace.sourcePaths.length || !workspace.name.startsWith("@veriq/")) fail("PAYLOAD_RECEIPT_MISMATCH");
        for (const p of workspace.sourcePaths) if (!sourceMap.has(p)) fail("PAYLOAD_RECEIPT_MISMATCH");
        const manifests = source.files.filter((f) => f.path.endsWith("/package.json"));
        let matched = false;
        for (const manifest of manifests) {
            const pkg = decode(await reader.ref(manifest, true)) as Record<string, unknown>;
            if (
                pkg &&
                pkg.name === workspace.name &&
                pkg.version === workspace.version &&
                workspace.sourcePaths.every((p) => p.startsWith(manifest.path.slice(0, -12)))
            )
                matched = true;
        }
        if (!matched) fail("PAYLOAD_RECEIPT_MISMATCH");
    }
    for (const required of [
        "runtime/native/darwin/binding.gyp",
        "runtime/scripts/build-darwin.mjs",
        "runtime/scripts/build-vault-darwin.mjs",
    ])
        if (!sourceMap.has(required)) fail("PAYLOAD_NATIVE_INPUT_INVALID");
    if (
        !setEqual(
            native.receipt.outputs.map((o) => o.path),
            ["veriq_private_files.node", "vault/veriq_agent"],
        ) ||
        !setEqual(
            native.inventory.files.map((f) => f.path),
            ["veriq_private_files.node", "vault/veriq_agent"],
        )
    )
        fail("PAYLOAD_NATIVE_INPUT_INVALID");
    for (const output of native.receipt.outputs) {
        const f = native.inventory.files.find((f) => f.path === output.path),
            addon = output.path === "veriq_private_files.node";
        const productionSources = addon
            ? ["runtime/native/darwin/addon.cc", "runtime/native/darwin/private-files.h"]
            : ["runtime/native/vault/darwin-vault.mm", "runtime/native/vault/darwin-acl.hpp"];
        if (
            !setEqual(
                output.sourceFiles.map((f) => f.path),
                productionSources,
            ) ||
            !setEqual(output.defines, addon ? ["NAPI_CPP_EXCEPTIONS", "NAPI_VERSION=9"] : []) ||
            !f ||
            (addon ? ![292, 420].includes(f.mode) : ![365, 493].includes(f.mode))
        )
            fail("PAYLOAD_NATIVE_INPUT_INVALID");
        if (
            !f ||
            f.sha256 !== output.sha256 ||
            output.targetName !==
                (output.path === "veriq_private_files.node" ? "veriq_private_files" : "veriq_agent") ||
            output.architecture !== (recipe.target.arch === "x64" ? "x86_64" : "arm64")
        )
            fail("PAYLOAD_NATIVE_INPUT_INVALID");
        paths(output.sourceFiles.map((f) => f.path));
        for (const sourceRef of output.sourceFiles) {
            await boundSource(sourceRef);
        }
        await reader.ref(output.sdk.settingsEvidence);
        await reader.ref(output.inspectionEvidence);
    }
    const er = engine.receipt,
        invFact = engine.inventory.files.find((f) => f.path === "inventory.json");
    if (
        !invFact ||
        !equal(er.inventory, {
            path: invFact.path,
            sizeBytes: invFact.sizeBytes,
            sha256: invFact.sha256,
        }) ||
        er.engineVersion !== recipe.target.engineVersion
    )
        fail("PAYLOAD_ENGINE_INPUT_INVALID");
    const raw = decode(await reader.member(recipe.engine, invFact));
    if (validateSchema("ApprovedEngineInventoryV1", raw).length) fail("PAYLOAD_ENGINE_INPUT_INVALID");
    const original = raw as ApprovedEngineInventoryV1,
        matched = original.engines.filter((e) => e.engineVersion === recipe.target.engineVersion);
    if (matched.length !== 1) fail("PAYLOAD_ENGINE_INPUT_INVALID");
    const entry = requirePresent(matched[0]);
    if (
        entry.compilerVersion !== er.compilerVersion ||
        entry.runnerSdkVersion !== er.runnerSdkVersion ||
        !equal(entry.files, er.files) ||
        !equal(entry.dependencies, er.dependencies) ||
        sha(canonicalBytes(entry)) !== er.entrySha256
    )
        fail("PAYLOAD_ENGINE_INPUT_INVALID");
    paths(er.files.map((f) => f.path));
    let total = 0;
    for (const f of er.files) {
        if (
            !new RegExp(
                "^(package\\.json|package-lock\\.json|dependencies\\.json|engine/compiler\\.tgz|vendor/[a-zA" +
                    "-Z0-9_.-]+\\.tgz)$",
                "",
            ).test(f.path)
        )
            fail("PAYLOAD_ENGINE_INPUT_INVALID");
        total += f.sizeBytes;
        const physical = engine.inventory.files.find((p) => p.path === f.path);
        if (!physical || physical.sizeBytes !== f.sizeBytes || physical.sha256 !== f.sha256)
            fail("PAYLOAD_ENGINE_INPUT_INVALID");
    }
    if (total > 128 * 1024 ** 2) fail("PAYLOAD_LIMIT");
    if (
        !setEqual(
            engine.inventory.files.map((f) => f.path),
            ["inventory.json", ...er.files.map((f) => f.path)],
        ) ||
        ["package.json", "package-lock.json", "dependencies.json", "engine/compiler.tgz"].some(
            (p) => !er.files.some((f) => f.path === p),
        )
    )
        fail("PAYLOAD_ENGINE_INPUT_INVALID");
    const parents = new Set<string>();
    for (const f of engine.inventory.files) {
        let parent = f.path.split("/").slice(0, -1);
        while (parent.length) {
            parents.add(parent.join("/"));
            parent = parent.slice(0, -1);
        }
    }
    if (!setEqual(engine.inventory.directories, [...parents])) fail("PAYLOAD_ENGINE_INPUT_INVALID");
    const deps = requirePresent(engine.inventory.files.find((f) => f.path === "dependencies.json"));
    if (!equal(decode(await reader.member(recipe.engine, deps)), er.dependencies)) fail("PAYLOAD_ENGINE_INPUT_INVALID");
    const linker = dependencies.receipt.linker;
    if (
        linker.sourceLockSha256 !== recipe.source.pnpmLock.sha256 ||
        linker.lockAfterSha256 !== recipe.source.pnpmLock.sha256
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    for (const decision of dependencies.receipt.optionalDecisions) await reader.ref(decision.evidence);
    return {
        sourceBinding: source,
        nodeReceipt: node,
        chromeReceipt: chrome,
        chromeLayout: layout,
        trees: { entries, execution, dependencies, native, engine },
    };
}

/**
 * Third-party native bins use an independent inspection DTO and cannot impersonate VeriQ's two
 * official native artifacts. This binds the real inspection record, target digest, and minimum
 * system declaration, but executes no MachO and does not certify the authenticity of the external
 * inspection tool.
 */
export async function nativeBin(reader: InputReader, ref: Ref, recipe: Recipe, path: string, hash: string) {
    const info = await document<NativeBinInspection>(reader, ref, schemas.nativeBin);
    const parts = info.minimumOs.split(".").map(Number);
    if (
        parts.some((n) => !Number.isSafeInteger(n)) ||
        requirePresent(parts[0]) > 15 ||
        (parts[0] === 15 && (requirePresent(parts[1]) > 0 || (parts[2] ?? 0) > 0)) ||
        info.arch !== recipe.target.arch ||
        info.path !== path ||
        info.sha256 !== hash
    )
        fail("PAYLOAD_BIN_UNSUPPORTED");
    await reader.ref(info.inspectionEvidence);
}
