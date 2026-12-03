import { constants, type BigIntStats } from "node:fs";
import { open, lstat, mkdir, readdir, readlink, symlink, chmod } from "node:fs/promises";
import { dirname, join, resolve, isAbsolute, parse, relative as relativePath } from "node:path";
import { createHash } from "node:crypto";
import { canonicalBytes } from "@veriq/contracts";
import { InputReader, limits, relative, sha } from "./runtime-payload-tree.ts";
import type { Ref, FileFact, TreeInventory, TreeKind } from "./runtime-payload-inputs.ts";

/**
 * File copy compares complete identity on already-held descriptors, rejecting any observed change
 * in length, permissions, or time. This reuses the release budget without claiming that ordinary
 * Node can resist a same-user race replacing the parent directory between two observation
 * boundaries.
 * Directories must be exclusively owned by the caller, the caller is responsible for preserving the
 * scene when close is unknown, and this module performs no recursive deletion.
 */
function same(a: BigIntStats, b: BigIntStats): boolean {
    return ["dev", "ino", "mode", "nlink", "size", "mtimeNs", "ctimeNs"].every(
        (key) => a[key as keyof BigIntStats] === b[key as keyof BigIntStats],
    );
}

/**
 * Both the independent input root and output root first pass the existing reader's step-by-step
 * link-free check, and directory creation happens only inside roots already owned by this run.
 * Allowing an existing parent directory is for merging the same source copy; an existing non-
 * directory or link may not serve as a path component.
 * This entry accepts no relative host path and does not create the root itself, preventing a bad
 * configuration from silently becoming a new release directory.
 */
export async function admitReleaseRoot(root: string): Promise<void> {
    if (process.platform === "win32") {
        if (!isAbsolute(root) || root.includes("\0") || root.split(/[\\/]/).some((part) => /\.asar$/i.test(part)))
            throw new Error("RELEASE_ROOT_INVALID");
        let current = parse(root).root;
        for (const part of resolve(root).slice(current.length).split(/[\\/]/).filter(Boolean)) {
            current = join(current, part);
            const info = await lstat(current);
            if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("RELEASE_DIRECTORY_INVALID");
        }
        return;
    }
    const reader = new InputReader(root, undefined, []);
    await reader.initialize();
    await reader.finish();
}

/**
 * Path creation confirms the identity of existing directories segment by segment and keeps
 * explicitly portable components, and final permissions are set only on directories newly created
 * this run. Existing input directory permissions are never changed, and source-tree and
 * output-tree permission semantics are explicitly distinguished during copying. File generation
 * must call this function first to establish the controlled parent directory, while the root
 * directory is admitted by the upper layer beforehand.
 */
export async function releaseDirectory(root: string, name: string): Promise<void> {
    if (!name || name === ".") return;
    relative(name);
    let current = root;
    for (const part of name.split("/")) {
        current = join(current, part);
        const before = await lstat(current).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return null;
        });
        if (before) {
            if (!before.isDirectory() || before.isSymbolicLink()) throw new Error("RELEASE_DIRECTORY_INVALID");
        } else {
            await mkdir(current, { mode: 0o755 });
            await chmod(current, 0o755);
        }
    }
}

/**
 * Raw files are always read in chunks through an O_NOFOLLOW descriptor and their end identity is
 * checked, with single-link and size budgets rejected before allocating a body. The expected value
 * supplied by the caller independently matches the raw bytes; trusted input can never be derived
 * backward from a copied file.
 * The digest and byte count are returned together for inventory use, output is created exclusively
 * and flushed, and any close error still propagates instead of falsely claiming safe deletion.
 */
