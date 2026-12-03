import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Arch, Ref, Cleanup } from "./runtime-payload-inputs.ts";
import { ArchiveBudget, ArchiveScan, type StageOptions, type ArchiveMember } from "./runtime-payload-archive.ts";
import { ArchiveTransaction } from "./runtime-payload-transaction.ts";
import { InputReader, decode, freeze, limits, relative, sha } from "./runtime-payload-tree.ts";
import { scanTar } from "./runtime-payload-tar.ts";
import {
    assetArch,
    assetRef,
    assetOptions,
    assetFailure,
    bindAssetSources,
    parseAssetsObservationInput,
    writeAssetJson,
    type MemberFacts,
    type SourceObservation,
} from "./runtime-assets-observation.ts";

/**
 * Package instances point only at the physical directories truly extracted in this artifact and
 * the original manifest bytes, and duplicate names and versions still keep different roots. This
 * generates no dependency graph, guesses no resolution result, and never turns static source
 * material into an executable Node layout or approval receipt.
 */
export type NpmPackageSource = Readonly<{ root: string; packageJson: Ref }>;
const pending = [
    "SOURCE_REVIEW",
    "NPM_GRAPH_AND_TARGET_RESOLUTION",
    "EXECUTABLE_NODE_LAYOUT",
    "CHROME_LAYOUT_AND_EXTRACTION",
    "FULL_RUNTIME_STAGE",
] as const;
/**
 * The receipt binds only the original Node archive, original members, and complete physical
 * package-instance material, and the unreviewed-source and pending states always remain. Chrome
 * fields are not consumed at this entry; later extraction and integration remain outstanding, and
 * this receipt never re-claims verification of existing independent layout observations.
 */
export type NodeBootstrapReceipt = Readonly<{
    schemaVersion: 1;
    kind: "NODE_NPM_SOURCE_TREE";
    inputSha256: string;
    arch: Arch;
    nodeVersion: "24.22.1";
    source: SourceObservation;
    sourceStatus: "UNREVIEWED_SOURCE";
    archive: Ref;
    members: Ref;
    nodeMember: string;
    npmRoot: string;
    npmPackages: readonly NpmPackageSource[];
    producerFiles: readonly Ref[];
    pending: typeof pending;
}>;
/**
 * The result returns committed only after the transaction completes the final-path audit, and
 * cleanup directly reuses the real transaction close and lock-finalization facts. The receipt digest
 * lives in an outer Ref rather than a self-digest, and success does not mean Node is executable,
 * the source is reviewed, or a complete Runtime has been delivered.
 */
export type NodeBootstrapResult = Readonly<{
    kind: "NODE_NPM_SOURCE_TREE_RESULT";
    directory: string;
    receipt: Ref;
    committed: true;
    cleanup: Cleanup;
}>;
const extractedReaders = new WeakMap<ArchiveTransaction, { finish: () => Promise<void> }>();
const metadataReserve = 2 * limits.json + 2 * limits.json;

/**
 * Identity comparison covers device, inode, length, mode, link count, and nanosecond time, and both
 * reading and finalization keep the first observation without retrying. This only detects observed
 * change and does not promise atomic whole-tree capability against a malicious same-UID concurrent
 * replacement of a parent path.
 */
function same(a: BigIntStats, b: BigIntStats) {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.size === b.size &&
        a.mode === b.mode &&
        a.nlink === b.nlink &&
        a.mtimeNs === b.mtimeNs &&
        a.ctimeNs === b.ctimeNs
    );
}

/**
 * Positional reading keeps the FD's lifetime inside this module's sole owner, with sixty-four KiB
 * blocks and an explicit offset starting at zero. It never accumulates a whole large package or
 * lets repeatedly created ReadStreams implicitly participate in close, and producer copying reuses
 * the same bounded read.
 */
async function* fileChunks(tx: ArchiveTransaction, handle: FileHandle): AsyncGenerator<Buffer> {
    const buffer = Buffer.alloc(65536);
    let position = 0;
    while (true) {
        tx.check();
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        tx.check();
        if (!bytesRead) return;
        position += bytesRead;
        yield buffer.subarray(0, bytesRead);
    }
}

