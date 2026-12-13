import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, readdir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { finished as finishedStream } from "node:stream/promises";
import { canonicalBytes } from "@veriq/contracts";
import type { ArchiveTransaction } from "./runtime-payload-transaction.ts";
import {
    InputReader,
    contentLimit,
    decode,
    fail,
    freeze,
    io,
    limits,
    paths,
    relative,
    sha,
} from "./runtime-payload-tree.ts";
import { checked, document, equal, schemas, setEqual } from "./runtime-payload-receipts.ts";
import { assetBytes, writeAssetJson } from "./runtime-assets-observation.ts";
import { scanRuntimeLiteralImports, classifyRuntimeModuleEdge } from "./runtime-payload-graph.ts";
import {
    RuntimePayloadError,
    type BoundTree,
    type Build,
    type EntriesReceipt,
    type ExecutionReceipt,
    type FileFact,
    type Ref,
    type SourceBindingV1,
    type TreeInventory,
} from "./runtime-payload-inputs.ts";

/**
 * Host actions receive only fixed real command arguments, and the caller should hand them unchanged
 * to the existing runBoundedAssetCli; this interface grants no arbitrary transaction write
 * authority. Start and end times are recorded by the producer at the real call boundary rather than
 * declared successful in advance.
 */
export type HostBuildInvocation = Readonly<{
    executable: string;
    args: readonly string[];
    cwd: string;
    timeoutMs: number;
}>;
/**
 * Observation retains every settlement fact and raw output of the existing bounded process manager,
 * and an unknown close, signal, error, timeout, or truncation can never become success. The direct
 * child's close does not mean arbitrary descendants are empty, and the caller still owns the actual
 * child process and build-directory lifecycle.
 */
export type HostBuildObservation = Readonly<{
    stdout: Buffer;
    stderr: Buffer;
    exit: number | null;
    signal: string | null;
    timedOut: boolean;
    truncated: boolean;
    closeConfirmed: boolean;
    admitted: boolean;
    pid: number | null;
    error: string | null;
}>;
/**
 * The input reuses existing source and build fields, and the independent empty directory is held by
 * the caller and must not lie inside the source or transaction. Action identity and all metadata are
 * copied before the first wait; host tools are only for local builds, and a Darwin target declaration
 * never impersonates a local-platform fact.
 */
export type EntryInputOptions = Readonly<{
    source: SourceBindingV1;
    entries: Omit<Build, "commandEvidence">;
    execution: Omit<Build, "commandEvidence">;
    buildRoot: string;
    hostBuild: Readonly<{
        executable: string;
        viteCli: string;
        timeoutMs: number;
        run: (invocation: HostBuildInvocation) => Promise<HostBuildObservation>;
    }>;
}>;

const producerPath = "runtime/scripts/runtime-payload-entries.ts",
    configPath = "runtime/runtime.vite.config.mjs",
    tracePath = ".veriq-entry-trace.json",
    executionNames = [
        "worker",
        "provider",
        "compile-entry",
        "archive",
        "controlled-command",
        "controlled-child",
        "controlled-child-protocol",
        "controlled-child-preload",
    ].map((name) => `${name}.mjs`);
type Output = {
    path: string;
    kind: "entry" | "chunk" | "asset";
    sizeBytes: number;
    sha256: string;
};
type Observation = { sources: string[]; outputs: Output[] };

/**
 * The fixed prefix is removed exactly once when a transaction reference becomes a consumer
 * reference, with length and digest fully preserved. The original source path therefore still matches
 * SourceBinding, and an in-tree file or a six-hundred-permission copy of the wrong root directory
 * cannot be packaged as a valid evidence reference.
 */
function consumerRef(ref: Ref): Ref {
    if (!ref.path.startsWith("views/")) fail("PAYLOAD_PATH");
    return { ...ref, path: ref.path.slice("views/".length) };
}

/**
 * Held-file comparison records inode, device, permissions, link count, length, and nanosecond time,
 * and these must match before and after copying. This only detects actually observed changes and
 * does not claim ordinary JavaScript can prevent a malicious same-user replacement of a parent
 * directory between two observation boundaries.
 */
function same(a: BigIntStats, b: BigIntStats) {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.mode === b.mode &&
        a.nlink === b.nlink &&
        a.size === b.size &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs
    );
}