export async function copyReleaseFile(
    source: string,
    root: string,
    name: string,
    expected?: Ref,
    requestedMode?: number,
): Promise<FileFact> {
    relative(name);
    const before = await lstat(source, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limits.file))
        throw new Error("RELEASE_FILE_INVALID");
    const mode = requestedMode ?? (Number(before.mode & 0o111n) ? 0o755 : 0o644);
    if (![0o444, 0o644, 0o555, 0o755].includes(mode)) throw new Error("RELEASE_MODE_INVALID");
    await releaseDirectory(root, dirname(name).split("\\").join("/"));
    const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let output: Awaited<ReturnType<typeof open>> | undefined;
    let primary: unknown;
    let closeError: unknown;
    let result: FileFact;
    const digest = createHash("sha256");
    let sizeBytes = 0;
    try {
        if (!same(before, await input.stat({ bigint: true }))) throw new Error("RELEASE_SOURCE_CHANGED");
        output = await open(
            join(root, name),
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
        );
        const buffer = Buffer.alloc(65536);
        while (true) {
            const { bytesRead } = await input.read(buffer, 0, buffer.length, sizeBytes);
            if (!bytesRead) break;
            sizeBytes += bytesRead;
            if (sizeBytes > limits.file) throw new Error("RELEASE_FILE_LIMIT");
            const bytes = buffer.subarray(0, bytesRead);
            digest.update(bytes);
            let position = 0;
            while (position < bytes.length) {
                const result = await output.write(bytes, position, bytes.length - position);
                if (!result.bytesWritten) throw new Error("RELEASE_WRITE_INCOMPLETE");
                position += result.bytesWritten;
            }
        }
        const sha256 = digest.digest("hex");
        if (
            sizeBytes !== Number(before.size) ||
            (expected && (sizeBytes !== expected.sizeBytes || sha256 !== expected.sha256))
        )
            throw new Error("RELEASE_INPUT_MISMATCH");
        if (!same(before, await input.stat({ bigint: true })) || !same(before, await lstat(source, { bigint: true })))
            throw new Error("RELEASE_SOURCE_CHANGED");
        await output.chmod(mode);
        await output.sync();
        result = { path: name, sizeBytes, sha256, mode: mode as FileFact["mode"] };
    } catch (error) {
        primary = error;
        throw error;
    } finally {
        // The two owners each attempt close exactly once, and a secondary close error never overrides
        // the first body-copy error. An upper-layer failure always retains its own directory, so
        // material that may still be held is never scanned or recursively deleted after an unknown
        // close.
        try {
            await input.close();
        } catch (error) {
            closeError = error;
        }
        try {
            await output?.close();
        } catch (error) {
            closeError ??= error;
        }
    }
    if (!primary && closeError !== undefined) throw closeError;
    return result;
}

/**
 * When merging views, only exactly identical duplicate regular files are allowed; the existing
 * target's raw bytes are checked first and then skipped. Dependency-tree links may be retained
 * explicitly but must be relative links staying inside the original root, and final recipe
 * verification still checks the link list and ownership item by item. This function copies only
 * into a third-party self-owned intake root and never writes into a view whose reader is still held
 * by the entry or dependency producer. Input directory identity is re-verified after enumeration,
 * and count, depth, and total bytes follow the existing fixed Runtime budgets.
 */