/**
 * Large snapshots use an independent held FD with sixty-four KiB blocks to verify raw length and
 * digest, rejecting whole-buffer reads and path-only assertions. close is attempted exactly once;
 * when it cannot be confirmed the transaction is told to retain scratch, and a numeric FD that may
 * already be reused is never retried.
 */
async function holdFile(tx: ArchiveTransaction, path: string, expected?: Ref, maximum = limits.file) {
    tx.check();
    const before = await lstat(path, { bigint: true });
    tx.check();
    if (
        !before.isFile() ||
        before.nlink !== 1n ||
        before.size > BigInt(maximum) ||
        ![0o400, 0o600, 0o444, 0o644].includes(Number(before.mode & 0o7777n))
    )
        tx.fail("PAYLOAD_PATH");
    let handle: FileHandle | undefined, primary: unknown;
    try {
        handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const held = handle;
        let reference = expected;
        const check = async () => {
            tx.check();
            if (!same(before, await held.stat({ bigint: true })) || !same(before, await lstat(path, { bigint: true })))
                tx.fail("PAYLOAD_SOURCE_CHANGED");
            const digest = createHash("sha256");
            let size = 0;
            for await (const chunk of fileChunks(tx, held)) {
                tx.check();
                size += chunk.length;
                if (size > maximum || size > Number(before.size)) tx.fail("PAYLOAD_SOURCE_CHANGED");
                digest.update(chunk);
            }
            const actual = {
                path: reference?.path ?? "producer",
                sizeBytes: size,
                sha256: digest.digest("hex"),
            };
            if (
                size !== Number(before.size) ||
                (reference && (actual.sizeBytes !== reference.sizeBytes || actual.sha256 !== reference.sha256))
            )
                tx.fail("PAYLOAD_SOURCE_CHANGED");
            if (!same(before, await held.stat({ bigint: true })) || !same(before, await lstat(path, { bigint: true })))
                tx.fail("PAYLOAD_SOURCE_CHANGED");
            tx.check();
            reference ??= freeze(actual);
        };
        await check();
        let closed = false;
        const close = async () => {
            if (closed) return;
            closed = true;
            try {
                await held.close();
            } catch (error) {
                tx.noteCloseFailure();
                throw error;
            }
        };
        if (!reference) tx.fail("PAYLOAD_SOURCE_CHANGED");
        return { ref: reference, check, close, handle: held };
    } catch (error) {
        primary = error;
        throw error;
    } finally {
        if (primary && handle) {
            try {
                await handle.close();
            } catch {
                tx.noteCloseFailure();
            }
        }
    }
}

/**
 * Reading the extraction manifest is owned solely by the current transaction together with the
 * close state, and root admission still reuses InputReader without calling its input that cannot
 * hand over close state. Every parent directory and file keeps its initial identity, the complete
 * bounded body independently verifies the original member digest, and finish rechecks the same
 * observation before publication.
 */
