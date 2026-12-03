import { create, list, extract } from "tar";
import { lstat, readdir, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";

/**
 * An engine archive allows only regular files and directories, and paths use the same relative member rule on Windows
 * and
 * Linux; even if the archive already has a release hash, symbolic links, hard links, or special devices must not become
 * executable input in the compiler directory.
 */
function member(entry) {
    const name = entry.path.replace(/\/$/, "");
    if (
        !name ||
        // biome-ignore lint/suspicious/noControlCharactersInRegex: reject path control chars and DEL; safety, not typo
        /[\\:\x00-\x1f]/.test(name) ||
        name.split("/").some((part) => !part || part === "." || part === "..") ||
        !["File", "Directory"].includes(entry.type)
    )
        throw new Error("UNSAFE_ENGINE_ARCHIVE");
    return name;
}

/**
 * Extraction first fully scans the size, member types, and duplicate paths, then uses the same verified bytes for
 * extraction; file content comes from the host-verified release archive, and the archive's owner and dangerous
 * permissions are not retained, nor is a tar program called that may not exist on the target system.
 */
export async function extractCompiler(file, cwd) {
    const { readFile } = await import("node:fs/promises");
    const bytes = await readFile(file);
    if (bytes.length > 128 * 1024 * 1024) throw new Error("ENGINE_ARCHIVE_LIMIT");
    const seen = new Set();
    let total = 0;
    const inspect = list({
        strict: true,
        onReadEntry(entry) {
            const name = member(entry);
            if (seen.has(name) || seen.size >= 10000) throw new Error("UNSAFE_ENGINE_ARCHIVE");
            seen.add(name);
            total += entry.size;
            if (total > 128 * 1024 * 1024) throw new Error("ENGINE_ARCHIVE_LIMIT");
        },
    });
    await new Promise((resolve, reject) => {
        inspect.on("error", reject);
        inspect.on("end", resolve);
        inspect.end(bytes);
    });
    const unpack = extract({
        cwd,
        strict: true,
        preserveOwner: false,
        noChmod: true,
        noMtime: true,
    });
    await new Promise((resolve, reject) => {
        unpack.on("error", reject);
        unpack.on("close", resolve);
        unpack.end(bytes);
    });
}

/**
 * The release producer archives the explicitly sorted list of real files, with fixed times and platform owner metadata
 * removed; the recursion rejects source links and special files, ensuring the same input does not change candidate
 * bytes
 * because of host directory traversal order or user name.
 */
export async function archive(directory, members, destination) {
    const paths = [];
    async function visit(name) {
        const info = await lstat(join(directory, name));
        if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) throw new Error("UNSAFE_ENGINE_ARCHIVE");
        paths.push(name);
        if (info.isDirectory())
            for (const child of (await readdir(join(directory, name))).sort()) await visit(name + "/" + child);
    }
    for (const name of [...members].sort()) await visit(name);
    await mkdir(dirname(destination), { recursive: true });
    await create(
        {
            cwd: directory,
            file: destination,
            gzip: true,
            portable: true,
            mtime: new Date(0),
            noPax: true,
            noDirRecurse: true,
        },
        paths,
    );
}
