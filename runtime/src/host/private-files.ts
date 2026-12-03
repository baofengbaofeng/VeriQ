/**
 * This file is the host's restricted private configuration entry; the renderer must not obtain paths, tokens, or keys,
 * and reads and writes apply byte and mode constraints (config/UNSAFE_CONFIGURATION).
 */

import { mkdir, lstat, chmod, open, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { join, dirname, basename } from "node:path";
import { randomUUID } from "node:crypto";
import lockfile from "proper-lockfile";
/**
 * The private directory is for the host's persistent configuration rather than renderer file operations; Windows uses
 * the current SID's inheritable protection DACL at creation and rejects ancestor reparse points, while Linux keeps the
 * directory-type check and 0700 permission tightening and does not substitute one permission model for the other.
 */
export async function privateDirectory(directory: string) {
    if (process.platform === "darwin") {
        const { darwinNative } = await import("../native/darwin.ts");
        const directoryHandle = darwinNative().openPrivateDirectory(directory, true);
        directoryHandle.close();
        return;
    }
    if (process.platform === "win32") {
        /**
         * The Windows capability module is lazily imported by fixed module identifier only inside the real platform
         * branch, preventing the Linux test entry from loading ESM location logic used only by the native host; the
         * module's original loading rules stay unchanged, and configuration content cannot choose a plugin path or
         * trigger a fallback.
         */
        const { windowsNative } = await import("../native/windows.ts");
        windowsNative().privatePath(directory, true);
        return;
    }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const st = await lstat(directory);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("UNSAFE_CONFIGURATION");
    await chmod(directory, 0o700);
}
/**
 * The public function readBoundedFile reads a file within a byte limit; exceeding the limit or a non-regular file fails
 * immediately, avoiding loading a huge object into memory (readBoundedFile/UNSAFE_CONFIGURATION).
 */
export async function readBoundedFile(path: string, limit: number, restricted = false): Promise<Buffer> {
    /**
     * Windows private reads carry authorization and reading through the actual native file handle and cannot call Node
     * to reopen by path after validating the DACL; unrestricted public package reads keep the existing inventory
     * verification flow, and the Linux descriptor and permission contract also stay unchanged.
     */
    if (restricted && process.platform === "win32") {
        const { windowsNative } = await import("../native/windows.ts");
        return windowsNative().readPrivateFile(path, limit);
    }
    /**
     * Darwin restricted reads hold the native parent directory until the same actual member is fully read, and the B
     * layer checks type, owner, mode, and extended ACL; public packages do not take this branch, so the existing
     * large-package quota does not become the native private file quota, and the path is not checked first and
     * reopened.
     */
    if (restricted && process.platform === "darwin") {
        const { darwinNative } = await import("../native/darwin.ts");
        const directoryHandle = darwinNative().openPrivateDirectory(dirname(path), false);
        try {
            return directoryHandle.read(basename(path), limit);
        } finally {
            directoryHandle.close();
        }
    }
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new Error("UNSAFE_CONFIGURATION");
    const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const st = await fd.stat();
        if (!st.isFile() || st.size > limit || (restricted && process.platform !== "win32" && st.mode & 0o077))
            throw new Error("UNSAFE_CONFIGURATION");
        const result = Buffer.alloc(st.size);
        let offset = 0;
        while (offset < result.length) {
            const { bytesRead } = await fd.read(result, offset, result.length - offset, offset);
            if (!bytesRead) throw new Error("FILE_CHANGED");
            offset += bytesRead;
        }
        if ((await fd.stat()).size !== st.size) throw new Error("FILE_CHANGED");
        return result;
    } finally {
        await fd.close();
    }
}
/**
 * The public function readPrivate reads a named JSON configuration from the private directory for host state such as
 * the trust root and local keys (readPrivate/UNSAFE_CONFIGURATION).
 */
