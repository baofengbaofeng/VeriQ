import { crc32 } from "node:zlib";
import { isNode24Version } from "../src/distribution/node-version.ts";
import { RuntimePayloadError, InputReader, decode, fail, freeze, io, limits, sha } from "./runtime-payload-tree.ts";
import { checked, recipePolicy, schemas, verifyReceipts } from "./runtime-payload-receipts.ts";
import { verifyGraph } from "./runtime-payload-graph.ts";
import type { MacChromeLayout } from "../src/distribution/manifest-v2.ts";

/**
 * The existing input entry continues to re-export the unique error constructor of the underlying tree
 * module, avoiding type consumers switching paths or losing instance-identification compatibility
 * through a duplicate class definition.
 */
export { RuntimePayloadError };

/**
 * A deep readonly mapping freezes both object fields and nested arrays, preventing the caller from
 * modifying the selected source policy while waiting for real file reads. It expresses only data
 * immutability, not execution permission or release approval.
 */
type Frozen<T> = T extends object ? { readonly [K in keyof T]: Frozen<T[K]> } : T;
/**
 * A digest uses the hexadecimal representation of raw bytes, and parsing strictly requires sixty-four
 * lowercase characters. It carries no signature, trust root, or source authentication, and a digest
 * match must not be interpreted as proof of publisher identity.
 */
export type Sha = string;
/**
 * The owning root of a relative path is explicitly specified by the field context, and source,
 * runtime, and input-tree roots must not be conflated. Parsing also limits portable components and
 * depth, and real reading still requires confirming directory identity level by level.
 */
export type Rel = string;
/**
 * A dependency instance id preserves different installation roots and peer contexts of same-name,
 * same-version packages and must not merge them by package name. The reference closure is checked
 * item by item during static-graph verification; the id itself does not prove a real Node resolution
 * result.
 */
export type InstanceId = string;
/**
 * The release architecture is explicitly selected by the caller and accepts only Intel x64 and Apple
 * Silicon arm64. Verification never reads the Linux host architecture as a substitute, and actual
 * target-binary loading must still be accepted separately on native Macs.
 */
export type Arch = "x64" | "arm64";
/**
 * A regular member permission accepts only read-only or owner-writable data modes plus the
 * corresponding executable mode, with the decimal value bound together with inventory byte facts.
 * Group write, global write, and special permission bits are rejected before real reading; repair
 * during copying must not hide bad input.
 */
export type Mode = 292 | 420 | 365 | 493;
/**
 * Length and SHA256 jointly bind the same raw bytes, and the declared length must be a safe
 * non-negative integer bounded by the fixed category budget. An identical digest does not waive the
 * length check, and a canonical JSON digest is computed only at explicitly required entry and
 * package-self-owned-tree locations.
 */
export type Digest = Frozen<{ sizeBytes: number; sha256: Sha }>;
/**
 * An evidence reference's path is relative to inputRoot, and reading requires a single-link regular
 * file with actual length and digest checked. Source copies follow the same rules; a reference cannot
 * hide inside any BoundTree to form a self-hash and cannot follow a symlink to read external
 * content.
 */
export type Ref = Digest & Frozen<{ path: Rel }>;
/**
 * A regular-file fact in a complete tree fixes permissions in addition to Ref, and path is then
 * relative to its own tree root rather than inputRoot. Physical verification checks size, digest,
 * mode, and inode identity item by item; an in-tree file record is never mistaken for an out-of-tree
 * evidence reference.
 */
export type FileFact = Ref & Frozen<{ mode: Mode }>;
/**
 * A logical link preserves path and the original relative target, checked respectively by member-path
 * and bounded-dot-component syntax. This piece allows an explicit bin sourceAlias only in the
 * dependency tree, reads readlink without dereferencing, and Chrome archive links remain outstanding
 * work.
 */
export type LinkFact = Frozen<{ path: Rel; target: string }>;
/**
 * The target fixes platform, both release architectures and products, independent Node, and engine
 * version together; the version is never inferred from a host tool or Electron. expected and recipe
 * must match field by field, and Node must also satisfy the existing stable twenty-four version
 * condition.
 */
