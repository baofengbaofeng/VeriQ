import { requirePresent } from "@veriq/contracts/required";
import { constants, type BigIntStats } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, open, opendir, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve, isAbsolute } from "node:path";
import { canonicalBytes } from "@veriq/contracts";
import { assetBytes } from "./runtime-assets-observation.ts";
import type { ArchiveTransaction } from "./runtime-payload-transaction.ts";
import { contentLimit, fail, limits, relative } from "./runtime-payload-tree.ts";
import { RuntimePayloadError, type Ref } from "./runtime-payload-inputs.ts";

/**
 * An unsupported real layout attaches a fixed English reason to the existing error contract and
 * cannot mask peer, conditional, or bin ownership conflicts by broadening the success definition.
 * These reasons only locate the boundary still needing support and concatenate no installation
 * path, package body, or untrusted tool diagnostics.
 */
export function unsupportedDependency(
    reason:
        | "DEPENDENCY_SNAPSHOT_AMBIGUOUS"
        | "DEPENDENCY_INSTALL_SCOPE_COLLISION"
        | "DEPENDENCY_CONDITIONAL_INSTANCE_SPLIT"
        | "DEPENDENCY_BIN_WINNER_ABSENT_OR_AMBIGUOUS"
        | "DEPENDENCY_BIN_SHIM_UNSUPPORTED",
): never {
    throw new RuntimePayloadError("PAYLOAD_GRAPH_MISMATCH", reason);
}

/**
 * File observation binds device, inode, mode, length, and nanosecond time together, and later
 * finalization rechecks the real source against the same identity set. This reports only changes
 * within the observation window and claims no atomic filesystem capability against a malicious
 * same-user modification of a parent directory.
 */
export class DependencyFiles {
    private readonly observed = new Map<string, BigIntStats>();
    private readonly digests = new Map<string, string>();

    /**
     * A single path permits only a regular real file read through a no-follow descriptor, with
     * identity and length compared before and after. An installation tool's shared hard link may be
     * read, the final payload is always written as an independent file, and the original file is
     * never chmod'd or modified.
     */
    async read(path: string, cap = limits.file): Promise<Buffer> {
        const chunks: Buffer[] = [];
        for await (const chunk of this.chunks(path, cap)) chunks.push(chunk);
        return Buffer.concat(chunks);
    }