/**
 * Source and settled output flow uniformly through a single-link regular-file descriptor into the
 * existing transaction, and the expected source is still given to write for size and digest
 * verification. Chunk size follows the system stream limit, and a close failure preserves the first
 * error and is recorded on the transaction, avoiding a false safe-cleanup claim.
 */
async function copyFile(work: ArchiveTransaction, full: string, destination: string, expected?: Ref) {
    const before = await lstat(full, { bigint: true });
    if (
        !before.isFile() ||
        before.nlink !== 1n ||
        ![0o400, 0o600, 0o444, 0o644].includes(Number(before.mode & 0o7777n))
    )
        fail("PAYLOAD_TREE_MISMATCH");
    if (before.size > BigInt(contentLimit(destination))) fail("PAYLOAD_LIMIT");
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let primary: unknown;
    let closeError: unknown;
    let result: Ref;
    try {
        if (!same(before, await handle.stat({ bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
        const stream = handle.createReadStream({
            autoClose: false,
            highWaterMark: 64 * 1024,
            signal: work.signal,
        });
        const closed = finishedStream(stream);
        closed.catch(() => {});
        try {
            const ref = await work.write(destination, stream, expected);
            await closed;
            if (
                !same(before, await handle.stat({ bigint: true })) ||
                !same(before, await lstat(full, { bigint: true }))
            )
                fail("PAYLOAD_SOURCE_CHANGED");
            result = consumerRef(ref);
        } finally {
            if (!stream.readableEnded) stream.destroy();
            await closed.catch(() => {});
        }
    } catch (error) {
        primary = error;
        throw error;
    } finally {
        try {
            await handle.close();
        } catch (error) {
            work.noteCloseFailure();
            if (!primary) closeError = error;
        }
    }
    if (closeError !== undefined) throw closeError;
    return result;
}

/**
 * The build directory accepts only a real absolute path with fixed seven-hundred permissions, must
 * be empty on first admission, and must not overlap the source or the whole transaction parent root.
 * The initializing reader reuses the step-by-step no-link check, and after settlement it compares
 * only the same root identity while allowing authorized new Vite content.
 */
async function admitBuildRoot(work: ArchiveTransaction, root: string) {
    if (!isAbsolute(root) || resolve(root) !== root) fail("PAYLOAD_PATH");
    for (const other of [work.inputRoot, work.outputParent]) {
        const fixed = resolve(other);
        if (root === fixed || root.startsWith(fixed + "/") || fixed.startsWith(root + "/")) fail("PAYLOAD_PATH");
    }
    const reader = new InputReader(root, work.signal, []);
    await reader.initialize();
    const info = await lstat(root, { bigint: true });
    if (Number(info.mode & 0o7777n) !== 0o700) fail("PAYLOAD_PATH");
    const directory = await opendir(root);
    try {
        if (await directory.read()) fail("PAYLOAD_PATH");
    } finally {
        await directory.close();
    }
    await reader.finish();
    return info;
}

/**
 * All source files must keep their original paths and must not occupy the two-tree or metadata
 * prefixes. The complete source declaration is admitted first under fixed content and total
 * budgets, and production and configuration references may use only real references in the same
 * SourceBinding; trust is never derived from a self-reported name.
 */
function sourcePolicy(
    source: SourceBindingV1,
    entries: Omit<Build, "commandEvidence">,
    execution: Omit<Build, "commandEvidence">,
) {
    checked(source, schemas.source);
    paths(source.files.map((file) => file.path));
    let bytes = 0;
    for (const ref of source.files) {
        if (["entries", "execution", "input-evidence"].includes(requirePresent(ref.path.split("/")[0]).toLowerCase()))
            fail("PAYLOAD_PATH");
        if (ref.sizeBytes > contentLimit(ref.path)) fail("PAYLOAD_LIMIT");
        bytes += ref.sizeBytes;
    }
    if (source.files.length > limits.entries || bytes > limits.total) fail("PAYLOAD_LIMIT");
    const sourceBytes = canonicalBytes(source);
    if (sourceBytes.length > limits.json) fail("PAYLOAD_LIMIT");
    const binding = sha(sourceBytes),
        lock = source.files.find((ref) => ref.path === "pnpm-lock.yaml");
    for (const build of [entries, execution]) {
        if (
            !lock ||
            build.commit !== source.commit ||
            build.sourceBindingSha256 !== binding ||
            build.pnpmLockSha256 !== lock.sha256 ||
            build.target.platform !== "darwin" ||
            !["arm64", "x64"].includes(build.target.arch)
        )
            fail("PAYLOAD_RECEIPT_MISMATCH");
        for (const ref of [build.producer, build.config])
            if (
                !equal(
                    source.files.find((file) => file.path === ref.path),
                    ref,
                )
            )
                fail("PAYLOAD_RECEIPT_MISMATCH");
    }
    if (
        !equal(entries.target, execution.target) ||
        !setEqual(entries.toolNames, ["node", "vite"]) ||
        !setEqual(execution.toolNames, ["node"]) ||
        entries.producer.path !== producerPath ||
        entries.config.path !== configPath ||
        execution.producer.path !== producerPath ||
        execution.config.path !== producerPath
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    for (const path of [
        "runtime/src/agent/desktop-entry.ts",
        "runtime/src/cli.ts",
        "runtime/package.json",
        ...executionNames.map((name) => `runtime/src/execution/${name}`),
    ])
        if (!source.files.some((file) => file.path === path)) fail("PAYLOAD_RECEIPT_MISMATCH");
}

/**
 * The internal trace's field set and output roles are strictly bounded; because it is not a public
 * receipt, it still cannot accept extra protocol fields, duplicate paths, or path escapes. The source
 * list is only a real module observation awaiting cross-verification and must later match held sources
 * and the workspace manifest item by item.
 */
function observation(value: unknown): Observation {
    if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).sort().join(",") !== "outputs,sources"
    )
        fail("PAYLOAD_INPUT_INVALID");
    const trace = value as Observation;
    if (
        !Array.isArray(trace.sources) ||
        !Array.isArray(trace.outputs) ||
        trace.sources.length > limits.entries ||
        trace.outputs.length > limits.entries
    )
        fail("PAYLOAD_LIMIT");
    for (const source of trace.sources) {
        relative(source);
        if (/^(?:desktop|web)\//.test(source)) fail("PAYLOAD_RECEIPT_MISMATCH");
    }
    paths(trace.sources);
    for (const output of trace.outputs) {
        if (
            !output ||
            Object.keys(output).sort().join(",") !== "kind,path,sha256,sizeBytes" ||
            !["entry", "chunk", "asset"].includes(output.kind) ||
            !Number.isSafeInteger(output.sizeBytes) ||
            output.sizeBytes < 0 ||
            !/^[a-f0-9]{64}$/.test(output.sha256)
        )
            fail("PAYLOAD_INPUT_INVALID");
        relative(output.path);
        if (output.path === tracePath) fail("PAYLOAD_COLLISION");
    }
    paths(trace.outputs.map((output) => output.path));
    if (
        !setEqual(
            trace.outputs.filter((output) => output.kind === "entry").map((output) => output.path),
            ["agent.js", "cli.js"],
        )
    )
        fail("PAYLOAD_RECEIPT_MISMATCH");
    return trace;
}

/**
 * The actual filesystem after settlement must correspond exactly to the Rollup observation, and
 * regular directories are listed one by one in the inventory with no extra empty directory accepted.
 * Scanning runs only after a confirmed successful close; links, hard links, special files, and
 * dangerous permissions cannot enter the tree through normalized copying.
 */
async function outputFiles(work: ArchiveTransaction, root: string, trace: Observation) {
    const files: string[] = [],
        directories: string[] = [];
    const observations = new Map<string, BigIntStats>();
    let bytes = 0,
        count = 0;
    const walk = async (path: string): Promise<void> => {
        work.check();
        if (++count > limits.entries) fail("PAYLOAD_LIMIT");
        if (path) relative(path);
        const full = join(root, path),
            info = await lstat(full, { bigint: true });
        observations.set(full, info);
        if (info.isDirectory()) {
            if (path && ![0o700, 0o755, 0o555].includes(Number(info.mode & 0o7777n))) fail("PAYLOAD_TREE_MISMATCH");
            if (path) directories.push(path);
            const directory = await opendir(full);
            for await (const entry of directory) await walk(path ? `${path}/${entry.name}` : entry.name);
        } else {
            if (
                !info.isFile() ||
                info.nlink !== 1n ||
                ![0o400, 0o600, 0o444, 0o644].includes(Number(info.mode & 0o7777n))
            )
                fail("PAYLOAD_TREE_MISMATCH");
            if (info.size > BigInt(contentLimit(path))) fail("PAYLOAD_LIMIT");
            bytes += Number(info.size);
            if (bytes > limits.total) fail("PAYLOAD_LIMIT");
            files.push(path);
        }
    };
    await walk("");
    paths([...directories, ...files], directories);
    if (!setEqual(files, [tracePath, ...trace.outputs.map((output) => output.path)])) fail("PAYLOAD_TREE_MISMATCH");
    const parents = new Set<string>();
    for (const file of files)
        for (let parent = dirname(file); parent !== "."; parent = dirname(parent)) parents.add(parent);
    if (!setEqual(directories, [...parents])) fail("PAYLOAD_TREE_MISMATCH");
    const finish = async () => {
        for (const [path, before] of observations)
            if (!same(before, await lstat(path, { bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
    };
    return { directories: directories.sort(), finish };
}

/**
 * Tool files are streamed through the held real installation descriptor to verify identity and bytes,
 * and the Vite CLI, actual Node modules, and package manifests are bound separately. Hard links and
 * private permissions of pnpm-installed tools are allowed, but this host qualification is not raised
 * to a payload rule or transitive-dependency certification.
 * The private installation's 0700 is preserved at its actual mode and only the exact set of tool
 * files is added; source, output, and archive permissions are still verified by their own gates.
 */
async function hostTools(work: ArchiveTransaction, source: SourceBindingV1, host: EntryInputOptions["hostBuild"]) {
    if (
        !Number.isSafeInteger(host.timeoutMs) ||
        host.timeoutMs <= 0 ||
        host.timeoutMs > 16 * 60000 ||
        typeof host.run !== "function"
    )
        fail("PAYLOAD_INPUT_INVALID");
    const executable = await realpath(host.executable),
        nodePath = await realpath(process.execPath),
        cli = await realpath(host.viteCli);
    if (executable !== nodePath || host.viteCli !== join(work.inputRoot, "runtime/node_modules/vite/bin/vite.js"))
        fail("PAYLOAD_RECEIPT_MISMATCH");
    const observations = new Map<string, BigIntStats>();
    const read = async (full: string, collect: boolean) => {
        const fixed = await realpath(full);
        const info = await lstat(fixed, { bigint: true });
        if (
            !info.isFile() ||
            info.nlink < 1n ||
            ![0o400, 0o600, 0o444, 0o644, 0o555, 0o700, 0o755].includes(Number(info.mode & 0o7777n)) ||
            info.size > BigInt(collect ? limits.package : limits.file)
        )
            fail("PAYLOAD_LIMIT");
        // The host Node is usually larger than the ordinary script budget, so real identity reading
        // uses a fixed file cap and streams the digest. The tool itself is not a source snapshot and
        // is not copied into the input view, avoiding disguising a local executable as release
        // payload.
        const handle = await open(fixed, constants.O_RDONLY | constants.O_NOFOLLOW);
        const digest = createHash("sha256"),
            chunks: Buffer[] = [];
        let count = 0;
        try {
            if (!same(info, await handle.stat({ bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
            for await (const chunk of handle.createReadStream({
                autoClose: false,
                highWaterMark: 64 * 1024,
            })) {
                work.check();
                count += chunk.length;
                if (count > Number(info.size)) fail("PAYLOAD_SOURCE_CHANGED");
                digest.update(chunk);
                if (collect) chunks.push(chunk);
            }
            if (
                count !== Number(info.size) ||
                !same(info, await handle.stat({ bigint: true })) ||
                !same(info, await lstat(fixed, { bigint: true }))
            )
                fail("PAYLOAD_SOURCE_CHANGED");
        } finally {
            await handle.close();
        }
        observations.set(fixed, info);
        return {
            identity: {
                path: fixed,
                sizeBytes: count,
                sha256: digest.digest("hex"),
                mode: Number(info.mode & 0o7777n),
                links: Number(info.nlink),
            },
            bytes: collect ? Buffer.concat(chunks) : Buffer.alloc(0),
        };
    };
    const node = await read(executable, false),
        vite = await read(cli, false),
        packageFile = await read(resolve(dirname(cli), "../package.json"), true),
        module = await read(resolve(dirname(cli), "../dist/node/index.js"), false);
    const pkg = decode(packageFile.bytes) as { name?: unknown; version?: unknown };
    const declaredRef = requirePresent(source.files.find((ref) => ref.path === "runtime/package.json"));
    const sourceReader = new InputReader(work.inputRoot, work.signal, []);
    await sourceReader.initialize();
    const declared = decode(await sourceReader.ref(declaredRef, true)) as {
        devDependencies?: Record<string, unknown>;
    };
    if (pkg.name !== "vite" || typeof pkg.version !== "string" || declared.devDependencies?.vite !== pkg.version)
        fail("PAYLOAD_RECEIPT_MISMATCH");
    const finish = async () => {
        await sourceReader.finish();
        for (const [path, before] of observations)
            if (!same(before, await lstat(path, { bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
    };
    return {
        finish,
        executable,
        cli,
        tools: [
            { name: "node", version: process.version, files: [node.identity] },
            {
                name: "vite",
                version: pkg.version,
                files: [vite.identity, module.identity, packageFile.identity],
            },
        ],
    };
}

/**
 * Workspace ownership finds the nearest physical manifest from the real resolved module and
 * requires a binding reference at the same path; a farther decoy cannot be picked from the binding
 * list. Name and version are read only from that manifest's raw bytes, all modules must still
 * belong to controlled source, and JSON and pre-transpilation TypeScript are recorded alike.
 */
async function embedded(
    source: SourceBindingV1,
    reader: InputReader,
    trace: Observation,
): Promise<EntriesReceipt["embeddedWorkspaces"]> {
    const refs = new Map(source.files.map((ref) => [ref.path, ref])),
        groups = new Map<string, { name: string; version: string; sourcePaths: string[] }>();
    for (const path of trace.sources) {
        if (!refs.has(path) || path.split("/").includes("node_modules")) fail("PAYLOAD_RECEIPT_MISMATCH");
        await reader.ref(requirePresent(refs.get(path)), false, contentLimit(path), false);
        let manifest: Ref | undefined;
        // Manifest existence is decided by the real source directories: a nearest manifest that
        // exists but is unbound must be rejected immediately with no fallback. The module read above
        // already observed all parent directories, so later addition or removal of a nearer manifest
        // is also caught during those directories' identity finalization, avoiding checking only the
        // chosen manifest's bytes.
        for (let parent = dirname(path); ; parent = dirname(parent)) {
            const candidate = parent === "." ? "package.json" : `${parent}/package.json`;
            let present = false;
            try {
                await lstat(join(reader.root, candidate));
                present = true;
            } catch (error) {
                if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) io(error);
            }
            if (present) {
                manifest = refs.get(candidate);
                if (!manifest) fail("PAYLOAD_RECEIPT_MISMATCH");
                break;
            }
            if (parent === ".") break;
        }
        if (!manifest) fail("PAYLOAD_RECEIPT_MISMATCH");
        const pkg = decode(await reader.ref(manifest, true, limits.package, false)) as {
            name?: unknown;
            version?: unknown;
        };
        if (typeof pkg.name !== "string") fail("PAYLOAD_RECEIPT_MISMATCH");
        if (!pkg.name.startsWith("@veriq/") || pkg.name === "@veriq/runtime") continue;
        if (typeof pkg.version !== "string") fail("PAYLOAD_RECEIPT_MISMATCH");
        const group = groups.get(manifest.path) ?? {
            name: pkg.name,
            version: pkg.version,
            sourcePaths: [],
        };
        group.sourcePaths.push(path);
        groups.set(manifest.path, group);
    }
    if (!trace.sources.includes("runtime/src/agent/desktop-entry.ts") || !trace.sources.includes("runtime/src/cli.ts"))
        fail("PAYLOAD_RECEIPT_MISMATCH");
    return [...groups.values()]
        .map((group) => ({ ...group, sourcePaths: group.sourcePaths.sort() }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The temporary entry view lives only in the caller-initialized and exclusively owned work
 * transaction, using the fixed views root and the two existing BoundTrees. This function does not
 * publish, clean up, set runtime policy, or generate Expected; whether paths remain valid after the
 * callback returns is still the external owner's responsibility.
 */
export async function withEntryInputViews<T>(
    work: ArchiveTransaction,
    options: EntryInputOptions,
    consume: (inputRoot: string, trees: Readonly<{ entries: BoundTree; execution: BoundTree }>) => Promise<T>,
): Promise<T> {
    const metadata = freeze(
            structuredClone({
                source: options.source,
                entries: options.entries,
                execution: options.execution,
            }),
        ),
        buildRoot = options.buildRoot,
        host = Object.freeze({
            executable: options.hostBuild.executable,
            viteCli: options.hostBuild.viteCli,
            timeoutMs: options.hostBuild.timeoutMs,
            run: options.hostBuild.run,
        });
    sourcePolicy(metadata.source, metadata.entries, metadata.execution);
    if (work.profile !== "work" || work.committed || typeof consume !== "function") fail("PAYLOAD_INPUT_INVALID");
    work.check();
    await work.audit();
    if ((await readdir(join(work.scratch, "views"))).length) fail("PAYLOAD_PATH");
    const rootIdentity = await admitBuildRoot(work, buildRoot),
        source = new InputReader(work.inputRoot, work.signal, []);
    await source.initialize();
    for (const ref of metadata.source.files) await source.ref(ref, false, contentLimit(ref.path), false);
    const tools = await hostTools(work, metadata.source, host);
    const invocation = freeze({
        executable: tools.executable,
        args: [
            tools.cli,
            "build",
            "--config",
            join(work.inputRoot, configPath),
            "--configLoader",
            "native",
            "--outDir",
            buildRoot,
        ],
        cwd: join(work.inputRoot, "runtime"),
        timeoutMs: host.timeoutMs,
    });
    const started = new Date().toISOString(),
        observed = await host.run(invocation),
        finished = new Date().toISOString();
    // An unconfirmed close never leads to reading the build directory or audit output again, and the
    // error code preserves the action's real first error. Observation is supplied only by the caller;
    // its direct-child close is not raised to arbitrary-descendant cleanup, and the failure path does
    // not delete scratch on the caller's behalf.
    if (
        observed.closeConfirmed !== true ||
        observed.admitted !== true ||
        observed.exit !== 0 ||
        observed.signal !== null ||
        observed.error !== null ||
        observed.timedOut !== false ||
        observed.truncated !== false
    )
        throw new RuntimePayloadError(
            "PAYLOAD_IO",
            observed.error ?? "HOST_BUILD_FAILED",
            observed.closeConfirmed === true ? "NOT_NEEDED" : "INCOMPLETE",
        );
    if (
        !Buffer.isBuffer(observed.stdout) ||
        !Buffer.isBuffer(observed.stderr) ||
        observed.stdout.length > 65536 ||
        observed.stderr.length > limits.json
    )
        fail("PAYLOAD_LIMIT");
    if (!Number.isSafeInteger(observed.pid) || requirePresent(observed.pid) <= 0) fail("PAYLOAD_INPUT_INVALID");
    const result = {
        ...observed,
        stdout: Buffer.from(observed.stdout),
        stderr: Buffer.from(observed.stderr),
    };
    const settledRoot = await lstat(buildRoot, { bigint: true });
    if (
        !settledRoot.isDirectory() ||
        settledRoot.dev !== rootIdentity.dev ||
        settledRoot.ino !== rootIdentity.ino ||
        settledRoot.mode !== rootIdentity.mode
    )
        fail("PAYLOAD_SOURCE_CHANGED");
    for (const ref of metadata.source.files) await source.ref(ref, false, contentLimit(ref.path), false);
    const outputReader = new InputReader(buildRoot, work.signal, []);
    await outputReader.initialize();
    const trace = observation(decode(await outputReader.input(tracePath))),
        observedOutputs = await outputFiles(work, buildRoot, trace),
        directories = observedOutputs.directories,
        workspaces = await embedded(metadata.source, source, trace);
    await work.plan(
        metadata.source.files.reduce((sum, ref) => sum + ref.sizeBytes, 0) +
            trace.outputs.reduce((sum, output) => sum + output.sizeBytes, 0) +
            executionNames.reduce(
                (sum, name) =>
                    sum +
                    requirePresent(metadata.source.files.find((ref) => ref.path === `runtime/src/execution/${name}`))
                        .sizeBytes,
                0,
            ),
        metadata.source.files.length + trace.outputs.length + executionNames.length,
    );
    const entryFiles: FileFact[] = [],
        executionFiles: FileFact[] = [];
    await work.mkdir("views/entries");
    await work.mkdir("views/execution");
    for (const directory of directories) await work.mkdir(`views/entries/${directory}`);
    for (const output of trace.outputs) {
        const ref = await copyFile(work, join(buildRoot, output.path), `views/entries/${output.path}`, output),
            file = { ...ref, path: output.path, mode: 0o644 as const };
        entryFiles.push(file);
    }
    // The raw file snapshot keeps the complete relative paths from the binding, all outside the two
    // trees. The eight execution files separately record the start and end of the real in-process
    // copy; the fixed copy policy lives in this producer rather than falsely claiming execution by
    // Vite configuration.
    const copyStarted = new Date().toISOString();
    for (const name of executionNames) {
        const ref = requirePresent(metadata.source.files.find((file) => file.path === `runtime/src/execution/${name}`));
        const copied = await copyFile(work, join(work.inputRoot, ref.path), `views/execution/${name}`, ref);
        executionFiles.push({ ...copied, path: name, mode: 0o644 });
    }
    const copyFinished = new Date().toISOString();
    for (const ref of metadata.source.files)
        await copyFile(work, join(work.inputRoot, ref.path), `views/${ref.path}`, ref);
    const json = async (path: string, value: unknown) =>
        consumerRef(await writeAssetJson(work, `views/input-evidence/${path}`, value));
    const stdout = consumerRef(await work.write("views/input-evidence/vite.stdout", assetBytes(result.stdout))),
        stderr = consumerRef(await work.write("views/input-evidence/vite.stderr", assetBytes(result.stderr)));
    const command = await json("entries-command.json", {
        operation: "VITE_BUILD",
        invocation,
        started,
        finished,
        host: { platform: process.platform, arch: process.arch },
        tools: tools.tools,
        observation: { ...result, stdout, stderr },
    });
    const copy = await json("execution-copy.json", {
        operation: "IN_PROCESS_SOURCE_COPY",
        started: copyStarted,
        finished: copyFinished,
        host: { platform: process.platform, arch: process.arch, pid: process.pid },
        node: tools.tools[0],
        producer: metadata.execution.producer,
        members: executionNames,
    });
    const sourceBindingRef = await json("source-binding.json", metadata.source),
        traceRef = await json("vite-observation.json", trace);
    const entryInventory: TreeInventory = checked(
            {
                schemaVersion: 1,
                kind: "PAYLOAD_INPUT_TREE",
                treeKind: "entries",
                directories,
                files: entryFiles.sort((a, b) => a.path.localeCompare(b.path)),
                links: [],
            },
            schemas.inventory,
        ),
        executionInventory: TreeInventory = checked(
            {
                schemaVersion: 1,
                kind: "PAYLOAD_INPUT_TREE",
                treeKind: "execution",
                directories: [],
                files: executionFiles.sort((a, b) => a.path.localeCompare(b.path)),
                links: [],
            },
            schemas.inventory,
        );
    const inventoryRefs = {
        entries: await json("entries-inventory.json", entryInventory),
        execution: await json("execution-inventory.json", executionInventory),
    };
    const viewRoot = join(work.scratch, "views"),
        view = new InputReader(viewRoot, work.signal, ["entries", "execution"]);
    // Output imports are re-analyzed from the real copied bytes, and all JS assets are likewise bound
    // by the fixed script budget. The original classifier is reused first, then non-embedded external
    // VeriQ workspace edges are additionally rejected; an external regular package's target always
    // keeps its original specifier.
    const scripts = trace.outputs.filter((output) => output.kind !== "asset" || /\.(?:js|mjs|cjs)$/.test(output.path));
    if (
        scripts.some((output) => output.sizeBytes > limits.javascript) ||
        scripts.reduce((sum, output) => sum + output.sizeBytes, 0) > limits.javascriptTotal
    )
        fail("PAYLOAD_LIMIT");
    const outputs: EntriesReceipt["outputs"][number][] = [];
    // The whole-view reader is not initialized until all subsequent document writes finish; a reader
    // covering only the completed entry subtree first analyzes the copied bytes. The final reader
    // rechecks the tree and all external evidence after complete writing, avoiding mistaking its own
    // normal metadata additions for a source change.
    const codeReader = new InputReader(join(viewRoot, "entries"), work.signal, []);
    await codeReader.initialize();
    for (const output of trace.outputs) {
        const file = requirePresent(entryFiles.find((file) => file.path === output.path));
        const code = scripts.includes(output) ? await codeReader.ref(file, true, limits.javascript, false) : undefined;
        const imports = code
            ? scanRuntimeLiteralImports(code, output.path).map((fact) =>
                  classifyRuntimeModuleEdge(fact, output.path, entryFiles),
              )
            : [];
        if (
            (output.kind === "asset" && imports.length) ||
            imports.some((edge) => edge.kind === "external" && edge.specifier.startsWith("@veriq/"))
        )
            fail("PAYLOAD_GRAPH_MISMATCH");
        outputs.push({ path: output.path, kind: output.kind, imports });
    }
    const entriesReceipt: EntriesReceipt = checked(
            {
                schemaVersion: 1,
                kind: "ENTRIES_BUILD",
                build: { ...metadata.entries, commandEvidence: command },
                treeInventorySha256: inventoryRefs.entries.sha256,
                entrypoints: { agent: "agent.js", cli: "cli.js" },
                outputs,
                embeddedWorkspaces: workspaces,
            },
            schemas.entries,
        ),
        executionReceipt: ExecutionReceipt = checked(
            {
                schemaVersion: 1,
                kind: "EXECUTION_SOURCE_COPY",
                build: { ...metadata.execution, commandEvidence: copy },
                treeInventorySha256: inventoryRefs.execution.sha256,
                members: executionNames.map((name) => ({
                    path: name,
                    sourcePath: `runtime/src/execution/${name}`,
                    sha256: requirePresent(executionFiles.find((file) => file.path === name)).sha256,
                })),
            },
            schemas.execution,
        );
    const trees = freeze({
        entries: {
            root: "entries",
            inventory: inventoryRefs.entries,
            buildReceipt: await json("entries-receipt.json", entriesReceipt),
        },
        execution: {
            root: "execution",
            inventory: inventoryRefs.execution,
            buildReceipt: await json("execution-receipt.json", executionReceipt),
        },
    });
    await work.audit();
    await view.initialize();
    view.planScripts(
        trees.entries,
        scripts.map((output) => requirePresent(entryFiles.find((file) => file.path === output.path))),
    );
    view.planScripts(trees.execution, executionFiles);
    if (!equal(await document(view, sourceBindingRef, schemas.source), metadata.source))
        fail("PAYLOAD_RECEIPT_MISMATCH");
    await view.ref(traceRef);
    for (const ref of metadata.source.files) await view.ref(ref, false, contentLimit(ref.path), false);
    for (const [kind, inventory, receipt, schema] of [
        ["entries", entryInventory, entriesReceipt, schemas.entries],
        ["execution", executionInventory, executionReceipt, schemas.execution],
    ] as const) {
        if (
            !equal(await document(view, trees[kind].inventory, schemas.inventory), inventory) ||
            !equal(await document(view, trees[kind].buildReceipt, schema), receipt)
        )
            fail("PAYLOAD_RECEIPT_MISMATCH");
        await view.tree(trees[kind], inventory, kind);
        await view.ref(receipt.build.commandEvidence);
    }
    for (const output of scripts) {
        const file = requirePresent(entryFiles.find((file) => file.path === output.path)),
            actual = scanRuntimeLiteralImports(await view.script(trees.entries, file), file.path).map((fact) =>
                classifyRuntimeModuleEdge(fact, file.path, entryFiles),
            );
        if (!equal(actual, requirePresent(outputs.find((item) => item.path === file.path)).imports))
            fail("PAYLOAD_GRAPH_MISMATCH");
    }
    for (const file of executionFiles)
        for (const fact of scanRuntimeLiteralImports(await view.script(trees.execution, file), file.path))
            classifyRuntimeModuleEdge(fact, file.path, executionFiles, true);
    await view.ref(stdout);
    await view.ref(stderr);
    await observedOutputs.finish();
    await outputReader.finish();
    await source.finish();
    await tools.finish();
    await view.finish();
    const value = await consume(viewRoot, trees);
    // The callback uses input only within the live ownership window, and the return value carries no
    // persistent publication capability. After the consumer finishes, source, tools, build output,
    // and the whole view identity are rechecked, and the transaction is audited last, rejecting any
    // observed replacement or byte change during consumption.
    for (const ref of metadata.source.files) await source.ref(ref, false, contentLimit(ref.path), false);
    await source.finish();
    await outputReader.finish();
    await observedOutputs.finish();
    await codeReader.finish();
    await tools.finish();
    await view.finish();
    await work.audit();
    return value;
}
