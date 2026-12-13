import { requirePresent } from "@veriq/contracts/required";
import { constants, type BigIntStats } from "node:fs";
import { open, lstat } from "node:fs/promises";
import { finished } from "node:stream/promises";
import { dirname, join, posix } from "node:path";
import { canonicalBytes } from "@veriq/contracts";
import {
    RuntimePayloadError,
    type InputInspection,
    type Ref,
    type FileFact,
    type TreeInventory,
    type BoundTree,
} from "./runtime-payload-inputs.ts";
import type { ArchiveMember, IntakeResult } from "./runtime-payload-archive.ts";
import type { ArchiveTransaction } from "./runtime-payload-transaction.ts";
import { InputReader, relative, freeze, sha, limits } from "./runtime-payload-tree.ts";
import { verifyPackageContents } from "./runtime-payload-graph.ts";
import { nativeBin } from "./runtime-payload-receipts.ts";
import type { Origin } from "./runtime-payload-manifest.ts";

/**
 * The npm projection result fully preserves the logical inventory, real out-of-tree evidence, and
 * the original source of every regular body, and source.path still points at this intake's physical
 * member. Temporary links are only for verification; the final copier skips them by exact
 * sourceAlias and generates a controlled shim separately.
 */
export type NpmProjection = Readonly<{
    inventory: TreeInventory;
    tree: BoundTree;
    files: readonly Readonly<{ fact: FileFact; source: Ref; origins: readonly Origin[] }>[];
}>;

/**
 * Safe permissions keep only read-only or owner-writable plus the original execute-bit intent;
 * archive group-write and other write permissions never enter the Runtime directly. The independent
 * package's self-owned tree digest must still match the projection facts, and actual on-disk
 * permissions must not be disguised as another mode just to pass the digest.
 */
export function safeMode(mode: number): FileFact["mode"] {
    return mode & 0o111 ? (mode & 0o200 ? 0o755 : 0o555) : mode & 0o200 ? 0o644 : 0o444;
}

/**
 * Each verified regular file flows sequentially through a held FD into a transaction-exclusive
 * file, and neither source nor target uses a hardlink or follows the final symlink. Every parent
 * directory and file identity is rechecked before and after copying, and an unconfirmed close must
 * be persisted to the owner to prevent false cleanup success.
 */
export async function copyPayloadFile(
    tx: ArchiveTransaction,
    sourceRoot: string,
    source: Ref,
    destination: string,
    mode?: number,
) {
    relative(source.path);
    tx.check();
    const parents = new Map<string, BigIntStats>();
    let current = sourceRoot;
    for (const part of ["", ...source.path.split("/").slice(0, -1)]) {
        if (part) current = join(current, part);
        const info = await lstat(current, { bigint: true });
        tx.check();
        if (!info.isDirectory() || info.isSymbolicLink()) tx.fail("PAYLOAD_PATH");
        parents.set(current, info);
    }
    const full = join(sourceRoot, source.path),
        before = await lstat(full, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size !== BigInt(source.sizeBytes))
        tx.fail("PAYLOAD_SOURCE_CHANGED");
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let primary: unknown;
    let closeError: unknown;
    try {
        if (!same(before, await handle.stat({ bigint: true }))) tx.fail("PAYLOAD_SOURCE_CHANGED");
        tx.check();
        const stream = handle.createReadStream({
            autoClose: false,
            highWaterMark: 64 * 1024,
            ...(tx.signal ? { signal: tx.signal } : {}),
        });
        const closed = finished(stream);
        closed.catch(() => {});
        try {
            await tx.write(destination, stream, source, mode);
            await closed;
        } finally {
            if (!stream.readableEnded) stream.destroy();
            await closed.catch(() => {});
        }
        if (!same(before, await handle.stat({ bigint: true })) || !same(before, await lstat(full, { bigint: true })))
            tx.fail("PAYLOAD_SOURCE_CHANGED");
        for (const [path, info] of parents)
            if (!same(info, await lstat(path, { bigint: true }))) tx.fail("PAYLOAD_SOURCE_CHANGED");
        tx.check();
    } catch (error) {
        primary = error;
        throw error;
    } finally {
        try {
            await handle.close();
        } catch (error) {
            tx.noteCloseFailure();
            if (!primary) closeError = error;
        }
    }
    if (closeError !== undefined) throw closeError;
}

/**
 * Source file copying requires complete nanosecond identity equality, and directory checks likewise
 * cover children added or replaced during reading. Comparison does not rely on file content being
 * coincidentally identical, so a same-byte replacement cannot quietly acquire the original source
 * identity within this observation boundary.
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
 * npm links resolve only verified original members of this intake, each hop stays inside the tree
 * and is bounded by thirty-two hops and cycle limits. The endpoint may only be a regular file, a
 * directory alias can never expand into a duplicate directory, and the returned Origins also
 * preserve the UTF8 digest of each original raw target.
 */
export function npmLinkSource(
    path: string,
    members: readonly ArchiveMember[],
    root: string,
): { file: Extract<ArchiveMember, { kind: "file" }>; origins: Origin[] } {
    const map = new Map(members.map((member) => [member.path, member]));
    const seen = new Set<string>(),
        origins: Origin[] = [];
    let current = path;
    while (true) {
        const member = map.get(current);
        if (!member || !current.startsWith(root + "/")) throw new RuntimePayloadError("PAYLOAD_ARCHIVE_LINK");
        if (member.kind === "file") {
            origins.push({
                input: "node",
                path: member.path,
                sha256: member.sha256,
                transform: seen.size ? "file-link-copy-v1" : "copy",
            });
            return { file: member, origins };
        }
        if (member.kind !== "link" || seen.has(current) || seen.size >= 32)
            throw new RuntimePayloadError("PAYLOAD_ARCHIVE_LINK");
        seen.add(current);
        origins.push({
            input: "node",
            path: member.path,
            sha256: sha(Buffer.from(member.target)),
            transform: "file-link-copy-v1",
        });
        current = posix.normalize(posix.join(posix.dirname(current), member.target));
    }
}

