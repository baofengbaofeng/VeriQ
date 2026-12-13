/**
 * Legacy Cookie files must be explicitly confirmed for retirement by the user before a persistent Session opens,
 * preventing un-rewritten SQLite plaintext history from being treated as encrypted merely because the fuse is enabled;
 * the non-secret reset log preserves interrupted-recovery facts, and deletion is limited to the two known layouts and
 * four fixed members of this application's partition.
 */
import { requirePresent } from "@veriq/contracts/required";
import { constants } from "node:fs";
import { open, unlink, type FileHandle } from "node:fs/promises";
import { join, parse, resolve } from "node:path";
import { privateCookieFile, readPrivate, updatePrivate } from "@veriq/runtime/private-files";

const names = ["Cookies", "Cookies-wal", "Cookies-shm", "Cookies-journal"];
const limit = 64 * 1024 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/**
 * Linux opens and holds real parent directory descriptors level by level, and files are checked only for type, owner,
 * permissions, and size without reading Cookie contents; Windows and Darwin use equally fixed-purpose native
 * operations, returning false only when truly absent, and symbolic links, public objects, and unknown failures cannot
 * be skipped.
 */
async function member(directory: string, name: string, retire: boolean): Promise<boolean> {
    if (!names.includes(name)) throw new Error("COOKIE_MEMBER_INVALID");
    if (process.platform === "win32" || process.platform === "darwin")
        return privateCookieFile(join(directory, name), retire);
    if (process.platform !== "linux") throw new Error("COOKIE_PLATFORM_UNSUPPORTED");
    let parent: FileHandle | undefined;
    try {
        const absolute = resolve(directory);
        const root = parse(absolute).root;
        parent = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
        for (const part of absolute.slice(root.length).split("/").filter(Boolean)) {
            const next = await open(
                `/proc/self/fd/${parent.fd}/${part}`,
                constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
            );
            await parent.close();
            parent = next;
        }
        const directoryInfo = await parent.stat();
        if (directoryInfo.uid !== requirePresent(process.getuid)() || directoryInfo.mode & 0o077)
            throw new Error("COOKIE_STORAGE_NOT_PRIVATE");
        const path = `/proc/self/fd/${parent.fd}/${name}`;
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const info = await file.stat();
            if (
                !info.isFile() ||
                info.uid !== requirePresent(process.getuid)() ||
                info.mode & 0o077 ||
                info.size > limit
            )
                throw new Error("COOKIE_STORAGE_NOT_PRIVATE");
            if (retire) {
                await unlink(path);
                try {
                    await parent.sync();
                } catch {
                    throw new Error("COOKIE_RETIREMENT_UNCONFIRMED");
                }
            }
            return true;
        } finally {
            await file.close();
        }
    } catch (error) {
        if (missing(error)) return false;
        throw error;
    } finally {
        await parent?.close();
    }
}

/**
 * Only after the caller has verified the running binary's fuse and OS provider and holds Electron single-instance
 * ownership may the profile's Cookie partition be prepared; legacy state requires explicit consent to sign in again,
 * a recorded reset can continue to completion, and the completion marker does not claim media erasure or protection
 * across arbitrary downgrade versions.
 */
export async function prepareCookieStorage(
    profile: string,
    sessionData: string,
    confirmReset: () => Promise<boolean>,
): Promise<void> {
    let state: "active" | "resetting" | undefined;
    try {
        const value = await readPrivate<{ version: number; state: string }>(profile, "cookie-protection.json");
        if (value?.version !== 1 || !["active", "resetting"].includes(value.state) || Object.keys(value).length !== 2)
            throw new Error("COOKIE_MIGRATION_STATE_INVALID");
        state = value.state as "active" | "resetting";
    } catch (error) {
        if (!missing(error)) throw error;
    }
    if (state === "active") return;
    const partition = join(sessionData, "Partitions/veriq-host");
    const directories = [partition, join(partition, "Network")];
    let present = false;
    for (const directory of directories)
        for (const name of names) present = (await member(directory, name, false)) || present;
    if (present && state !== "resetting") {
        if (!(await confirmReset())) throw new Error("COOKIE_MIGRATION_REQUIRED");
        await updatePrivate(profile, "cookie-protection.json", () => ({
            version: 1,
            state: "resetting",
        }));
    }
    if (present) for (const directory of directories) for (const name of names) await member(directory, name, true);
    await updatePrivate(profile, "cookie-protection.json", () => ({ version: 1, state: "active" }));
}