async function extractedManifestReader(tx: ArchiveTransaction) {
    const root = join(tx.scratch, "trees/node"),
        admission = new InputReader(root, tx.signal, []);
    await admission.initialize();
    const observations = new Map<string, BigIntStats>();
    const observe = async (path: string, directory: boolean) => {
        tx.check();
        const info = await lstat(path, { bigint: true });
        tx.check();
        if (
            directory
                ? !info.isDirectory() || ![0o700, 0o755, 0o555].includes(Number(info.mode & 0o7777n))
                : !info.isFile() ||
                  info.ino === 0n ||
                  info.nlink !== 1n ||
                  ![0o400, 0o600, 0o444, 0o644].includes(Number(info.mode & 0o7777n))
        )
            tx.fail("PAYLOAD_TREE_MISMATCH");
        const prior = observations.get(path);
        if (prior && !same(prior, info)) tx.fail("PAYLOAD_SOURCE_CHANGED");
        observations.set(path, info);
    };
    const finish = async () => {
        await admission.finish();
        for (const [path, before] of observations) {
            tx.check();
            if (!same(before, await lstat(path, { bigint: true }))) tx.fail("PAYLOAD_SOURCE_CHANGED");
        }
        tx.check();
    };
    const read = async (value: Ref) => {
        const ref = assetRef(value);
        relative(ref.path);
        if (ref.sizeBytes > limits.package) tx.fail("PAYLOAD_LIMIT");
        let parent = root;
        await observe(parent, true);
        for (const part of ref.path.split("/").slice(0, -1)) {
            parent = join(parent, part);
            await observe(parent, true);
        }
        const full = join(root, ref.path);
        await observe(full, false);
        let held: Awaited<ReturnType<typeof holdFile>> | undefined;
        try {
            held = await holdFile(tx, full, ref, limits.package);
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of fileChunks(tx, held.handle)) {
                size += chunk.length;
                if (size > ref.sizeBytes || size > limits.package) tx.fail("PAYLOAD_LIMIT");
                chunks.push(Buffer.from(chunk));
            }
            const bytes = Buffer.concat(chunks, size);
            if (size !== ref.sizeBytes || sha(bytes) !== ref.sha256) tx.fail("PAYLOAD_SOURCE_CHANGED");
            await held.check();
            await held.close();
            held = undefined;
            return bytes;
        } finally {
            // Only a confirmed close returns from the success path; the failure path preserves the
            // earliest read, identity, or digest rejection, and a secondary close uncertainty is
            // reported to the transaction by the sole owner first, preventing assetFailure from
            // recursively deleting scratch or a lock while an unknown FD still exists.
            if (held) {
                try {
                    await held.close();
                } catch {
                    tx.noteCloseFailure();
                }
            }
        }
    };
    return Object.freeze({ read, finish });
}

/**
 * Package-root discovery advances only along the instance's own node_modules and the optional
 * two-level scope boundary, and the directory name may be an npm alias without needing to equal
 * manifest.name. An empty directory, a non-directory package root, or a link affecting discovery
 * fails closed, while regular-file links remain only as member facts.
 */