    /**
     * Large package bodies and tool files are read in chunks with the complete digest recorded at
     * natural end, and a consumer that stops early cannot leave a successful observation record. Each
     * block allocates only sixty-four KiB, so final copying and finalization hashing need not keep an
     * entire large binary at the per-file budget in memory.
     */
    async *chunks(path: string, cap = limits.file): AsyncGenerator<Buffer> {
        const before = await lstat(path, { bigint: true });
        if (!before.isFile() || before.size > BigInt(cap) || Number(before.mode & 0o7022n))
            fail("PAYLOAD_TREE_MISMATCH");
        this.remember(path, before);
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            if (!same(before, await handle.stat({ bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
            const digest = createHash("sha256");
            let count = 0;
            for (;;) {
                const chunk = Buffer.alloc(64 * 1024);
                const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
                if (!bytesRead) break;
                count += bytesRead;
                if (count > Number(before.size) || count > cap) fail("PAYLOAD_LIMIT");
                const content = chunk.subarray(0, bytesRead);
                digest.update(content);
                yield content;
            }
            if (
                count !== Number(before.size) ||
                !same(before, await handle.stat({ bigint: true })) ||
                !same(before, await lstat(path, { bigint: true }))
            )
                fail("PAYLOAD_SOURCE_CHANGED");
            const value = digest.digest("hex"),
                previous = this.digests.get(path);
            if (previous && previous !== value) fail("PAYLOAD_SOURCE_CHANGED");
            this.digests.set(path, value);
        } finally {
            await handle.close();
        }
    }

    /**
     * Tool identity needs only length and digest, not the complete binary body; reusing facts
     * recorded by chunked reading avoids an extra memory peak from the Node executable. The returned
     * path is still the tool's absolute location and is not used as a tree-relative Ref.
     */
    async fact(path: string, cap = limits.file) {
        let sizeBytes = 0;
        for await (const chunk of this.chunks(path, cap)) sizeBytes += chunk.length;
        return { path, sizeBytes, sha256: requirePresent(this.digests.get(path)) };
    }

    /**
     * Bin classification keeps only the first two hundred fifty-six bytes and continues streaming the
     * complete body to verify its digest, so an overlong first line cannot impersonate an allowed
     * interpreter. Classification reads no environment, executes no target, and does not skip real
     * identity finalization just because the target file is large.
     */
    async header(path: string) {
        let prefix = Buffer.alloc(0);
        for await (const chunk of this.chunks(path))
            if (prefix.length < 256) prefix = Buffer.concat([prefix, chunk.subarray(0, 256 - prefix.length)]);
        return prefix;
    }

    /**
     * Directory identity is recorded before any recursion or write, and symbolic links and special
     * nodes are never followed as directories. The caller observes directories only after install and
     * generation complete; normal controlled build writes must not mix with the quiescent-material
     * finalization window.
     */
    async directory(path: string) {
        const info = await lstat(path, { bigint: true });
        if (!info.isDirectory() || Number(info.mode & 0o7022n)) fail("PAYLOAD_PATH");
        this.remember(path, info);
    }

    /**
     * Once the identity set is established, a second observation may not overwrite the old values;
     * otherwise replace-then-finalize would mask a source change. The complete digest of each read is
     * saved separately, and finish later rereads the body as well, avoiding reliance on recoverable
     * timestamps alone.
     */
    private remember(path: string, info: BigIntStats) {
        const previous = this.observed.get(path);
        if (previous && !same(previous, info)) fail("PAYLOAD_SOURCE_CHANGED");
        this.observed.set(path, info);
    }

    /**
     * Finalization rechecks every file and directory identity and rereads the digests of already-bound
     * regular files, rejecting changes that happened during the callback as well. Only this verified
     * observation may be consumed further, and a directory path is never treated as an authorization
     * credential persistable across processes.
     */
    async finish() {
        for (const [path, before] of this.observed) {
            if (!same(before, await lstat(path, { bigint: true }))) fail("PAYLOAD_SOURCE_CHANGED");
            if (this.digests.has(path))
                for await (const _chunk of this.chunks(path, Number(before.size))) {
                }
        }
    }
}

/**
 * Identity comparison retains link-count and permission changes, and a source whose inode has been
 * swapped cannot be accepted on content digest alone. This internal predicate is shared by held-file
 * reading and exclusive-directory admission and does not participate in logical deduplication by
 * package name or version.
 */
function same(a: BigIntStats, b: BigIntStats) {
    return ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every(
        (key) => a[key as keyof BigIntStats] === b[key as keyof BigIntStats],
    );
}

/**
 * The exclusive work root must be an absolute canonical path, a real seven-hundred-permission empty
 * directory, and mutually non-containing with the source and transaction roots. Every parent
 * component refuses links, preventing a lexical temporary directory from being mistaken for an
 * installation location actually in external state.
 */
export async function admitDependencyBuildRoot(work: ArchiveTransaction, root: string) {
    if (!isAbsolute(root) || resolve(root) !== root) fail("PAYLOAD_PATH");
    for (const other of [work.inputRoot, work.outputParent])
        if (root === other || root.startsWith(other + "/") || other.startsWith(root + "/")) fail("PAYLOAD_PATH");
    for (let current = root; ; current = dirname(current)) {
        if (!(await lstat(current)).isDirectory()) fail("PAYLOAD_PATH");
        if (current === dirname(current)) break;
    }
    const identity = await lstat(root, { bigint: true });
    if (Number(identity.mode & 0o7777n) !== 0o700) fail("PAYLOAD_PATH");
    const directory = await opendir(root);
    try {
        if (await directory.read()) fail("PAYLOAD_PATH");
    } finally {
        await directory.close();
    }
    return async () => {
        const after = await lstat(root, { bigint: true });
        if (identity.dev !== after.dev || identity.ino !== after.ino || identity.mode !== after.mode)
            fail("PAYLOAD_SOURCE_CHANGED");
    };
}

/**
 * Source paths can be created only step by step inside this run's exclusive installation root, and
 * content is verified by the source binding before exclusive writing. Every package manifest and lock
 * keeps its raw bytes; original source declarations are never replaced through reserialization or
 * pnpm command arguments.
 */
export async function writeDependencySource(root: string, path: string, bytes: Uint8Array) {
    relative(path);
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 });
    await writeFile(join(root, path), bytes, { flag: "wx", mode: 0o600 });
}

/**
 * Real dependency files in the transaction are written independently while preserving source
 * digests, and the views prefix is removed only when returning a consumer reference. The execute bit
 * is passed explicitly from actual file facts, while evidence files are fixed to the regular
 * six-hundred-forty-four mode and never disguised as execution artifacts.
 */
export async function writeDependencyView(
    work: ArchiveTransaction,
    path: string,
    bytes: Uint8Array,
    mode = 0o644,
): Promise<Ref> {
    const ref = await work.write(`views/${relative(path)}`, assetBytes(bytes), undefined, mode);
    return { ...ref, path };
}

/**
 * Out-of-tree JSON uniformly uses the existing JCS encoding under a fixed document budget, and the
 * digest binds the bytes actually written. This function only writes material; it accepts no
 * prefabricated success receipt and generates no pass state for an unexecuted command.
 */
export async function writeDependencyJson(work: ArchiveTransaction, path: string, value: unknown) {
    const bytes = canonicalBytes(value);
    if (bytes.length > limits.json) fail("PAYLOAD_LIMIT");
    return writeDependencyView(work, path, bytes);
}

/**
 * Regular-file copying uses the real bytes of the bound source under the current path-category
 * budget and must not accidentally dereference a workspace from an alias path. Final-tree
 * permissions are independent of installation-cache permissions, and an allowed execute bit is
 * still decided by this run's physical observation rather than by repairing illegal input.
 */
export async function copyDependencyView(
    work: ArchiveTransaction,
    files: DependencyFiles,
    source: string,
    destination: string,
    expected?: Ref & { mode?: number },
) {
    const mode = Number((await lstat(source)).mode & 0o7777);
    if (expected?.mode !== undefined && expected.mode !== mode) fail("PAYLOAD_SOURCE_CHANGED");
    if (![0o400, 0o600, 0o444, 0o644, 0o500, 0o700, 0o555, 0o755].includes(mode)) fail("PAYLOAD_TREE_MISMATCH");
    const outputMode = mode & 0o111 ? 0o755 : 0o644;
    const ref = await work.write(
        `views/${relative(destination)}`,
        files.chunks(source, contentLimit(destination)),
        expected,
        outputMode,
    );
    return { ...ref, path: destination, mode: outputMode };
}

/**
 * The resolution scratch tree is also copied in chunks from the same held source, executing no
 * package body, creating no workspace directory link, and sharing no mutable inode through a cache
 * hard link. Each target is written with an exclusive descriptor; a short write or source change
 * aborts without producing acceptable resolution evidence.
 */
export async function copyDependencySourceFile(root: string, path: string, source: string, files: DependencyFiles) {
    relative(path);
    await mkdir(dirname(join(root, path)), { recursive: true, mode: 0o700 });
    const handle = await open(
        join(root, path),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
    );
    try {
        for await (const chunk of files.chunks(source, contentLimit(path))) {
            let offset = 0;
            while (offset < chunk.length) {
                const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
                if (!bytesWritten) fail("PAYLOAD_IO");
                offset += bytesWritten;
            }
        }
        await handle.sync();
    } finally {
        await handle.close();
    }
}