export type Target = Frozen<{
    platform: "darwin";
    arch: Arch;
    productVersion: string;
    nodeVersion: string;
    engineVersion: string;
}>;
/**
 * Independent expected values bind the recipe raw digest, target, Git commit declaration, source
 * binding, pnpm lock, and Chrome layout digest. The caller must supply them from an outer review
 * step; the verifier never auto-generates them from the recipe under review or skips semantic
 * comparison because a single hash matches.
 */
export type ExpectedPayloadInputs = Frozen<{
    recipeSha256: Sha;
    target: Target;
    commit: string;
    sourceBindingSha256: Sha;
    pnpmLockSha256: Sha;
    chromeLayoutSha256: Sha;
}>;
/**
 * A tool record preserves the exact name, actual version declaration, tool asset digest, and real
 * evidence reference, and the name set equals the union of base tools and five build tools. Evidence
 * hash agreement only means the reads agree and never means this piece ran or certified that tool.
 */
export type Tool = Frozen<{
    name: "node" | "pnpm" | "tar" | "yauzl" | "vite" | "electron-vite" | "node-gyp" | "clang";
    version: string;
    artifactSha256: Sha;
    evidence: Ref;
}>;
/**
 * The source record fixes the commit declaration separately from the original source archive, the
 * source-file binding document, and the pnpm lock, and all three file kinds are really read. This
 * piece does not expand the source archive; reading the source copy in inputRoot proves only that it
 * matches the binding document's declarations.
 */
export type Source = Frozen<{ commit: string; archive: Ref; binding: Ref; pnpmLock: Ref }>;
/**
 * The source binding lists each source-relative path and raw digest and must include the lock,
 * production source, build configuration, and actual producer. Its commit is cross-checked with the
 * recipe; an externally self-reported document alone cannot replace Git provenance certification or
 * real production build evidence.
 */
export type SourceBindingV1 = Frozen<{
    schemaVersion: 1;
    kind: "SOURCE_BINDING";
    commit: string;
    files: Ref[];
}>;
/**
 * The raw archive reference binds file, format, top-level directory, upstream identity text, and
 * external receipt separately, and Node and Chrome use fixed formats and naming. The URL may only be
 * HTTPS text with no credential, query, or fragment; verification never uses it to start a download
 * or network request.
 */
export type Archive = Frozen<{
    file: Ref;
    format: "tar.gz" | "zip";
    topDirectory: Rel;
    upstream: { url: string; version: string; checksumEvidence: Ref };
    receipt: Ref;
}>;
/**
 * The five tree roles are build entry, eight execution members, production dependencies, product
 * native output, and engine payload, each with an independent kind receipt. The enum controls link
 * and tool rules; a same-shape JSON cannot be swapped among roles and still pass verification.
 */
export type TreeKind = "entries" | "execution" | "dependencies" | "native" | "engine";
/**
 * Tree roots are relative to inputRoot, while inventory and build receipts are independent
 * out-of-tree Refs; the three establish a re-verifiable input relation together. The five roots must
 * not overlap or be case aliases of one another, and a complete tree has no manifest self-exclusion
 * or implicitly ignored extra directory.
 */
export type BoundTree = Frozen<{ root: Rel; inventory: Ref; buildReceipt: Ref }>;
/**
 * The unified recipe fixes source, tools, raw archives, independent Chrome layout, and the five
 * acquired input trees and is the shared data contract of parse and verify. It carries no output
 * directory, extraction option, or executable capability; later assembly must reread and verify all
 * inputs.
 */
export type Recipe = Frozen<{
    schemaVersion: 1;
    kind: "MAC_RUNTIME_PAYLOAD_INPUTS";
    target: Target;
    source: Source;
    tools: Tool[];
    node: Archive;
    chrome: Archive;
    chromeLayout: Ref;
    entries: BoundTree;
    execution: BoundTree;
    dependencies: BoundTree;
    native: BoundTree;
    engine: BoundTree;
}>;
/**
 * Inventory explicitly lists every physical directory, regular file, and allowed logical link, with
 * the three sets mutually exclusive and parents required to close explicitly. Real enumeration rejects
 * unlisted and missing members; the five trees jointly consume fixed entry, link, and content
 * budgets, and each cannot have its allowance relaxed separately.
 */