function packageRoots(scan: ArchiveScan, npm: string): string[] {
    const children = new Map<string, string[]>();
    for (const path of scan.effective.keys()) {
        const parent = path.slice(0, path.lastIndexOf("/"));
        const list = children.get(parent) ?? [];
        list.push(path);
        children.set(parent, list);
    }
    const roots = [npm];
    const directory = (path: string) => {
        const kind = scan.effective.get(path)?.kind;
        if (kind === "link") scan.tx.fail("PAYLOAD_ARCHIVE_LINK");
        if (kind !== "directory") scan.tx.fail("PAYLOAD_INPUT_INVALID");
    };
    directory(npm);
    for (let index = 0; index < roots.length; index++) {
        const modules = `${roots[index]}/node_modules`;
        if (!scan.effective.has(modules)) continue;
        directory(modules);
        const entries = children.get(modules) ?? [];
        if (!entries.length) scan.tx.fail("PAYLOAD_INPUT_INVALID");
        for (const entry of entries) {
            directory(entry);
            const name = entry.slice(modules.length + 1);
            if (name.startsWith("@")) {
                if (!/^@[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(name)) scan.tx.fail("PAYLOAD_INPUT_INVALID");
                const scoped = children.get(entry) ?? [];
                if (!scoped.length) scan.tx.fail("PAYLOAD_INPUT_INVALID");
                for (const pkg of scoped) {
                    directory(pkg);
                    if (!/^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(pkg.slice(entry.length + 1)))
                        scan.tx.fail("PAYLOAD_INPUT_INVALID");
                    roots.push(pkg);
                }
            } else {
                if (!/^[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(name)) scan.tx.fail("PAYLOAD_INPUT_INVALID");
                roots.push(entry);
            }
            if (roots.length > limits.instances) scan.tx.fail("PAYLOAD_LIMIT");
        }
    }
    return roots.sort();
}

/**
 * The internal seam consumes the fixed Node snapshot owned by the real transaction, and both
 * passes still use the same mature scanner and the live first-pass member table. It returns
 * original members and physical package manifest references and never overwrites the official
 * entry descriptions or forges a dependency graph or target resolution proof.
 */
export async function extractNodeSourceSnapshot(
    tx: ArchiveTransaction,
    arch: Arch,
    snapshot: Ref,
): Promise<{
    members: MemberFacts;
    nodeMember: string;
    npmRoot: string;
    npmPackages: readonly NpmPackageSource[];
}> {
    const selectedArch = assetArch(arch),
        ref = assetRef(snapshot);
    if (ref.path !== "snapshots/node.tar.gz") tx.fail("PAYLOAD_PATH");
    const top = `node-v24.22.1-darwin-${selectedArch}`,
        npm = `${top}/lib/node_modules/npm`;
    let held: Awaited<ReturnType<typeof holdFile>> | undefined;
    try {
        await tx.audit();
        held = await holdFile(tx, join(tx.scratch, ref.path), ref);
        const budget = new ArchiveBudget(),
            first = new ArchiveScan("node", top, tx, budget);
        await scanTar(join(tx.scratch, ref.path), first);
        first.links(first.members.filter((m): m is Extract<ArchiveMember, { kind: "link" }> => m.kind === "link"));
        const files = new Map(
            first.members
                .filter((m): m is Extract<ArchiveMember, { kind: "file" }> => m.kind === "file")
                .map((m) => [m.path, m]),
        );
        const roots = packageRoots(first, npm);
        for (const path of [`${top}/bin/node`, `${top}/LICENSE`, `${npm}/package.json`, `${npm}/bin/npm-cli.js`]) {
            if (!files.has(path))
                tx.fail(first.effective.get(path)?.kind === "link" ? "PAYLOAD_ARCHIVE_LINK" : "PAYLOAD_INPUT_INVALID");
        }
        for (const root of roots) {
            const manifest = files.get(`${root}/package.json`);
            if (!manifest) tx.fail("PAYLOAD_INPUT_INVALID");
            if (manifest.sizeBytes > limits.package) tx.fail("PAYLOAD_LIMIT");
        }
        await held.check();
        await tx.finishSources();
        // plan resets the remaining amount, so it must include every not-yet-written body, valid
        // entry, member and receipt, and the bounded caps of both producers. An already-persisted
        // snapshot is no longer charged, and the second pass does not consume ArchiveBudget's logical
        // member cost again.
        await tx.plan(
            [...files.values()].reduce((n, f) => n + f.sizeBytes, 0) + metadataReserve,
            first.effective.size + 12,
        );
        await scanTar(join(tx.scratch, ref.path), new ArchiveScan("node", top, tx, budget, first));
        await held.check();
        await tx.audit();
        const reader = await extractedManifestReader(tx);
        const packages: NpmPackageSource[] = [];
        for (const root of roots) {
            const member = files.get(`${root}/package.json`);
            if (!member) tx.fail("PAYLOAD_INPUT_INVALID");
            const local = { path: member.path, sizeBytes: member.sizeBytes, sha256: member.sha256 };
            const manifest = decode(await reader.read(local));
            if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) tx.fail("PAYLOAD_INPUT_INVALID");
            const record = manifest as Record<string, unknown>;
            if (
                typeof record.name !== "string" ||
                !/^(?:@[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(record.name) ||
                typeof record.version !== "string" ||
                !record.version.trim() ||
                record.version.length > 1024 ||
                Array.from(record.version).some((c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127)
            )
                tx.fail("PAYLOAD_INPUT_INVALID");
            packages.push({
                root: `trees/node/${root}`,
                packageJson: { ...local, path: `trees/node/${local.path}` },
            });
        }
        await reader.finish();
        extractedReaders.set(tx, reader);
        await tx.finishSources();
        await held.check();
        const result = freeze({
            members: {
                schemaVersion: 1,
                kind: "ASSET_ARCHIVE_MEMBER_FACTS",
                archive: "node",
                members: first.members,
            },
            nodeMember: `trees/node/${top}/bin/node`,
            npmRoot: `trees/node/${npm}`,
            npmPackages: packages,
        } as const);
        await held.close();
        held = undefined;
        return result;
    } finally {
        // The success path must confirm close before returning, so on entry here there can only be a
        // first error or a failed close itself. A secondary close exception is retained by the close
        // marker transaction; it never overrides the original scan rejection and never retries an
        // already-attempted system FD.
        if (held) {
            try {
                await held.close();
            } catch {
                tx.noteCloseFailure();
            }
        }
    }
}

/**
 * Before the first wait, the production entry exclusively owns the input raw bytes and options,
 * consumes only the declared Node and source fields, and fixes the unreviewed label. The nineteen
 * source items keep their original binding, the two new producers are saved through separate held
 * FDs, and the transaction may publish only after final source and tree finalization succeed.
 */
export async function prepareMacNodeBootstrap(
    bytes: Uint8Array,
    options: StageOptions,
): Promise<Readonly<NodeBootstrapResult>> {
    const copy = Buffer.from(bytes),
        input = parseAssetsObservationInput(copy),
        o = assetOptions(options),
        inputSha256 = sha(copy);
    const tx: ArchiveTransaction = new ArchiveTransaction(o.inputRoot, o.outputParent, o.candidateName, o.signal);
    tx.phase = "INPUTS";
    const reader = new InputReader(o.inputRoot, o.signal, []);
    const producers: Awaited<ReturnType<typeof holdFile>>[] = [];
    let primary: unknown;
    try {
        await reader.initialize();
        const source = await bindAssetSources(reader, input.source, input.arch);
        await tx.initialize();
        tx.phase = "INTAKE";
        await tx.observeRefs([input.node, input.source.evidence]);
        await reader.finish();
        for (const name of ["runtime-node-bootstrap.ts", "prepare-macos-node-bootstrap.mjs"]) {
            producers.push(await holdFile(tx, fileURLToPath(new URL(name, import.meta.url)), undefined, limits.json));
        }
        await tx.plan(input.node.sizeBytes + input.source.evidence.sizeBytes + metadataReserve, 12);
        await tx.snapshot(input.node, "snapshots/node.tar.gz");
        await tx.snapshot(input.source.evidence, "evidence/source.json");
        const archive = freeze({ ...input.node, path: "snapshots/node.tar.gz" });
        const extracted = await extractNodeSourceSnapshot(tx, input.arch, archive);
        const members = await writeAssetJson(tx, "members/node.json", extracted.members);
        const producerFiles: Ref[] = [];
        for (const [index, name] of ["runtime-node-bootstrap.ts", "prepare-macos-node-bootstrap.mjs"].entries()) {
            const producer = producers[index];
            if (!producer) tx.fail("PAYLOAD_SOURCE_CHANGED");
            await producer.check();
            producerFiles.push(
                await tx.write(`evidence/producer/${name}`, fileChunks(tx, producer.handle), producer.ref),
            );
            await producer.check();
        }
        const receipt: NodeBootstrapReceipt = {
            schemaVersion: 1,
            kind: "NODE_NPM_SOURCE_TREE",
            inputSha256,
            arch: input.arch,
            nodeVersion: input.nodeVersion,
            source: input.source,
            sourceStatus: "UNREVIEWED_SOURCE",
            archive,
            members,
            nodeMember: extracted.nodeMember,
            npmRoot: extracted.npmRoot,
            npmPackages: extracted.npmPackages,
            producerFiles,
            pending,
        };
        const receiptRef = await writeAssetJson(tx, "node-bootstrap.json", receipt);
        await reader.finish();
        await source.finish();
        const extractedReader = extractedReaders.get(tx);
        if (!extractedReader) tx.fail("PAYLOAD_SOURCE_CHANGED");
        await extractedReader.finish();
        for (const producer of producers) await producer.check();
        for (const producer of producers) await producer.close();
        await tx.finishSources();
        await tx.audit();
        const cleanup = await tx.publish();
        return freeze({
            kind: "NODE_NPM_SOURCE_TREE_RESULT",
            directory: tx.directory,
            receipt: receiptRef,
            committed: true,
            cleanup,
        });
    } catch (error) {
        primary = error;
        for (const producer of producers)
            try {
                await producer.close();
            } catch {
                tx.noteCloseFailure();
            }
        return assetFailure(tx, primary);
    }
}