export async function readPrivate<T>(directory: string, name: string): Promise<T> {
    if (process.platform === "darwin") {
        const { darwinNative } = await import("../native/darwin.ts");
        const directoryHandle = darwinNative().openPrivateDirectory(directory, false);
        try {
            return JSON.parse(directoryHandle.read(name, 1024 * 1024).toString("utf8")) as T;
        } finally {
            directoryHandle.close();
        }
    }
    if (process.platform === "win32") {
        const { windowsNative } = await import("../native/windows.ts");
        return JSON.parse(
            windowsNative()
                .readPrivateFile(join(directory, name), 1024 * 1024)
                .toString("utf8"),
        ) as T;
    }
    const parent = await lstat(directory);
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.mode & 0o077)
        throw new Error("UNSAFE_CONFIGURATION");
    return JSON.parse((await readBoundedFile(join(directory, name), 1024 * 1024, true)).toString("utf8")) as T;
}
/**
 * A private JSON update reads the previous generation under the cooperation lock and executes the caller callback only
 * once, and an over-limit content or callback failure is not committed; Windows uses a native handle for atomic
 * replacement and preserves commit uncertainty, while Linux keeps the existing private temporary-file flush and rename
 * flow.
 */
export async function updatePrivate<T>(
    directory: string,
    name: string,
    update: (old: T | undefined) => T,
): Promise<void> {
    await privateDirectory(directory);
    const release = await lockfile.lock(directory, {
        realpath: false,
        retries: 0,
        ...(process.platform === "win32" ? { lockfilePath: join(directory, ".config.lock") } : {}),
    });
    const temporaryName = `.${randomUUID()}.tmp`;
    const tmp = join(directory, temporaryName);
    try {
        /**
         * A Darwin update keeps the same native directory under the cooperation lock and uses this capability from
         * reading the old value to atomic publication; commit uncertainty after the flush propagates as is, and finally
         * does not generically unlink the temporary name and does not delete an object already published or replaced as
         * rollback garbage.
         */
        if (process.platform === "darwin") {
            const { darwinNative } = await import("../native/darwin.ts");
            const directoryHandle = darwinNative().openPrivateDirectory(directory, false);
            try {
                let old: T | undefined;
                try {
                    old = JSON.parse(directoryHandle.read(name, 1024 * 1024).toString("utf8")) as T;
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                }
                const bytes = Buffer.from(JSON.stringify(update(old)));
                if (bytes.length > 1024 * 1024) throw new Error("CONFIGURATION_LIMIT");
                directoryHandle.replace(name, temporaryName, bytes, 1024 * 1024);
                return;
            } finally {
                directoryHandle.close();
            }
        }
        let old: T | undefined;
        try {
            old = await readPrivate<T>(directory, name);
        } catch (e) {
            if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
        }
        const value = JSON.stringify(update(old));
        if (Buffer.byteLength(value) > 1024 * 1024) throw new Error("CONFIGURATION_LIMIT");
        /**
         * Windows commit completes with the natively held parent directory and temporary file handle, and a flush
         * failure's uncertainty is returned directly to the caller; the callback runs only once, and the subsequent
         * finally only releases the cooperation lock and does not delete a possibly replaced file by the old temporary
         * string.
         */
        if (process.platform === "win32") {
            const { windowsNative } = await import("../native/windows.ts");
            windowsNative().replacePrivate(directory, name, temporaryName, value);
            return;
        }
        const fd = await open(tmp, "wx", 0o600);
        try {
            await fd.writeFile(value);
            await fd.sync();
        } finally {
            await fd.close();
        }
        await rename(tmp, join(directory, name));
    } finally {
        if (process.platform !== "win32" && process.platform !== "darwin") await unlink(tmp).catch(() => {});
        await release();
    }
}

/**
 * Private configuration retirement deletes through a real file handle under the authorized parent chain on Windows and
 * keeps the original unlink semantics on Linux; the caller may explicitly handle only ENOENT, and a permission denial
 * or unknown error cannot be treated as configuration already cleared or an automatic retry of the update callback.
 */
export async function removePrivate(directory: string, name: string): Promise<void> {
    if (process.platform === "darwin") {
        const { darwinNative } = await import("../native/darwin.ts");
        const directoryHandle = darwinNative().openPrivateDirectory(directory, false);
        try {
            directoryHandle.remove(name, 1024 * 1024);
        } finally {
            directoryHandle.close();
        }
        return;
    }
    if (process.platform === "win32") {
        const { windowsNative } = await import("../native/windows.ts");
        windowsNative().removePrivate(join(directory, name));
        return;
    }
    await unlink(join(directory, name));
}