export async function mergeReleaseView(source: string, destination: string, allowLinks = false): Promise<void> {
    await admitReleaseRoot(source);
    await admitReleaseRoot(destination);
    let entries = 0;
    let total = 0;
    const walk = async (prefix: string): Promise<void> => {
        const full = join(source, prefix);
        const before = await lstat(full, { bigint: true });
        for (const name of (await readdir(full)).sort()) {
            relative(name);
            const path = prefix ? `${prefix}/${name}` : name;
            if (++entries > limits.entries || path.split("/").length > 64) throw new Error("RELEASE_TREE_LIMIT");
            const item = await lstat(join(source, path), { bigint: true });
            if (item.isDirectory()) {
                await releaseDirectory(destination, path);
                await walk(path);
            } else if (item.isSymbolicLink()) {
                if (!allowLinks) throw new Error("RELEASE_LINK_FORBIDDEN");
                const target = await readlink(join(source, path));
                relative(target, true);
                const resolved = relativePath(source, resolve(dirname(join(source, path)), target));
                if (resolved === ".." || resolved.startsWith("../") || resolved.startsWith("..\\"))
                    throw new Error("RELEASE_LINK_ESCAPE");
                await symlink(target, join(destination, path));
                if (!same(item, await lstat(join(source, path), { bigint: true })))
                    throw new Error("RELEASE_SOURCE_CHANGED");
            } else {
                total += Number(item.size);
                if (total > limits.total) throw new Error("RELEASE_TREE_LIMIT");
                const existing = await lstat(join(destination, path)).catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== "ENOENT") throw error;
                    return null;
                });
                if (existing) {
                    const a = new InputReader(source, undefined, []),
                        b = new InputReader(destination, undefined, []);
                    await a.initialize();
                    await b.initialize();
                    const bytes = await a.input(path);
                    await b.ref({ path, sizeBytes: bytes.length, sha256: sha(bytes) }, false, limits.file, false);
                    await a.finish();
                    await b.finish();
                } else await copyReleaseFile(join(source, path), destination, path);
            }
        }
        if (!same(before, await lstat(full, { bigint: true }))) throw new Error("RELEASE_SOURCE_CHANGED");
    };
    await walk("");
}

/**
 * New documents use exclusive file creation and canonical JSON bytes, and references bind only
 * raw content and lie outside all BoundTrees. This helper grants no Expected, source approval, or
 * verified release identity.
 * A duplicate path fails immediately, avoiding overwriting earlier evidence or masking a failure
 * record with new data.
 */
export async function writeReleaseJson(root: string, name: string, value: unknown): Promise<Ref> {
    relative(name);
    await releaseDirectory(root, dirname(name).split("\\").join("/"));
    const bytes = canonicalBytes(value);
    if (bytes.length > limits.json) throw new Error("RELEASE_DOCUMENT_LIMIT");
    const handle = await open(join(root, name), "wx", 0o644);
    try {
        await handle.writeFile(bytes);
        await handle.sync();
    } finally {
        await handle.close();
    }
    return { path: name, sizeBytes: bytes.length, sha256: sha(bytes) };
}

/**
 * Bounded command logs are stored independently as raw bytes, never converted to Base64 inside
 * JSON where encoding expansion would breach the four MiB cap. The returned Ref uses the same raw
 * digest semantics as the official receipt, and because the content may contain tool diagnostics it
 * stays in the caller's self-owned evidence root.
 * The file is exclusively created, flushed, and closed exactly once, and an unknown exception never
 * overwrites an existing log or forges a successful command observation.
 */
export async function writeReleaseBytes(root: string, name: string, bytes: Uint8Array): Promise<Ref> {
    relative(name);
    if (bytes.byteLength > limits.json) throw new Error("RELEASE_DOCUMENT_LIMIT");
    await releaseDirectory(root, dirname(name).split("\\").join("/"));
    const handle = await open(join(root, name), "wx", 0o644);
    try {
        await handle.writeFile(bytes);
        await handle.sync();
    } finally {
        await handle.close();
    }
    return { path: name, sizeBytes: bytes.byteLength, sha256: sha(bytes) };
}

/**
 * Tool identity for signing streams and records only the raw digest and length of the real regular
 * file; the whole system tool directory is never treated as a source inventory, and the tool body is
 * never packed into the product. The same descriptor and path end identity must match the start,
 * and neither an error nor an unknown close can produce successful signing evidence.
 * This function has no execution capability; the actual signer path is fixed by the official native
 * producer, and the digest describes only this run's real observation rather than automatically
 * certifying signer trust.
 */
