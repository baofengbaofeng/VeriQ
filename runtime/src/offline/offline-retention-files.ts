/**
 * The retention file adapter accepts only verified reports or bundle manifests; Linux anchors all operations on a held
 * directory descriptor, while Windows/Darwin delegate to fixed-purpose native entries; all files verify the size and
 * streaming digest of the same entity before retirement, and an unknown permission, link, name, or close error keeps
 * failing, providing no arbitrary root rm.
 */
import { requirePresent } from "@veriq/contracts/required";
import { constants } from "node:fs";
import { open, opendir, lstat, rename, unlink, rmdir, type FileHandle } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import { createHash } from "node:crypto";
import { safePath } from "./verify.ts";

/**
 * A file descriptor contains only the relative manifest name, exact length, and SHA256, and the host does not hand
 * absolute directories or filesystem operation capability to the renderer; evidence is at most thirty-two MiB per item,
 * and the whole cache manifest is at most four thousand ninety-eight files and one hundred twenty-eight MiB.
 */
export interface RetentionFile {
    path: string;
    sizeBytes: number;
    sha256: string;
}
const MAX_FILE = 32 * 1024 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

/**
 * The Linux private root rejects symbolic links level by level from the volume root and keeps the final raw directory
 * fd, then operates on this object through the proc reference; the final seven-hundred mode, current uid, and directory
 * type cannot be fixed by chmod, and a read-only cache subtree must obtain separate isolation authorization before
 * permissions can change.
 */
async function parent(directory: string): Promise<FileHandle> {
    directory = resolve(directory);
    let handle = await open(parse(directory).root, constants.O_RDONLY | constants.O_DIRECTORY);
    try {
        for (const part of directory.slice(parse(directory).root.length).split("/").filter(Boolean)) {
            const child = await open(
                `/proc/self/fd/${handle.fd}/${part}`,
                constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
            );
            await handle.close();
            handle = child;
        }
        const info = await handle.stat();
        if (!info.isDirectory() || info.uid !== requirePresent(process.getuid)() || (info.mode & 0o7777) !== 0o700)
            throw new Error("LOCAL_RETENTION_DIRECTORY_UNSAFE");
        return handle;
    } catch (error) {
        await handle.close();
        throw error;
    }
}
const pathAt = (directory: FileHandle, name: string) => `/proc/self/fd/${directory.fd}/${name}`;

/**
 * Descriptor quotas and strict path syntax are checked before touching the filesystem, and a member cannot carry a
 * root, parent directory, backslash, or deep path; the manifest accumulated quota is checked independently, and each
 * legal item does not allow unbounded total bytes, duplicate aliases, or unlimited recursion depth.
 */
function checked(files: RetentionFile[]): void {
    if (files.length > 4098) throw new Error("LOCAL_RETENTION_INVENTORY_LIMIT");
    let bytes = 0;
    const names = new Set<string>();
    for (const file of files) {
        if (
            !safePath(file.path) ||
            file.path.split("/").length > 16 ||
            names.has(file.path.toLowerCase()) ||
            !Number.isSafeInteger(file.sizeBytes) ||
            file.sizeBytes < 0 ||
            file.sizeBytes > MAX_FILE ||
            !/^[0-9a-f]{64}$/.test(file.sha256)
        )
            throw new Error("LOCAL_RETENTION_INVENTORY_INVALID");
        names.add(file.path.toLowerCase());
        bytes += file.sizeBytes;
    }
    if (bytes > 128 * 1024 * 1024) throw new Error("LOCAL_RETENTION_INVENTORY_LIMIT");
}

/**
 * The same regular single-link file is checked for inode, time, mode, and length before and after the streaming digest,
 * then unlink is performed after verifying the parent directory's current same-name inode; a true ENOENT of an already
 * retired member can be redone, any other error keeps failing, and a necessary directory flush or file close cannot be
 * swallowed as cleanup success.
 */
