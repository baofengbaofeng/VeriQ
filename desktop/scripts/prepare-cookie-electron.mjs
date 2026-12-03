/**
 * Cookie acceptance modifies only the independent Electron copy newly created in this workspace, and never modifies
 * pnpm hard links or the download cache in place; after the established fuse tool reads back byte by byte, it
 * records the original and modified identities, and the target policy and tests must subsequently use this fixed copy
 * rather than treating the source package defaults as product protection.
 */
import { cp, lstat, mkdir, readFile, realpath, statfs, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { flipFuses, getCurrentFuseWire, FuseVersion, FuseV1Options } from "@electron/fuses";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const evidence = process.env.VERIQ_DESKTOP_EVIDENCE ?? process.env.VERIQ_NATIVE_EVIDENCE;
if (!["linux", "win32"].includes(process.platform) || !evidence || !process.env.GITHUB_ENV)
    throw new Error("COOKIE_CI_CONTEXT_REQUIRED");
const packageRoot = dirname(require.resolve("electron/package.json"));
if (JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")).version !== "45.3.1")
    throw new Error("COOKIE_ELECTRON_VERSION_INVALID");
const source = await realpath(join(packageRoot, "dist"));
const destination = resolve(root, "build/electron-cookie");
try {
    await lstat(destination);
    throw new Error("COOKIE_COPY_ALREADY_EXISTS");
} catch (error) {
    if (error.code !== "ENOENT") throw error;
}
const disk = await statfs(root, { bigint: true });
if (disk.bavail * disk.bsize < 2147483648n) throw new Error("COOKIE_COPY_DISK_RESERVE_REQUIRED");
/**
 * The official archive is verified with the checksums shipped in the locked Electron package and the established
 * downloader; a cache hit also requires reading back the real digest. The fixed official URL does not inherit mirror
 * redirect settings, only the target CI executes this, and the actual payload size is recorded instead of treating a
 * compressed estimate as disk budget.
 */
const electronRequire = createRequire(join(packageRoot, "package.json"));
const { downloadArtifact } = electronRequire("@electron/get");
const archiveName = `electron-v45.3.1-${process.platform}-x64.zip`;
const officialUrl = `https://github.com/electron/electron/releases/download/v45.3.1/${archiveName}`;
const checksums = JSON.parse(await readFile(join(packageRoot, "checksums.json"), "utf8"));
if (process.arch !== "x64" || !/^[a-f0-9]{64}$/.test(checksums[archiveName] ?? ""))
    throw new Error("COOKIE_ARCHIVE_IDENTITY_REQUIRED");
const archive = await downloadArtifact({
    version: "45.3.1",
    platform: process.platform,
    arch: "x64",
    artifactName: "electron",
    checksums,
    cacheRoot: process.env.electron_config_cache,
    mirrorOptions: { resolveAssetURL: async () => officialUrl },
});
await mkdir(dirname(destination), { recursive: true });
await cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    verbatimSymlinks: true,
});
const filename = process.platform === "win32" ? "electron.exe" : "electron";
const original = join(source, filename);
const executable = join(destination, filename);
const [oldInfo, newInfo] = await Promise.all([lstat(original), lstat(executable)]);
if (
    !oldInfo.isFile() ||
    !newInfo.isFile() ||
    newInfo.nlink !== 1 ||
    (oldInfo.dev === newInfo.dev && oldInfo.ino === newInfo.ino)
)
    throw new Error("COOKIE_ELECTRON_COPY_NOT_INDEPENDENT");
const hash = async (path) => {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    return digest.digest("hex");
};
const originalSha256 = await hash(original);
const archiveSha256 = await hash(archive);
if (archiveSha256 !== checksums[archiveName]) throw new Error("COOKIE_ARCHIVE_HASH_MISMATCH");
if ((await hash(executable)) !== originalSha256) throw new Error("COOKIE_COPY_CHANGED_BYTES");
const before = await getCurrentFuseWire(executable);
await flipFuses(executable, {
    version: FuseVersion.V1,
    [FuseV1Options.EnableCookieEncryption]: true,
});
const after = await getCurrentFuseWire(executable);
if (after.version !== FuseVersion.V1 || after[FuseV1Options.EnableCookieEncryption] !== 49)
    throw new Error("COOKIE_FUSE_READBACK_FAILED");
for (const key of Object.keys(before))
    if (key !== String(FuseV1Options.EnableCookieEncryption) && before[key] !== after[key])
        throw new Error("COOKIE_UNRELATED_FUSE_CHANGED");
if ((await hash(original)) !== originalSha256) throw new Error("COOKIE_SOURCE_PACKAGE_CHANGED");
await writeFile(
    join(evidence, "cookie-fuses.json"),
    JSON.stringify(
        {
            packageVersion: "45.3.1",
            toolVersion: "1.8.0",
            original,
            executable,
            originalSha256,
            modifiedSha256: await hash(executable),
            before,
            after,
            independentCopy: true,
            sourceUnchanged: true,
            officialUrl,
            archiveSha256,
            archiveBytes: (await lstat(archive)).size,
            executableBytes: oldInfo.size,
            initialAvailableBytes: String(disk.bavail * disk.bsize),
            requiredReserveBytes: "2147483648",
        },
        null,
        4,
    ) + "\n",
);
await writeFile(process.env.GITHUB_ENV, `VERIQ_TEST_ELECTRON=${executable}\n`, { flag: "a" });
console.log("Cookie encryption fuse configured on independent Electron copy");