export async function releaseFileIdentity(path: string): Promise<Ref> {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limits.file))
        throw new Error("RELEASE_FILE_INVALID");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const digest = createHash("sha256"),
        buffer = Buffer.alloc(65536);
    let sizeBytes = 0;
    let primary: unknown;
    let closeError: unknown;
    let result: Ref;
    try {
        if (!same(before, await handle.stat({ bigint: true }))) throw new Error("RELEASE_SOURCE_CHANGED");
        while (true) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, sizeBytes);
            if (!bytesRead) break;
            sizeBytes += bytesRead;
            if (sizeBytes > limits.file) throw new Error("RELEASE_FILE_LIMIT");
            digest.update(buffer.subarray(0, bytesRead));
        }
        if (
            sizeBytes !== Number(before.size) ||
            !same(before, await handle.stat({ bigint: true })) ||
            !same(before, await lstat(path, { bigint: true }))
        )
            throw new Error("RELEASE_SOURCE_CHANGED");
        result = { path, sizeBytes, sha256: digest.digest("hex") };
    } catch (error) {
        primary = error;
        throw error;
    } finally {
        try {
            await handle.close();
        } catch (error) {
            if (!primary) closeError = error;
        }
    }
    if (closeError !== undefined) throw closeError;
    return result;
}

/**
 * The new-tree inventory enumerates every directory and regular file and verifies raw bytes with a
 * held reader, rejecting links and special types in the generation stage. Dependency links are
 * owned by C04's own inventory; this serves only this run's official native, engine, and non-Mac
 * complete inventory.
 * Total bytes and member count are checked incrementally during traversal, and any overrun leaves a
 * failure scene instead of emitting an incomplete success list.
 */
export async function inventoryReleaseTree(root: string, treeKind: TreeKind): Promise<TreeInventory> {
    await admitReleaseRoot(root);
    const directories: string[] = [],
        files: FileFact[] = [];
    let total = 0;
    const walk = async (prefix: string): Promise<void> => {
        const directoryBefore = await lstat(join(root, prefix), { bigint: true });
        for (const name of (await readdir(join(root, prefix))).sort()) {
            relative(name);
            const path = prefix ? `${prefix}/${name}` : name;
            if (directories.length + files.length >= limits.entries) throw new Error("RELEASE_TREE_LIMIT");
            const item = await lstat(join(root, path));
            if (item.isDirectory()) {
                directories.push(path);
                await walk(path);
            } else {
                if (!item.isFile() || item.nlink !== 1 || item.size > limits.file)
                    throw new Error("RELEASE_FILE_INVALID");
                // Binaries are also verified through the streaming Ref path, and digest calculation
                // separately uses the same fixed block size through a held file copy, avoiding loading
                // the main Chrome file or a dynamic library into memory as one block.
                const handle = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW);
                const before = await handle.stat({ bigint: true });
                const digest = createHash("sha256"),
                    buffer = Buffer.alloc(65536);
                let position = 0;
                try {
                    while (true) {
                        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
                        if (!bytesRead) break;
                        position += bytesRead;
                        digest.update(buffer.subarray(0, bytesRead));
                        if (position > limits.file) throw new Error("RELEASE_FILE_LIMIT");
                    }
                    if (!same(before, await handle.stat({ bigint: true })) || position !== item.size)
                        throw new Error("RELEASE_SOURCE_CHANGED");
                } finally {
                    await handle.close();
                }
                const mode =
                    process.platform === "win32"
                        ? /\.(?:exe|dll|node)$/i.test(path)
                            ? 0o755
                            : 0o644
                        : item.mode & 0o7777;
                if (![0o444, 0o644, 0o555, 0o755].includes(mode)) throw new Error("RELEASE_MODE_INVALID");
                const fact = {
                    path,
                    sizeBytes: position,
                    sha256: digest.digest("hex"),
                    mode: mode as FileFact["mode"],
                };
                if (!same(before, await lstat(join(root, path), { bigint: true })))
                    throw new Error("RELEASE_SOURCE_CHANGED");
                total += position;
                if (total > limits.total) throw new Error("RELEASE_TREE_LIMIT");
                files.push(fact);
            }
        }
        if (!same(directoryBefore, await lstat(join(root, prefix), { bigint: true })))
            throw new Error("RELEASE_SOURCE_CHANGED");
    };
    await walk("");
    return {
        schemaVersion: 1,
        kind: "PAYLOAD_INPUT_TREE",
        treeKind,
        directories,
        files,
        links: [],
    };
}