async function retireFile(
    directory: FileHandle,
    name: string,
    expected: RetentionFile,
    isolated: boolean,
): Promise<void> {
    let file: FileHandle;
    try {
        file = await open(pathAt(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (missing(error)) return;
        throw error;
    }
    try {
        const before = await file.stat();
        if (
            !before.isFile() ||
            before.uid !== requirePresent(process.getuid)() ||
            before.nlink !== 1 ||
            before.size !== expected.sizeBytes ||
            !((before.mode & 0o7777) === 0o600 || (isolated && (before.mode & 0o7777) === 0o400))
        )
            throw new Error("LOCAL_RETENTION_FILE_UNSAFE");
        const digest = createHash("sha256"),
            buffer = Buffer.alloc(65536);
        let offset = 0;
        while (offset < before.size) {
            const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, before.size - offset), offset);
            if (!bytesRead) throw new Error("LOCAL_RETENTION_FILE_CHANGED");
            digest.update(buffer.subarray(0, bytesRead));
            offset += bytesRead;
        }
        const tail = await file.read(buffer, 0, 1, before.size),
            after = await file.stat(),
            named = await lstat(pathAt(directory, name));
        if (
            tail.bytesRead ||
            digest.digest("hex") !== expected.sha256 ||
            before.dev !== after.dev ||
            before.ino !== after.ino ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs ||
            before.ctimeMs !== after.ctimeMs ||
            before.mode !== after.mode ||
            before.uid !== after.uid ||
            after.nlink !== 1 ||
            named.dev !== before.dev ||
            named.ino !== before.ino ||
            named.isSymbolicLink()
        )
            throw new Error("LOCAL_RETENTION_FILE_CHANGED");
        await unlink(pathAt(directory, name));
        await directory.sync();
    } finally {
        await file.close();
    }
}

/**
 * Raw evidence retirement selects a file name segment only from the trusted report descriptor and is fixed under this
 * profile's offline/work/Attempt/evidence; each platform actually verifies the digest and size, does not recurse the
 * work directory, delete credentials, follow links, or infer retention age from file mtime.
 */
export async function retireEvidence(
    profile: string,
    attemptId: string,
    file: RetentionFile,
    metadata = false,
): Promise<void> {
    checked([file]);
    if (!/^[0-9a-f-]{36}$/i.test(attemptId) || !/^[-a-zA-Z0-9_.]{1,240}$/.test(file.path))
        throw new Error("LOCAL_RETENTION_INVENTORY_INVALID");
    if (metadata && file.path !== "report-display.json") throw new Error("LOCAL_RETENTION_INVENTORY_INVALID");
    const directory = join(profile, "offline", "work", attemptId, metadata ? "metadata" : "evidence"),
        path = join(directory, file.path);
    try {
        if (process.platform === "win32") {
            (await import("../native/windows.ts")).windowsNative().retirePrivateEvidence(path, file);
            return;
        }
        if (process.platform === "darwin") {
            (await import("../native/darwin.ts")).darwinNative().retirePrivateEvidence(path, file);
            return;
        }
        if (process.platform !== "linux") throw new Error("LOCAL_RETENTION_PLATFORM_UNSUPPORTED");
        const held = await parent(directory);
        try {
            await retireFile(held, file.path, file, false);
        } finally {
            await held.close();
        }
    } catch (error) {
        if (!missing(error)) throw error;
    }
}

/**
 * Cache deletion accepts only the complete bounded manifest of a verified UUID under profile/bundles, isolating it to
 * the corresponding retirement name before changing the read-only directory; any unknown member preserves the scene,
 * restart redoes missing members with the committed manifest, and it never clears by renderer path or arbitrary
 * directory recursion.
 */