export type TreeInventory = Frozen<{
    schemaVersion: 1;
    kind: "PAYLOAD_INPUT_TREE";
    treeKind: TreeKind;
    directories: Rel[];
    files: FileFact[];
    links: LinkFact[];
}>;
/**
 * The common build header binds the same commit, source binding, pnpm lock, and Darwin architecture,
 * and points producer and config back to the source file set. Tool names are constrained by each
 * receipt kind's exact set, and commandEvidence proves only the byte identity of external
 * declarations.
 */
export type Build = Frozen<{
    commit: string;
    sourceBindingSha256: Sha;
    pnpmLockSha256: Sha;
    target: { platform: "darwin"; arch: Arch };
    producer: Ref;
    config: Ref;
    toolNames: Tool["name"][];
    commandEvidence: Ref;
}>;
/**
 * Every tree receipt shares the schema, discriminant kind, build header, and inventory raw digest,
 * and later kind-specific bodies add fields on that basis. The inventory digest must correspond to
 * the same BoundTree Ref; a reserialized digest or another tree's inventory cannot substitute.
 */
export type ReceiptBase<K extends string> = Frozen<{
    schemaVersion: 1;
    kind: K;
    build: Build;
    treeInventorySha256: Sha;
}>;
/**
 * An entry import edge preserves the literal specifier, relative/external/built-in classification,
 * resolution target, and whether it is dynamic, and must match the real AST. A relative target points
 * at an entry inventory member, an external target equals the specifier, and built-ins allow only the
 * explicit node allowlist.
 */
export type ModuleEdge = Frozen<{
    specifier: string;
    kind: "relative" | "external" | "builtin";
    target: Rel | string;
    dynamic: boolean;
}>;
/**
 * Entry output lists each real file's role and static import set; beyond the two fixed entrypoints
 * only a chunk or an import-free asset is allowed. The output set must exactly cover the entry-tree
 * files; a receipt cannot omit residual external code or code left out of review.
 */
export type EntryOutput = Frozen<{
    path: Rel;
    kind: "entry" | "chunk" | "asset";
    imports: ModuleEdge[];
}>;
/**
 * The entry build receipt fixes the two entries agent.js and cli.js and lists all artifacts and
 * embedded Workspace source paths. An embedding declaration must correspond to the real source
 * package name and version and cannot exempt an external dependency still present in the output AST.
 */
export type EntriesReceipt = ReceiptBase<"ENTRIES_BUILD"> &
    Frozen<{
        entrypoints: { agent: "agent.js"; cli: "cli.js" };
        outputs: EntryOutput[];
        embeddedWorkspaces: { name: string; version: string; sourcePaths: Rel[] }[];
    }>;
/**
 * The execution source-copy receipt must list exactly eight fixed MJS files, whose sourcePath must
 * point at the existing execution source location. Member hashes match both real output and source
 * binding; controlled Attempt dynamic files do not impersonate extra physical input for this piece.
 */
export type ExecutionReceipt = ReceiptBase<"EXECUTION_SOURCE_COPY"> &
    Frozen<{ members: { path: Rel; sourcePath: Rel; sha256: Sha }[] }>;
/**
 * Product native output fixes target names, source set, explicit macros, target architecture, and the
 * macOS15 declaration, preserving SDK and inspection evidence. The two official artifacts cannot mix
 * in fault source or new macros; actual MachO and build authenticity still require later native
 * acceptance.
 */
export type NativeOutput = Frozen<{
    path: "veriq_private_files.node" | "vault/veriq_agent";
    targetName: "veriq_private_files" | "veriq_agent";
    defines: string[];
    sourceFiles: Ref[];
    sha256: Sha;
    architecture: "x86_64" | "arm64";
    minimumOs: "15.0";
    sdk: { version: string; settingsEvidence: Ref };
    inspectionEvidence: Ref;
}>;
/**
 * The product native build receipt covers only the two official targets, the private-file NodeAPI
 * addon and the independent file-based Keychain helper. A third-party native command such as esbuild
 * must use its own independent inspection record and cannot impersonate these two VeriQ product
 * outputs.
 */
export type NativeReceipt = ReceiptBase<"NATIVE_PRODUCTION_BUILD"> & Frozen<{ outputs: NativeOutput[] }>;
/**
 * A dependency instance keeps the exact installation root, real name/version, lock snapshot text,
 * package body digest, and self-owned-tree canonical digest. Different peer contexts with the same
 * name and version must keep separate instance paths and ids; deduplicating by package name must not
 * lose resolution boundaries.
 */
