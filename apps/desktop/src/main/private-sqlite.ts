import { constants, closeSync, fchmodSync, fstatSync, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * 持久本地数据库和 SQLite 辅助文件必须属于独占档案，拒绝链接和其他类型的文件。
 */
export function openPrivateSqlite(file: string): DatabaseSync {
    if (file !== ":memory:") {
        for (const suffix of ["", "-journal", "-shm", "-wal"]) {
            const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
            if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1))
                throw new Error("UNSAFE_LOCAL_STORE");
        }
        const descriptor = openSync(file, constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0), 0o600);
        try {
            const stat = fstatSync(descriptor);
            if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))
                throw new Error("UNSAFE_LOCAL_STORE");
            if (process.platform !== "win32") fchmodSync(descriptor, 0o600);
        } finally {
            closeSync(descriptor);
        }
    }
    return new DatabaseSync(file, { timeout: 3000 });
}
