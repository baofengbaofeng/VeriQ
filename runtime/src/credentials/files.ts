/**
 * The vault file layer handles only fixed-purpose bounded private members; Linux holds a directory descriptor and opens
 * children through its kernel reference, and Windows reuses the same-handle native validation; this layer does not
 * acquire transaction locks or automatically retry commits, so it can be reused within one profile transaction.
 */
import { requirePresent } from "@veriq/contracts/required";
import { constants } from "node:fs";
import { open, opendir, mkdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { DarwinPrivateDirectory } from "../native/darwin.ts";

const LIMIT = 2 * 1024 * 1024;
/**
 * Only the explicit Linux service file mode uses this exact dual-UUID member; it is kept in a separate restricted-keys
 * directory and carries an unencrypted random key; each record is individually limited to five hundred twelve bytes,
 * and the Windows native vault allowlist does not add this name, nor can this widen the general configuration capacity.
 */
const RAW_KEY = /^raw-key-[0-9a-f-]{36}-[0-9a-f-]{36}\.json$/;
function member(name: string) {
    if (!/^[a-z0-9][a-z0-9.-]{0,100}$/.test(name) || name.includes("..")) throw new Error("VAULT_FILE_NAME_INVALID");
    return name;
}
function vaultMember(name: string): boolean {
    if (
        [
            "profile.json",
            "profile-next.json",
            "transaction.json",
            "migration.json",
            "initialization.json",
            "deletion.json",
        ].includes(name) ||
        /^record-[0-9a-f-]{36}\.json$/.test(name) ||
        RAW_KEY.test(name)
    )
        return true;
    if (["local-secrets.json", "device.json", "rotation.json"].includes(name)) return false;
    throw new Error("VAULT_FILE_NAME_INVALID");
}
function fileLimit(name: string) {
    if (RAW_KEY.test(name)) return 512;
    return vaultMember(name) ? LIMIT : name === "local-secrets.json" ? 1024 * 1024 : 65536;
}
function missing(error: unknown) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * A file session holds the real profile directory until the transaction ends, and all member names are constrained by
 * fixed characters and length; Linux does not reopen an already authorized parent through a configuration path, and an
 * existing directory with a public or wrong owner is not automatically tightened to pass as legitimate private data.
 */
export class VaultFiles {
    private constructor(
        readonly directory: string,
        private handle?: FileHandle,
        private darwin?: DarwinPrivateDirectory,
    ) {}

    /**
     * Opening the profile rejects symbolic links at every level and uses private mode from creation, and an existing
     * final directory must be owned by the current user with permissions exactly seven hundred; Windows delegates to
     * the existing current-SID and no-reparse-parent-chain rules and does not change the administrator-owner policy.
     */
    static async acquire(directory: string): Promise<VaultFiles> {
        directory = resolve(directory);
        if (process.platform === "win32") {
            const { windowsNative } = await import("../native/windows.ts");
            windowsNative().privatePath(directory, true);
            return new VaultFiles(directory);
        }
        /**
         * The Darwin session obtains the real directory descriptor from the root and executes mkdir only on explicit
         * creation, and never automatically repairs the owner and mode of an existing directory; when the formal
         * native module or installation capability is missing it keeps failing and does not fall back to Linux proc or
         * ordinary string path access.
         */
        if (process.platform === "darwin") {
            const { darwinNative } = await import("../native/darwin.ts");
            return new VaultFiles(directory, undefined, darwinNative().openPrivateDirectory(directory, true));
        }
        let parent = await open(parse(directory).root, constants.O_RDONLY | constants.O_DIRECTORY);
        try {
            const parts = directory.slice(parse(directory).root.length).split("/").filter(Boolean);
            for (const part of parts) {
                const path = `/proc/self/fd/${parent.fd}/${part}`;
                try {
                    await mkdir(path, { mode: 0o700 });
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
                }
                const child = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
                await parent.close();
                parent = child;
            }
            const st = await parent.stat();
            if (!st.isDirectory() || st.uid !== requirePresent(process.getuid)() || (st.mode & 0o777) !== 0o700)
                throw new Error("VAULT_DIRECTORY_NOT_PRIVATE");
            return new VaultFiles(directory, parent);
        } catch (error) {
            await parent.close();
            throw error;
        }
    }
    private path(name: string) {
        return this.handle ? `/proc/self/fd/${this.handle.fd}/${member(name)}` : join(this.directory, member(name));
    }
    private async checked(name: string) {
        const fd = await open(this.path(name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const st = await fd.stat();
            if (
                !st.isFile() ||
                st.uid !== requirePresent(process.getuid)() ||
                (st.mode & 0o777) !== 0o600 ||
                st.size > fileLimit(name)
            )
                throw new Error("VAULT_FILE_NOT_PRIVATE");
            return fd;
        } catch (error) {
            await fd.close();
            throw error;
        }
    }

    /**
     * Initialization only needs to determine whether the directory already has any member, without enumerating or
     * reading its secret content, and the directory iterator is closed immediately after the first observation;
     * existing ciphertext, journals, or temporary residue all prevent treating a lost manifest as a new profile, and
     * actual file reads and writes still go through the per-platform private handle validation.
     */
    async empty(): Promise<boolean> {
        /**
         * Zero-quota enumeration still checks the first real member and returns overflow, and an unknown or non-regular
         * entry is not ignored as an empty profile; native metadata errors continue to propagate, and the caller cannot
         * use the initialization path to reset a directory with anomalous history.
         */
        if (this.darwin) return !this.darwin.entries(0).overflow;
        const directory = await opendir(this.handle ? `/proc/self/fd/${this.handle.fd}` : this.directory);
        try {
            return (await directory.read()) === null;
        } finally {
            await directory.close();
        }
    }
    /**
     * Empty-initialization recovery may touch only the manifest and its own bounded journal, and any ciphertext,
     * transaction record, or unknown temporary member prevents key replacement; directory iteration checks at most the
     * allowed count plus one member, reads no secret content, and does not ignore entries it cannot check as safely
     * resettable.
     */
    async containsOnly(names: string[]): Promise<boolean> {
        for (const name of names) {
            if (!vaultMember(name)) throw new Error("VAULT_FILE_NAME_INVALID");
        }
        /**
         * Darwin scans one member beyond the allowed count and independently validates the real type and private
         * metadata, and a directory or link under an allowed name is likewise rejected; an unknown regular member
         * returns false, a scan check failure remains an exception, and a name allowlist alone does not authorize
         * recovery.
         */
        if (this.darwin) {
            const result = this.darwin.entries(names.length);
            return !result.overflow && result.names.every((name) => names.includes(name));
        }
        const directory = await opendir(this.handle ? `/proc/self/fd/${this.handle.fd}` : this.directory);
        try {
            for (let index = 0; index <= names.length; index++) {
                const entry = await directory.read();
                if (entry === null) return true;
                if (!names.includes(entry.name)) return false;
            }
            return false;
        } finally {
            await directory.close();
        }
    }
    /**
     * Private reads map only true absence to undefined, and all permission, size, owner, and read changes remain
     * failures; the read completes on the same descriptor according to the observed size and at most two megabytes, so
     * a file that keeps growing cannot force unbounded memory allocation.
     */
    async read(name: string): Promise<string | undefined> {
        try {
            /**
             * Darwin uses an ordinary file descriptor inside the held directory to complete the bounded read, and the
             * member name and the small per-purpose quota are still determined at this layer; only an actual ENOENT is
             * mapped to missing by the outer layer, and a strict UTF8 decode failure is not treated as an empty
             * configuration or a recoverable new profile.
             */
            if (this.darwin) {
                member(name);
                return new TextDecoder("utf-8", { fatal: true }).decode(this.darwin.read(name, fileLimit(name)));
            }
            if (process.platform === "win32") {
                const { windowsNative } = await import("../native/windows.ts");
                return (
                    vaultMember(name)
                        ? windowsNative().readVaultFile(this.path(name))
                        : windowsNative().readPrivateFile(this.path(name), fileLimit(name))
                ).toString("utf8");
            }
            const fd = await this.checked(name);
            try {
                const size = (await fd.stat()).size;
                const bytes = Buffer.alloc(size);
                let offset = 0;
                while (offset < size) {
                    const result = await fd.read(bytes, offset, size - offset, offset);
                    if (!result.bytesRead) throw new Error("VAULT_FILE_CHANGED");
                    offset += result.bytesRead;
                }
                if ((await fd.stat()).size !== size) throw new Error("VAULT_FILE_CHANGED");
                return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
            } finally {
                await fd.close();
            }
        } catch (error) {
            if (missing(error)) return undefined;
            throw error;
        }
    }

    /**
     * Atomic replacement first validates the existing member and fsyncs an exclusive temporary file, then publishes and
     * fsyncs the directory under the held directory; any error after publication explicitly means an uncertain commit,
     * and the caller must use the journal for recovery and cannot automatically replay the business callback or claim
     * the original file is unchanged.
     */
    async write(name: string, value: string): Promise<void> {
        member(name);
        if (!vaultMember(name)) throw new Error("VAULT_FILE_NAME_INVALID");
        if (Buffer.byteLength(value) > LIMIT) throw new Error("VAULT_ENVELOPE_LIMIT");
        const temporary = `.${randomUUID()}.tmp`;
        /**
         * The Darwin native commit separately verifies the existing member quota and the hard limit of the new body,
         * and returns only after the complete write, file fsync, publication, and parent-directory fsync all succeed;
         * an error after commit turns into the existing vault uncertainty semantics and does not automatically
         * roll back the content or replay the upper-layer transaction.
         */
        if (this.darwin) {
            try {
                this.darwin.replace(name, temporary, Buffer.from(value), fileLimit(name));
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "COMMIT_UNCONFIRMED")
                    throw new Error("VAULT_COMMIT_UNCONFIRMED");
                throw error;
            }
            return;
        }
        if (process.platform === "win32") {
            const { windowsNative } = await import("../native/windows.ts");
            windowsNative().replaceVaultFile(this.directory, name, temporary, value);
            return;
        }
        try {
            const previous = await this.checked(name);
            await previous.close();
        } catch (error) {
            if (!missing(error)) throw error;
        }
        const path = `/proc/self/fd/${requirePresent(this.handle).fd}/${temporary}`;
        const fd = await open(
            path,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
            0o600,
        );
        let committed = false;
        try {
            await fd.writeFile(value);
            await fd.sync();
            await rename(path, this.path(name));
            committed = true;
            await requirePresent(this.handle).sync();
        } catch (error) {
            if (committed) throw new Error("VAULT_COMMIT_UNCONFIRMED");
            throw error;
        } finally {
            await fd.close();
            if (!committed)
                await unlink(path).catch((error) => {
                    if (!missing(error)) throw error;
                });
        }
    }

    /**
     * Retirement targets only bounded regular members in the current private directory, and a true absence may count as
     * completed while unknown errors must propagate; the Linux deletion then fsyncs the held directory, and Windows
     * retains the native delete marker and close semantics without claiming physical erasure.
     */
    async remove(name: string): Promise<void> {
        try {
            /**
             * Darwin retirement first verifies the opened member identity, then deletes the same-name inode and fsyncs
             * the parent directory, and a missing file continues to be handled by the outer layer as idempotent
             * completion; a necessary fsync or close failure after deletion keeps the vault commit uncertain and does
             * not pass off a visible absence as persistent success.
             */
            if (this.darwin) {
                member(name);
                try {
                    this.darwin.remove(name, fileLimit(name));
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === "COMMIT_UNCONFIRMED")
                        throw new Error("VAULT_COMMIT_UNCONFIRMED");
                    throw error;
                }
                return;
            }
            if (process.platform === "win32") {
                const { windowsNative } = await import("../native/windows.ts");
                if (vaultMember(name)) windowsNative().removeVaultFile(this.path(name));
                else windowsNative().removePrivate(this.path(name));
                return;
            }
            const fd = await this.checked(name);
            try {
                await unlink(this.path(name));
            } finally {
                await fd.close();
            }
            try {
                await requirePresent(this.handle).sync();
            } catch {
                throw new Error("VAULT_COMMIT_UNCONFIRMED");
            }
        } catch (error) {
            if (!missing(error)) throw error;
        }
    }

    /**
     * After the transaction ends, release the directory descriptor owned by the current file session without touching
     * the system key or another profile's connection; the caller should do this in finally, and a close exception must
     * still be reported rather than treated as a new persistence guarantee.
     */
    async close(): Promise<void> {
        this.darwin?.close();
        await this.handle?.close();
    }
}