export type PackageInstance = Frozen<{
    id: InstanceId;
    root: Rel;
    name: string;
    version: string;
    lockSnapshot: string;
    packageJson: Digest;
    ownTreeSha256: Sha;
}>;
/**
 * Each dependency edge preserves the source instance, installation alias, one of four dependency
 * kinds, original requested, and target or explicit absence reason. optional overrides a regular
 * declaration, optional peer is decided by body meta, and a required edge cannot be skipped with null
 * or any arbitrary reason.
 */
export type Edge = Frozen<{
    from: InstanceId;
    alias: string;
    kind: "dependency" | "peer" | "optional" | "optional-peer";
    requested: string;
    to: InstanceId | null;
    absence: "TARGET_NOT_APPLICABLE" | "OPTIONAL_PEER_ABSENT" | null;
}>;
/**
 * Root bindings cover all external literal imports in the real entry and eight execution files and
 * additionally preserve the fixed tsx of the generated root package.json. Consumers use final
 * runtime-relative paths, and only that generated-root exception may temporarily lack a physical
 * input file.
 */
export type RootBinding = Frozen<{ consumer: Rel; specifier: string; to: InstanceId }>;
/**
 * The command plan binds the actual owner, self-owned target, installation-layer alias, replaceable
 * sourceAlias, and target digest, and the JS body cannot be moved to the alias to change relative
 * references. A node launcher's inspection must be null, while a native launcher must supply an
 * independent read inspection record.
 */
export type Bin = Frozen<{
    owner: InstanceId;
    name: string;
    aliasPath: Rel;
    sourceAlias: Rel | null;
    targetPath: Rel;
    targetSha256: Sha;
    launcher: "node" | "native";
    inspection: Ref | null;
}>;
/**
 * A third-party native command inspection record fixes the Darwin architecture, final targetPath,
 * target digest, and system requirement no higher than macOS15 together. The record and
 * inspectionEvidence are both really read, but their self-reported content cannot prove the actual
 * MachO check was executed.
 */
export type NativeBinInspection = Frozen<{
    schemaVersion: 1;
    kind: "NATIVE_BIN_INSPECTION";
    platform: "darwin";
    arch: Arch;
    path: Rel;
    sha256: Sha;
    minimumOs: string;
    inspectionEvidence: Ref;
}>;
/**
 * A resolution declaration preserves from, consumer, specifier, resolvedFile, and to item by item,
 * and the target file must belong to the specified instance's self-owned files. The fixed tsx uses an
 * independent $root source; other sources must still correspond to real entry, execution, or package
 * files, and the missing-consumer exception cannot be generalized.
 */
export type Resolution = Frozen<{
    from: InstanceId | "$root" | "$entry" | "$execution" | "$npm";
    consumer: Rel;
    specifier: string;
    resolvedFile: Rel;
    to: InstanceId;
}>;
/**
 * Static resolution evidence preserves the externally claimed Node version, tool asset digest,
 * target platform architecture, and each result, and all results must close with edges and root
 * bindings. This piece only checks declaration and physical-input agreement, starts no Node resolve,
 * and does not prove external tool execution provenance.
 */
export type GraphProof = Frozen<{
    method: "NODE_RESOLVE";
    nodeVersion: string;
    nodeExecutableSha256: Sha;
    target: { platform: "darwin"; arch: Arch };
    resolutions: Resolution[];
    evidence: Ref;
}>;
/**
 * The dependency graph aggregates instances, declared edges, root consumers, command ownership, and
 * resolution evidence, with every array bounded by frozen caps and unique keys. The outer dependency
 * graph checks real package bodies; the npmGraph in the original Node archive performs only bounded
 * structural and cross-record reference verification and explicitly stays pending.
 */
export type DependencyGraph = Frozen<{
    instances: PackageInstance[];
    edges: Edge[];
    rootBindings: RootBinding[];
    bins: Bin[];
    resolutionProof: GraphProof;
}>;
/**
 * The production dependency receipt binds the complete graph together with the fixed pnpm hoisted
 * offline frozen lock policy and optional-decision evidence. sourceLock and lockAfter must both match
 * the independent source lock, and each optional edge corresponds to exactly one actually read
 * decision evidence.
 */
