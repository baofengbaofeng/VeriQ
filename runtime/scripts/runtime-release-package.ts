import { create } from "tar";
import { mkdtemp, lstat, open } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
    verifyMacRuntimeManifestV2,
    type MacChromeLayout,
    type MacRuntimeArch,
} from "../src/distribution/manifest-v2.ts";
import { admitReleaseRoot, copyReleaseFile, inventoryReleaseTree, writeReleaseJson } from "./runtime-release-files.ts";

/**
 * The archive description preserves the size and digest of the actual tar.gz from this run and the
 * full Runtime manifest identity; signing and independent approval still belong to the subsequent
 * releaser. Callers cannot treat a candidate archive's checksum file as a trusted Expected or an
 * official release signature.
 * The original receipt bytes ship alongside as an independent sidecar, and the compressed archive
 * contains only the installed Runtime root, never source code, build tools, or private caches.
 */
export type RuntimeArchiveResult = Readonly<{
    kind: "RUNTIME_CANDIDATE_ARCHIVE";
    directory: string;
    archive: { path: string; sizeBytes: number; sha256: string };
    runtimeManifestSha256: string;
    status: "UNVERIFIED";
}>;

/**
 * The complete release archive consumes only members allowed by the static inventory. Mac uses the
 * independent link layout and real-verifies twice in succession, while other platforms reuse the
 * link-free enumeration of the complete regular tree. tar follows no links and does not recurse
 * into already-listed directories, avoiding duplicate expansion of Framework aliases or packaging
 * of extra files. Compression time and owner metadata are fixed. Afterward the original tree
 * inventory and the manifest raw digest are checked again, and any observed change retains the
 * failure output instead of delivering a success description. The new output directory is created
 * exclusively by this run, existing candidates and historical archives are never overwritten, and
 * every exception is retained for diagnosis by an independent verification task.
 */
export async function packageRuntimeCandidate(
    options: Readonly<{
        runtimeDirectory: string;
        receiptPath: string;
        outputParent: string;
        candidateName: string;
        mac?: { arch: MacRuntimeArch; layout: MacChromeLayout };
    }>,
): Promise<RuntimeArchiveResult> {
    const metadata = structuredClone(options);
    await admitReleaseRoot(metadata.runtimeDirectory);
    await admitReleaseRoot(metadata.outputParent);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(metadata.candidateName))
        throw new Error("RUNTIME_ARCHIVE_NAME_INVALID");
    const observe = async () => {
        if (metadata.mac) {
            const report = await verifyMacRuntimeManifestV2(metadata.runtimeDirectory, metadata.mac);
            return {
                manifestSha256: report.manifestSha256,
                identity: JSON.stringify(report.manifest),
                paths: [
                    "runtime-manifest.json",
                    ...report.manifest.directories,
                    ...report.manifest.files.map((file) => file.path),
                    ...report.manifest.links.map((link) => link.path),
                ].sort(),
            };
        }
        const inventory = await inventoryReleaseTree(metadata.runtimeDirectory, "entries");
        const manifest = inventory.files.find((file) => file.path === "runtime-manifest.json");
        if (!manifest) throw new Error("RUNTIME_MANIFEST_MISSING");
        return {
            manifestSha256: manifest.sha256,
            identity: JSON.stringify(inventory),
            paths: [...inventory.directories, ...inventory.files.map((file) => file.path)].sort(),
        };
    };
    const before = await observe();
    const directory = await mkdtemp(join(metadata.outputParent, `.veriq-archive-${metadata.candidateName}-`));
    const archivePath = `${metadata.candidateName}.tar.gz`;
    await create(
        {
            cwd: metadata.runtimeDirectory,
            file: join(directory, archivePath),
            gzip: true,
            portable: true,
            mtime: new Date(0),
            noPax: true,
            noDirRecurse: true,
            follow: false,
        },
        before.paths,
    );
    const after = await observe();
    if (before.identity !== after.identity || before.manifestSha256 !== after.manifestSha256)
        throw new Error("RUNTIME_ARCHIVE_SOURCE_CHANGED");
    const file = join(directory, archivePath);
    const info = await lstat(file, { bigint: true });
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const digest = createHash("sha256"),
        buffer = Buffer.alloc(65536);
    let sizeBytes = 0;
    try {
        while (true) {
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, sizeBytes);
            if (!bytesRead) break;
            sizeBytes += bytesRead;
            digest.update(buffer.subarray(0, bytesRead));
        }
        const settled = await handle.stat({ bigint: true });
        if (
            sizeBytes !== Number(info.size) ||
            info.ino !== settled.ino ||
            info.dev !== settled.dev ||
            info.mtimeNs !== settled.mtimeNs ||
            info.ctimeNs !== settled.ctimeNs
        )
            throw new Error("RUNTIME_ARCHIVE_CHANGED");
    } finally {
        await handle.close();
    }
    const archive = { path: archivePath, sizeBytes, sha256: digest.digest("hex") };
    const receipt = await copyReleaseFile(metadata.receiptPath, directory, "payload-receipt.json", undefined, 0o644);
    const result: RuntimeArchiveResult = {
        kind: "RUNTIME_CANDIDATE_ARCHIVE",
        directory,
        archive,
        runtimeManifestSha256: before.manifestSha256,
        status: "UNVERIFIED",
    };
    const candidate = await writeReleaseJson(directory, "candidate.json", result);
    await writeReleaseJson(directory, "checksums.json", {
        schemaVersion: 1,
        files: [archive, { path: receipt.path, sizeBytes: receipt.sizeBytes, sha256: receipt.sha256 }, candidate],
        excludedSelf: "checksums.json",
    });
    return result;
}