/**
 * The npm projection first fully copies real bodies and bounded temporary bin aliases, then uses an
 * independent reader to verify the physical inventory and shared package content rules. The
 * original input native inspection always uses another reader, and all readers complete identity
 * finalization before shims or other directory transformations are generated.
 */
export async function projectNpm(
    report: InputInspection,
    intake: IntakeResult,
    tx: ArchiveTransaction,
): Promise<NpmProjection> {
    const node = report.nodeReceipt;
    const members = requirePresent(intake.receipt.archives.find((archive) => archive.kind === "node")).members;
    const inventory: {
        schemaVersion: 1;
        kind: "PAYLOAD_INPUT_TREE";
        treeKind: "dependencies";
        directories: string[];
        files: FileFact[];
        links: { path: string; target: string }[];
    } = {
        schemaVersion: 1,
        kind: "PAYLOAD_INPUT_TREE",
        treeKind: "dependencies",
        directories: [],
        files: [],
        links: [],
    };
    const files: { fact: FileFact; source: Ref; origins: Origin[] }[] = [],
        directories = new Set<string>(["npm"]);
    const addParents = (path: string) => {
        for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) directories.add(parent);
    };
    for (const member of members) {
        if (member.path !== node.npmRoot && !member.path.startsWith(node.npmRoot + "/")) continue;
        const path = member.path === node.npmRoot ? "npm" : `npm/${member.path.slice(node.npmRoot.length + 1)}`;
        if (member.kind === "directory") {
            directories.add(path);
            addParents(path);
            continue;
        }
        const bin = node.npmGraph.bins.find((b) => b.sourceAlias === path);
        addParents(path);
        if (member.kind === "link" && bin) {
            const resolved = npmLinkSource(member.path, members, node.npmRoot);
            if (
                resolved.file.path !== `${node.npmRoot}/${bin.targetPath.slice(4)}` ||
                resolved.file.sha256 !== bin.targetSha256
            )
                tx.fail("PAYLOAD_BIN_UNSUPPORTED");
            inventory.links.push({ path, target: posix.relative(dirname(path), bin.targetPath) });
            continue;
        }
        const resolved = npmLinkSource(member.path, members, node.npmRoot);
        const fact: FileFact = {
            path,
            sizeBytes: resolved.file.sizeBytes,
            sha256: resolved.file.sha256,
            mode: safeMode(resolved.file.mode),
        };
        const source = {
            path: `trees/node/${resolved.file.path}`,
            sizeBytes: fact.sizeBytes,
            sha256: fact.sha256,
        };
        inventory.files.push(fact);
        files.push({ fact, source, origins: resolved.origins });
    }
    inventory.directories = [...directories].sort();
    inventory.files.sort((a, b) => (a.path < b.path ? -1 : 1));
    inventory.links.sort((a, b) => (a.path < b.path ? -1 : 1));
    const bytes = files.reduce((n, file) => n + file.fact.sizeBytes, 0);
    const inventoryBytes = canonicalBytes(inventory),
        receiptBytes = canonicalBytes(node);
    if (inventoryBytes.length > limits.json || receiptBytes.length > limits.json) tx.fail("PAYLOAD_LIMIT");
    await tx.plan(
        bytes + inventoryBytes.length + receiptBytes.length,
        inventory.directories.length + files.length + inventory.links.length + 2,
    );
    for (const directory of inventory.directories) await tx.mkdir(`views/${directory}`);
    for (const file of files)
        await copyPayloadFile(tx, intake.directory, file.source, `views/${file.fact.path}`, file.fact.mode);
    await tx.createProjectionBinAliases(node, members);
    const inventoryRef = await tx.write("projection-evidence/npm-inventory.json", once(inventoryBytes));
    const receiptRef = await tx.write("projection-evidence/node-receipt.json", once(receiptBytes));
    const tree: BoundTree = { root: "views", inventory: inventoryRef, buildReceipt: receiptRef };
    const reader = new InputReader(tx.scratch, tx.signal, [tree.root]);
    await reader.initialize();
    await reader.ref(inventoryRef, true);
    await reader.ref(receiptRef, true);
    await reader.tree(tree, inventory, "dependencies");
    await verifyPackageContents(node.npmGraph, inventory, tree, reader);
    for (const resolution of node.npmGraph.resolutionProof.resolutions)
        if (!inventory.files.some((file) => file.path === resolution.consumer)) tx.fail("PAYLOAD_GRAPH_MISMATCH");
    await reader.finish();
    const evidence = new InputReader(tx.inputRoot, tx.signal, []);
    await evidence.initialize();
    for (const bin of node.npmGraph.bins)
        if (bin.launcher === "native") {
            const target = inventory.files.find((file) => file.path === bin.targetPath);
            if (!target || !bin.inspection || ![0o555, 0o755].includes(target.mode)) tx.fail("PAYLOAD_BIN_UNSUPPORTED");
            await nativeBin(evidence, bin.inspection, report.recipe, bin.targetPath, target.sha256);
        }
    await evidence.finish();
    return freeze({ inventory, tree, files });
}

/**
 * Small verified JSON or fixed generated bytes enter the same transaction writer as a single-block
 * async source, still passing exclusive write and digest-permission audit. Regular input bodies use
 * sequential stream copying instead, and this helper must not load an entire large Node or Chrome
 * file into memory.
 */
export async function* once(bytes: Uint8Array) {
    yield bytes;
}