export type DependenciesReceipt = ReceiptBase<"PRODUCTION_DEPENDENCIES"> &
    Frozen<{
        graph: DependencyGraph;
        linker: {
            name: "pnpm";
            version: "11.25.0";
            mode: "hoisted";
            sourceLockSha256: Sha;
            lockAfterSha256: Sha;
            ignoreScripts: true;
            offline: true;
            frozenLockfile: true;
        };
        optionalDecisions: {
            from: InstanceId;
            alias: string;
            action: "include" | "exclude-target" | "absent-optional-peer";
            evidence: Ref;
        }[];
    }>;
/**
 * The original Node archive receipt fixes the version, nodeMember, npmRoot, npm package declaration,
 * and complete graph declaration, with the archive digest matched by real reading. This piece does
 * not extract npm package bodies, transitive dependencies, or physical links, so schema passing still
 * cannot clear npm content and graph pending.
 */
export type NodeReceipt = Frozen<{
    schemaVersion: 1;
    kind: "NODE_ARCHIVE_INPUT";
    archiveSha256: Sha;
    nodeVersion: string;
    npmVersion: string;
    nodeMember: Rel;
    npmRoot: Rel;
    npmPackageJson: Digest;
    npmGraph: DependencyGraph;
    inputLinks: LinkFact[];
    inspectionEvidence: Ref;
}>;
/**
 * The original Chrome archive receipt fixes the browser version, revision, Playwright version, and
 * independent layout digest, and cross-binds the archive with inspection evidence. Actual ZIP
 * members, CRC, and physical Framework are not yet checked; this static consistency report cannot be
 * labeled as a runnable browser.
 */
export type ChromeReceipt = Frozen<{
    schemaVersion: 1;
    kind: "CHROME_ARCHIVE_INPUT";
    archiveSha256: Sha;
    browserVersion: "158.0.8127.18";
    revision: "1254";
    playwrightVersion: "1.65.0";
    layoutSha256: Sha;
    inspectionEvidence: Ref;
}>;
/**
 * The Chrome layout reuses D3a's MacChromeLayout type and additionally binds the original archive
 * digest and real reviewEvidence. The bundle, main entry, framework roots, and allowed links undergo
 * only controlled structural checking; a layout self-generated from the archive under review is not
 * treated as reviewed input.
 */
export type ChromeLayoutReceipt = Frozen<{
    schemaVersion: 1;
    kind: "CHROME_LAYOUT";
    archiveSha256: Sha;
    layout: MacChromeLayout;
    reviewEvidence: Ref;
}>;
/**
 * Engine dependencies preserve name, exact version, and integrity item by item and must match both
 * the original inventory entry and the real dependencies.json. These source declarations trigger no
 * installation and cannot replace the releaser's approval or signature for an engine version.
 */
export type EngineDependency = Frozen<{ name: string; version: string; integrity: string }>;
/**
 * An engine file uses a raw-byte Ref relative to the engine root, allows only the existing release
 * allowlist, and requires the four basic members. Its root context differs from out-of-tree evidence;
 * verification must read from the observed engine BoundTree and must not reinterpret a path as
 * inputRoot.
 */
export type EngineFile = Ref;
/**
 * The engine receipt distinguishes the inventory.json raw digest from the JCS digest of the single
 * selected version entry and binds version, files, and dependencies item by item. Raw bytes stay
 * unchanged, the existing ApprovedEngineInventoryV1 schema is reused, and no load or promotion flow
 * that grants approval semantics is ever invoked.
 */
export type EngineReceipt = ReceiptBase<"ENGINE_PAYLOAD"> &
    Frozen<{
        engineVersion: string;
        compilerVersion: string;
        runnerSdkVersion: string;
        inventory: { path: "inventory.json"; sizeBytes: number; sha256: Sha };
        entrySha256: Sha;
        files: EngineFile[];
        dependencies: EngineDependency[];
    }>;
/**
 * A single-tree check result preserves the verified inventory, corresponding receipt, the two raw
 * byte digests, and real file/directory/link counts plus total content. It is an immutable fact set
 * for this read-only observation and cannot serve as persistent capability for later assembly to
 * bypass source identity and byte re-verification.
 */
