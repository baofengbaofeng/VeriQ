import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * The installation description and signature material may only be bounded regular files, and the length budget is
 * enforced during the actual read on the same descriptor rather than trusting a prior lstat; physical identity and
 * time are checked before and after the read, concurrent changes are rejected, and path existence is not treated as a
 * static byte snapshot. It does not create, does not fix permissions, and does not follow the final symbolic link, and
 * the read does not trigger device-file or pipe waits. The realpath check confirms the original path has no link alias,
 * and the same-FD check still prevents final-file replacement from confusing identity. At most sixty-four KiB is
 * allocated at once, and an over-budget file fails before buffers are merged.
 * Hard-link rejection avoids sharing installation policy files with a package cache or another writable location. All
 * exceptions propagate to the caller, and only the outer stable error mapping may decide how to present diagnostics.
 * These observations are not a complete atomic directory snapshot, and real source trust still comes from external
 * signatures and review.
 */
export async function readBoundedRegularFile(path: string, limit: number): Promise<Buffer> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16 * 1024 * 1024)
        throw new Error("DESKTOP_INPUT_LIMIT_INVALID");
    if ((await realpath(path)) !== resolve(path)) throw new Error("DESKTOP_INPUT_LINK_FORBIDDEN");
    const observed = await lstat(path);
    if (!observed.isFile() || observed.isSymbolicLink() || observed.nlink !== 1 || observed.size > limit)
        throw new Error("DESKTOP_INPUT_FILE_INVALID");
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const before = await handle.stat();
        if (
            !before.isFile() ||
            before.nlink !== 1 ||
            before.size > limit ||
            before.dev !== observed.dev ||
            before.ino !== observed.ino
        )
            throw new Error("DESKTOP_INPUT_CHANGED");
        const parts: Buffer[] = [];
        let total = 0;
        for (;;) {
            const buffer = Buffer.alloc(Math.min(65536, limit - total + 1));
            const { bytesRead } = await handle.read(buffer);
            if (!bytesRead) break;
            total += bytesRead;
            if (total > limit) throw new Error("DESKTOP_INPUT_LIMIT");
            parts.push(buffer.subarray(0, bytesRead));
        }
        const after = await handle.stat();
        if (
            before.dev !== after.dev ||
            before.ino !== after.ino ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs ||
            before.ctimeMs !== after.ctimeMs ||
            total !== before.size
        )
            throw new Error("DESKTOP_INPUT_CHANGED");
        return Buffer.concat(parts, total);
    } finally {
        await handle.close();
    }
}