export async function retireInventory(profile: string, bundleId: string, files: RetentionFile[]): Promise<void> {
    checked(files);
    if (!/^[0-9a-f-]{36}$/.test(bundleId)) throw new Error("LOCAL_RETENTION_INVENTORY_INVALID");
    const directory = join(profile, "bundles"),
        retiring = `.veriq-retiring-${bundleId}`;
    if (process.platform === "win32") {
        (await import("../native/windows.ts"))
            .windowsNative()
            .retirePrivateInventory(directory, bundleId, retiring, files);
        return;
    }
    if (process.platform === "darwin") {
        (await import("../native/darwin.ts"))
            .darwinNative()
            .retirePrivateInventory(directory, bundleId, retiring, files);
        return;
    }
    if (process.platform !== "linux") throw new Error("LOCAL_RETENTION_PLATFORM_UNSUPPORTED");
    const held = await parent(directory);
    let tree: FileHandle | undefined;
    try {
        const original = await lstat(pathAt(held, bundleId)).catch((error) => {
            if (!missing(error)) throw error;
        });
        const old = await lstat(pathAt(held, retiring)).catch((error) => {
            if (!missing(error)) throw error;
        });
        if (original && old) throw new Error("LOCAL_RETENTION_NAMESPACE_CONFLICT");
        const observed = original ?? old;
        if (!observed) return;
        const name = original ? bundleId : retiring;
        tree = await open(pathAt(held, name), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
        const owned = await tree.stat();
        if (
            owned.uid !== requirePresent(process.getuid)() ||
            !owned.isDirectory() ||
            owned.ino !== observed.ino ||
            owned.dev !== observed.dev ||
            ![0o500, 0o700].includes(owned.mode & 0o7777)
        )
            throw new Error("LOCAL_RETENTION_DIRECTORY_UNSAFE");
        if (original) {
            await rename(pathAt(held, bundleId), pathAt(held, retiring));
            await held.sync();
        }
        const isolated = await lstat(pathAt(held, retiring));
        if (isolated.dev !== owned.dev || isolated.ino !== owned.ino)
            throw new Error("LOCAL_RETENTION_DIRECTORY_CHANGED");
        const inventory = new Map(files.map((file) => [file.path, file])),
            directories = new Set<string>();
        for (const file of files) {
            const parts = file.path.split("/");
            for (let index = 1; index < parts.length; index++) directories.add(parts.slice(0, index).join("/"));
        }
        let count = 0;
        const walk = async (current: FileHandle, relative: string, remove: boolean): Promise<void> => {
            const info = await current.stat();
            if (
                info.uid !== requirePresent(process.getuid)() ||
                !info.isDirectory() ||
                ![0o500, 0o700].includes(info.mode & 0o7777)
            )
                throw new Error("LOCAL_RETENTION_DIRECTORY_UNSAFE");
            if (remove) await current.chmod(0o700);
            const cursor = await opendir(`/proc/self/fd/${current.fd}`),
                names: string[] = [];
            try {
                for (;;) {
                    const entry = await cursor.read();
                    if (!entry) break;
                    if (++count > 8192 || !safePath(entry.name)) throw new Error("LOCAL_RETENTION_UNKNOWN_MEMBER");
                    names.push(entry.name);
                }
            } finally {
                await cursor.close();
            }
            for (const name of names) {
                const path = relative ? `${relative}/${name}` : name,
                    item = await lstat(pathAt(current, name));
                if (item.isDirectory() && directories.has(path)) {
                    const child = await open(
                        pathAt(current, name),
                        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
                    );
                    try {
                        const childInfo = await child.stat();
                        if (childInfo.dev !== item.dev || childInfo.ino !== item.ino)
                            throw new Error("LOCAL_RETENTION_DIRECTORY_CHANGED");
                        await walk(child, path, remove);
                        if (remove) {
                            const actual = await lstat(pathAt(current, name));
                            if (actual.dev !== childInfo.dev || actual.ino !== childInfo.ino)
                                throw new Error("LOCAL_RETENTION_DIRECTORY_CHANGED");
                            await rmdir(pathAt(current, name));
                            await current.sync();
                        }
                    } finally {
                        await child.close();
                    }
                } else {
                    const expected = inventory.get(path);
                    if (
                        !expected ||
                        !item.isFile() ||
                        item.isSymbolicLink() ||
                        item.uid !== requirePresent(process.getuid)() ||
                        item.nlink !== 1 ||
                        item.size !== expected.sizeBytes ||
                        ![0o400, 0o600].includes(item.mode & 0o7777)
                    )
                        throw new Error("LOCAL_RETENTION_UNKNOWN_MEMBER");
                    if (remove) await retireFile(current, name, expected, true);
                }
            }
        };
        await walk(tree, "", false);
        count = 0;
        await walk(tree, "", true);
        const actual = await lstat(pathAt(held, retiring));
        if (actual.dev !== owned.dev || actual.ino !== owned.ino) throw new Error("LOCAL_RETENTION_DIRECTORY_CHANGED");
        await rmdir(pathAt(held, retiring));
        await held.sync();
    } finally {
        try {
            await tree?.close();
        } finally {
            await held.close();
        }
    }
}