export type TreeInspection<R> = Frozen<{
    inventory: TreeInventory;
    receipt: R;
    inventorySha256: Sha;
    receiptSha256: Sha;
    fileCount: number;
    directoryCount: number;
    linkCount: number;
    fileBytes: number;
}>;
/**
 * The five pending boundaries use a fixed ordered readonly tuple, and the caller has no switch to
 * omit archive members, npm content graph, Chrome physical layout, execution source, or final payload
 * inventory. A compression-file hash already passing does not change any of their states.
 */
export type InspectionPending = readonly [
    "ARCHIVE_MEMBERS",
    "NPM_ARCHIVE_CONTENT_AND_GRAPH",
    "CHROME_PHYSICAL_LAYOUT",
    "TARGET_EXECUTION_AND_PROVENANCE",
    "FINAL_PAYLOAD_V2",
];
/**
 * The total report also returns the frozen recipe, source binding, archive receipts, five-tree
 * results, and deduplicated evidence actually read, fixing static graph state and all pending. Success
 * can block bad input but cannot produce a Runtime candidate directory, signature state, or product
 * ready declaration.
 */
export type InputInspection = Frozen<{
    kind: "MAC_RUNTIME_INPUT_INSPECTION";
    status: "BOUND_INPUTS_STATIC_VERIFIED_ARCHIVES_PENDING";
    recipeSha256: Sha;
    recipe: Recipe;
    sourceBinding: SourceBindingV1;
    nodeReceipt: NodeReceipt;
    chromeReceipt: ChromeReceipt;
    chromeLayout: ChromeLayoutReceipt;
    checkedEvidence: Ref[];
    trees: {
        entries: TreeInspection<EntriesReceipt>;
        execution: TreeInspection<ExecutionReceipt>;
        dependencies: TreeInspection<DependenciesReceipt>;
        native: TreeInspection<NativeReceipt>;
        engine: TreeInspection<EngineReceipt>;
    };
    graphStatus: "STATIC_REFERENCES_VERIFIED";
    pending: InspectionPending;
}>;
/**
 * The fixed error codes cover the unified rejection classification of input and later payload
 * stages, and this piece actually uses the corresponding subset only in the INPUTS stage. Public
 * messages never dynamically concatenate paths, JSON, or commands; only controlled errno may enter
 * causeCode for stable diagnostics.
 */
export type PayloadErrorCode =
    | "PAYLOAD_INPUT_INVALID"
    | "PAYLOAD_EXPECTED_MISMATCH"
    | "PAYLOAD_LIMIT"
    | "PAYLOAD_PATH"
    | "PAYLOAD_COLLISION"
    | "PAYLOAD_SOURCE_CHANGED"
    | "PAYLOAD_ARCHIVE_HASH"
    | "PAYLOAD_ARCHIVE_FORMAT"
    | "PAYLOAD_ARCHIVE_UNSUPPORTED"
    | "PAYLOAD_ARCHIVE_CRC"
    | "PAYLOAD_ARCHIVE_RANGE"
    | "PAYLOAD_ARCHIVE_LINK"
    | "PAYLOAD_TREE_MISMATCH"
    | "PAYLOAD_RECEIPT_MISMATCH"
    | "PAYLOAD_GRAPH_MISMATCH"
    | "PAYLOAD_BIN_UNSUPPORTED"
    | "PAYLOAD_NATIVE_INPUT_INVALID"
    | "PAYLOAD_ENGINE_INPUT_INVALID"
    | "PAYLOAD_DISK_INSUFFICIENT"
    | "PAYLOAD_DESTINATION_EXISTS"
    | "PAYLOAD_CANCELLED"
    | "PAYLOAD_IO"
    | "PAYLOAD_STATIC_VERIFY_FAILED"
    | "PAYLOAD_COMMIT_UNCONFIRMED";
/**
 * Cleanup state follows the unified payload contract, but this pure-read piece defaults to
 * NOT_NEEDED and has no candidate directory to delete. A CLI second signal or shutdown-deadline
 * timeout can only explicitly report INCOMPLETE and cannot claim an unconfirmed handle state was
 * safely closed.
 */
