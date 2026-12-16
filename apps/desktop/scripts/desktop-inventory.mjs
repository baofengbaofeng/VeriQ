import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * The GUI input inventory observes only local resources and rejects links, special files, and case conflicts; the build
 * command does not accept other missing entries based on an index.html file name. The complete digest is bound
 * independently by external expectations, and the scan itself produces no approval or release identity. The standalone
 * Node role does not execute files inside the Electron ASAR, so only GUI main/preload/renderer are included here. All
 * renderer Monaco workers, fonts, and styles enter the same recursive inventory, with no remote CDN needed after
 * installation. Each file's digest is computed as a stream, and fixed count and cumulative size budgets prevent
 * mistaking a workspace or large cache for GUI input. The inventory file lives outside out to avoid self-reference,
 * while the old runtime-files.json still counts as GUI-readable diagnostic material.
 */
export async function desktopInventory(directory) {
    const root = resolve(directory);
    if ((await realpath(root)) !== root) throw new Error("DESKTOP_GUI_PATH_INVALID");
    /**
     * The name registry includes both directories and files, and case conflicts use the same conservative judgment on
     * every target; the scan budget accumulates by actually encountered members, and an empty directory tree or hidden
     * hierarchy cannot bypass the resource count limit. root must first be a canonical physical path, and a linked
     * directory is not accepted as a trusted build root. File results keep a deterministic order, allowing an external
     * reviewer to bind the same serialized bytes exactly. Source, caches, and dependencies outside root are not
     * scanned, and arbitrary resource URLs passed by the user are not resolved. The digest is returned only after
     * final mandatory entries exist, so an empty file tree cannot become a candidate GUI.
     */
    const files = [];
    const names = new Map();
    let total = 0;
    async function walk(directory, prefix = "") {
        const children = (await readdir(directory)).sort();
        for (const name of children) {
            // biome-ignore lint/suspicious/noControlCharactersInRegex: reject path control chars and DEL; security gate
            if (!name || /[\\:\x00-\x1f\x7f]/.test(name) || /[. ]$/.test(name))
                throw new Error("DESKTOP_GUI_PATH_INVALID");
            const path = prefix + name;
            const prior = names.get(path.toLowerCase());
            if (prior !== undefined) throw new Error("DESKTOP_GUI_COLLISION");
            names.set(path.toLowerCase(), path);
            if (names.size > 20000) throw new Error("DESKTOP_GUI_LIMIT");
            const absolute = join(directory, name);
            const before = await lstat(absolute);
            if (before.isSymbolicLink()) throw new Error("DESKTOP_GUI_LINK_FORBIDDEN");
            if (before.isDirectory()) await walk(absolute, path + "/");
            else {
                if (!before.isFile() || before.nlink !== 1) throw new Error("DESKTOP_GUI_TYPE_INVALID");
                total += before.size;
                if (total > 1024 * 1024 * 1024) throw new Error("DESKTOP_GUI_LIMIT");
                /**
                 * Each file is read as a stream and device, inode, size, and times are compared before and after; any
                 * change is rejected immediately instead of emitting a mixed snapshot. The single hard link restriction
                 * prevents a development package cache and the output from sharing one modifiable physical member,
                 * and the copied target is re-verified by the packaging entry. This observation is not an atomic
                 * snapshot of the whole directory, so external processes must still keep build inputs static.
                 * Nonconforming inputs are not repaired through rename or chmod, and source material always remains
                 * read-only. The one GiB total file budget covers the local UI while preventing a complete browser
                 * from being placed into the GUI inventory by mistake. Mode and native executable validation belong
                 * to the separate Runtime inventory and are not used to infer role capabilities from this inventory.
                 */
                const hash = createHash("sha256");
                for await (const bytes of createReadStream(absolute)) hash.update(bytes);
                const after = await lstat(absolute);
                if (
                    before.dev !== after.dev ||
                    before.ino !== after.ino ||
                    before.size !== after.size ||
                    before.mtimeMs !== after.mtimeMs ||
                    before.ctimeMs !== after.ctimeMs
                )
                    throw new Error("DESKTOP_GUI_CHANGED");
                files.push({ path, sizeBytes: before.size, sha256: hash.digest("hex") });
            }
        }
    }
    await walk(root);
    /**
     * The three host entries, the single sandbox preload, the local HTML, and license material are all indispensable
     * real outputs; the inventory body is placed outside out to avoid digest self-reference, while renderer workers and
     * static resources are naturally included in the recursive file set. A missing entry fails directly, with no empty
     * success record containing only a version or directory name. No artifact is assumed to have been generated by Vite
     * based on a package.json declaration. Content digests come from standard SHA256, and an independent expectation
     * authorizes them rather than letting the scanner self-approve. Results carry no ready, signing, or support status,
     * and installation acceptance remains separate follow-up work.
     */
    for (const required of [
        "main/index.js",
        "main/agent.js",
        "main/cli.js",
        "preload/index.cjs",
        "renderer/index.html",
        "LICENSE",
        "THIRD_PARTY_NOTICES.md",
    ])
        if (!files.some((file) => file.path === required)) throw new Error("DESKTOP_GUI_ENTRY_MISSING");
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, files }, null, 4) + "\n");
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), files };
}