export type Cleanup = "NOT_NEEDED" | "CONFIRMED" | "INCOMPLETE";
/**
 * Stage identifiers keep the unified contract shared with later archive, copy, verification, and
 * publication stages, and every error in this piece is always INPUTS. The public type fully preserves
 * compatibility for future error identification but exports no unimplemented intake or stage callable
 * entry.
 */
export type Phase = "INPUTS" | "INTAKE" | "COPY" | "VERIFY" | "PUBLISH";

/**
 * Pure parsing copies raw bytes before any async operation and independently validates expected
 * fields; after digest matching it still checks target and source policy item by item. A returned
 * deeply frozen recipe only means structure and independent source binding hold; all reference bodies
 * await real verification.
 */
export function parseRuntimePayloadInputs(bytes: Uint8Array, expected: ExpectedPayloadInputs): Recipe {
    return admitRuntimePayloadInputs(bytes, expected).recipe;
}
/**
 * The admission function copies caller bytes first and then takes an independent expected snapshot,
 * rejecting accessors and non-JSON types and never freezing the caller's object. Error policy is fixed
 * before the first await, so even if the caller later rewrites all original objects the policy cannot
 * be replaced.
 */
export function admitRuntimePayloadInputs(bytes: Uint8Array, expected: ExpectedPayloadInputs) {
    if (!(bytes instanceof Uint8Array)) fail("PAYLOAD_INPUT_INVALID");
    if (bytes.byteLength > limits.json) fail("PAYLOAD_LIMIT");
    const snapshot = Uint8Array.from(bytes);
    schemas.expected(expected);
    const policy = checked<ExpectedPayloadInputs>(JSON.parse(JSON.stringify(expected)), schemas.expected);
    const digest = sha(snapshot);
    if (digest !== policy.recipeSha256) fail("PAYLOAD_EXPECTED_MISMATCH");
    const recipe = checked<Recipe>(decode(snapshot), schemas.recipe);
    recipePolicy(recipe, policy);
    return { recipe, recipeSha256: digest, bytes: snapshot, expected: policy };
}
/**
 * The verification entry admits the recipe itself and synchronously snapshots the input root and
 * cancellation signal, then reads every reference and complete tree byte by byte, and finally
 * rechecks source identity. The report keeps the fixed five pending items and does not claim expanded
 * content or execution provenance was checked because a compressed-file digest passed.
 */
export async function verifyRuntimePayloadInputs(
    bytes: Uint8Array,
    expected: ExpectedPayloadInputs,
    options: { inputRoot: string; signal?: AbortSignal },
): Promise<InputInspection> {
    const inputRoot = options?.inputRoot,
        signal = options?.signal;
    const { recipe, recipeSha256 } = admitRuntimePayloadInputs(bytes, expected);
    if (typeof inputRoot !== "string" || (signal !== undefined && !(signal instanceof AbortSignal)))
        fail("PAYLOAD_INPUT_INVALID");
    if (!isNode24Version(process.versions.node) || typeof crc32 !== "function") fail("PAYLOAD_INPUT_INVALID");
    const reader = new InputReader(inputRoot, signal, [
        recipe.entries.root,
        recipe.execution.root,
        recipe.dependencies.root,
        recipe.native.root,
        recipe.engine.root,
    ]);
    try {
        await reader.initialize();
        const verified = await verifyReceipts(recipe, reader);
        await verifyGraph(recipe, reader, verified.trees, verified.nodeReceipt);
        await reader.finish();
        return freeze({
            kind: "MAC_RUNTIME_INPUT_INSPECTION",
            status: "BOUND_INPUTS_STATIC_VERIFIED_ARCHIVES_PENDING",
            recipeSha256,
            recipe,
            ...verified,
            checkedEvidence: [...reader.checked.values()].sort((a, b) => (a.path < b.path ? -1 : 1)),
            graphStatus: "STATIC_REFERENCES_VERIFIED",
            pending: [
                "ARCHIVE_MEMBERS",
                "NPM_ARCHIVE_CONTENT_AND_GRAPH",
                "CHROME_PHYSICAL_LAYOUT",
                "TARGET_EXECUTION_AND_PROVENANCE",
                "FINAL_PAYLOAD_V2",
            ],
        });
    } catch (error) {
        reader.abort();
        io(error);
    }
}
